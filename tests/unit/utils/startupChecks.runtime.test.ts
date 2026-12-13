import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { configMock, mockValidateRedisAuth } = vi.hoisted(() => ({
    configMock: {
        discord: { token: 'real-token' },
        ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
        operator: { agreed: true, contact: 'ops@example.com' },
        queue: {
            enabled: true,
            hmacSecret: 'secret',
            redis: { password: 'pw', username: 'user' }
        }
    },
    mockValidateRedisAuth: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../../../src/config/config.js', () => ({
    config: configMock
}));

vi.mock('../../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../../../src/utils/redisCluster.js', () => ({
    createRedisClientFromEnv: vi.fn(() => ({
        connect: vi.fn().mockResolvedValue(undefined),
        ping: vi.fn().mockResolvedValue('PONG'),
        quit: vi.fn().mockResolvedValue(undefined)
    }))
}));

import { validateRuntimeConfig, validateQueueHmacSecret } from '../../../src/utils/startupChecks.js';

describe('runtime startup validation', () => {
    beforeEach(() => {
        configMock.discord.token = 'real-token';
        configMock.ENCRYPTION_KEY = Buffer.alloc(32).toString('base64');
        configMock.operator = { agreed: true, contact: 'ops@example.com' };
        configMock.queue.enabled = true;
        configMock.queue.hmacSecret = 'secret';
        configMock.queue.redis.password = 'pw';
        configMock.queue.redis.username = 'user';
        mockValidateRedisAuth.mockReset().mockResolvedValue(undefined);
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '0');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('rejects missing queue HMAC secret in production when queue is enabled', async () => {
        configMock.queue.hmacSecret = '';
        await expect(validateQueueHmacSecret()).rejects.toThrow(/QUEUE_HMAC_SECRET/);
    });

    it('rejects production startup when ALLOW_UNVERIFIED_PLUGINS is set', async () => {
        vi.stubEnv('ALLOW_UNVERIFIED_PLUGINS', '1');
        await expect(validateRuntimeConfig({
            requireDiscordToken: true,
            requireQueueHmac: true,
            requireRedisAuth: false
        })).rejects.toThrow(/ALLOW_UNVERIFIED_PLUGINS=1 is not permitted in production/);
    });

    it('rejects worker-mode config when discord token is missing', async () => {
        configMock.discord.token = '';
        await expect(validateRuntimeConfig({
            requireDiscordToken: true,
            requireQueueHmac: true,
            requireRedisAuth: false
        })).rejects.toThrow(/DISCORD_TOKEN/);
    });

    it('rejects worker-mode config when encryption key is missing', async () => {
        configMock.ENCRYPTION_KEY = '';
        await expect(validateRuntimeConfig({
            requireDiscordToken: true,
            requireQueueHmac: true,
            requireRedisAuth: false
        })).rejects.toThrow(/ENCRYPTION_KEY/);
    });

    it('accepts valid worker-mode config when required checks pass', async () => {
        await expect(validateRuntimeConfig({
            requireDiscordToken: true,
            requireQueueHmac: true,
            requireRedisAuth: false
        })).resolves.toBeUndefined();
    });
});
