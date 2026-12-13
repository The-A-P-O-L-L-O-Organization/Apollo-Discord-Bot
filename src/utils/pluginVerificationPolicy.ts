import { logSecurityEvent } from './securityLog.js';

export interface PluginVerificationPolicy {
    allowUnverified: boolean;
    isProduction: boolean;
    reason?: string;
}

export function getPluginVerificationPolicy(env: NodeJS.ProcessEnv = process.env): PluginVerificationPolicy {
    const isProduction = env['NODE_ENV'] === 'production';
    const allowUnverified = env['ALLOW_UNVERIFIED_PLUGINS'] === '1';
    return { allowUnverified, isProduction };
}

export function assertPluginVerificationPolicy(
    operation: string,
    env: NodeJS.ProcessEnv = process.env,
    context: Record<string, unknown> = {}
): void {
    const policy = getPluginVerificationPolicy(env);
    if (!policy.allowUnverified) {
        return;
    }

    if (policy.isProduction) {
        logSecurityEvent({
            event: 'plugin.verification_bypass_rejected',
            operation,
            nodeEnv: env['NODE_ENV'] ?? 'unknown',
            reason: 'ALLOW_UNVERIFIED_PLUGINS is not permitted in production',
            ...context
        });
        throw new Error(
            '[FATAL] ALLOW_UNVERIFIED_PLUGINS=1 is not permitted in production. ' +
            'Unset ALLOW_UNVERIFIED_PLUGINS and provide verified plugin manifests/signatures.'
        );
    }

    logSecurityEvent({
        event: 'plugin.verification_bypassed',
        operation,
        nodeEnv: env['NODE_ENV'] ?? 'development',
        reason: 'ALLOW_UNVERIFIED_PLUGINS is set for non-production environment',
        ...context
    });
}

export function canBypassPluginVerification(
    operation: string,
    env: NodeJS.ProcessEnv = process.env,
    context: Record<string, unknown> = {}
): boolean {
    const policy = getPluginVerificationPolicy(env);
    if (!policy.allowUnverified) {
        return false;
    }
    assertPluginVerificationPolicy(operation, env, context);
    return true;
}
