import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, generateKeyPairSync, createSign } from 'node:crypto';
import http from 'node:http';
import AdmZip from 'adm-zip';

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

import { installPlugin } from '../../src/core/pluginDownloader.js';
import { readInstallRecord, verifyInstalledPlugin } from '../../src/core/pluginInstallRecord.js';
import { canonicalizeManifest } from '../../src/core/worker/pluginManifest.js';
import PluginManager from '../../src/core/PluginManager.js';
import EventBus from '../../src/core/EventBus.js';
import type { TypedClient as PluginClient } from '../../src/core/Plugin.js';
import type { TypedClient as ManagerClient } from '../../src/core/PluginManager.js';

function hash(content: string | Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('signed archive download + install + runtime lifecycle (end-to-end)', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'signed-demo';
    const pluginDir = join(root, pluginId);
    let srcDir: string;
    let zipPath: string;
    let server: http.Server;
    let localUrl: string;
    let bytes: Buffer;

    beforeEach(async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        delete process.env['ALLOW_UNVERIFIED_PLUGINS'];

        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        srcDir = join(tmpdir(), `apollo-signed-src-${Date.now()}`);
        mkdirSync(srcDir, { recursive: true });
        const pluginJson = JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: ['api:sendMessage'] });
        const pluginJs = "export default class SignedDemo { static id = 'signed-demo'; async onLoad(){} async onUnload(){} async execute(){ return { ok:true }; } }";
        writeFileSync(join(srcDir, 'plugin.json'), pluginJson);
        writeFileSync(join(srcDir, 'plugin.js'), pluginJs);

        const zip = new AdmZip();
        zip.addFile('plugin.json', Buffer.from(pluginJson));
        zip.addFile('plugin.js', Buffer.from(pluginJs));
        zipPath = join(tmpdir(), `apollo-signed-${Date.now()}.zip`);
        zip.writeZip(zipPath);
        bytes = readFileSync(zipPath);

        server = http.createServer((req, res) => {
            if (req.url === '/plugin.zip') {
                res.statusCode = 200;
                res.setHeader('content-type', 'application/zip');
                res.end(bytes);
                return;
            }
            res.statusCode = 404;
            res.end('not found');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const addr = server.address();
        if (!addr || typeof addr === 'string') throw new Error('no addr');
        localUrl = `http://127.0.0.1:${addr.port}/plugin.zip`;
    });

    afterEach(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        rmSync(srcDir, { recursive: true, force: true });
        rmSync(zipPath, { force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('downloads signed archive, verifies signature+hashes, installs record, then register/execute/disable/re-enable/reload/uninstall', async () => {
        const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

        const manifest = {
            pluginId,
            entry: 'plugin.js',
            capabilities: ['api:sendMessage'],
            files: {
                'plugin.js': hash(readFileSync(join(srcDir, 'plugin.js'))),
                'plugin.json': hash(readFileSync(join(srcDir, 'plugin.json')))
            }
        };

        const payload = Buffer.from(canonicalizeManifest(manifest), 'utf8');
        const signer = createSign('sha256');
        signer.update(payload);
        signer.end();
        const sig = signer.sign(privateKey).toString('base64');
        const bundle = {
            mediaType: 'application/vnd.dev.cosign.simplesigning.v1+json',
            signatures: [{ keyid: 'test-key', sig }],
            manifest
        };

        const fetchImpl = async (): Promise<any> => {
            const res = await fetch(localUrl);
            const body = Buffer.from(await res.arrayBuffer());
            return {
                ok: res.ok,
                status: res.status,
                statusText: res.statusText,
                headers: { get: (name: string) => res.headers.get(name) },
                arrayBuffer: async () => body
            };
        };

        const result = await installPlugin(
            { id: pluginId, downloadUrl: 'https://plugin.example.test/plugin.zip', version: '1.0.0' },
            {
                destDir: pluginDir,
                verifySignature: true,
                sigstoreBundle: bundle,
                sigstorePublicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
                skipDnsCheck: true,
                fetchImpl
            } as unknown as import('../../src/core/pluginDownloader.js').InstallPluginOptions & { skipDnsCheck: boolean; fetchImpl: unknown }
        );

        expect(result.success).toBe(true);
        expect(result.signer).toBe('test-key');
        expect(existsSync(join(pluginDir, 'plugin.json'))).toBe(true);

        const record = readInstallRecord(root, pluginId);
        expect(record).not.toBeNull();
        expect(record?.pluginId).toBe(pluginId);
        expect(record?.files['plugin.js']).toBe(hash(readFileSync(join(pluginDir, 'plugin.js'))));

        const verification = verifyInstalledPlugin(pluginDir, root, pluginId);
        expect(verification.ok).toBe(true);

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
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, commands: [{ name: 'signedping', description: 'Ping' }] } });
                    } else if (msg.method === 'command:run') {
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true, output: 'pong' } });
                    } else {
                        handler({ kind: 'response', correlationId: msg.correlationId, result: { ok: true } });
                    }
                }
            });
            return true;
        });
        const mockWorkerHost = { startPlugin, send, getWorker: vi.fn().mockReturnValue({ child }), isWorkerReady: vi.fn().mockReturnValue(true), on: vi.fn(), off: vi.fn(), terminateWorker: vi.fn().mockReturnValue(true), isDisabled: vi.fn().mockReturnValue(false), clearDisabled: vi.fn(), clearCrashHistory: vi.fn(), getBackoffMs: vi.fn().mockReturnValue(1), setHostCallDeps: vi.fn() };
        (manager as any).workerHost = mockWorkerHost;
        if ((manager as any)._loader) (manager as any)._loader.workerHost = mockWorkerHost;
        if ((manager as any)._enabler) (manager as any)._enabler.workerHost = mockWorkerHost;
        if ((manager as any)._disabler) (manager as any)._disabler.workerHost = mockWorkerHost;

        await manager.loadInstalledPlugin(pluginId, pluginDir, { id: pluginId, name: pluginId, capabilities: ['api:sendMessage'] } as any);
        const cmd = (client.commands as Map<string, any>).get('signedping');
        expect(cmd).toBeTruthy();
        expect(await cmd.execute({ fake: true })).toMatchObject({ ok: true });
        expect(sent.some((m) => m.method === 'command:run')).toBe(true);

        await manager.disablePlugin(pluginId);
        expect((client.commands as Map<string, any>).has('signedping')).toBe(false);

        await manager.enablePlugin(pluginId);
        await new Promise(r => setTimeout(r, 10));
        expect((client.commands as Map<string, any>).has('signedping')).toBe(true);

        await manager.reloadPlugin(pluginId);
        await new Promise(r => setTimeout(r, 10));
        expect((client.commands as Map<string, any>).has('signedping')).toBe(true);

        await manager.uninstallPlugin(pluginId);
        expect((client.commands as Map<string, any>).has('signedping')).toBe(false);
        expect(manager.plugins.has(pluginId)).toBe(false);
    });
});
