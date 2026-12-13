import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { BuiltinPluginLoader } from '../../src/core/BuiltinPluginLoader.js';

describe('BuiltinPluginLoader tamper protection', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('fails closed in production when built-in plugin file hash mismatches manifest', async () => {
        const root = mkdtempSync(join(tmpdir(), 'apollo-builtin-tamper-'));
        const pluginDir = join(root, 'src', 'plugins', 'demo');
        mkdirSync(pluginDir, { recursive: true });
        const pluginSource = 'export default class Demo { static id = "demo"; }';
        writeFileSync(join(pluginDir, 'plugin.js'), pluginSource);
        writeFileSync(join(root, 'plugin-manifest.json'), JSON.stringify({
            'src/plugins/demo/plugin.js': createHash('sha256').update('different').digest('hex')
        }));

        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '0');
        vi.spyOn(process, 'cwd').mockReturnValue(root);

        const loader = new BuiltinPluginLoader();
        await expect(loader.load('demo', 'src/plugins', true, 'data/plugins')).rejects.toThrow(/hash mismatch/i);

        rmSync(root, { recursive: true, force: true });
    });
});
