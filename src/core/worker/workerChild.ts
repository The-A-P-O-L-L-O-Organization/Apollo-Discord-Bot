import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequest, createResponse, isRequest, isResponse, isOversize, type RPCMessage } from './rpc.js';
import { logger } from '../../utils/logger.js';
import { assertValidPluginId, assertContainedPath } from '../pluginIdentity.js';
import path from 'node:path';

export interface ChildHost {
    allowedCapabilities: Set<string>;
    call: (capability: string, payload: unknown) => Promise<{ ok: boolean; error?: string; [key: string]: unknown }>;
}

export interface PluginInstance {
    onLoad?: () => Promise<void>;
    onEnable?: () => Promise<void>;
    onDisable?: () => Promise<void>;
    onUnload?: () => Promise<void>;
    onCommand?: (payload: unknown) => Promise<{ ok: boolean; output?: unknown } | undefined>;
    onEvent?: (payload: unknown) => Promise<boolean>;
    constructor: { id: string };
}

export interface WorkerChild {
    handleMessage: (msg: RPCMessage) => Promise<void>;
}

interface ProcessLike {
    send: (msg: unknown) => void;
    on: (event: string, listener: (msg: unknown) => void) => void;
}

export interface WorkerTranslationRequest {
    key: string;
    locale?: string;
    ns?: string;
    vars?: Record<string, string | number | boolean>;
    count?: number;
}

const HOST_CALL_TIMEOUT_MS = 10_000;

export async function requestWorkerTranslation(
    host: Pick<ChildHost, 'call'>,
    request: WorkerTranslationRequest
): Promise<string> {
    const response = await host.call('api:i18n', {
        key: request.key,
        locale: request.locale ?? 'en-US',
        ns: request.ns ?? 'common',
        ...(request.vars !== undefined ? { vars: request.vars } : {}),
        ...(request.count !== undefined ? { count: request.count } : {})
    });
    const text = response['text'];
    if (response.ok === true && typeof text === 'string') {
        return text;
    }
    return request.key;
}

function parseGrantedCapabilities(raw: string | undefined): string[] {
    if (!raw) {
        return [];
    }
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
            return parsed.filter((value): value is string => typeof value === 'string');
        }
        if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { capabilities?: unknown }).capabilities)) {
            return ((parsed as { capabilities: unknown[] }).capabilities).filter((value): value is string => typeof value === 'string');
        }
    } catch {
        return [];
    }
    return [];
}

