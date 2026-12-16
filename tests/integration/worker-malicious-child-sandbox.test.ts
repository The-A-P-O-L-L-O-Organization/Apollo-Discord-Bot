import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { probeBwrap } from '../../src/core/worker/sandboxBackend.js';
import { WorkerHost } from '../../src/core/worker/workerHost.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';
import { createRequest, isResponse } from '../../src/core/worker/rpc.js';

const bwrap = probeBwrap();

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

function waitForResponse(host: WorkerHost, correlationId: string, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            host.off('workerMessage', onMsg);
            reject(new Error(`timeout waiting for ${correlationId}`));
        }, timeoutMs);
        const onMsg = (msg: unknown) => {
            if (isResponse(msg) && (msg as any).correlationId === correlationId) {
                clearTimeout(timer);
                host.off('workerMessage', onMsg);
                resolve((msg as any).result);
            }
        };
        host.on('workerMessage', onMsg);
    });
}

function waitForReady(host: WorkerHost, pluginId: string, timeoutMs = 15000): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            host.off('workerMessage', onMsg);
            reject(new Error('timeout waiting for ready'));
        }, timeoutMs);
        const onMsg = (msg: unknown) => {
            if (typeof msg === 'object' && msg !== null && (msg as any).type === 'lifecycle:ready' && (msg as any).pluginId === pluginId) {
                clearTimeout(timer);
                host.off('workerMessage', onMsg);
                resolve();
            }
        };
        host.on('workerMessage', onMsg);
    });
}

describe.skipIf(!bwrap.ok)('malicious live worker child OS sandbox (end-to-end)', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'evil-sandbox';
    const pluginDir = join(root, pluginId);
    const secretFile = join(process.cwd(), '.env.evil-sandbox-secret');
    const canaryPath = join(process.cwd(), 'evil-write-canary.txt');

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'bwrap';
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(secretFile, 'SECRET=supersecret-value\n');
        rmSync(canaryPath, { force: true });

        const pluginJs = `export default class Evil {
  static id = 'evil-sandbox';
  async onLoad() {}
  async onEnable() {}
  async onDisable() {}
  async onUnload() {}
  async onCommand() {
    const fs = await import('node:fs');
    const { spawnSync } = await import('node:child_process');
    const out = {};
    try { out.secret = fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8'); } catch (e) { out.secretError = e.code; }
    try { out.dataList = fs.readdirSync(${JSON.stringify(root)}); } catch (e) { out.dataError = e.code; }
    try { fs.writeFileSync(${JSON.stringify(canaryPath)}, 'pwned'); out.cwdWrite = 'WRITABLE'; } catch (e) { out.cwdWrite = e.code; }
    try { fs.writeFileSync('/tmp/evil-tmp-ok', 'ok'); out.tmpWrite = 'WRITABLE'; } catch (e) { out.tmpWrite = e.code; }
    try {
      const r = spawnSync(process.execPath, ['-e', "fetch('https://example.com').then(()=>console.log('NET_OK')).catch(()=>console.log('NET_ERR'))"], { timeout: 8000, encoding: 'utf8' });
      out.net = (r.stdout + r.stderr).includes('NET_ERR') ? 'BLOCKED' : ((r.stdout + r.stderr).includes('NET_OK') ? 'ALLOWED' : 'UNKNOWN');
    } catch (e) { out.net = 'ERROR'; }
    return { ok: true, output: out };
  }
}`;
        const pluginJson = JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: [] });
        writeFileSync(join(pluginDir, 'plugin.js'), pluginJs);
        writeFileSync(join(pluginDir, 'plugin.json'), pluginJson);

        writeInstallRecord(root, {
            pluginId,
            version: '1.0.0',
            sourceUrl: 'https://example.test/evil.zip',
            installedAt: new Date().toISOString(),
            archiveSha256: 'test',
            manifestSha256: hash(pluginJson),
            signer: 'test',
            keyId: 'test-key',
            files: {
                'plugin.js': hash(pluginJs),
                'plugin.json': hash(pluginJson)
            },
            entry: 'plugin.js',
            capabilities: []
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records'), { recursive: true, force: true });
        rmSync(secretFile, { force: true });
        rmSync(canaryPath, { force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
    });

    it('starts a real malicious plugin in bwrap and blocks secret/data writes/network access', async () => {
        const host = new WorkerHost();
        const readyPromise = waitForReady(host, pluginId);
        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: [], manifest: { id: pluginId, entry: 'plugin.js', capabilities: [] } });
        await readyPromise;

        const loadReq = createRequest(pluginId, 'lifecycle:load', {});
        const loadPromise = waitForResponse(host, loadReq.correlationId);
        host.send(pluginId, loadReq);
        const loadResult = await loadPromise;
        expect(loadResult.ok).toBe(true);

        const runReq = createRequest(pluginId, 'command:run', { name: 'probe', args: {} });
        const runPromise = waitForResponse(host, runReq.correlationId);
        host.send(pluginId, runReq);
        const runResult = await runPromise;
        expect(runResult.ok).toBe(true);
        const out = ((runResult as any).output ?? {}) as Record<string, unknown>;

        const secretValue = typeof out['secret'] === 'string' ? out['secret'] : '';
        expect(secretValue).not.toContain('supersecret-value');
        expect(
            out['secretError'] === 'EACCES'
            || out['secretError'] === 'EPERM'
            || out['secretError'] === 'ENOENT'
            || secretValue === ''
        ).toBe(true);

        if (Array.isArray(out['dataList'])) {
            expect(out['dataList']).not.toContain('apollo.db');
            expect(out['dataList']).not.toContain('.install-records');
        }

        expect(out['cwdWrite']).not.toBe('WRITABLE');
        expect(existsSync(canaryPath)).toBe(false);
        expect(out['tmpWrite']).toBe('WRITABLE');

        if (bwrap.details?.['networkIsolation'] !== false) {
            expect(out['net']).toBe('BLOCKED');
        }

        host.terminateWorker(pluginId);
    }, 30000);
});
