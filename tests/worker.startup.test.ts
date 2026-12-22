import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockValidateRuntimeConfig, mockConnect, mockPing, mockCreateRedisClientFromEnv, mockWorkerOn, mockWorkerClose } = vi.hoisted(() => ({
    mockValidateRuntimeConfig: vi.fn().mockResolvedValue(undefined),
    mockConnect: vi.fn().mockResolvedValue(undefined),
    mockPing: vi.fn().mockResolvedValue('PONG'),
    mockCreateRedisClientFromEnv: vi.fn(),
    mockWorkerOn: vi.fn(),
    mockWorkerClose: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../src/utils/startupChecks.js', () => ({
    validateRuntimeConfig: mockValidateRuntimeConfig,
    warnMissingOtelEndpoint: vi.fn()
}));

vi.mock('../src/utils/logger.js', () => ({
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../src/utils/redisCluster.js', () => ({
    createRedisClientFromEnv: mockCreateRedisClientFromEnv
}));

vi.mock('../src/db/knex.js', () => ({
    getDb: vi.fn(() => ({})),
    runMigrations: vi.fn().mockResolvedValue(undefined),
    closeDb: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../src/db/adapter.js', () => ({
    createAdapter: vi.fn()
}));

vi.mock('../src/queue/jobHandler.js', () => ({
    handleJob: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../src/queue/queue.js', () => ({
    closeAll: vi.fn().mockResolvedValue(undefined),
    resolveQueueName: vi.fn((name: string) => `apollo:${name}`),
    resolveQueuePrefix: vi.fn(() => 'apollo'),
    JobNames: {
        PROCESS_COMMAND: 'process-command',
        NSFW_ANALYZE: 'nsfw:analyze'
    }
}));

vi.mock('../src/queue/jobs/processCommand.js', () => ({
    default: vi.fn()
}));

vi.mock('../src/queue/jobs/nsfwAnalyze.js', () => ({
    default: vi.fn()
}));

vi.mock('../src/utils/lock.js', () => ({
    closeLockRedis: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../src/observability/otel.js', () => ({
    initializeOtel: vi.fn(),
    shutdownOtel: vi.fn().mockResolvedValue(undefined),
    getBullMqTelemetry: vi.fn(() => undefined)
}));

vi.mock('../src/utils/metrics.js', () => ({
    recordQueueJobDuration: vi.fn(),
    recordQueueOutcome: vi.fn(),
    recordQueueStart: vi.fn(),
    recordRedisOperation: vi.fn(),
    setWorkerMemory: vi.fn(),
    startPerformanceMetrics: vi.fn(),
    stopPerformanceMetrics: vi.fn()
}));

vi.mock('bullmq', () => ({
    Worker: class {
        on = mockWorkerOn;
        close = mockWorkerClose;
    }
}));

import { startWorker } from '../src/worker.js';

describe('worker startup validation', () => {
    beforeEach(() => {
        mockValidateRuntimeConfig.mockReset().mockResolvedValue(undefined);
        mockConnect.mockReset().mockResolvedValue(undefined);
        mockPing.mockReset().mockResolvedValue('PONG');
        mockWorkerOn.mockReset();
        mockCreateRedisClientFromEnv.mockReset().mockReturnValue({
            connect: mockConnect,
            ping: mockPing,
            quit: vi.fn().mockResolvedValue(undefined)
        });
        vi.stubEnv('NODE_ENV', 'production');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('validates runtime config before starting worker', async () => {
        await startWorker();
        expect(mockValidateRuntimeConfig).toHaveBeenCalledTimes(1);
    });

    it('fails when Redis connectivity check fails', async () => {
        mockPing.mockRejectedValueOnce(new Error('NOAUTH'));
        await expect(startWorker()).rejects.toThrow('NOAUTH');
    });
});
