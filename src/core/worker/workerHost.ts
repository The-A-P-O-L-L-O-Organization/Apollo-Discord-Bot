import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCrashHistory, addCrash, clearCrashes, getRecentCrashCount } from './crashHistory.js';
import { logSecurityEvent } from '../../utils/securityLog.js';
import { logger } from '../../utils/logger.js';
import { createResponse, isOversize, isRequest, isResponse, type RPCMessage } from './rpc.js';
import { setupCgroup, attachToCgroup, cleanupCgroup } from './cgroupManager.js';
import { assertValidPluginId, assertContainedPath } from '../pluginIdentity.js';
import { readInstallRecord, verifyInstalledPlugin } from '../pluginInstallRecord.js';
import { resolveSandboxBackend } from './sandboxBackend.js';
import { launchSandboxedWorker } from './sandboxLauncher.js';
import { dispatchHostCall, type HostCallHandlerDeps } from './hostCallDispatcher.js';

export type ForkFunction = typeof fork;

export interface PluginManifest {
    id?: string;
    resourceLimits?: {
        memoryMB?: number;
        cpuPercent?: number;
    };
    capabilities?: string[];
    [key: string]: unknown;
}

export interface StartPluginOptions {
    pluginId: string;
    dir: string;
    capabilities: string[];
    manifest: PluginManifest;
}

export interface WorkerInfo {
    pluginId: string;
    generation: number;
    child: ChildProcess;
    manifest: PluginManifest;
    granted: string[];
    cgroupPath?: string | null;
    ready: boolean;
}

export interface WorkerHostOptions {
    fork?: ForkFunction;
    log?: (event: string, payload: unknown) => void;
    now?: () => number;
    backoff?: (attempt: number) => number;
    hostCallDeps?: HostCallHandlerDeps;
    hostCallTimeoutMs?: number;
}

const SECRET_ENV_VARS = new Set([
    'DISCORD_TOKEN',
    'OPENAI_API_KEY',
    'GOOGLE_API_KEY',
    'GROQ_API_KEY',
    'REPLICATE_API_TOKEN',
    'CLOUDFLARE_API_TOKEN',
    'CLOUDFLARE_ACCOUNT_ID',
    'SENTRY_DSN',
    'ENCRYPTION_KEY',
    'REDIS_PASSWORD',
    'DATABASE_URL',
    'PLUGIN_REGISTRY_URL',
    'NSFW_API_KEY',
    'TURSO_AUTH_TOKEN',
    'GITHUB_TOKEN',
    'GITHUB_WEBHOOK_SECRET',
    'GITHUB_PAT',
    'PLUGIN_CAPABILITY_SECRET',
    'PLUGIN_INSTALL_RECORD_SECRET',
    'QUEUE_HMAC_SECRET',
    'INTERLINK_SECRET',
    'APOLLO_API_TOKEN',
    'ALLOW_UNVERIFIED_PLUGINS'
]);

function buildSafeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const safeEnv: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(env)) {
        if (SECRET_ENV_VARS.has(key)) {
            continue;
        }
        safeEnv[key] = value;
    }
    return safeEnv;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    const n = Math.trunc(value);
    if (n < min || n > max) {
        return fallback;
    }
    return n;
}

export class WorkerHost extends EventEmitter {
    private _fork: ForkFunction;
    private _log: (event: string, payload: unknown) => void;
    private _now: () => number;
    private _backoff: (attempt: number) => number;
    private _workers: Map<string, WorkerInfo>;
    private _crashCounts: Map<string, number>;
    private _crashDisabled: Set<string>;
    private _healthySince: Map<string, number>;
    private _pluginDirs: Map<string, string>;
    private _generations: Map<string, number>;
    private _intentionalStops: Set<string>;
    private _hostCallDeps?: HostCallHandlerDeps;
    private _hostCallTimeoutMs: number;

    public onPluginDisabled?: (pluginId: string) => void;
    public onScheduleRestart?: (pluginId: string, opts: { backoffMs: number; attempt: number }) => void;

    constructor(opts: WorkerHostOptions = {}) {
        super();
        this._fork = opts.fork ?? fork;
        this._log = opts.log ?? ((event, payload) => logger.info(`[workerHost] ${event} ${JSON.stringify(payload)}`));
        this._now = opts.now ?? (() => Date.now());
        this._backoff = opts.backoff ?? ((attempt) => Math.min(1000 * 2 ** attempt, 60000));
        this._workers = new Map();
        this._crashCounts = new Map();
        this._crashDisabled = new Set();
        this._healthySince = new Map();
        this._pluginDirs = new Map();
        this._generations = new Map();
        this._intentionalStops = new Set();
        this._hostCallDeps = opts.hostCallDeps;
        this._hostCallTimeoutMs = clampInt(opts.hostCallTimeoutMs, 100, 30_000, 10_000);
    }

