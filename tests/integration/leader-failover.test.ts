import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { RedisContainer } from '@testcontainers/redis';
import type { StartedRedisContainer } from '@testcontainers/redis';
import Redis from 'ioredis';
import type { Redis as RedisType } from 'ioredis';
import { acquireGlobalLeaderLease, FENCING_COUNTER_KEY, GLOBAL_LEADER_LOCK_KEY } from '../../src/gateway/leader.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

const _Redis = Redis as unknown as new (options?: unknown) => RedisType;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Leader Failover with fencing lease', () => {
    let container: StartedRedisContainer | null = null;
    let redisA: RedisType | null = null;
    let redisB: RedisType | null = null;

    beforeAll(async () => {
        try {
            container = await new RedisContainer('redis:8-alpine').start();
            const host = container.getHost();
            const port = container.getPort();
            redisA = new _Redis({ host, port, maxRetriesPerRequest: 3 });
            redisB = new _Redis({ host, port, maxRetriesPerRequest: 3 });
        } catch {
            container = null;
        }
    }, 120000);

    afterAll(async () => {
        if (redisA) await redisA.quit();
        if (redisB) await redisB.quit();
        if (container) await container.stop();
    }, 60000);

    it('elects one leader, fails over after expiry, and does not advance token on failed contention', async () => {
        if (!container || !redisA || !redisB) return;
        const leaseA = await acquireGlobalLeaderLease(redisA as unknown as RedisClient, 'pod-a', 1000);
        expect(leaseA).not.toBeNull();

        const blocked = await acquireGlobalLeaderLease(redisB as unknown as RedisClient, 'pod-b', 1000);
        expect(blocked).toBeNull();
        expect(await redisA.get(FENCING_COUNTER_KEY)).toBe('1');

        // simulate lost lease (no heartbeat release) and wait for expiry
        leaseA?.stopHeartbeat();
        await sleep(1200);

        const leaseB = await acquireGlobalLeaderLease(redisB as unknown as RedisClient, 'pod-b', 1000);
        expect(leaseB).not.toBeNull();
        expect(leaseB!.token).toBeGreaterThan(leaseA!.token);

        await leaseB!.release();
    });
});
