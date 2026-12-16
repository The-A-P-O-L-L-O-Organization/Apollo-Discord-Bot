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
    const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
    writeFileSync(join(pluginDir, 'plugin.js'), js);
    writeFileSync(join(pluginDir, 'plugin.json'), json);
    const hash = (content: string) => createHash('sha256').update(content).digest('hex');
    writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    return pluginDir;
}

describe('PluginManager phase 4 lifecycle', () => {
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

    it('registers worker command wrapper as non-queueable and executes through proxy', async () => {
        const pluginDir = makeInstalledPlugin(baseDir, 'demo');
        const startPlugin = vi.fn().mockResolvedValue({ child: { send: vi.fn(), on: vi.fn() }, manifest: { id: 'demo', capabilities: ['api:sendMessage'] } });
        const sent: any[] = [];
        const listeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => listeners.push(l)) };
        const send = vi.fn((_pluginId: string, msg: any) => {
            sent.push(msg);
            queueMicrotask(() => {
                for (const l of [...listeners]) {
                    if (msg.method === 'lifecycle:describe') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'ping', description: 'Ping' }] } });
                    else if (msg.method === 'command:run') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, output: 'pong' } });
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

        const pending = manager.loadInstalledPlugin('demo', pluginDir, { id: 'demo', name: 'demo', capabilities: ['api:sendMessage'] } as any);
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) {
            handler({ type: 'lifecycle:ready', pluginId: 'demo' });
        }
        await pending;

        const cmd = client.commands!.get('ping') as any;
        expect(cmd).toBeTruthy();
        expect(cmd.canQueue).toBe(false);
        expect(cmd.pluginId).toBe('demo');
        const result = await cmd.execute({ fake: true });
        expect(result).toMatchObject({ ok: true });
        expect(sent.some(m => m.method === 'command:run')).toBe(true);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });

    it('disable removes worker commands and full sync preserves unrelated commands', async () => {
        const pluginDir = makeInstalledPlugin(baseDir, 'demo2');
        const startPlugin = vi.fn().mockResolvedValue({ child: { send: vi.fn(), on: vi.fn() }, manifest: { id: 'demo2', capabilities: [] }, granted: [] });
        const listeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => listeners.push(l)) };
        const send = vi.fn((_pluginId: string, msg: any) => {
            queueMicrotask(() => {
                for (const l of [...listeners]) {
                    if (msg.method === 'lifecycle:describe') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'ping2', description: 'Ping2' }] } });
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

        // unrelated built-in command
        client.commands!.set('builtin', { name: 'builtin', description: 'built in', execute: vi.fn() });

        const pending = manager.loadInstalledPlugin('demo2', pluginDir, { id: 'demo2', name: 'demo2', capabilities: [] } as any);
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) {
            handler({ type: 'lifecycle:ready', pluginId: 'demo2' });
        }
        await pending;

        expect(client.commands!.has('ping2')).toBe(true);
        expect(client.commands!.has('builtin')).toBe(true);

        await manager.disablePlugin('demo2');

        expect(client.commands!.has('ping2')).toBe(false);
        expect(client.commands!.has('builtin')).toBe(true); // unrelated preserved
        const putCalls = (client.rest.put as any).mock.calls;
        const lastBody = putCalls[putCalls.length - 1]?.[1]?.body;
        expect(Array.isArray(lastBody)).toBe(true);
        expect(lastBody.some((c: any) => c.name === 'builtin')).toBe(true);
        expect(lastBody.some((c: any) => c.name === 'ping2')).toBe(false);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });

    it('respects persisted disabled state', async () => {
        await (manager as any).setPluginDisabledState('demo3', true);
        const ids = await (manager as any).getDisabledPluginState();
        expect(ids).toContain('demo3');
        await (manager as any).setPluginDisabledState('demo3', false);
        const ids2 = await (manager as any).getDisabledPluginState();
        expect(ids2).not.toContain('demo3');
    });
});

describe('PluginManager phase 4 dependency resolution', () => {
    it('resolves installed plugin dependencies deterministically from manifest metadata', async () => {
        process.env['NODE_ENV'] = 'test';
        const depBase = join(process.cwd(), 'data', 'plugins');
        const a = join(depBase, 'dep-a');
        const b = join(depBase, 'dep-b');
        mkdirSync(a, { recursive: true });
        mkdirSync(b, { recursive: true });
        writeFileSync(join(a, 'plugin.json'), JSON.stringify({ id: 'dep-a', capabilities: [], dependencies: [] }));
        writeFileSync(join(a, 'plugin.js'), 'export default class {}');
        writeFileSync(join(b, 'plugin.json'), JSON.stringify({ id: 'dep-b', capabilities: [], dependencies: ['dep-a'] }));
        writeFileSync(join(b, 'plugin.js'), 'export default class {}');

        const client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as any;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);
        (manager as any).thirdPartyPluginsAllowed = () => true;
        manager.config = client.config;
        (manager as any)._rebuildInstalledPlugins();
        const sorted = (manager as any)._sortByDependencies(['dep-b', 'dep-a']);
        expect(sorted.indexOf('dep-a')).toBeLessThan(sorted.indexOf('dep-b'));

        rmSync(a, { recursive: true, force: true });
        rmSync(b, { recursive: true, force: true });
    });
});

