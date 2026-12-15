import { assertValidPluginId } from '../pluginIdentity.js';

export type SandboxBackendName = 'none' | 'process';

export interface SandboxBackendDecision {
    allowed: boolean;
    backend: SandboxBackendName;
    reason?: string;
}

export interface SandboxBackendOptions {
    pluginId: string;
    isThirdParty: boolean;
}

export function resolveSandboxBackend(options: SandboxBackendOptions): SandboxBackendDecision {
    assertValidPluginId(options.pluginId, 'sandbox plugin id');
    const requested = (process.env['APOLLO_WORKER_SANDBOX'] ?? 'none').trim().toLowerCase();
    const unsafeProcessAllowed = process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] === '1';

    if (requested === 'process') {
        if (process.env['NODE_ENV'] === 'production') {
            return { allowed: false, backend: 'process', reason: 'process sandbox backend is not allowed in production' };
        }
        if (!unsafeProcessAllowed) {
            return { allowed: false, backend: 'process', reason: 'process sandbox backend requires ALLOW_UNSAFE_WORKER_SANDBOX=1 for explicit local development' };
        }
        return { allowed: true, backend: 'process' };
    }

    if (requested === 'none' || requested === '') {
        return {
            allowed: false,
            backend: 'none',
            reason: 'no supported worker sandbox backend is configured (set APOLLO_WORKER_SANDBOX=process and ALLOW_UNSAFE_WORKER_SANDBOX=1 only for explicit local development)'
        };
    }

    return { allowed: false, backend: 'none', reason: `unsupported worker sandbox backend: ${requested}` };
}
