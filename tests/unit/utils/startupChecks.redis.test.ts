import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockConnect, mockPing, mockQuit, mockCreateRedisClientFromEnv, configMock } = vi.hoisted(() => ({
    mockConnect: vi.fn().mockResolvedValue(undefined),
    mockPing: vi.fn().mockResolvedValue('PONG'),
    mockQuit: vi.fn().mockResolvedValue(undefined),
    mockCreateRedisClientFromEnv: vi.fn(),
    configMock: {
        queue: {
            enabled: true,
            redis: { password: 'pw', username: 'user' },
            hmacSecret: 'secret'
        }
    }
}));

vi.mock('../../../src/utils/redisCluster.js', () => ({
    createRedisClientFromEnv: mockCreateRedisClientFromEnv
}));

vi.mock('../../../src/utils/logger.js', () => ({
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../../../src/config/config.js', () => ({
    config: configMock
}));

import { validateRedisAuth } from '../../../src/utils/startupChecks.js';

describe('validateRedisAuth', () => {
    beforeEach(() => {
        mockConnect.mockReset().mockResolvedValue(undefined);
        mockPing.mockReset().mockResolvedValue('PONG');
        mockQuit.mockReset().mockResolvedValue(undefined);
        mockCreateRedisClientFromEnv.mockReset().mockReturnValue({
            connect: mockConnect,
            ping: mockPing,
            quit: mockQuit
        });
        configMock.queue.enabled = true;
        configMock.queue.redis.password = 'pw';
        configMock.queue.redis.username = 'user';
        vi.stubEnv('NODE_ENV', 'production');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('passes when redis auth/connectivity succeeds in production', async () => {
        await expect(validateRedisAuth()).resolves.toBeUndefined();
        expect(mockConnect).toHaveBeenCalledTimes(1);
        expect(mockPing).toHaveBeenCalledTimes(1);
        expect(mockQuit).toHaveBeenCalledTimes(1);
    });

    it('fails when redis connectivity/auth fails in production', async () => {
        mockPing.mockRejectedValueOnce(new Error('NOAUTH Authentication required'));
        await expect(validateRedisAuth()).rejects.toThrow(/Redis connection\/authentication failed/);
        expect(mockQuit).toHaveBeenCalledTimes(1);
    });

    it('fails when production queue is enabled without redis credentials', async () => {
        configMock.queue.redis.password = '';
        configMock.queue.redis.username = '';
        await expect(validateRedisAuth()).rejects.toThrow(/Redis authentication/);
    });
});
