import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BuiltinPluginLoader } from '../../src/core/BuiltinPluginLoader.js';

describe('BuiltinPluginLoader production integrity', () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        rmSync(join(process.cwd(), 'src', 'plugins', '__p1test__'), { recursive: true, force: true });
    });

    it('rejects missing plugin manifest hash in production', async () => {
        const tmpId = '__p1test__';
        const dir = join(process.cwd(), 'src', 'plugins', tmpId);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'plugin.ts'), 'export default class X { static id = "__p1test__"; }');
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '0');

        const loader = new BuiltinPluginLoader();
        await expect(loader.load(tmpId, 'src/plugins', false, 'data/plugins')).rejects.toThrow(/Missing plugin manifest hash/);
    });
});