    setHostCallDeps(deps: HostCallHandlerDeps): void {
        this._hostCallDeps = deps;
    }

    getGrantedCapabilities(manifest: PluginManifest, requested: string[]): string[] {
        if (manifest.capabilities === undefined || manifest.capabilities.length === 0) {
            this._log('capabilities.denied', { reason: 'missing manifest declaration', requested });
            return [];
        }
        return requested.filter(cap => manifest.capabilities!.includes(cap));
    }

    recordCrash(pluginId: string, code: number | null, signal: string | null): void {
        addCrash({ pluginId, timestamp: Date.now(), exitCode: code, signal });
        const count = getRecentCrashCount(getCrashHistory(), pluginId);
        this._crashCounts.set(pluginId, count);
        this.emit('crash', { pluginId, code, signal, consecutiveCrashes: count });
        if (count >= 5) {
            this._crashDisabled.add(pluginId);
            logSecurityEvent({
                event: 'plugin.crash_threshold',
                pluginId,
                reason: `${count} consecutive crashes (exitCode=${code}, signal=${signal})`
            });
            this.emit('pluginDisabled', { pluginId, reason: 'crash-threshold' });
            if (this.onPluginDisabled) {
                this.onPluginDisabled(pluginId);
            }
        }
    }

    getConsecutiveCrashes(pluginId: string): number {
        return this._crashCounts.get(pluginId) ?? 0;
    }

    isDisabled(pluginId: string): boolean {
        return this._crashDisabled.has(pluginId);
    }

    disablePlugin(pluginId: string): void {
        this._crashDisabled.add(pluginId);
    }

    isWorkerReady(pluginId: string): boolean {
        return this._workers.get(pluginId)?.ready === true;
    }

    clearDisabled(pluginId: string): void {
        this._crashDisabled.delete(pluginId);
    }

    markHealthy(pluginId: string): void {
        const now = this._now();
        const lastHealthy = this._healthySince.get(pluginId) ?? 0;
        if (now - lastHealthy >= 10 * 60 * 1000) {
            this._crashCounts.set(pluginId, 0);
            this._healthySince.set(pluginId, now);
        } else if (!this._healthySince.has(pluginId)) {
            this._healthySince.set(pluginId, now);
        }
    }

    private _resolvePluginDir(pluginId: string, dir: string): string {
        const safeId = assertValidPluginId(pluginId, 'worker plugin id');
        const pluginDir = path.resolve(dir);
        const pluginsRoot = path.resolve(process.cwd(), 'data', 'plugins');
        const legacyRoot = path.resolve(process.cwd(), 'src', 'plugins');
        const root = pluginDir.startsWith(legacyRoot) ? legacyRoot : pluginsRoot;
        const containedDir = assertContainedPath(root, pluginDir);
        if (path.basename(containedDir) !== safeId) {
            throw new Error(`Plugin directory name must match plugin id: ${safeId}`);
        }
        return containedDir;
    }

