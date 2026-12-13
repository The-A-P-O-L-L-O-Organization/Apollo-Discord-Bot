import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { mockLogSecurityEvent } = vi.hoisted(() => ({
    mockLogSecurityEvent: vi.fn()
}));

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../../src/utils/securityLog.js', () => ({
    logSecurityEvent: mockLogSecurityEvent
}));

vi.mock('../../src/core/pluginSigstore.js', () => ({
    verifySigstore: vi.fn(() => ({ verified: true, signer: 'test' })),
    verifySigstoreSignature: vi.fn(),
    SigstoreVerificationError: class extends Error {}
}));

vi.mock('../../src/core/PluginInstaller.js', () => ({
    verifyArchiveIntegrity: vi.fn(() => ({ valid: true, errors: [] }))
}));

vi.mock('../../src/core/pluginValidator.js', () => ({
    validatePluginEntry: vi.fn(async () => ({ valid: true, errors: [] }))
}));

import { installPlugin } from '../../src/core/pluginDownloader.js';

describe('installPlugin verification policy', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('rejects ALLOW_UNVERIFIED_PLUGINS bypass in production and logs audit event', async () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');
        const root = mkdtempSync(join(tmpdir(), 'apollo-install-test-'));
        const src = join(root, 'src');
        const dest = join(root, 'dest');
        mkdirSync(src, { recursive: true });
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(src, 'plugin.json'), JSON.stringify({ id: 'demo', entry: 'plugin.js', capabilities: [] }));
        writeFileSync(join(src, 'plugin.js'), 'export default class {}');

        await expect(installPlugin(
            { id: 'demo', downloadUrl: `file://${src}`, version: '1.0.0' },
            { destDir: dest, verifySignature: true }
        )).rejects.toThrow(/not permitted in production/);

        expect(mockLogSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
            event: 'plugin.verification_bypass_rejected',
            operation: 'plugin.install'
        }));

        rmSync(root, { recursive: true, force: true });
    });
});