describe('PluginManager phase 4 dispatch/duplicate guards', () => {
    it('blocks stale/disabled command dispatch (lookup removed + disabled-plugin guard)', async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        const baseDir = join(process.cwd(), 'data', 'plugins');
        const pluginId = 'dispatch-demo';
        const pluginDir = join(baseDir, pluginId);
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        const hash = (content: string) => createHash('sha256').update(content).digest('hex');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });

        const client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as any;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);
        const listeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => listeners.push(l)) };
        const send = vi.fn((_pluginId: string, msg: any) => {
            queueMicrotask(() => {
                for (const l of [...listeners]) {
                    if (msg.method === 'lifecycle:describe') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'dispatchping', description: 'Ping' }] } });
                    else l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true } });
                }
            });
            return true;
        });
        const messageHandlers = new Map<string, ((msg: unknown) => void)[]>();
        manager.workerHost = {
            startPlugin: vi.fn().mockResolvedValue({ child, manifest: { id: pluginId, capabilities: [] }, granted: [] }),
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

        const pending = manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: pluginId, capabilities: ['api:sendMessage'] } as any);
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) handler({ type: 'lifecycle:ready', pluginId });
        await pending;

        const staleCommand = client.commands!.get('dispatchping') as any;
        expect(staleCommand).toBeTruthy();

        await manager.disablePlugin(pluginId);

        // dispatch simulation mirrors src/index.ts guard
        const interaction: any = { commandName: 'dispatchping', guild: { id: 'g' }, user: { id: 'u' } };
        const lookedUp = client.commands!.get(interaction.commandName);
        let blockedReason = '';
        if (!lookedUp) {
            blockedReason = 'missing';
        } else {
            const commandPluginId = (lookedUp as any).pluginId;
            if (typeof commandPluginId === 'string' && commandPluginId.length > 0) {
                const owningPlugin = manager.plugins.get(commandPluginId) as { enabled?: boolean } | undefined;
                if (!owningPlugin?.enabled) blockedReason = 'disabled-plugin';
            }
        }
        expect(blockedReason).toBe('missing');

        // even stale reference is unsafe to execute because plugin disabled
        const owning = manager.plugins.get(staleCommand.pluginId) as any;
        expect(owning?.enabled).toBe(false);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });

    it('reload/restart registration does not duplicate commands', async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        const baseDir = join(process.cwd(), 'data', 'plugins');
        const pluginId = 'dup-demo';
        const pluginDir = join(baseDir, pluginId);
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        const hash = (content: string) => createHash('sha256').update(content).digest('hex');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/demo.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });

        const client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as any;
        const bus = new EventBus();
        const manager = new PluginManager(client, bus);
        const listeners: ((msg: unknown) => void)[] = [];
        const child = { send: vi.fn(), on: vi.fn((_e: string, l: (msg: unknown) => void) => listeners.push(l)) };
        const send = vi.fn((_pluginId: string, msg: any) => {
            queueMicrotask(() => {
                for (const l of [...listeners]) {
                    if (msg.method === 'lifecycle:describe') l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'dupping', description: 'Ping' }] } });
                    else l({ kind: 'response', correlationId: msg.correlationId, result: { ok: true } });
                }
            });
            return true;
        });
        const messageHandlers = new Map<string, ((msg: unknown) => void)[]>();
        manager.workerHost = {
            startPlugin: vi.fn().mockResolvedValue({ child, manifest: { id: pluginId, capabilities: [] }, granted: [] }),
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

        const pending = manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: pluginId, capabilities: ['api:sendMessage'] } as any);
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) handler({ type: 'lifecycle:ready', pluginId });
        await pending;
        expect([...client.commands!.keys()].filter(k => k === 'dupping')).toHaveLength(1);

        await manager.reloadPlugin(pluginId);
        // wait for reload ready
        await new Promise(r => setTimeout(r, 10));
        for (const handler of [...(messageHandlers.get('workerMessage') ?? [])]) handler({ type: 'lifecycle:ready', pluginId });
        await new Promise(r => setTimeout(r, 10));

        expect([...client.commands!.keys()].filter(k => k === 'dupping').length).toBe(1);

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });
});
