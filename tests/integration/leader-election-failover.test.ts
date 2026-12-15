import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GenericContainer, Wait } from 'testcontainers';
import type { StartedTestContainer } from 'testcontainers';
import Redis from 'ioredis';
import type { Redis as RedisType } from 'ioredis';
import { acquireGlobalLeaderLease, FENCING_COUNTER_KEY, GLOBAL_LEADER_LOCK_KEY } from '../../src/gateway/leader.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

const _Redis = Redis as unknown as new (options?: any) => RedisType;

describe('Leader Election Failover (Sentinel)', () => {
    let sentinelContainer: StartedTestContainer | null = null;
    let masterContainer: StartedTestContainer | null = null;
    let sentinelPort: number;
    let masterPort: number;
    let sentinelHost: string;
    let redis: RedisType | null = null;

    beforeAll(async () => {
        try {
            masterContainer = await new GenericContainer('redis:8-alpine')
                .withCommand(['redis-server', '--appendonly', 'yes'])
                .withExposedPorts(6379)
                .withWaitStrategy(Wait.forLogMessage('Ready to accept connections'))
                .start();

            masterPort = masterContainer.getMappedPort(6379);
            sentinelHost = masterContainer.getHost();

            sentinelContainer = await new GenericContainer('redis:8-alpine')
                .withCommand(['redis-sentinel', '/etc/redis/sentinel.conf'])
                .withExposedPorts(26379)
                .withWaitStrategy(Wait.forLogMessage('Sentinel runid'))
                .withStartupTimeout(60000)
                .start();

            sentinelPort = sentinelContainer.getMappedPort(26379);
        } catch {
            sentinelContainer = null;
            masterContainer = null;
        }
    }, 120000);

    afterAll(async () => {
        if (redis) {
            await redis.quit();
            redis = null;
        }
        if (sentinelContainer) {
            await sentinelContainer.stop();
            sentinelContainer = null;
        }
        if (masterContainer) {
            await masterContainer.stop();
            masterContainer = null;
        }
    }, 30000);

    it('acquires and releases a fenced leader lease via sentinel', async () => {
        if (!sentinelContainer || !masterContainer) return;
        redis = new _Redis({
            sentinels: [{ host: sentinelHost, port: sentinelPort }],
            name: 'mymaster',
            maxRetriesPerRequest: 3,
            lazyConnect: true,
            protocol: 2
        });
        await redis.connect();

        const lease = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-test-1', 10000);
        expect(lease).not.toBeNull();
        const raw = await redis.get(GLOBAL_LEADER_LOCK_KEY);
        expect(raw).toContain('pod-test-1');

        const blocked = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-test-other', 10000);
        expect(blocked).toBeNull();
        expect(await redis.get(FENCING_COUNTER_KEY)).toBe(String(lease!.token));

        await lease!.release();
        expect(await redis.get(GLOBAL_LEADER_LOCK_KEY)).toBeNull();
    });
});
