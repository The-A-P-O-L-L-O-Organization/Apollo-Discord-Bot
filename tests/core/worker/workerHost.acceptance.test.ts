import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { WorkerHostOptions } from '../../../src/core/worker/workerHost.js';
import { WorkerHost } from '../../../src/core/worker/workerHost.js';
import { writeInstallRecord } from '../../../src/core/pluginInstallRecord.js';

function makePlugin(baseDir: string, pluginId: string, capabilities: string[]) {
    const pluginDir = join(baseDir, pluginId);
    mkdirSync(pluginDir, { recursive: true });
    const pluginJs = 'export default class {}';
    const pluginJson = JSON.stringify({ id: pluginId, capabilities, entry: 'plugin.js' });
    writeFileSync(join(pluginDir, 'plugin.js'), pluginJs);
    writeFileSync(join(pluginDir, 'plugin.json'), pluginJson);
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
        files: { 'plugin.js': hash(pluginJs), 'plugin.json': hash(pluginJson) },
        entry: 'plugin.js',
        capabilities
    });
    return pluginDir;
}

describe('WorkerHost acceptance (Phase 2/3/4 evidence)', () => {
    let host: WorkerHost;
    let fork: ReturnType<typeof vi.fn>;
    let pluginDir: string;
    const baseDir = join(process.cwd(), 'data', 'plugins');
    let pluginId: string;

    beforeEach(() => {
        pluginId = `demo-accept-${randomUUID()}`;
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        delete process.env['PLUGIN_INSTALL_RECORD_SECRET'];
        delete process.env['PLUGIN_CAPABILITY_SECRET'];
        delete process.env['QUEUE_HMAC_SECRET'];
        pluginDir = makePlugin(baseDir, pluginId, ['api:sendMessage', 'api:getOwnConfig', 'api:setOwnConfig', 'api:commandReply', 'api:i18n']);
        fork = vi.fn().mockReturnValue({ send: vi.fn(), on: vi.fn(), kill: vi.fn(), pid: 12345 });
        host = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => 1000,
            backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000),
            hostCallTimeoutMs: 50
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records', `${pluginId}.json`), { force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('does not expose sensitive infra secrets to child env (secret non-exposure)', async () => {
        process.env['QUEUE_HMAC_SECRET'] = 'queue-secret';
        process.env['PLUGIN_CAPABILITY_SECRET'] = 'cap-secret';
        process.env['DISCORD_TOKEN'] = 'token';
        process.env['ENCRYPTION_KEY'] = 'enc';
        process.env['REDIS_PASSWORD'] = 'redis';
        process.env['DATABASE_URL'] = 'postgres://x';
        const pluginJs = 'export default class {}';
        const pluginJson = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage', 'api:getOwnConfig', 'api:setOwnConfig', 'api:commandReply', 'api:i18n'], entry: 'plugin.js' });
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
            files: {
                'plugin.js': hash(pluginJs),
                'plugin.json': hash(pluginJson)
            },
            entry: 'plugin.js',
            capabilities: ['api:sendMessage', 'api:getOwnConfig', 'api:setOwnConfig', 'api:commandReply', 'api:i18n']
        });
        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn(), kill: vi.fn(), pid: 12345 });

        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage'] } });
        const env = fork.mock.calls[0]![2].env as Record<string, string | undefined>;

        for (const key of ['QUEUE_HMAC_SECRET', 'PLUGIN_CAPABILITY_SECRET', 'DISCORD_TOKEN', 'ENCRYPTION_KEY', 'REDIS_PASSWORD', 'DATABASE_URL']) {
            expect(env[key]).toBeUndefined();
        }
        // ensure no secret value leaked into serialized payload passed to fork
        const serialized = JSON.stringify(fork.mock.calls[0]);
        expect(serialized).not.toContain('queue-secret');
        expect(serialized).not.toContain('cap-secret');
        expect(serialized).not.toContain('postgres://x');

        delete process.env['QUEUE_HMAC_SECRET'];
        delete process.env['PLUGIN_CAPABILITY_SECRET'];
        delete process.env['DISCORD_TOKEN'];
        delete process.env['ENCRYPTION_KEY'];
        delete process.env['REDIS_PASSWORD'];
        delete process.env['DATABASE_URL'];
    });

    it('rejects forged/invalid host-call IPC requests in real worker-host path', async () => {
        const handlers: Record<string, (...args: unknown[]) => void> = {};
        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; }), kill: vi.fn(), pid: 12345 });
        const deps = {
            sendMessage: vi.fn(async () => ({ id: '1' })),
            getOwnConfig: vi.fn(async () => ({ ok: true })),
            setOwnConfig: vi.fn(async () => ({ ok: true })),
            commandReply: vi.fn(async () => ({ id: '1' })),
            i18n: vi.fn(async () => 'ok')
        };
        host.setHostCallDeps(deps);

        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage'] } });

        // bad/missing correlation/shape -> ignored (no response)
        handlers['message']?.({ kind: 'request', pluginId, method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' } }); // missing correlationId
        handlers['message']?.({ kind: 'request', pluginId, method: 123, payload: {}, correlationId: 'bad-method-type' });
        handlers['message']?.({ foo: 'bar' });

        // wrong plugin identity
        handlers['message']?.({ kind: 'request', pluginId: 'other', method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' }, correlationId: 'wrong-id' });
        // unknown method
        handlers['message']?.({ kind: 'request', pluginId, method: 'api:exec', payload: {}, correlationId: 'unknown' });
        // not granted capability (host-authoritative)
        handlers['message']?.({ kind: 'request', pluginId, method: 'api:setOwnConfig', payload: { config: { x: 1 } }, correlationId: 'not-granted' });
        // malformed payload
        handlers['message']?.({ kind: 'request', pluginId, method: 'api:sendMessage', payload: { channelId: 'nope' }, correlationId: 'bad-payload' });

        await new Promise(r => setTimeout(r, 20));

        const responses = childSend.mock.calls.map(c => c[0]).filter((m: any) => m?.kind === 'response');
        const byId = new Map(responses.map((m: any) => [m.correlationId, m]));

        expect(byId.has('bad-method-type')).toBe(false); // invalid request shape ignored
        expect(byId.get('wrong-id').result.ok).toBe(false);
        expect(byId.get('unknown').result.ok).toBe(false);
        expect(byId.get('not-granted').result.ok).toBe(false);
        expect(byId.get('bad-payload').result.ok).toBe(false);

        // only allowed call was never executed for denied/invalid requests
        expect(deps.sendMessage).not.toHaveBeenCalled();
        expect(deps.setOwnConfig).not.toHaveBeenCalled();
    });

    it('host-authoritative capability binding blocks ungranted operations even when requested', async () => {
        const handlers: Record<string, (...args: unknown[]) => void> = {};
        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; }), kill: vi.fn(), pid: 12345 });
        const deps = {
            sendMessage: vi.fn(async () => ({ id: '1' })),
            getOwnConfig: vi.fn(async () => ({ ok: true })),
            setOwnConfig: vi.fn(async () => ({ ok: true })),
            commandReply: vi.fn(async () => ({ id: '1' })),
            i18n: vi.fn(async () => 'ok')
        };
        host.setHostCallDeps(deps);
        // grant only sendMessage
        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage', 'api:setOwnConfig'] } });

        handlers['message']?.({ kind: 'request', pluginId, method: 'api:setOwnConfig', payload: { config: { pwn: true } }, correlationId: 'mutated' });
        await new Promise(r => setTimeout(r, 10));
        const responses = childSend.mock.calls.map(c => c[0]).filter((m: any) => m?.kind === 'response');
        expect(responses.find((m: any) => m.correlationId === 'mutated').result.ok).toBe(false);
        expect(deps.setOwnConfig).not.toHaveBeenCalled();
    });

    it('returns timeout result when host call handler hangs', async () => {
        const handlers: Record<string, (...args: unknown[]) => void> = {};
        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; }), kill: vi.fn(), pid: 12345 });
        host = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => 1000,
            backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000),
            hostCallTimeoutMs: 100
        });
        host.setHostCallDeps({
            sendMessage: vi.fn(() => new Promise(() => {})),
            getOwnConfig: vi.fn(async () => ({})),
            setOwnConfig: vi.fn(async () => ({})),
            commandReply: vi.fn(async () => ({ id: '1' })),
            i18n: vi.fn(async () => 'ok')
        });
        const started = await host.startPlugin({ pluginId, dir: pluginDir, capabilities: ['api:sendMessage'], manifest: { id: pluginId, capabilities: ['api:sendMessage'] } });
        expect(started).toBeTruthy();

        handlers['message']?.({ kind: 'request', pluginId, method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' }, correlationId: 'timeout' });
        await new Promise(r => setTimeout(r, 350));

        const responses = childSend.mock.calls.map(c => c[0]).filter((m: any) => m?.kind === 'response');
        const timeout = responses.find((m: any) => m.correlationId === 'timeout');
        expect(timeout).toBeDefined();
        expect(timeout.result.ok).toBe(false);
        expect(String(timeout.result.error)).toMatch(/timed out/i);
    });
});
