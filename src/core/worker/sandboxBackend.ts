import { assertValidPluginId } from '../pluginIdentity.js';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

function probeBaseArgs(): string[] {
    const args = [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts'
    ];
    for (const dir of ['/usr', '/lib', '/lib64', '/bin', '/sbin']) {
        if (existsSync(dir)) {
            args.push('--ro-bind', dir, dir);
        }
    }
    args.push(
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--', '/bin/sh', '-c', 'true'
    );
    return args;
}

export function probeBwrap(): { ok: boolean; reason?: string; details?: Record<string, unknown> } {
    if (!hasCommand('bwrap')) {
        return { ok: false, reason: 'bwrap not found on PATH' };
    }
    const base = probeBaseArgs();
    const withNet = spawnSync('bwrap', ['--unshare-net', ...base], { stdio: 'ignore', timeout: 5000 });
    if (withNet.status === 0) {
        return { ok: true, details: { networkIsolation: true } };
    }
    const withoutNet = spawnSync('bwrap', base, { stdio: 'ignore', timeout: 5000 });
    if (withoutNet.status === 0) {
        return { ok: true, details: { networkIsolation: false, warning: 'net namespace unavailable; bwrap sandbox can only run without required network isolation' } };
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

function allowUnsafeNoNetns(): boolean {
    return process.env['NODE_ENV'] !== 'production' && process.env['ALLOW_UNSAFE_WORKER_NO_NETNS'] === '1';
}

function networkIsolationDecision(probe: { ok: boolean; reason?: string; details?: Record<string, unknown> }): { allowed: boolean; reason?: string } {
    if (probe.details?.['networkIsolation'] !== false) {
        return { allowed: true };
    }
    if (allowUnsafeNoNetns()) {
        return { allowed: true };
    }
    return {
        allowed: false,
        reason: 'bwrap network namespace isolation unavailable (set ALLOW_UNSAFE_WORKER_NO_NETNS=1 only for explicit local non-production development)'
    };
}

function supportedSandboxHelperArch(): boolean {
    return process.arch === 'x64';
}

export function resolveSandboxBackend(options: SandboxBackendOptions, deps?: { probeBwrap?: typeof probeBwrap }): SandboxBackendDecision {
    const probeBwrapFn = deps?.probeBwrap ?? probeBwrap;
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
        const probe = probeBwrapFn();
        if (!probe.ok) {
            return { allowed: false, backend: 'bwrap', reason: probe.reason ?? 'bwrap unavailable', enforced: false };
        }
        if (!supportedSandboxHelperArch()) {
            return { allowed: false, backend: 'bwrap', reason: `sandbox helper seccomp policy unsupported on architecture: ${process.arch}`, enforced: false };
        }
        const net = networkIsolationDecision(probe);
        if (!net.allowed) {
            return { allowed: false, backend: 'bwrap', reason: net.reason, enforced: false, details: probe.details };
        }
        return {
            allowed: true,
            backend: 'bwrap',
            enforced: true,
            details: {
                isolation: ['mount-namespace', 'pid-namespace', 'ipc-namespace', 'uts-namespace', 'read-only-rootfs', 'no-new-session', 'die-with-parent', 'network-namespace'],
                networkIsolation: probe.details?.['networkIsolation'] !== false,
                seccompArch: process.arch,
                landlock: 'helper-best-effort',
                ...(probe.details ?? {})
            }
        };
    }

    if (requested === 'auto') {
        const bwrap = probeBwrapFn();
        if (bwrap.ok) {
            if (!supportedSandboxHelperArch()) {
                return { allowed: false, backend: 'none', enforced: false, reason: `auto sandbox selection rejected bwrap: sandbox helper seccomp policy unsupported on architecture: ${process.arch}`, details: bwrap.details };
            }
            const net = networkIsolationDecision(bwrap);
            if (!net.allowed) {
                return { allowed: false, backend: 'none', enforced: false, reason: `auto sandbox selection rejected bwrap: ${net.reason ?? 'network isolation unavailable'}`, details: bwrap.details };
            }
            return {
                allowed: true,
                backend: 'bwrap',
                enforced: true,
                details: {
                    isolation: ['mount-namespace', 'pid-namespace', 'ipc-namespace', 'uts-namespace', 'read-only-rootfs', 'no-new-session', 'die-with-parent', 'network-namespace'],
                    networkIsolation: bwrap.details?.['networkIsolation'] !== false,
                    seccompArch: process.arch,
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
            reason: 'no supported worker sandbox backend is configured (set APOLLO_WORKER_SANDBOX=bwrap for OS-enforced isolation, or auto; process is local-dev only with ALLOW_UNSAFE_WORKER_SANDBOX=1). The official production image does not bundle a verified bwrap + sandbox-helper runtime; third-party plugins are unsupported in that image by default (fail-closed).'
        };
    }

    return { allowed: false, backend: 'none', enforced: false, reason: `unsupported worker sandbox backend: ${requested}` };
}
