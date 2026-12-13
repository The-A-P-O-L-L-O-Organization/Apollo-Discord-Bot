import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPluginManifest } from '../../../src/utils/manifest.js';
import { createHash } from 'node:crypto';

function hash(content: string) {
    return createHash('sha256').update(content).digest('hex');
}

describe('verifyPluginManifest', () => {
    let root: string;
    let pluginsDir: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'manifest-test-'));
        pluginsDir = join(root, 'src', 'plugins');
        mkdirSync(pluginsDir, { recursive: true });
        mkdirSync(join(pluginsDir, 'alpha'), { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
        delete process.env['ALLOW_UNVERIFIED_PLUGINS'];
        vi.unstubAllEnvs();
    });

    it('should pass when files match the manifest', async() => {
        writeFileSync(join(pluginsDir, 'alpha', 'plugin.ts'), 'export default class A {}');
        const manifest = {
            'src/plugins/alpha/plugin.ts': hash('export default class A {}')
        };
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json'), manifestData: manifest });
        expect(result.ok).toBe(true);
        expect(result.checked).toBe(1);
    });

    it('should fail on hash mismatch', async() => {
        writeFileSync(join(pluginsDir, 'alpha', 'plugin.ts'), 'export default class A {}');
        const manifest = {
            'src/plugins/alpha/plugin.ts': hash('different content')
        };
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json'), manifestData: manifest });
        expect(result.ok).toBe(false);
        expect(result.errors!.some((e: string) => e.includes('mismatch'))).toBe(true);
    });

    it('should fail on missing file', async() => {
        const manifest = {
            'src/plugins/alpha/plugin.ts': hash('export default class A {}')
        };
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json'), manifestData: manifest });
        expect(result.ok).toBe(false);
        expect(result.errors!.some((e: string) => e.includes('missing'))).toBe(true);
    });

    it('should fail on orphaned manifest entry', async() => {
        writeFileSync(join(pluginsDir, 'alpha', 'plugin.ts'), 'export default class A {}');
        const manifest = {
            'src/plugins/alpha/plugin.ts': hash('export default class A {}'),
            'src/plugins/ghost.ts': hash('nope')
        };
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json'), manifestData: manifest });
        expect(result.ok).toBe(false);
        expect(result.errors!.some((e: string) => e.includes('no longer exists'))).toBe(true);
    });

    it('should skip when ALLOW_UNVERIFIED_PLUGINS is set in non-production', async() => {
        vi.stubEnv('NODE_ENV', 'development');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json') });
        expect(result.ok).toBe(true);
        expect(result.skipped).toBe(true);
    });

    it('should reject ALLOW_UNVERIFIED_PLUGINS in production', async() => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');
        await expect(
            verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json') })
        ).rejects.toThrow(/not permitted in production/);
    });

    it('should read manifest from disk when manifestData not provided', async() => {
        writeFileSync(join(pluginsDir, 'alpha', 'plugin.ts'), 'export default class A {}');
        writeFileSync(join(root, 'manifest.json'), JSON.stringify({
            'src/plugins/alpha/plugin.ts': hash('export default class A {}')
        }));
        const result = await verifyPluginManifest({ pluginsRoot: join(root, 'src'), manifestPath: join(root, 'manifest.json') });
        expect(result.ok).toBe(true);
    });
});
