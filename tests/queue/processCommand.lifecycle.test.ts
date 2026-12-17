import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('executeWorkerPluginCommand lifecycle', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'lifecycle-demo';
    const pluginDir = join(root, pluginId);

    beforeEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: [] }));
        writeFileSync(join(pluginDir, 'plugin.js'), 'export default class {}');
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        vi.restoreAllMocks();
        vi.resetModules();
    });

    it('runs load, enable, command, disable, unload in order', async () => {
        const sent: Array<{ method: string; payload: unknown }> = [];
        vi.resetModules();
        vi.doMock('../../src/core/worker/hostCallDeps.js', () => ({
            createHostCallDeps: () => ({})
        }));
        vi.doMock('../../src/core/worker/workerHost.js', () => {
            class FakeHost {
                _handlers: Array<(msg: unknown) => void> = [];
                on(event: string, cb: any) { if (event === 'workerMessage') this._handlers.push(cb); }
                off() {}
                send(_pluginId: string, msg: any) {
                    sent.push({ method: msg.method, payload: msg.payload });
                    queueMicrotask(() => {
                        for (const h of this._handlers) h({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, output: { ok: true } } });
                    });
                    return true;
                }
                getWorker() { return { child: {} }; }
                isWorkerReady() { return true; }
                setHostCallDeps() {}
                async startPlugin() { return { child: {} }; }
                terminateWorker() { return true; }
            }
            return { WorkerHost: FakeHost };
        });

        const mod = await import('../../src/queue/jobs/processCommand.js');
        const interaction = { id: 'i1', guildId: 'g1', channelId: 'c1', user: { id: 'u1' }, locale: 'en-US', options: { data: [] } } as any;
        await mod.executeWorkerPluginCommand(pluginId, 'ping', interaction);
        expect(sent.map(s => s.method)).toEqual(['lifecycle:load', 'lifecycle:enable', 'command:run', 'lifecycle:disable', 'lifecycle:unload']);
        const run = sent.find(s => s.method === 'command:run');
        expect((run?.payload as any)?.interaction?.userId).toBe('u1');
        expect((run?.payload as any)?.interaction?.commandName).toBe('ping');
    });
});
