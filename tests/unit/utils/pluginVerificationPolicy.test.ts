import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockLogSecurityEvent } = vi.hoisted(() => ({
    mockLogSecurityEvent: vi.fn()
}));

vi.mock('../../../src/utils/securityLog.js', () => ({
    logSecurityEvent: mockLogSecurityEvent
}));

import { assertPluginVerificationPolicy, canBypassPluginVerification } from '../../../src/utils/pluginVerificationPolicy.js';

describe('pluginVerificationPolicy', () => {
    afterEach(() => {
        mockLogSecurityEvent.mockReset();
        vi.unstubAllEnvs();
    });

    it('rejects ALLOW_UNVERIFIED_PLUGINS in production and logs security event', () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');

        expect(() => assertPluginVerificationPolicy('manifest.verify', process.env, { pluginId: 'demo' })).toThrow(
            /ALLOW_UNVERIFIED_PLUGINS=1 is not permitted in production/
        );
        expect(mockLogSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
            event: 'plugin.verification_bypass_rejected',
            operation: 'manifest.verify',
            pluginId: 'demo'
        }));
    });

    it('allows bypass in non-production and logs security event', () => {
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');

        expect(canBypassPluginVerification('plugin.install', process.env, { pluginId: 'demo' })).toBe(true);
        expect(mockLogSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
            event: 'plugin.verification_bypassed',
            operation: 'plugin.install',
            pluginId: 'demo'
        }));
    });

    it('does not bypass when ALLOW_UNVERIFIED_PLUGINS is not set', () => {
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '0');

        expect(canBypassPluginVerification('plugin.install', process.env)).toBe(false);
        expect(mockLogSecurityEvent).not.toHaveBeenCalled();
    });
});
