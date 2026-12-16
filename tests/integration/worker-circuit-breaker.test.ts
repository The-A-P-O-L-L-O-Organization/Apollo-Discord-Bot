import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { WorkerHost } from '../../src/core/worker/workerHost.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';
import type { WorkerHostOptions } from '../../src/core/worker/workerHost.js';

describe('Worker Circuit Breaker', () => {
    let host: WorkerHost;
    let now: number;
    const baseDir = join(process.cwd(), 'data', 'plugins');

    function makePlugin(pluginId: string): string {
        const pluginDir = join(baseDir, pluginId);
        mkdirSync(pluginDir, { recursive: true });
        const pluginJs = 'export default class {}';
        const pluginJson = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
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
            capabilities: ['api:sendMessage']
        });
        return pluginDir;
    }

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        now = 1000000;
        host = new WorkerHost({
            now: () => now,
            log: () => {},
            backoff: () => 1000,
            fork: (() => {
                const mockChild = {
                    on: (_event: string, _handler: (...args: unknown[]) => void) => {},
                    send: vi.fn(),
                    kill: vi.fn(),
                    pid: 12345
                };
                return mockChild as unknown as ReturnType<typeof import('node:child_process').fork>;
            }) as unknown as WorkerHostOptions['fork']
        });
    });

    afterEach(() => {
        rmSync(baseDir, { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    async function createWorker(pluginId: string): Promise<any> {
        const dir = makePlugin(pluginId);
        return host.startPlugin({
            pluginId,
            dir,
            capabilities: ['api:sendMessage'],
            manifest: { id: pluginId, capabilities: ['api:sendMessage'] }
        });
    }

    function recordCrash(pluginId: string): void {
        host.recordCrash(pluginId, 1, null);
    }

    it('opens circuit (disables plugin) after 5 consecutive crashes', async () => {
        const pluginId = 'crash-test-plugin';
        await createWorker(pluginId);
        for (let i = 1; i <= 5; i++) {
            recordCrash(pluginId);
            expect(host.getConsecutiveCrashes(pluginId)).toBe(i);
        }
        expect(host.isDisabled(pluginId)).toBe(true);
    });

    it('refuses start when circuit is open', async () => {
        const pluginId = 'open-circuit-test';
        await createWorker(pluginId);
        for (let i = 0; i < 5; i++) recordCrash(pluginId);
        expect(host.isDisabled(pluginId)).toBe(true);

        const result = await createWorker(pluginId);
        expect(result).toBeUndefined();
    });

    it('can be manually cleared after operator intervention (disabled remains until cleared)', async () => {
        const pluginId = 'cooldown-test';
        await createWorker(pluginId);
        for (let i = 0; i < 5; i++) recordCrash(pluginId);
        expect(host.isDisabled(pluginId)).toBe(true);

        // No automatic cooldown in current implementation; explicit clear required
        host.clearDisabled(pluginId);
        expect(host.isDisabled(pluginId)).toBe(false);
        const restarted = await createWorker(pluginId);
        expect(restarted).toBeDefined();
    });

    it('resets crash count after healthy window', async () => {
        const pluginId = 'healthy-window-test';
        await createWorker(pluginId);

        recordCrash(pluginId);
        recordCrash(pluginId);
        recordCrash(pluginId);
        expect(host.getConsecutiveCrashes(pluginId)).toBe(3);

        // markHealthy sets healthy baseline; a later markHealthy after >=10min resets count
        host.markHealthy(pluginId);
        now += 10 * 60 * 1000;
        host.markHealthy(pluginId);

        expect(host.getConsecutiveCrashes(pluginId)).toBe(0);
        expect(host.isDisabled(pluginId)).toBe(false);
    });

    it('does not reset crash count before healthy window elapses', async () => {
        const pluginId = 'no-reset-test';
        await createWorker(pluginId);

        // establish healthy baseline
        host.markHealthy(pluginId);

        recordCrash(pluginId);
        recordCrash(pluginId);
        recordCrash(pluginId);
        expect(host.getConsecutiveCrashes(pluginId)).toBe(3);

        now += 5 * 60 * 1000;
        host.markHealthy(pluginId);

        expect(host.getConsecutiveCrashes(pluginId)).toBe(3);
    });
});
