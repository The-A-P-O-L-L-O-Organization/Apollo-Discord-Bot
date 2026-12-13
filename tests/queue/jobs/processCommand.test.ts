import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockCheckAndSet, mockInitialize, configMock } = vi.hoisted(() => ({
    mockCheckAndSet: vi.fn().mockResolvedValue(true),
    mockInitialize: vi.fn().mockResolvedValue(undefined),
    configMock: {
        queue: {
            enabled: true,
            hmacSecret: 'test-secret',
            prefix: 'apollo',
            redis: {}
        },
        discord: { token: 'token', clientId: 'cid' }
    }
}));

vi.mock('../../../src/queue/nonceStore.js', () => ({
    NonceStore: class {
        checkAndSet = mockCheckAndSet;
        initialize = mockInitialize;
    }
}));

vi.mock('../../../src/utils/redisCluster.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/utils/redisCluster.js')>();
    return {
        ...actual,
        createRedisClientFromEnv: vi.fn(() => ({
            connect: vi.fn(),
            quit: vi.fn(),
            on: vi.fn(),
            ping: vi.fn()
        }))
    };
});

vi.mock('../../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../../../src/utils/metrics.js', () => ({
    recordCommand: vi.fn(),
    recordCommandDuration: vi.fn(),
    recordError: vi.fn(),
    queueJobsTotal: { inc: vi.fn() },
    recordQueueEnqueue: vi.fn()
}));

vi.mock('../../../src/i18n/index.js', () => ({
    i18n: {
        t: vi.fn((_k: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _k),
        resolveLocale: vi.fn().mockResolvedValue('en-US'),
        init: vi.fn().mockResolvedValue(undefined),
        loadNamespaces: vi.fn().mockResolvedValue(undefined)
    }
}));

vi.mock('../../../src/observability/traceparent.js', () => ({
    currentTraceparent: vi.fn(() => undefined),
    runWithExtractedTrace: vi.fn((_tp: unknown, fn: () => unknown) => fn())
}));



vi.mock('../../../src/config/config.js', () => ({
    config: configMock
}));

import { signJobData, verifyJobData } from '../../../src/queue/jobs/processCommand.js';

describe('processCommand HMAC verification', () => {
    beforeEach(() => {
        mockCheckAndSet.mockReset();
        mockCheckAndSet.mockResolvedValue(true);
        mockInitialize.mockReset();
        mockInitialize.mockResolvedValue(undefined);
        configMock.queue.hmacSecret = 'test-secret';
        configMock.queue.enabled = true;
        vi.stubEnv('NODE_ENV', 'test');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('signs and verifies a valid job', async () => {
        const signed = signJobData({ commandName: 'ping', guildId: 'g1' });
        await expect(verifyJobData(signed)).resolves.toBe(true);
    });

    it('rejects missing signature when secret is configured', async () => {
        await expect(verifyJobData({ commandName: 'ping', timestamp: Date.now(), nonce: 'n' })).resolves.toBe(false);
    });

    it('rejects missing secret in production when queue is enabled', async () => {
        configMock.queue.hmacSecret = '';
        vi.stubEnv('NODE_ENV', 'production');
        await expect(verifyJobData({ commandName: 'ping', _hmacUnsigned: true })).resolves.toBe(false);
    });

    it('rejects invalid timestamp types', async () => {
        const signed = signJobData({ commandName: 'ping' }) as Record<string, unknown>;
        signed['timestamp'] = 'not-a-number';
        await expect(verifyJobData(signed)).resolves.toBe(false);
    });

    it('rejects non-integer timestamp', async () => {
        const signed = signJobData({ commandName: 'ping' }) as Record<string, unknown>;
        signed['timestamp'] = Date.now() + 0.5;
        await expect(verifyJobData(signed)).resolves.toBe(false);
    });

    it('rejects future timestamp outside skew window', async () => {
        const signed = signJobData({ commandName: 'ping' }) as Record<string, unknown>;
        signed['timestamp'] = Date.now() + 10 * 60 * 1000;
        const secret = configMock.queue.hmacSecret;
        const { encode } = await import('msgpackr');
        const { createHmac } = await import('node:crypto');
        const { hmac: _h, ...rest } = signed;
        signed['hmac'] = createHmac('sha256', secret).update(encode(rest)).digest('hex');
        await expect(verifyJobData(signed)).resolves.toBe(false);
    });

    it('rejects stale timestamp', async () => {
        const signed = signJobData({ commandName: 'ping' }) as Record<string, unknown>;
        signed['timestamp'] = Date.now() - 10 * 60 * 1000;
        const secret = configMock.queue.hmacSecret;
        const { encode } = await import('msgpackr');
        const { createHmac } = await import('node:crypto');
        const { hmac: _h, ...rest } = signed;
        signed['hmac'] = createHmac('sha256', secret).update(encode(rest)).digest('hex');
        await expect(verifyJobData(signed)).resolves.toBe(false);
    });

    it('rejects duplicate nonce', async () => {
        mockCheckAndSet.mockResolvedValueOnce(false);
        const signed = signJobData({ commandName: 'ping' });
        await expect(verifyJobData(signed)).resolves.toBe(false);
    });

    it('allows unsigned jobs only in non-production when secret is missing and marked unsigned', async () => {
        configMock.queue.hmacSecret = '';
        vi.stubEnv('NODE_ENV', 'development');
        await expect(verifyJobData({ commandName: 'ping', _hmacUnsigned: true })).resolves.toBe(true);
        await expect(verifyJobData({ commandName: 'ping' })).resolves.toBe(false);
    });
});