    async startPlugin({ pluginId, dir, capabilities, manifest }: StartPluginOptions): Promise<WorkerInfo | undefined> {
        if (this.isDisabled(pluginId)) {
            return undefined;
        }

        const safePluginId = assertValidPluginId(pluginId, 'worker plugin id');
        if (manifest.id !== undefined && manifest.id !== safePluginId) {
            throw new Error(`Plugin manifest id mismatch: ${String(manifest.id)} !== ${safePluginId}`);
        }

        const pluginDir = this._resolvePluginDir(safePluginId, dir);
        this._pluginDirs.set(safePluginId, pluginDir);
        const installRecord = readInstallRecord(path.dirname(pluginDir), safePluginId);
        const verification = verifyInstalledPlugin(pluginDir, path.dirname(pluginDir), safePluginId);
        if (!verification.ok) {
            throw new Error(`Installed plugin integrity verification failed for ${safePluginId}: ${verification.errors.join('; ')}`);
        }
        const sandbox = resolveSandboxBackend({ pluginId: safePluginId, isThirdParty: true });
        if (!sandbox.allowed) {
            throw new Error(`Plugin sandbox unavailable for ${safePluginId}: ${sandbox.reason ?? 'unsupported backend'}`);
        }
        const sandboxNetworkIsolation = sandbox.details?.['networkIsolation'] !== false;
        if (sandbox.backend === 'bwrap' && !sandboxNetworkIsolation) {
            if (process.env['NODE_ENV'] === 'production' || process.env['ALLOW_UNSAFE_WORKER_NO_NETNS'] !== '1') {
                throw new Error(`Plugin sandbox unavailable for ${safePluginId}: network isolation is required`);
            }
        }

        const granted = this.getGrantedCapabilities(manifest, capabilities);
        const rawLimits = (manifest.resourceLimits ?? {}) as { memoryMB?: unknown; maxOldGenerationSizeMb?: unknown; cpuPercent?: unknown };
        const limits = {
            memoryMB: clampInt(rawLimits.memoryMB ?? rawLimits.maxOldGenerationSizeMb, 16, 512, 128),
            cpuPercent: typeof rawLimits.cpuPercent === 'number' && Number.isFinite(rawLimits.cpuPercent)
                ? Math.min(100, Math.max(1, Math.trunc(rawLimits.cpuPercent)))
                : undefined
        };

        const cgroupPath = await setupCgroup(safePluginId, limits).catch((err) => {
            this._log('cgroup.setup_error', { pluginId: safePluginId, error: err instanceof Error ? err.message : String(err) });
            return null;
        });
        if (!cgroupPath && limits.memoryMB !== undefined) {
            const requireCgroup = process.env['REQUIRE_WORKER_CGROUP_LIMITS'] === '1' || process.env['NODE_ENV'] === 'production';
            const msg = { pluginId: safePluginId, memoryMB: limits.memoryMB, cpuPercent: limits.cpuPercent ?? null };
            if (requireCgroup) {
                this._log('cgroup.unavailable', msg);
                throw new Error(`Cgroup resource limits unavailable for plugin ${safePluginId}`);
            }
            this._log('cgroup.degraded', msg);
        }

        const memMB = limits.memoryMB;
        const execArgv = ['--import=tsx', `--max-old-space-size=${memMB}`];
        const safeEnv = buildSafeEnv(process.env);
        const base = path.join(path.dirname(fileURLToPath(import.meta.url)), 'workerChild');
        const workerChildPath = existsSync(`${base}.js`) ? `${base}.js` : `${base}.ts`;
        const childEnv = {
            ...safeEnv,
            PLUGIN_ID: safePluginId,
            PLUGIN_DIR: pluginDir,
            PLUGIN_CAPABILITIES: JSON.stringify(granted)
        };
        const child = sandbox.backend === 'bwrap'
            ? launchSandboxedWorker({
                backend: 'bwrap',
                pluginId: safePluginId,
                pluginDir,
                workerChildPath,
                execArgv,
                env: childEnv,
                networkIsolation: sandboxNetworkIsolation
            }).child
            : this._fork(workerChildPath, [], {
                env: childEnv,
                stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
                execArgv
            });

        if (cgroupPath && child.pid) {
            const attached = await attachToCgroup(cgroupPath, child.pid);
            if (!attached) {
                this._log('cgroup.attach_failed', { pluginId: safePluginId, cgroupPath, pid: child.pid });
                const requireCgroup = process.env['REQUIRE_WORKER_CGROUP_LIMITS'] === '1' || process.env['NODE_ENV'] === 'production';
                if (requireCgroup) {
                    child.kill('SIGKILL');
                    await cleanupCgroup(cgroupPath);
                    throw new Error(`Failed to attach worker ${safePluginId} to cgroup`);
                }
            }
        }

        const generation = (this._generations.get(safePluginId) ?? 0) + 1;
        this._generations.set(safePluginId, generation);
        const info: WorkerInfo = { pluginId: safePluginId, generation, child, manifest, granted, cgroupPath, ready: false };
        this._workers.set(safePluginId, info);

        child.on('message', (raw: unknown) => {
            void this._handleChildMessage(info, raw);
        });

        child.on('exit', (code, signal) => {
            const current = this._workers.get(safePluginId);
            if (current?.generation === generation) {
                this._workers.delete(safePluginId);
            }
            void this._handleExit(safePluginId, code, signal, generation, cgroupPath ?? null);
        });

        this._log('worker.start', { pluginId: safePluginId, pid: child.pid, dir: pluginDir, granted, sandbox: sandbox.backend, record: installRecord?.manifestSha256 ?? null });
        return info;
    }

