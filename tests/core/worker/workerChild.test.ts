import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginInstance } from '../../../src/core/worker/workerChild.js';
import type { RPCMessage } from '../../../src/core/worker/rpc.js';
import { runChild } from '../../../src/core/worker/workerChild.js';

type RunChildOptions = Parameters<typeof runChild>[0];

function envFor(pluginId: string, capabilities: string[] = []): Record<string, string> {
    return {
        PLUGIN_ID: pluginId,
        PLUGIN_CAPABILITIES: JSON.stringify(capabilities)
    };
}

function lastResponse(processLike: { send: ReturnType<typeof vi.fn> }): { kind?: string; result: { ok: boolean; error?: string; [key: string]: unknown }; correlationId: string } {
    const calls = processLike.send.mock.calls.map(call => call[0] as { kind?: string; result: { ok: boolean; error?: string; [key: string]: unknown }; correlationId: string });
    const response = [...calls].reverse().find(msg => msg?.kind === 'response');
    if (!response) {
        throw new Error('Expected a worker RPC response to have been sent');
    }
    return response;
}

describe('workerChild', () => {
    let processLike: {
        env: Record<string, string>;
        send: ReturnType<typeof vi.fn>;
        on: ReturnType<typeof vi.fn>;
        exit: ReturnType<typeof vi.fn>;
    };
    let pluginDir: string;

    beforeEach(() => {
        pluginDir = join(process.cwd(), 'data', 'plugins', 'fake');
        mkdirSync(pluginDir, { recursive: true });
        processLike = {
            env: envFor('fake'),
            send: vi.fn(),
            on: vi.fn(),
            exit: vi.fn()
        };
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        vi.useRealTimers();
    });

    it('should wire plugin onLoad and respond to command requests', async() => {
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class FakePlugin {
                    static get id() { return 'fake'; }
                    async onLoad() { (this as unknown as { loaded: boolean }).loaded = true; }
                    async onCommand(payload: { name: string }) { return { ok: true, output: 'hi ' + payload.name }; }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'command:run', payload: { name: 'x' }, correlationId: 'c1' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        const sent = lastResponse(processLike);
        expect(sent.kind).toBe('response');
        expect(sent.result).toEqual({ ok: true, output: 'hi x' });
        expect(sent.correlationId).toBe('c1');
    });

    it('should respond with error result on exception', async() => {
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class BadPlugin {
                    static get id() { return 'fake'; }
                    async onCommand() { throw new Error('boom'); }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'command:run', payload: {}, correlationId: 'c2' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        const sent = lastResponse(processLike);
        expect(sent.kind).toBe('response');
        expect(sent.result.ok).toBe(false);
        expect(sent.result.error).toBe('boom');
    });

    it('should handle lifecycle:load', async() => {
        let loaded = false;
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class LoadPlugin {
                    static get id() { return 'fake'; }
                    async onLoad() { loaded = true; }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'lifecycle:load', payload: {}, correlationId: 'c3' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        expect(loaded).toBe(true);
        const sent = lastResponse(processLike);
        expect(sent.result.ok).toBe(true);
    });

    it('should reject plugins without static id', async() => {
        await expect(runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({ default: class NoId {} })) as unknown as () => Promise<{ default: PluginInstance }>
        })).rejects.toThrow(/static id/);
    });

    it('should emit lifecycle:ready after plugin verification', async() => {
        await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class ReadyPlugin {
                    static get id() { return 'fake'; }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        expect(processLike.send).toHaveBeenCalledWith({ type: 'lifecycle:ready', pluginId: 'fake' });
    });

    it('should describe plugin commands on lifecycle:describe', async() => {
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class DescribePlugin {
                    static get id() { return 'fake'; }
                    commands = [{ name: 'ping', description: 'Ping command' }];
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'lifecycle:describe', payload: {}, correlationId: 'c4' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        const sent = lastResponse(processLike);
        expect(sent.correlationId).toBe('c4');
        expect(sent.result.ok).toBe(true);
        expect((sent.result as unknown as { commands: unknown }).commands).toEqual([{ name: 'ping', description: 'Ping command' }]);
    });

    it('should return empty commands on lifecycle:describe by default', async() => {
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class PlainPlugin {
                    static get id() { return 'fake'; }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'lifecycle:describe', payload: {}, correlationId: 'c5' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        const sent = lastResponse(processLike);
        expect(sent.correlationId).toBe('c5');
        expect(sent.result.ok).toBe(true);
        expect((sent.result as unknown as { commands: unknown }).commands).toEqual([]);
    });

    it('should acknowledge event:register', async() => {
        const child = await runChild({
            pluginDir,
            env: envFor('fake'),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class EventPlugin {
                    static get id() { return 'fake'; }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        const req = { kind: 'request', pluginId: 'fake', method: 'event:register', payload: { event: 'messageCreate' }, correlationId: 'c6' };
        child.handleMessage(req as unknown as RPCMessage);

        await new Promise(r => setTimeout(r, 10));

        const sent = lastResponse(processLike);
        expect(sent.correlationId).toBe('c6');
        expect(sent.result.ok).toBe(true);
    });

    it('times out pending host calls and cleans up', async() => {
        vi.useFakeTimers();
        let hostResult: { ok: boolean; error?: string } | undefined;
        const child = await runChild({
            pluginDir,
            env: envFor('fake', ['api:i18n']),
            processLike: processLike as unknown as RunChildOptions['processLike'],
            loader: (async () => ({
                default: class HostCallPlugin {
                    static get id() { return 'fake'; }
                    host: { call: (m: string, p: unknown) => Promise<{ ok: boolean; error?: string }> };
                    constructor(host: { call: (m: string, p: unknown) => Promise<{ ok: boolean; error?: string }> }) {
                        this.host = host;
                    }
                    async onCommand() {
                        hostResult = await this.host.call('api:i18n', { key: 'hello' });
                        return hostResult;
                    }
                }
            })) as unknown as () => Promise<{ default: PluginInstance }>
        });

        void child.handleMessage({ kind: 'request', pluginId: 'fake', method: 'command:run', payload: {}, correlationId: 'c-timeout' } as unknown as RPCMessage);
        await vi.advanceTimersByTimeAsync(10_001);
        await Promise.resolve();
        expect(hostResult?.ok).toBe(false);
        expect(hostResult?.error).toMatch(/timed out/i);
    });
});
