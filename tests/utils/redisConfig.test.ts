import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

import { buildRedisOptionsFromEnv } from '../../src/utils/redisCluster.js';

describe('buildRedisOptionsFromEnv', () => {
    beforeEach(() => {
        vi.stubEnv('REDIS_HOST', 'redis.internal');
        vi.stubEnv('REDIS_PORT', '6380');
        vi.stubEnv('REDIS_PASSWORD', 'secret');
        vi.stubEnv('REDIS_USERNAME', 'apollo');
        vi.stubEnv('REDIS_DB', '2');
        vi.stubEnv('REDIS_TLS', 'true');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('builds redis options with auth and tls from env', () => {
        const options = buildRedisOptionsFromEnv(process.env);
        expect(options.host).toBe('redis.internal');
        expect(options.port).toBe(6380);
        expect(options.password).toBe('secret');
        expect(options.username).toBe('apollo');
        expect(options.db).toBe(2);
        expect(options.tls).toEqual({});
    });

    it('omits tls when disabled', () => {
        vi.stubEnv('REDIS_TLS', 'false');
        const options = buildRedisOptionsFromEnv(process.env);
        expect(options.tls).toBeUndefined();
    });

    it('preserves REDIS_URL usage while applying auth/tls options through env client builder', async () => {
        vi.stubEnv('REDIS_URL', 'redis://redis.internal:6380');
        vi.stubEnv('REDIS_TLS', 'true');
        const { createRedisClientFromEnv } = await import('../../src/utils/redisCluster.js');
        const client = createRedisClientFromEnv();
        const options = (client as unknown as { options?: Record<string, unknown> }).options ?? {};
        expect(options['host']).toBe('redis.internal');
        expect(options['port']).toBe(6380);
        expect(options['password']).toBe('secret');
        expect(options['username']).toBe('apollo');
        expect(options['db']).toBe(2);
        expect(options['tls']).toEqual({});
    });
});
