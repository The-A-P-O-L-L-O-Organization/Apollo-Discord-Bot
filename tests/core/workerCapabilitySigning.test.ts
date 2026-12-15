import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerHost } from '../../src/core/worker/workerHost.js';
import type { WorkerHostOptions } from '../../src/core/worker/workerHost.js';
import { runChild } from '../../src/core/worker/workerChild.js';
import type { ChildHost, PluginInstance } from '../../src/core/worker/workerChild.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

function stubLoader(captured: { host?: ChildHost }): () => Promise<{ default: PluginInstance }> {
    return (async () => ({
        default: class StubPlugin {
            static id = 'test';
            constructor(host: ChildHost) {
                captured.host = host;
            }
        }
    })) as unknown as () => Promise<{ default: PluginInstance }>;
}

describe('worker capability boundary (phase 2)', () => {
    afterEach(() => {
        delete process.env['PLUGIN_CAPABILITY_SECRET'];
        delete process.env['QUEUE_HMAC_SECRET'];
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('worker starts without capability secrets and exposes informational grants only', async () => {
        const captured: { host?: ChildHost } = {};
        const child = await runChild({
            pluginDir: process.cwd() + '/data/plugins/test',
            env: {
                PLUGIN_ID: 'test',
                PLUGIN_CAPABILITIES: JSON.stringify(['api:sendMessage'])
            },
            loader: stubLoader(captured)
        });
        expect(child).toBeTruthy();
        expect(captured.host?.allowedCapabilities).toEqual(new Set(['api:sendMessage']));
    });

    it('workerHost does not pass capability/queue secrets to child env', async () => {
        process.env['PLUGIN_CAPABILITY_SECRET'] = 'cap-secret';
        process.env['QUEUE_HMAC_SECRET'] = 'queue-secret';
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        const baseDir = join(process.cwd(), 'data', 'plugins');
        const pluginDir = join(baseDir, 'test');
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: 'test', capabilities: ['api:sendMessage'], entry: 'plugin.js' });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        const hash = (content: string) => createHash('sha256').update(content).digest('hex');
        writeInstallRecord(baseDir, { pluginId: 'test', version: '1.0.0', sourceUrl: 'file:///tmp/test.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
        const fork = vi.fn().mockReturnValue({ send: vi.fn(), on: vi.fn(), kill: vi.fn(), pid: 123 });
        const host = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => undefined
        });
        await host.startPlugin({
            pluginId: 'test',
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: 'test', capabilities: ['api:sendMessage'] }
        });
        const env = (fork.mock.calls[0]![2] as { env: Record<string, string> }).env;
        expect(env['PLUGIN_CAPABILITY_SECRET']).toBeUndefined();
        expect(env['QUEUE_HMAC_SECRET']).toBeUndefined();
        expect(env['PLUGIN_CAPABILITIES']).toBe(JSON.stringify(['api:sendMessage']));
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });
});
