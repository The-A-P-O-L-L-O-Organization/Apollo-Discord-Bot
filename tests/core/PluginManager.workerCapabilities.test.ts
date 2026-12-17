import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import PluginManager from '../../src/core/PluginManager.js';
import EventBus from '../../src/core/EventBus.js';
import type { TypedClient as PluginClient } from '../../src/core/Plugin.js';
import type { TypedClient as ManagerClient } from '../../src/core/PluginManager.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

function makeInstalledPlugin(baseDir: string, pluginId: string) {
    const pluginDir = join(baseDir, pluginId);
    mkdirSync(pluginDir, { recursive: true });
    const js = 'export default class {}';
    const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage', 'events:messageCreate'], entry: 'plugin.js' });
    writeFileSync(join(pluginDir, 'plugin.js'), js);
    writeFileSync(join(pluginDir, 'plugin.json'), json);
    const hash = (content: string) => createHash('sha256').update(content).digest('hex');
    writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage', 'events:messageCreate'] });
    return pluginDir;
}

describe('PluginManager worker capability index', () => {
    let client: PluginClient & ManagerClient;
    let bus: EventBus;
    let manager: PluginManager;
    const baseDir = join(process.cwd(), 'data', 'plugins');

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as unknown as PluginClient & ManagerClient;
        bus = new EventBus();
        manager = new PluginManager(client, bus);
    });

    it('registers capability index when an installed plugin is loaded initially', async () => {
        const pluginDir = makeInstalledPlugin(baseDir, 'capdemo');
        const startPlugin = vi.fn().mockResolvedValue({ child: { send: vi.fn(), on: vi.fn() }, manifest: { id: 'capdemo', capabilities: ['api:sendMessage', 'events:messageCreate'] }, granted: ['api:sendMessage', 'events:messageCreate'] });
        const listeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => listeners.push(l)) };
        const send = vi.fn((_pluginId: string, msg: any) => {
            queueMicrotask(() => {
                for (const l of [...listeners]) {
                    if (msg.method === 'lifecycle:describe') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [] } });
                    else l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true } });
                }
            });
            return true;
        });
        const messageHandlers = new Map<string, ((msg: unknown) => void)[]>();
        manager.workerHost = {
            startPlugin,
            send,
            getWorker: vi.fn().mockReturnValue({ child }),
            isWorkerReady: vi.fn().mockReturnValue(true),
            on: vi.fn((event: string, handler: (msg: unknown) => void) => { messageHandlers.set(event, [...(messageHandlers.get(event) ?? []), handler]); }),
            off: vi.fn(),
            terminateWorker: vi.fn().mockReturnValue(true),
            isDisabled: vi.fn().mockReturnValue(false),
            clearDisabled: vi.fn(),
            clearCrashHistory: vi.fn(),
            getBackoffMs: vi.fn().mockReturnValue(1),
        } as any;

        const pending = manager.loadInstalledPlugin('capdemo', pluginDir, { id: 'capdemo', name: 'capdemo', capabilities: ['api:sendMessage', 'events:messageCreate'], dependencies: [] } as any);
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) {
            handler({ type: 'lifecycle:ready', pluginId: 'capdemo' });
        }
        await pending;

        expect(manager._capabilityIndex.get('events:messageCreate')?.has('capdemo')).toBe(true);
        expect(manager._capabilityIndex.get('api:sendMessage')?.has('capdemo')).toBe(true);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });
});
