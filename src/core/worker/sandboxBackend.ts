import { assertValidPluginId } from '../pluginIdentity.js';
import { spawnSync } from 'node:child_process';
import { release } from 'node:os';

export type SandboxBackendName = 'none' | 'process' | 'bwrap';

export interface SandboxBackendDecision {
    allowed: boolean;
    backend: SandboxBackendName;
    reason?: string;
    enforced: boolean;
    details?: Record<string, unknown>;
}

export interface SandboxBackendOptions {
    pluginId: string;
    isThirdParty: boolean;
}

function hasCommand(cmd: string): boolean {
    const r = spawnSync('sh', ['-lc', `command -v ${cmd} >/dev/null 2>&1`], { stdio: 'ignore' });
    return r.status === 0;
}

export function probeBwrap(): { ok: boolean; reason?: string; details?: Record<string, unknown> } {
    if (!hasCommand('bwrap')) return { ok: false, reason: 'bwrap not found on PATH' };
    const base = [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--ro-bind', '/', '/',
        '--remount-ro', '/',
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--', '/bin/sh', '-c', 'true'
    ];
    const withNet = spawnSync('bwrap', ['--unshare-net', ...base], { stdio: 'ignore', timeout: 5000 });
    if (withNet.status === 0) {
        return { ok: true, details: { networkIsolation: true } };
    }
    const withoutNet = spawnSync('bwrap', base, { stdio: 'ignore', timeout: 5000 });
    if (withoutNet.status === 0) {
        return { ok: true, details: { networkIsolation: false, warning: 'net namespace unavailable; bwrap sandbox still enforces mount/pid/ipc/uts/read-only isolation' } };
    }
    return {
        ok: false,
        reason: `bwrap probe failed (status=${String(withoutNet.status)} signal=${String(withoutNet.signal)})`
    };
}

export function linuxKernelVersion(): { major: number; minor: number } | null {
    const m = release().match(/^(\d+)\.(\d+)/);
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]) };
}

export function resolveSandboxBackend(options: SandboxBackendOptions): SandboxBackendDecision {
    assertValidPluginId(options.pluginId, 'sandbox plugin id');
    const requested = (process.env['APOLLO_WORKER_SANDBOX'] ?? 'none').trim().toLowerCase();
    const unsafeProcessAllowed = process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] === '1';

    if (requested === 'process') {
        if (process.env['NODE_ENV'] === 'production') {
            return { allowed: false, backend: 'process', reason: 'process sandbox backend is not allowed in production', enforced: false };
        }
        if (!unsafeProcessAllowed) {
            return { allowed: false, backend: 'process', reason: 'process sandbox backend requires ALLOW_UNSAFE_WORKER_SANDBOX=1 for explicit local development', enforced: false };
        }
        return { allowed: true, backend: 'process', enforced: false, details: { warning: 'no OS-enforced isolation; development only' } };
    }

    if (requested === 'bwrap') {
        const probe = probeBwrap();
        if (!probe.ok) {
            return { allowed: false, backend: 'bwrap', reason: probe.reason ?? 'bwrap unavailable', enforced: false };
        }
        return {
            allowed: true,
            backend: 'bwrap',
            enforced: true,
            details: {
                isolation: ['mount-namespace', 'pid-namespace', 'ipc-namespace', 'uts-namespace', 'read-only-root', 'no-new-session', 'die-with-parent'],
                networkIsolation: probe.details?.['networkIsolation'] !== false,
                ...(probe.details ?? {})
            }
        };
    }

    if (requested === 'auto') {
        const bwrap = probeBwrap();
        if (bwrap.ok) {
            return {
                allowed: true,
                backend: 'bwrap',
                enforced: true,
                details: {
                    isolation: ['mount-namespace', 'pid-namespace', 'ipc-namespace', 'uts-namespace', 'read-only-root', 'no-new-session', 'die-with-parent'],
                    networkIsolation: bwrap.details?.['networkIsolation'] !== false,
                    ...(bwrap.details ?? {})
                }
            };
        }
        return { allowed: false, backend: 'none', enforced: false, reason: `auto sandbox selection found no enforceable backend (${bwrap.reason ?? 'bwrap unavailable'})` };
    }

    if (requested === 'none' || requested === '') {
        return {
            allowed: false,
            backend: 'none',
            enforced: false,
            reason: 'no supported worker sandbox backend is configured (set APOLLO_WORKER_SANDBOX=bwrap for OS-enforced isolation, or auto; process is local-dev only with ALLOW_UNSAFE_WORKER_SANDBOX=1)'
        };
    }

    return { allowed: false, backend: 'none', enforced: false, reason: `unsupported worker sandbox backend: ${requested}` };
}