    private async _handleChildMessage(worker: WorkerInfo, raw: unknown): Promise<void> {
        const current = this._workers.get(worker.pluginId);
        if (!current || current.generation !== worker.generation) {
            return;
        }
        if (typeof raw === 'object' && raw !== null && (raw as { type?: unknown }).type === 'lifecycle:ready' && (raw as { pluginId?: unknown }).pluginId === worker.pluginId) {
            current.ready = true;
            this.emit('workerMessage', raw);
            return;
        }
        if (isResponse(raw)) {
            this.emit('workerMessage', raw);
            return;
        }
        if (!isRequest(raw)) {
            this.emit('workerMessage', raw);
            return;
        }
        if (raw.pluginId !== worker.pluginId) {
            this._sendHostResponse(worker.child, raw.correlationId, { ok: false, error: 'Plugin identity mismatch' });
            return;
        }
        if (isOversize(raw)) {
            this._sendHostResponse(worker.child, raw.correlationId, { ok: false, error: 'Payload exceeds RPC size limit.' });
            return;
        }

        const result = await this._dispatchHostCall(worker, raw.method, raw.payload);
        this._sendHostResponse(worker.child, raw.correlationId, result);
    }

    private async _dispatchHostCall(worker: WorkerInfo, method: string, payload: unknown): Promise<{ ok: boolean; error?: string; [key: string]: unknown }> {
        if (!this._hostCallDeps) {
            return { ok: false, error: 'Host call handler unavailable' };
        }
        let timer: NodeJS.Timeout | undefined;
        try {
            const timeout = new Promise<{ ok: false; error: string }>((resolve) => {
                timer = setTimeout(() => resolve({ ok: false, error: `Host call timed out: ${method}` }), this._hostCallTimeoutMs);
            });
            const result = await Promise.race([
                dispatchHostCall(this._hostCallDeps, { pluginId: worker.pluginId, grantedCapabilities: new Set(worker.granted) }, method, payload),
                timeout
            ]);
            if (!result.ok) {
                logSecurityEvent({
                    event: 'plugin.worker_host_call_denied',
                    pluginId: worker.pluginId,
                    capability: method,
                    reason: result.error ?? 'denied'
                });
            }
            return result;
        } catch (err) {
            logSecurityEvent({
                event: 'plugin.worker_host_call_error',
                pluginId: worker.pluginId,
                capability: method,
                reason: err instanceof Error ? err.message : String(err)
            });
            return { ok: false, error: 'Host call failed' };
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }
    }

    private _sendHostResponse(child: ChildProcess, correlationId: string, result: { ok: boolean; error?: string; [key: string]: unknown }): void {
        const response = createResponse(correlationId, result);
        if (isOversize(response)) {
            try {
                child.send(createResponse(correlationId, { ok: false, error: 'Response exceeds RPC size limit.' }));
            } catch {
                return;
            }
            return;
        }
        try {
            child.send(response);
        } catch {
            return;
        }
    }

    private async _handleExit(pluginId: string, code: number | null, signal: NodeJS.Signals | null, generation: number, cgroupPath: string | null): Promise<void> {
        this._log('worker.exit', { pluginId, code, signal, generation });
        if (cgroupPath) {
            await cleanupCgroup(cgroupPath);
        }
        const intentionalKey = `${pluginId}:${generation}`;
        if (this._intentionalStops.has(intentionalKey)) {
            this._intentionalStops.delete(intentionalKey);
            return;
        }
        const currentGeneration = this._generations.get(pluginId);
        if (currentGeneration !== generation) {
            return;
        }
        this.recordCrash(pluginId, code, signal);
    }

    getWorker(pluginId: string): WorkerInfo | undefined {
        return this._workers.get(pluginId);
    }

    send(pluginId: string, message: RPCMessage): boolean {
        const worker = this._workers.get(pluginId);
        if (!worker) {
            return false;
        }
        try {
            worker.child.send(message);
            return true;
        } catch {
            return false;
        }
    }

    terminateWorker(pluginId: string, reason: 'intentional' | 'crash' = 'intentional'): boolean {
        const worker = this._workers.get(pluginId);
        if (!worker) {
            return false;
        }
        if (reason === 'intentional') {
            this._intentionalStops.add(`${pluginId}:${worker.generation}`);
        }
        this._workers.delete(pluginId);
        try {
            worker.child.kill('SIGTERM');
        } catch {
            return false;
        }
        return true;
    }

    getPluginDir(pluginId: string): string | undefined {
        return this._pluginDirs.get(pluginId);
    }

    getCrashCount(pluginId: string): number {
        return getRecentCrashCount(getCrashHistory(), pluginId);
    }

    getBackoffMs(pluginId: string): number {
        return this._backoff(this.getConsecutiveCrashes(pluginId));
    }

    clearCrashHistory(pluginId: string): void {
        clearCrashes(pluginId);
        this._crashCounts.set(pluginId, 0);
    }
}
