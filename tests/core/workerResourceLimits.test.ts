import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkerHostOptions } from '../../src/core/worker/workerHost.js';
import { WorkerHost } from '../../src/core/worker/workerHost.js';
import type * as CgroupManager from '../../src/core/worker/cgroupManager.js';
import { setupCgroup, attachToCgroup, cleanupCgroup } from '../../src/core/worker/cgroupManager.js';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

vi.mock('../../src/core/worker/cgroupManager.js', async (importOriginal) => {
    const actual = await importOriginal<typeof CgroupManager>();
    return {
        ...actual,
        setupCgroup: vi.fn(async () => null),
        attachToCgroup: vi.fn(async () => true),
        cleanupCgroup: vi.fn(async () => undefined)
    };
});

const mockedSetupCgroup = vi.mocked(setupCgroup);
const mockedAttachToCgroup = vi.mocked(attachToCgroup);
const mockedCleanupCgroup = vi.mocked(cleanupCgroup);

function createForkMock(pid: number | null = 1234): ReturnType<typeof vi.fn> {
    return vi.fn().mockReturnValue({ pid: pid === null ? undefined : pid, send: vi.fn(), on: vi.fn(), kill: vi.fn() });
}

function createHost(fork: ReturnType<typeof vi.fn>): WorkerHost {
    return new WorkerHost({
        fork: fork as unknown as WorkerHostOptions['fork'],
        log: () => undefined,
        now: () => 1000,
        backoff: (attempt) => Math.min(1000 * 2 ** attempt, 60000)
    });
}

describe('worker resource limits', () => {
    const baseDir = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'resource-test';
    const pluginDir = join(baseDir, pluginId);

    beforeEach(() => {
        vi.clearAllMocks();
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        mockedSetupCgroup.mockResolvedValue(null);
        mockedAttachToCgroup.mockResolvedValue(true);
        mockedCleanupCgroup.mockResolvedValue(undefined);
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: pluginId, capabilities: ['api:sendMessage'], entry: 'plugin.js' });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        const hash = (content: string) => createHash('sha256').update(content).digest('hex');
        writeInstallRecord(baseDir, { pluginId, version: '1.0.0', sourceUrl: 'file:///tmp/t.zip', installedAt: new Date().toISOString(), archiveSha256: null, manifestSha256: 't', signer: null, keyId: null, files: { 'plugin.js': hash(js), 'plugin.json': hash(json) }, entry: 'plugin.js', capabilities: ['api:sendMessage'] });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(baseDir, '.install-records'), { recursive: true, force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('applies V8 heap limit via execArgv', async () => {
        const cgroupPath = '/sys/fs/cgroup/apollo/workers/resource-test';
        mockedSetupCgroup.mockResolvedValue(cgroupPath);
        const fork = createForkMock(1234);
        const host = createHost(fork);

        const workerInfo = await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: ['api:sendMessage'],
            manifest: { id: pluginId, capabilities: ['api:sendMessage'], resourceLimits: { memoryMB: 50, cpuPercent: 10 } }
        });

        const forkOptions = fork.mock.calls[0]![2];
        expect(forkOptions.execArgv).toContain('--import=tsx');
        expect(forkOptions.execArgv).toContain('--max-old-space-size=50');
        expect(forkOptions.resourceLimits).toBeUndefined();
        expect(mockedSetupCgroup).toHaveBeenCalledWith(pluginId, { memoryMB: 50, cpuPercent: 10 });
        expect(mockedAttachToCgroup).toHaveBeenCalledWith(cgroupPath, 1234);
        expect(workerInfo?.cgroupPath).toBe(cgroupPath);
    });

    it('honors the legacy maxOldGenerationSizeMb limit', async () => {
        const fork = createForkMock();
        const host = createHost(fork);

        await host.startPlugin({
            pluginId,
            dir: pluginDir,
            capabilities: [],
            manifest: { id: pluginId, capabilities: [], resourceLimits: { maxOldGenerationSizeMb: 128 } as any }
        });

        const forkOptions = fork.mock.calls[0]![2];
        expect(forkOptions.execArgv).toContain('--max-old-space-size=128');
    });

    it('omits the heap limit override when no resource limits are configured (uses default)', async () => {
        const fork = createForkMock();
        const host = createHost(fork);

        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: [], manifest: { id: pluginId, capabilities: [] } });

        const forkOptions = fork.mock.calls[0]![2];
        expect(forkOptions.execArgv).toContain('--import=tsx');
        expect(forkOptions.execArgv).toContain('--max-old-space-size=128');
    });

    it('skips cgroup attachment when setup returns null', async () => {
        const fork = createForkMock();
        const host = createHost(fork);

        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: [], manifest: { id: pluginId, capabilities: [] } });
        expect(mockedAttachToCgroup).not.toHaveBeenCalled();
    });

    it('skips cgroup attachment when the worker has no pid', async () => {
        mockedSetupCgroup.mockResolvedValue('/sys/fs/cgroup/apollo/workers/resource-test');
        const fork = createForkMock(null);
        const host = createHost(fork);

        await host.startPlugin({ pluginId, dir: pluginDir, capabilities: [], manifest: { id: pluginId, capabilities: [] } });
        expect(mockedAttachToCgroup).not.toHaveBeenCalled();
    });
});
