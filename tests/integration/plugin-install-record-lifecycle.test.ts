import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

import { installPlugin } from '../../src/core/pluginDownloader.js';
import { readInstallRecord, verifyInstalledPlugin } from '../../src/core/pluginInstallRecord.js';
import PluginManager from '../../src/core/PluginManager.js';
import EventBus from '../../src/core/EventBus.js';
import type { TypedClient as PluginClient } from '../../src/core/Plugin.js';
import type { TypedClient as ManagerClient } from '../../src/core/PluginManager.js';

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('plugin install record lifecycle (signed/trusted install path)', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-lifecycle';
    const pluginDir = join(root, pluginId);
    let srcDir: string;

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        process.env['ALLOW_UNVERIFIED_PLUGINS'] = '1'; // non-production trusted local fixture
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        srcDir = join(tmpdir(), `apollo-src-${Date.now()}`);
        mkdirSync(srcDir, { recursive: true });
        writeFileSync(join(srcDir, 'plugin.json'), JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: ['api:sendMessage'] }));
        writeFileSync(join(srcDir, 'plugin.js'), "export default class Demo { static id = 'demo-lifecycle'; async onLoad(){} async onUnload(){} async execute(){ return { ok:true }; } }");
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        rmSync(srcDir, { recursive: true, force: true });
        delete process.env['ALLOW_UNVERIFIED_PLUGINS'];
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('install -> record persisted -> load/verify -> command registers/executes/disables/re-enables/reloads/uninstalls', async () => {
        const result = await installPlugin(
            { id: pluginId, downloadUrl: `file://${srcDir}`, version: '1.0.0' },
            { destDir: pluginDir, verifySignature: false }
        );

        expect(result.success).toBe(true);
        expect(existsSync(join(pluginDir, 'plugin.json'))).toBe(true);

        const record = readInstallRecord(root, pluginId);
        expect(record).not.toBeNull();
        expect(record?.pluginId).toBe(pluginId);
        expect(record?.files['plugin.js']).toBe(hash(readFileSync(join(pluginDir, 'plugin.js'), 'utf-8')));

        const verification = verifyInstalledPlugin(pluginDir, root, pluginId);
        expect(verification.ok).toBe(true);

        // runtime load/reload + command lifecycle via PluginManager (worker command proxy)
        const client = {
            commands: new Map(),
            config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } },
            on: vi.fn(), once: vi.fn(), removeListener: vi.fn(),
            rest: { put: vi.fn().mockResolvedValue(undefined) }
        } as unknown as PluginClient & ManagerClient;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);

        const sent: any[] = [];
        const childListeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => childListeners.push(l)) };
        const startPlugin = vi.fn().mockResolvedValue({ child, manifest: { id: pluginId, capabilities: ['api:sendMessage'] }, granted: ['api:sendMessage'] });
        const send = vi.fn((_pluginId: string, msg: any) => {
            sent.push(msg);
            queueMicrotask(() => {
                for (const handler of [...childListeners]) {
                    if (msg.method === 'lifecycle:describe') {
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'pinglife', description: 'Ping' }] } });
                    } else if (msg.method === 'command:run') {
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, output: 'pong' } });
                    } else {
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true } });
                    }
                }
            });
            return true;
        });
        const mockWorkerHost = {
            startPlugin,
            send,
            getWorker: vi.fn().mockReturnValue({ child }),
            isWorkerReady: vi.fn().mockReturnValue(true),
            on: vi.fn(),
            off: vi.fn(),
            terminateWorker: vi.fn().mockReturnValue(true),
            isDisabled: vi.fn().mockReturnValue(false),
            clearDisabled: vi.fn(),
            clearCrashHistory: vi.fn(),
            getBackoffMs: vi.fn().mockReturnValue(1),
            setHostCallDeps: vi.fn()
        };
        (manager as any).workerHost = mockWorkerHost;
        if ((manager as any)._loader) (manager as any)._loader.workerHost = mockWorkerHost;
        if ((manager as any)._enabler) (manager as any)._enabler.workerHost = mockWorkerHost;
        if ((manager as any)._disabler) (manager as any)._disabler.workerHost = mockWorkerHost;

        await manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: pluginId, capabilities: ['api:sendMessage'] } as any);

        // registered
        const cmd = (client.commands as Map<string, any>).get('pinglife');
        expect(cmd).toBeTruthy();
        expect(cmd.canQueue).toBe(false);

        // executes
        const execResult = await cmd.execute({ fake: true });
        expect(execResult).toMatchObject({ ok: true });
        expect(sent.some(m => m.method === 'command:run')).toBe(true);

        // disable removes commands
        await manager.disablePlugin(pluginId);
        expect((client.commands as Map<string, any>).has('pinglife')).toBe(false);

        // re-enable registers again
        await manager.enablePlugin(pluginId);
        await new Promise(r => setTimeout(r, 10));
        expect((client.commands as Map<string, any>).has('pinglife')).toBe(true);

        // reload
        await manager.reloadPlugin(pluginId);
        await new Promise(r => setTimeout(r, 10));
        expect((client.commands as Map<string, any>).has('pinglife')).toBe(true);

        // uninstall removes command and plugin
        await manager.uninstallPlugin(pluginId);
        expect((client.commands as Map<string, any>).has('pinglife')).toBe(false);
        expect(manager.plugins.has(pluginId)).toBe(false);
    });
});
