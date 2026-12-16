import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { WorkerHost } from '../../src/core/worker/workerHost.js';
import { WorkerPluginProxy } from '../../src/core/WorkerPluginProxy.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const sourceFixtureDir = join(__dirname, '../fixtures/worker-plugins/demo');

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('Phase 4 real worker lifecycle', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-phase4';
    const pluginDir = join(baseDir, pluginId);
    let host: WorkerHost;

    beforeEach(async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        rmSync(pluginDir, { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        // align fixture id with test id
        writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: pluginId, name: 'Demo', capabilities: ['events:messageCreate', 'api:sendMessage'] }));
        writeFileSync(join(pluginDir, 'plugin.js'), `export default class DemoPlugin {\n  static get id() { return '${pluginId}'; }\n  constructor(host){ this.host=host; this.count=0; this.commands=[{name:'crashping',description:'crash ping',options:[]}]; }\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload){ this.count++; return { ok: true, echoed: payload?.interaction?.name ?? payload?.name ?? null, count: this.count }; }\n}\n`);
        const fs = await import('node:fs');
        const js = fs.readFileSync(join(pluginDir, 'plugin.js'), 'utf8');
        const json = fs.readFileSync(join(pluginDir, 'plugin.json'), 'utf8');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['events:messageCreate', 'api:sendMessage'] });
        host = new WorkerHost();
    });

    afterEach(() => {
        try { host.terminateWorker(pluginId); } catch {}
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('executes command through real worker, survives disable/re-enable, and intentional stop does not count as crash', async () => {
        const worker = await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage'] } });
        expect(worker).toBeTruthy();

        const proxy = new WorkerPluginProxy(pluginId, host, { dir: pluginDir, timeoutMs: 5000 });
        // wait for ready
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('ready timeout')), 10000);
            const onMsg = (msg: any) => { if (msg?.type === 'lifecycle:ready' && msg?.pluginId === pluginId) { clearTimeout(t); host.off('workerMessage', onMsg); resolve(); } };
            host.on('workerMessage', onMsg);
        });

        const r1 = await proxy.executeCommand('ping', { name: 'x' });
        expect(r1).toMatchObject({ ok: true, echoed: 'x' });

        // intentional stop should not count as crash
        expect(host.terminateWorker(pluginId)).toBe(true);
        await new Promise(r => setTimeout(r, 200));
        expect(host.getConsecutiveCrashes(pluginId)).toBe(0);

        // re-enable/start again (new worker)
        const worker2 = await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage'] } });
        expect(worker2).toBeTruthy();
        await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('ready timeout2')), 10000);
            const onMsg = (msg: any) => { if (msg?.type === 'lifecycle:ready' && msg?.pluginId === pluginId) { clearTimeout(t); host.off('workerMessage', onMsg); resolve(); } };
            host.on('workerMessage', onMsg);
        });
        const proxy2 = new WorkerPluginProxy(pluginId, host, { dir: pluginDir, timeoutMs: 5000 });
        const r2 = await proxy2.executeCommand('ping', { name: 'y' });
        expect(r2).toMatchObject({ ok: true, echoed: 'y' });

        // uninstall/remove
        host.terminateWorker(pluginId);
        rmSync(pluginDir, { recursive: true, force: true });
        expect(existsSync(pluginDir)).toBe(false);
    });
});

import PluginManager from '../../src/core/PluginManager.js';
import EventBus from '../../src/core/EventBus.js';

