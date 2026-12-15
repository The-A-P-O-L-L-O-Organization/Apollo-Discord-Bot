import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { RedisContainer } from '@testcontainers/redis';
import type { StartedRedisContainer } from '@testcontainers/redis';
import Redis from 'ioredis';
import type { Redis as RedisType } from 'ioredis';
import { acquireGlobalLeaderLease, FENCING_COUNTER_KEY, GLOBAL_LEADER_LOCK_KEY } from '../../src/gateway/leader.js';
import { FencingTokenManager } from '../../src/gateway/fencing.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

const _Redis = Redis as unknown as new (options?: unknown) => RedisType;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Leader lease real-redis integration', () => {
    let container: StartedRedisContainer | null = null;
    let redis: RedisType | null = null;

    beforeAll(async () => {
        try {
            container = await new RedisContainer('redis:8-alpine').start();
            redis = new _Redis({ host: container.getHost(), port: container.getPort(), maxRetriesPerRequest: 3 });
        } catch {
            container = null;
            redis = null;
        }
    }, 120000);

    afterAll(async () => {
        if (redis) await redis.quit();
        if (container) await container.stop();
    }, 60000);

    it('does not advance token on failed contention and blocks stale renew/release', async () => {
        if (!container || !redis) return;

        const leaseA = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-a', 2000);
        expect(leaseA).not.toBeNull();
        expect(leaseA!.token).toBeGreaterThan(0);

        const blocked = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-b', 2000);
        expect(blocked).toBeNull();
        expect(await redis.get(FENCING_COUNTER_KEY)).toBe(String(leaseA!.token));

        // Force expiry / takeover
        await redis.del(GLOBAL_LEADER_LOCK_KEY);
        const leaseB = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-b', 2000);
        expect(leaseB).not.toBeNull();
        expect(leaseB!.token).toBeGreaterThan(leaseA!.token);

        const staleManager = new FencingTokenManager(redis as unknown as RedisClient, {
            lockKey: GLOBAL_LEADER_LOCK_KEY,
            ttlMs: 2000,
            counterKey: FENCING_COUNTER_KEY
        });
        await staleManager.initialize();
        expect(await staleManager.releaseLock('pod-a', leaseA!.token)).toBe(false);
        expect(await redis.get(GLOBAL_LEADER_LOCK_KEY)).toContain('"podId":"pod-b"');

        // stale renew should also fail and report loss
        let staleLost = false;
        await staleManager.startHeartbeat('pod-a', leaseA!.token, () => { staleLost = true; });
        expect(staleLost).toBe(true);
        expect(await staleManager.releaseLock('pod-a', leaseA!.token)).toBe(false);

        await staleManager.close();
        await leaseB!.release();
    });

    it('promoted follower lease uses same fenced lease and forced lease loss triggers demotion callback', async () => {
        if (!container || !redis) return;

        const initial = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-leader', 500);
        expect(initial).not.toBeNull();

        // follower cannot acquire while leader holds lease
        const followerBlocked = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-follower', 500);
        expect(followerBlocked).toBeNull();

        // simulate leader crash/no renewal then expiry -> follower promoted (same lease API)
        initial!.stopHeartbeat();
        await sleep(700);

        let lost = false;
        const promoted = await acquireGlobalLeaderLease(redis as unknown as RedisClient, 'pod-follower', 300, () => {
            lost = true;
        });
        expect(promoted).not.toBeNull();
        expect(promoted!.podId).toBe('pod-follower');

        // force lease loss (simulates split-brain/fencing loss) -> onLost demotion callback fires
        await redis.del(GLOBAL_LEADER_LOCK_KEY);
        await sleep(500);

        expect(lost).toBe(true);
        expect(promoted!.isLost()).toBe(true);

        await promoted!.release();
    });
});
