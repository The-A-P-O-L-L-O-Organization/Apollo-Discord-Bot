import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerHost } from '../../../src/core/worker/workerHost.js';
import { writeInstallRecord } from '../../../src/core/pluginInstallRecord.js';
import type { WorkerHostOptions } from '../../../src/core/worker/workerHost.js';

describe('WorkerHost installed plugin reverification', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'demo-reverify';
    const pluginDir = join(baseDir, pluginId);

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
    });

    it('rejects tampered installed plugin before start (load/restart chokepoint)', async () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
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
            files: { 'plugin.js': hash(js), 'plugin.json': hash(json) },
            entry: 'plugin.js',
            capabilities: ['api:sendMessage']
        });

        writeFileSync(join(pluginDir, 'plugin.js'), 'export default class { pwn() {} }');

        const fork = vi.fn().mockReturnValue({ send: vi.fn(), on: vi.fn(), kill: vi.fn(), pid: 12345 });
        const host = new WorkerHost({
            fork: fork as unknown as WorkerHostOptions['fork'],
            log: () => {},
            now: () => 1000
        });

        await expect(host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: pluginId, capabilities: ['api:sendMessage'] }
        })).rejects.toThrow(/integrity verification failed/);
        expect(fork).not.toHaveBeenCalled();
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });
});
