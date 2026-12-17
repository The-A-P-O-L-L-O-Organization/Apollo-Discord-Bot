import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { RPCMessage } from '../../../src/core/worker/rpc.js';
import type { WorkerHostOptions } from '../../../src/core/worker/workerHost.js';
import { WorkerHost } from '../../../src/core/worker/workerHost.js';
import { writeInstallRecord } from '../../../src/core/pluginInstallRecord.js';

describe('WorkerHost', () => {
    let host: WorkerHost;
    let fork: ReturnType<typeof vi.fn>;
    let pluginDir: string;
    const pluginId = 'demo';
    const baseDir = join(process.cwd(), 'data', 'plugins');

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        delete process.env['PLUGIN_INSTALL_RECORD_SECRET'];
        delete process.env['PLUGIN_CAPABILITY_SECRET'];
        delete process.env['QUEUE_HMAC_SECRET'];
        pluginDir = join(baseDir, pluginId);
        mkdirSync(pluginDir, { recursive: true });
        const pluginJs = 'export default class {}';
        const pluginJson = JSON.stringify({ id: 'demo', capabilities: ['api:sendMessage'], entry: 'plugin.js' });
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
            files: {
                'plugin.js': hash(pluginJs),
                'plugin.json': hash(pluginJson)
            },
            entry: 'plugin.js',
            capabilities: ['api:sendMessage']
        });
        fork = vi.fn().mockReturnValue({
            send: vi.fn(),
            on: vi.fn(),
            kill: vi.fn(),
            pid: 12345
        });
        host = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => 1000,
            backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000)
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('should spawn a worker for an installed plugin with granted capabilities', async() => {
        const worker = await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        });

        expect(fork).toHaveBeenCalledWith(expect.stringContaining('workerChild'), [], {
            env: expect.objectContaining({ PLUGIN_ID: 'demo', PLUGIN_DIR: pluginDir }),
            stdio: expect.anything(),
            execArgv: ['--import=tsx', '--max-old-space-size=128']
        });
        expect(worker).toBeTruthy();
    });

    it('should not leak secrets to the worker environment', async() => {
        process.env['OPENAI_API_KEY'] = 'secret-key';
        process.env['GITHUB_WEBHOOK_SECRET'] = 'webhook-secret';
        process.env['REDIS_PASSWORD'] = 'redis-pass';
        process.env['DATABASE_URL'] = 'postgres://user:pass@host/db';
        process.env['ALLOW_UNVERIFIED_PLUGINS'] = '1';
        process.env['QUEUE_HMAC_SECRET'] = 'queue-secret';
        process.env['PLUGIN_CAPABILITY_SECRET'] = 'cap-secret';
        process.env['PLUGIN_INSTALL_RECORD_SECRET'] = 'install-record-secret';
        process.env['INTERLINK_AUTH_KEY'] = 'interlink-auth';
        process.env['INTERLINK_JWT_SECRET'] = 'interlink-jwt';
        process.env['TWITCH_CLIENT_SECRET'] = 'twitch-secret';
        process.env['YOUTUBE_API_KEY'] = 'youtube-key';
        process.env['TRANSLATION_API_KEY'] = 'translation-key';
        process.env['HEALTH_AUTH_TOKEN'] = 'health-token';
        process.env['ADMIN_AUTH_TOKENS'] = 'admin-tokens';
        process.env['APOLLO_SOCKET_TOKEN'] = 'socket-token';
        process.env['DISCORD_TOKEN'] = 'discord-token';

        const pluginJs = 'export default class {}';
        const pluginJson = JSON.stringify({ id: 'demo', capabilities: ['api:sendMessage'], entry: 'plugin.js' });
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
            capabilities: ['api:sendMessage']
        });

        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn(), kill: vi.fn(), pid: 12345 });
        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        });

        const forkCall = fork.mock.calls[0]!;
        const env = forkCall[2].env;
        expect(env.OPENAI_API_KEY).toBeUndefined();
        expect(env.GITHUB_WEBHOOK_SECRET).toBeUndefined();
        expect(env.REDIS_PASSWORD).toBeUndefined();
        expect(env.DATABASE_URL).toBeUndefined();
        expect(env.ALLOW_UNVERIFIED_PLUGINS).toBeUndefined();
        expect(env.QUEUE_HMAC_SECRET).toBeUndefined();
        expect(env.PLUGIN_CAPABILITY_SECRET).toBeUndefined();
        expect(env.PLUGIN_INSTALL_RECORD_SECRET).toBeUndefined();
        expect(env.INTERLINK_AUTH_KEY).toBeUndefined();
        expect(env.INTERLINK_JWT_SECRET).toBeUndefined();
        expect(env.TWITCH_CLIENT_SECRET).toBeUndefined();
        expect(env.YOUTUBE_API_KEY).toBeUndefined();
        expect(env.TRANSLATION_API_KEY).toBeUndefined();
        expect(env.HEALTH_AUTH_TOKEN).toBeUndefined();
        expect(env.ADMIN_AUTH_TOKENS).toBeUndefined();
        expect(env.APOLLO_SOCKET_TOKEN).toBeUndefined();
        expect(env.DISCORD_TOKEN).toBeUndefined();
        expect(env.PLUGIN_ID).toBe('demo');
        expect(env.PLUGIN_DIR).toBe(pluginDir);

        delete process.env['OPENAI_API_KEY'];
        delete process.env['GITHUB_WEBHOOK_SECRET'];
        delete process.env['REDIS_PASSWORD'];
        delete process.env['DATABASE_URL'];
        delete process.env['ALLOW_UNVERIFIED_PLUGINS'];
        delete process.env['QUEUE_HMAC_SECRET'];
        delete process.env['PLUGIN_CAPABILITY_SECRET'];
        delete process.env['PLUGIN_INSTALL_RECORD_SECRET'];
        delete process.env['INTERLINK_AUTH_KEY'];
        delete process.env['INTERLINK_JWT_SECRET'];
        delete process.env['TWITCH_CLIENT_SECRET'];
        delete process.env['YOUTUBE_API_KEY'];
        delete process.env['TRANSLATION_API_KEY'];
        delete process.env['HEALTH_AUTH_TOKEN'];
        delete process.env['ADMIN_AUTH_TOKENS'];
        delete process.env['APOLLO_SOCKET_TOKEN'];
        delete process.env['DISCORD_TOKEN'];
    });

    it('should set resource limits on the forked process', async() => {
        fork.mockReturnValue({ send: vi.fn(), on: vi.fn(), kill: vi.fn(), pid: 12345 });
        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'], resourceLimits: { memoryMB: 128 } }
        });
        const forkOptions = fork.mock.calls[0]![2];
        expect(forkOptions.execArgv).toBeDefined();
        expect(forkOptions.execArgv).toContain('--import=tsx');
        expect(forkOptions.execArgv).toContain('--max-old-space-size=128');
        expect(forkOptions.resourceLimits).toBeUndefined();
    });

    it('should deny capabilities not granted by the manifest', () => {
        const granted = host.getGrantedCapabilities(
            { id: 'demo', capabilities: ['api:sendMessage'] },
            ['api:sendMessage', 'api:setOwnConfig']
        );
        expect(granted).toEqual(['api:sendMessage']);
    });

    it('fails closed when no sandbox backend is configured', async() => {
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
        await expect(host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        })).rejects.toThrow(/sandbox unavailable|sandbox backend/i);
        expect(fork).not.toHaveBeenCalled();
    });

    it('should disable a plugin after N consecutive crashes', async() => {
        const disable = vi.fn();
        host.onPluginDisabled = disable;
        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        });

        for (let i = 0; i < 5; i++) {
            host.recordCrash('demo', null, null);
        }
        expect(host.isDisabled('demo')).toBe(true);
        expect(disable).toHaveBeenCalledWith('demo');
    });

    it('should reset crash counter after a healthy window', () => {
        let currentTime = 1000;
        const hostWithMutableTime = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => currentTime,
            backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000)
        });

        hostWithMutableTime.recordCrash('demo', null, null);
        currentTime = 1000 + 11 * 60 * 1000;
        hostWithMutableTime.markHealthy('demo');
        expect(hostWithMutableTime.getConsecutiveCrashes('demo')).toBe(0);
    });

    it('should send messages to a running worker', async() => {
        const childSend = vi.fn();
        fork.mockReturnValue({ send: childSend, on: vi.fn(), kill: vi.fn(), pid: 12345 });
        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        });
        const sent = host.send('demo', { kind: 'request', method: 'ping' } as unknown as RPCMessage);
        expect(sent).toBe(true);
        expect(childSend).toHaveBeenCalledWith({ kind: 'request', method: 'ping' });
    });

    it('should return false when sending to a non-existent worker', () => {
        expect(host.send('nonexistent', {} as unknown as RPCMessage)).toBe(false);
    });

    it('fails closed when cgroup limits are required but unavailable', async() => {
        process.env['REQUIRE_WORKER_CGROUP_LIMITS'] = '1';
        const local = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => 1000,
            backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000)
        });
        await expect(local.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        })).rejects.toThrow(/cgroup/i);
        delete process.env['REQUIRE_WORKER_CGROUP_LIMITS'];
    });

    it('denies unauthorized host RPC calls from worker', async() => {
        const handlers: Record<string, (...args: unknown[]) => void> = {};
        const childSend = vi.fn();
        fork.mockReturnValue({
            send: childSend,
            on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; }),
            kill: vi.fn(),
            pid: 12345
        });
        host.setHostCallDeps({
            sendMessage: vi.fn(async () => ({ id: '1' })),
            getOwnConfig: vi.fn(async () => ({})),
            setOwnConfig: vi.fn(async () => ({})),
            commandReply: vi.fn(async () => ({ id: '1' })),
            i18n: vi.fn(async () => 'ok')
        });

        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: [],
            manifest: { id: 'demo', capabilities: [] }
        });

        handlers['message']?.({ kind: 'request', pluginId: 'demo', method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' }, correlationId: 'c-denied' });
        await new Promise(r => setTimeout(r, 10));

        const response = childSend.mock.calls.map(c => c[0]).find((m: any) => m?.kind === 'response' && m?.correlationId === 'c-denied');
        expect(response.result.ok).toBe(false);
        expect(String(response.result.error)).toMatch(/not granted|denied/i);
    });

    it('rejects malformed/unknown host RPC calls', async() => {
        const handlers: Record<string, (...args: unknown[]) => void> = {};
        const childSend = vi.fn();
        fork.mockReturnValue({
            send: childSend,
            on: vi.fn((event: string, cb: (...args: unknown[]) => void) => { handlers[event] = cb; }),
            kill: vi.fn(),
            pid: 12345
        });
        host.setHostCallDeps({
            sendMessage: vi.fn(async () => ({ id: '1' })),
            getOwnConfig: vi.fn(async () => ({})),
            setOwnConfig: vi.fn(async () => ({})),
            commandReply: vi.fn(async () => ({ id: '1' })),
            i18n: vi.fn(async () => 'ok')
        });

        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'demo', capabilities: ['api:sendMessage'] }
        });

        handlers['message']?.({ kind: 'request', pluginId: 'demo', method: 'api:unknown', payload: {}, correlationId: 'c-unknown' });
        handlers['message']?.({ kind: 'request', pluginId: 'demo', method: 'api:sendMessage', payload: { bad: true }, correlationId: 'c-malformed' });
        await new Promise(r => setTimeout(r, 10));

        const responses = childSend.mock.calls.map(c => c[0]).filter((m: any) => m?.kind === 'response');
        const unknown = responses.find((m: any) => m.correlationId === 'c-unknown');
        const malformed = responses.find((m: any) => m.correlationId === 'c-malformed');
        expect(unknown.result.ok).toBe(false);
        expect(malformed.result.ok).toBe(false);
    });
});
