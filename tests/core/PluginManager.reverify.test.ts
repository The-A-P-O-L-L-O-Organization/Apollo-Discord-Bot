import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import PluginManager from '../../src/core/PluginManager.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

describe('PluginManager installed plugin reverification', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-pm';
    const pluginDir = join(baseDir, pluginId);

    beforeEach(() => {
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: pluginId, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        const hash = (content: string) => createHash('sha256').update(content).digest('hex');
        writeInstallRecord(baseDir, {
            pluginId,
            version: '1.0.0',
            sourceUrl: 'file:///tmp/demo.zip',
            installedAt: new Date().toISOString(),
            archiveSha256: null,
            manifestSha256: 'test',
            signer: null,
            keyId: null,
            files: { 'plugin.js': hash(js), 'plugin.json': hash(json) },
            entry: 'plugin.js',
            capabilities: ['api:sendMessage']
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });

    it('fails closed on loadInstalledPlugin when installed files are tampered', async () => {
        writeFileSync(join(pluginDir, 'plugin.js'), 'export default class { pwn() {} }');
        const pm = Object.create(PluginManager.prototype) as PluginManager & { assertThirdPartyPluginsAllowed: () => void; config: unknown };
        pm.assertThirdPartyPluginsAllowed = () => undefined;
        pm.config = { plugins: { paths: { installed: 'data/plugins' } } };

        await expect(pm.loadInstalledPlugin(pluginId, pluginDir)).rejects.toThrow(/integrity verification failed/);
    });

    it('fails closed on reload when installed files are tampered', async () => {
        writeFileSync(join(pluginDir, 'plugin.js'), 'export default class { pwn() {} }');
        const pm = Object.create(PluginManager.prototype) as PluginManager & {
            assertThirdPartyPluginsAllowed: () => void;
            config: unknown;
            installedPlugins: Map<string, { origin: string; dir: string }>;
            plugins: Map<string, any>;
            _pluginRegistry: Map<string, unknown>;
            _loader: { clearCache: () => void };
            workerHost: { terminateWorker: () => boolean };
            _restartTimers: Map<string, NodeJS.Timeout>;
            _disabler: { disable: () => Promise<void> };
            bus: { viewFor: () => undefined; removeAll: () => void };
            unregisterPluginCommands: () => void;
        };
        pm.assertThirdPartyPluginsAllowed = () => undefined;
        pm.config = { plugins: { paths: { installed: 'data/plugins' } } };
        pm.installedPlugins = new Map([[pluginId, { origin: 'installed', dir: pluginDir }]]);
        pm.plugins = new Map([[pluginId, { enabled: true }]]);
        pm._pluginRegistry = new Map();
        pm._loader = { clearCache: () => undefined };
        pm.workerHost = { terminateWorker: () => true };
        pm._restartTimers = new Map();
        pm._disabler = { disable: async () => undefined };
        pm.bus = { viewFor: () => undefined, removeAll: () => undefined } as any;
        pm.unregisterPluginCommands = () => undefined;

        await expect((PluginManager.prototype as unknown as { reloadPlugin: (id: string) => Promise<void> }).reloadPlugin.call(pm, pluginId)).rejects.toThrow(/integrity verification failed/);
    });
});
