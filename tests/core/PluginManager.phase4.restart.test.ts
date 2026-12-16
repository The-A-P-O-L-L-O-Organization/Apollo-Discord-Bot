import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import EventBus from '../../src/core/EventBus.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

vi.mock('../../src/utils/manifest.js', () => ({
    verifyPluginManifest: vi.fn().mockResolvedValue({ ok: true, errors: [] })
}));

import PluginManager from '../../src/core/PluginManager.js';

function makeInstalledPlugin(baseDir: string, pluginId: string) {
    const pluginDir = join(baseDir, pluginId);
    mkdirSync(pluginDir, { recursive: true });
    const js = 'export default class {}';
    const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
    writeFileSync(join(pluginDir, 'plugin.js'), js);
    writeFileSync(join(pluginDir, 'plugin.json'), json);
    const hash = (content: string) => createHash('sha256').update(content).digest('hex');
    writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    return pluginDir;
}

describe('PluginManager phase 4 restart/loadAll', () => {
    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
    });

    it('does not load/enable/register a disabled installed plugin across real loadAll restart path', async () => {
        const baseDir = join(process.cwd(), 'data', 'plugins');
        const pluginId = 'restart-disabled-demo';
        const pluginDir = makeInstalledPlugin(baseDir, pluginId);

        const client = { commands: new Map(), config: { plugins: { enabled: [pluginId], disabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as any;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);
        (manager as any).getDisabledPluginState = vi.fn().mockResolvedValue([pluginId]);
        (manager as any).loadPlugin = vi.fn();
        const loadInstalled = vi.fn();
        (manager as any).loadInstalledPlugin = loadInstalled;

        await manager.loadAll(client.config);

        expect(loadInstalled).not.toHaveBeenCalled();
        expect(client.commands.size).toBe(0);
        expect(manager.getPlugin(pluginId)).toBeUndefined();
        expect(manager.isEnabled(pluginId)).toBe(false);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });
});