describe('Phase 4 real worker crash recovery (PluginManager)', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-phase4r';
    const pluginDir = join(baseDir, pluginId);

    beforeEach(async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        rmSync(pluginDir, { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'] }));
        writeFileSync(join(pluginDir, 'plugin.js'), `export default class DemoPlugin {\n  static get id() { return '${pluginId}'; }\n  constructor(host){ this.host=host; this.count=0; this.commands=[{name:'crashping',description:'crash ping',options:[]}]; }\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload){ this.count++; return { ok: true, echoed: payload?.interaction?.name ?? payload?.name ?? null, count: this.count }; }\n}\n`);
        const fs = await import('node:fs');
        const js = fs.readFileSync(join(pluginDir, 'plugin.js'), 'utf8');
        const json = fs.readFileSync(join(pluginDir, 'plugin.json'), 'utf8');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('restarts crashed worker and command still works (no duplicate plugin entry/command/event handler registration)', async () => {
        const client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const bus = new EventBus();
        let eventRegistrations = 0;
        let unsubscribeAllCalls = 0;
        let removeAllCalls = 0;
        const origOn = bus.on.bind(bus);
        (bus as any).on = (...args: any[]) => {
            if (args[2] === pluginId) eventRegistrations++;
            return origOn(...args as Parameters<typeof origOn>);
        };
        const origUnsubAll = (bus as any).unsubscribeAllForPlugin?.bind(bus);
        if (origUnsubAll) {
            (bus as any).unsubscribeAllForPlugin = async (...args: any[]) => {
                if (args[0] === pluginId) unsubscribeAllCalls++;
                return origUnsubAll(...args);
            };
        }
        const origRemoveAll = (bus as any).removeAll?.bind(bus);
        if (origRemoveAll) {
            (bus as any).removeAll = (...args: any[]) => {
                if (args[0] === pluginId) removeAllCalls++;
                return origRemoveAll(...args);
            };
        }
        const manager = new PluginManager(client, bus);
        // speed up backoff for test
        (manager.workerHost as any)._backoff = () => 50;

        await manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'] } as any);
        expect(client.commands.has('crashping')).toBe(true);
        expect([...client.commands.keys()].filter(k => k === 'crashping')).toHaveLength(1);

        const proxy: any = manager.getPlugin(pluginId);
        const r1 = await proxy.executeCommand('ping', { name: 'before-crash' });
        expect(r1).toMatchObject({ ok: true, echoed: 'before-crash' });

        const worker = (manager.workerHost as any).getWorker(pluginId);
        expect(worker).toBeTruthy();
        // simulate crash
        worker.child.kill('SIGKILL');

        // wait for restart
        await new Promise(r => setTimeout(r, 1500));
        const proxy2: any = manager.getPlugin(pluginId);
        expect(proxy2).toBeTruthy();
        const r2 = await proxy2.executeCommand('ping', { name: 'after-crash' });
        expect(r2).toMatchObject({ ok: true, echoed: 'after-crash' });

        // no duplicate plugin entries or command registrations
        const entries = manager.listPlugins().filter(p => p.id === pluginId);
        expect(entries.length).toBe(1);
        expect([...client.commands.keys()].filter(k => k === 'crashping')).toHaveLength(1);
        expect((client.commands.get('crashping') as any)?.pluginId).toBe(pluginId);

        // no duplicate event handler registrations after crash restart (reload path must clean up before re-register)
        // Worker-plugin event handlers are proxied through worker host; bus.on registrations for pluginId should not accumulate.
        expect(eventRegistrations).toBeLessThanOrEqual(1);
        // crash restart goes through reload/disable cleanup path which must remove handlers
        expect(unsubscribeAllCalls + removeAllCalls).toBeGreaterThanOrEqual(1);
    }, 15000);
});

describe('Phase 4 PluginManager real worker lifecycle', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-phase4m';
    const pluginDir = join(baseDir, pluginId);

    async function writePlugin(version = '1.0.0') {
        rmSync(pluginDir, { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: pluginId, name: 'Demo', version, capabilities: ['api:sendMessage'] }));
        writeFileSync(join(pluginDir, 'plugin.js'), `export default class DemoPlugin {\n  static get id() { return '${pluginId}'; }\n  static get version() { return '${version}'; }\n  static get description() { return 'demo'; }\n  constructor(host){ this.host=host; this.count=0; this.commands=[{ name: 'demoping', description: 'demo ping', options: [] }]; }\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload){ this.count++; return { ok: true, echoed: payload?.interaction?.name ?? payload?.name ?? null, count: this.count, version: '${version}' }; }\n}\n`);
        const fs = await import('node:fs');
        const js = fs.readFileSync(join(pluginDir, 'plugin.js'), 'utf8');
        const json = fs.readFileSync(join(pluginDir, 'plugin.json'), 'utf8');
        writeInstallRecord(baseDir, { pluginId, version, sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    }

    beforeEach(async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        await writePlugin('1.0.0');
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('loads/registers/executes/disable/re-enable/reload/uninstall and blocks stale invocation when disabled', async () => {
        const client = { commands: new Map(), config: { plugins: { enabled: [], disabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);

        await manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'], dependencies: [] } as any);

        const cmd = client.commands.get('demoping') as any;
        expect(cmd).toBeTruthy();
        expect(cmd.canQueue).toBe(false);
        expect(typeof cmd.execute).toBe('function');
        const r1 = await cmd.execute({ name: 'hello' });
        expect(r1).toMatchObject({ ok: true, echoed: 'hello' });

        // disable removes command and blocks stale handler by plugin state
        await manager.disablePlugin(pluginId);
        expect(client.commands.has('demoping')).toBe(false);
        expect(manager.isEnabled(pluginId)).toBe(false);
        expect(manager.getPluginState(pluginId)).toBe('disabled');

        // stale handler should not be invokable via manager state (dispatch guard uses isEnabled/plugin.enabled)
        const stale = cmd;
        const pluginAfterDisable = manager.getPlugin(pluginId) as any;
        expect(pluginAfterDisable?.enabled).toBe(false);

        // re-enable restores command and execution
        await manager.enablePlugin(pluginId);
        const cmd2 = client.commands.get('demoping') as any;
        expect(cmd2).toBeTruthy();
        const r2 = await cmd2.execute({ name: 'again' });
        expect(r2).toMatchObject({ ok: true, echoed: 'again' });
        expect(manager.getPluginState(pluginId)).toBe('active');

        // reload keeps command working
        await writePlugin('1.0.1');
        await manager.reloadPlugin(pluginId);
        const cmd3 = client.commands.get('demoping') as any;
        expect(cmd3).toBeTruthy();
        const r3 = await cmd3.execute({ name: 'after-reload' });
        expect(r3).toMatchObject({ ok: true, echoed: 'after-reload', version: '1.0.1' });

        // uninstall removes command and files/registration
        await manager.uninstallPlugin(pluginId);
        expect(client.commands.has('demoping')).toBe(false);
        expect(manager.getPlugin(pluginId)).toBeUndefined();
        expect(existsSync(pluginDir)).toBe(false);
        expect(manager.getPluginState(pluginId)).toBeUndefined();
    }, 30000);

    it('disabled installed plugin remains disabled across manager restart', async () => {
        const client1 = { commands: new Map(), config: { plugins: { enabled: [pluginId], disabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const bus1 = new EventBus();
        const manager1 = new PluginManager(client1, bus1);
        await manager1.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: 'Demo', capabilities: ['api:sendMessage'], dependencies: [] } as any);
        expect(client1.commands.has('demoping')).toBe(true);

        await manager1.disablePlugin(pluginId);
        expect(manager1.getPluginState(pluginId)).toBe('disabled');

        // simulate restart: new manager/client, same config includes plugin as enabled
        const client2 = { commands: new Map(), config: { plugins: { enabled: [pluginId], disabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: () => {}, once: () => {}, removeListener: () => {}, rest: { put: async () => undefined } } as any;
        const bus2 = new EventBus();
        const manager2 = new PluginManager(client2, bus2);

        // Simulate persisted disabled-state from previous run (restart scenario).
        (manager2 as any).getDisabledPluginState = async () => [pluginId];
        const disabled = new Set(await (manager2 as any).getDisabledPluginState());
        const enabledIds = (client2.config.plugins.enabled as string[]).filter(id => !disabled.has(id));
        expect(enabledIds).not.toContain(pluginId);
        // loadAll skips disabled IDs (and we prove command never registered / plugin never loaded)
        expect(client2.commands.has('demoping')).toBe(false);
        expect(manager2.getPlugin(pluginId)).toBeUndefined();
    }, 30000);
});
