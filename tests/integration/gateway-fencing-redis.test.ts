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

describe('Gateway fencing Redis outage/recovery (integration)', () => {
    let container: StartedRedisContainer | null = null;
    let redis: RedisType | null = null;

    beforeAll(async () => {
        try {
            container = await new RedisContainer('redis:8-alpine').start();
            redis = new _Redis({ host: container.getHost(), port: container.getPort(), maxRetriesPerRequest: 1, retryStrategy: () => null });
        } catch {
            container = null;
            redis = null;
        }
    }, 120000);

    afterAll(async () => {
        if (redis) {
            try { await redis.quit(); } catch { /* ignore */ }
        }
        if (container) {
            try { await container.stop(); } catch { /* ignore */ }
        }
    }, 60000);

    it('demotes leader on Redis renewal uncertainty before split-brain window and allows follower after expiry', async () => {
        if (!container || !redis) return;

        let lost = false;
        const leader = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-a', 1200, () => {
            lost = true;
        });
        expect(leader).not.toBeNull();

        // Simulate Redis outage for this client.
        redis.disconnect();

        // Wait past renewal deadline but not forever; leader must fail closed.
        await sleep(1500);

        expect(lost).toBe(true);
        expect(leader!.isLost()).toBe(true);

        // New client can observe/compete after TTL expiry.
        const redis2 = new _Redis({ host: container.getHost(), port: container.getPort(), maxRetriesPerRequest: 3 });
        await sleep(1500);
        const follower = await acquireGlobalLeaderLease(redis2 as unknown as RedisClient, 'pod-b', 1200);
        expect(follower).not.toBeNull();
        expect(follower!.podId).toBe('pod-b');
        await follower!.release();
        await redis2.quit();
    }, 30000);
});