export async function runChild({ pluginDir, env, processLike = process as unknown as ProcessLike, loader }: {
    pluginDir: string;
    env: NodeJS.ProcessEnv;
    processLike?: ProcessLike;
    loader?: () => Promise<{ default: PluginInstance }>;
}): Promise<WorkerChild> {
    const pluginId = assertValidPluginId(env['PLUGIN_ID'] ?? '', 'worker plugin id');
    const resolvedPluginDir = path.resolve(pluginDir);
    const allowedRoots = [path.resolve(process.cwd(), 'src', 'plugins'), path.resolve(process.cwd(), 'data', 'plugins')];
    const contained = allowedRoots.some((root) => {
        try {
            assertContainedPath(root, resolvedPluginDir);
            return true;
        } catch {
            return false;
        }
    });
    if (!contained) {
        throw new Error(`Plugin directory escapes allowed roots: ${resolvedPluginDir}`);
    }

    const granted = parseGrantedCapabilities(env['PLUGIN_CAPABILITIES']);

    const entryPath = join(resolvedPluginDir, 'plugin.js');
    assertContainedPath(resolvedPluginDir, entryPath);
    const loadPlugin = loader ?? (async () => import(pathToFileURL(entryPath).href + '?t=' + Date.now()));

    const mod = await loadPlugin();
    const PluginClass = mod.default as unknown as { id?: unknown; new (host: ChildHost): PluginInstance };
    if (!PluginClass || typeof PluginClass.id !== 'string' || PluginClass.id.length === 0) {
        throw new Error('plugin.js must export a class with static id');
    }
    const runtimeId = assertValidPluginId(PluginClass.id, 'runtime plugin id');
    if (runtimeId !== pluginId) {
        throw new Error(`Plugin runtime id mismatch: ${runtimeId} !== ${pluginId}`);
    }

    const pending = new Map<string, { resolve: (result: { ok: boolean; error?: string; [key: string]: unknown }) => void; timer: NodeJS.Timeout }>();

    const host: ChildHost = {
        allowedCapabilities: new Set<string>(granted),
        async call(capability: string, payload: unknown) {
            const request = createRequest(pluginId, capability, payload);
            if (isOversize(request)) {
                return { ok: false, error: 'Payload exceeds RPC size limit.' };
            }
            return new Promise((resolve) => {
                const timer = setTimeout(() => {
                    pending.delete(request.correlationId);
                    resolve({ ok: false, error: `Host call timed out: ${capability}` });
                }, HOST_CALL_TIMEOUT_MS);
                if (typeof timer.unref === 'function') {
                    timer.unref();
                }
                pending.set(request.correlationId, { resolve, timer });
                try {
                    processLike.send(request);
                } catch (err) {
                    clearTimeout(timer);
                    pending.delete(request.correlationId);
                    resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
                }
            });
        }
    };

    const plugin = new PluginClass(host);

    processLike.send({ type: 'lifecycle:ready', pluginId });

    const child: WorkerChild = {
        async handleMessage(msg: RPCMessage) {
            if (typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'debug:execArgv') {
                const requestId = (msg as { requestId?: unknown }).requestId;
                if (typeof requestId === 'number' || typeof requestId === 'string') {
                    processLike.send({ type: 'rpc:response', requestId, data: { execArgv: process.execArgv } });
                }
                return;
            }
            if (isResponse(msg)) {
                const entry = pending.get(msg.correlationId);
                if (entry) {
                    clearTimeout(entry.timer);
                    pending.delete(msg.correlationId);
                    entry.resolve(msg.result as { ok: boolean; error?: string; [key: string]: unknown });
                }
                return;
            }
            if (!isRequest(msg)) {
                return;
            }

            let result: { ok: boolean; error?: string; [key: string]: unknown };
            try {
                if (msg.method === 'lifecycle:load') {
                    await plugin.onLoad?.();
                    result = { ok: true };
                } else if (msg.method === 'lifecycle:enable') {
                    await plugin.onEnable?.();
                    result = { ok: true };
                } else if (msg.method === 'lifecycle:disable') {
                    await plugin.onDisable?.();
                    result = { ok: true };
                } else if (msg.method === 'lifecycle:describe') {
                    const exposed = (plugin as unknown as { commands?: unknown }).commands;
                    result = { ok: true, commands: Array.isArray(exposed) ? exposed : [] };
                } else if (msg.method === 'event:register') {
                    result = { ok: true };
                } else if (msg.method === 'command:run') {
                    const payload = msg.payload;
                    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                        result = { ok: false, error: 'Invalid command payload' };
                    } else {
                        const record = payload as Record<string, unknown>;
                        const hasCanonical = typeof record['command'] === 'string' && record['command'].length > 0
                            && !!record['interaction'] && typeof record['interaction'] === 'object' && !Array.isArray(record['interaction']);
                        const hasLegacy = typeof record['name'] === 'string' && record['name'].length > 0;
                        if (!hasCanonical && !hasLegacy) {
                            result = { ok: false, error: 'Invalid command payload' };
                        } else {
                            const commandResult = await plugin.onCommand?.(payload);
                            result = commandResult ?? { ok: true, output: null };
                        }
                    }
                } else if (msg.method === 'event:emit') {
                    const handled = await plugin.onEvent?.(msg.payload);
                    result = { ok: true, handled: !!handled };
                } else if (msg.method === 'lifecycle:unload') {
                    await plugin.onUnload?.();
                    result = { ok: true };
                } else {
                    result = { ok: false, error: `Unknown method: ${msg.method}` };
                }
            } catch (err) {
                result = { ok: false, error: err instanceof Error ? err.message : String(err) };
            }

            const response = createResponse(msg.correlationId, result);
            if (!isOversize(response)) {
                processLike.send(response);
            }
        }
    };

    return child;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
    const pluginDir = process.env['PLUGIN_DIR'];
    if (!pluginDir) {
        logger.error('[WORKER] PLUGIN_DIR not set');
        process.exit(1);
    }
    runChild({ pluginDir, env: process.env }).then(child => {
        process.on('message', (msg) => { void child.handleMessage(msg as RPCMessage); });
    }).catch(err => {
        logger.error({ err: err as Error, msg: '[WORKER] Failed to start' });
        process.exit(1);
    });
}

export default { runChild };
