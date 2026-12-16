import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import EventBus from '../../src/core/EventBus.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

vi.mock('../../src/utils/manifest.js', () => ({
    verifyPluginManifest: vi.fn().mockResolvedValue({ ok: true, errors: [] })
}));

import PluginManager from '../../src/core/PluginManager.js';

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('Phase 4 restart with persisted disabled state', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'restart-persist-demo';
    const pluginDir = join(baseDir, pluginId);

    beforeEach(async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        rmSync(pluginDir, { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'] }));
        writeFileSync(join(pluginDir, 'plugin.js'), `export default class DemoPlugin {\n  static get id() { return '${pluginId}'; }\n  constructor(host){ this.host=host; this.commands=[{name:'restartping',description:'restart ping',options:[]}]; }\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload){ return { ok: true, echoed: payload?.interaction?.name ?? payload?.name ?? null }; }\n}\n`);
        const js = (await import('node:fs')).readFileSync(join(pluginDir, 'plugin.js'), 'utf8');
        const json = (await import('node:fs')).readFileSync(join(pluginDir, 'plugin.json'), 'utf8');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('disabled installed plugin stays disabled across real manager restart/loadAll startup path (persisted state)', async () => {
        const config = { plugins: { enabled: [pluginId], disabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } } as any;

        const client1 = { commands: new Map(), config, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const manager1 = new PluginManager(client1, new EventBus());

        await manager1.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'], dependencies: [] } as any);
        expect(client1.commands.has('restartping')).toBe(true);
        expect(manager1.isEnabled(pluginId)).toBe(true);

        await manager1.disablePlugin(pluginId);
        expect(manager1.isEnabled(pluginId)).toBe(false);
        expect(client1.commands.has('restartping')).toBe(false);

        // Persisted disabled state should contain plugin id (real DB)
        const disabledAfter = await (manager1 as any).getDisabledPluginState();
        expect(disabledAfter).toContain(pluginId);

        // Fresh manager simulates process restart/startup path
        const client2 = { commands: new Map(), config: { ...config, plugins: { ...config.plugins } }, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const manager2 = new PluginManager(client2, new EventBus());
        (manager2 as any)._rebuildInstalledPlugins = () => {
            (manager2 as any).installedPlugins.set(pluginId, { origin: 'installed', dir: pluginDir, dependencies: [] });
        };

        await manager2.loadAll(client2.config);

        expect(client2.commands.has('restartping')).toBe(false);
        expect(manager2.getPlugin(pluginId)).toBeUndefined();
        expect(manager2.isEnabled(pluginId)).toBe(false);
        expect(manager2.listPlugins().some(p => p.id === pluginId && p.enabled)).toBe(false);

        // cleanup: re-enable state not needed, but remove state record for isolation
        await (manager1 as any).setPluginDisabledState(pluginId, false).catch(() => undefined);
    }, 30000);
});
