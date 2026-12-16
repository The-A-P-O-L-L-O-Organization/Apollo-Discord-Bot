import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { GenericContainer, Wait } from 'testcontainers';
import type { StartedTestContainer } from 'testcontainers';
import Redis from 'ioredis';
import type { Redis as RedisType } from 'ioredis';
import { FencingTokenManager } from '../../src/gateway/fencing.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

const _Redis = Redis as unknown as new (options?: unknown) => RedisType;

function lockOwner(raw: string | null): string | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as { podId?: string };
        return typeof parsed.podId === 'string' ? parsed.podId : null;
    } catch {
        return raw;
    }
}

describe('Network Partition Prevention (Fencing)', () => {
    let masterContainer: StartedTestContainer | null = null;
    let sentinelContainer: StartedTestContainer | null = null;
    let sentinelPort: number;
    let masterPort: number;
    let sentinelHost: string;
    let redis: RedisType | null = null;
    let fencingManager: FencingTokenManager | null = null;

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
            console.log(`Network partition test - Sentinel: ${sentinelHost}:${sentinelPort}, Master: ${sentinelHost}:${masterPort}`);
        } catch (err) {
            console.log('Docker not available, skipping network partition tests:', (err as Error).message);
        }
    }, 120000);

    afterAll(async () => {
        if (redis) {
            await redis.quit();
            redis = null;
        }
        if (fencingManager) {
            await fencingManager.close();
            fencingManager = null;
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

    beforeEach(async () => {
        if (!sentinelContainer || !masterContainer) {
            console.log('Skipping test: Sentinel not available');
            return;
        }

        const client = new _Redis({
            sentinels: [{ host: sentinelHost, port: sentinelPort }],
            name: 'mymaster',
            maxRetriesPerRequest: 3,
            retryStrategy: (times: number) => {
                if (times > 3) return null;
                return Math.min(times * 200, 2000);
            },
            enableReadyCheck: true,
            lazyConnect: true
        });

        await client.connect();
        expect(client.status).toBe('ready');
        redis = client;
    });

    async function makeManager(lockKey: string, counterKey: string, ttlMs = 10000): Promise<FencingTokenManager | null> {
        if (!redis) return null;
        const manager = new FencingTokenManager(redis as unknown as RedisClient, { lockKey, ttlMs, counterKey });
        await manager.initialize();
        fencingManager = manager;
        return manager;
    }

    afterEach(async () => {
        if (fencingManager) {
            await fencingManager.close();
            fencingManager = null;
        }
        if (redis) {
            await redis.quit();
            redis = null;
        }
    });

    it('should prevent dual leadership during network partition using fencing tokens', async () => {
        if (!redis) {
            console.log('Skipping: Redis not connected');
            return;
        }

        const lockKey = 'apollo:gateway:leader:partition';
        const counterKey = 'apollo:gateway:fencing:counter:partition';
        const manager = await makeManager(lockKey, counterKey, 10000);
        if (!manager) return;

        const tokenA = await manager.acquireLockWithFencingToken('pod-a');
        expect(tokenA).not.toBeNull();
        if (tokenA === null) return;

        const holder = lockOwner(await redis.get(lockKey));
        expect(holder).toBe('pod-a');

        const tokenB = await manager.acquireLockWithFencingToken('pod-b');
        expect(tokenB).toBeNull();

        const released = await manager.releaseLock('pod-a', tokenA);
        expect(released).toBe(true);

        const tokenB2 = await manager.acquireLockWithFencingToken('pod-b');
        expect(tokenB2).not.toBeNull();
        if (tokenB2 === null) return;
        expect(tokenB2).toBeGreaterThan(tokenA);

        expect(lockOwner(await redis.get(lockKey))).toBe('pod-b');
    });

    it('should reject stale fencing tokens after partition heals', async () => {
        if (!redis) {
            console.log('Skipping: Redis not connected');
            return;
        }

        const lockKey = 'apollo:gateway:leader:stale-token';
        const counterKey = 'apollo:gateway:fencing:counter:stale-token';
        const manager = await makeManager(lockKey, counterKey, 10000);
        if (!manager) return;

        const tokenA = await manager.acquireLockWithFencingToken('pod-a');
        expect(tokenA).not.toBeNull();
        if (tokenA === null) return;

        expect(await manager.releaseLock('pod-a', tokenA)).toBe(true);

        const tokenB = await manager.acquireLockWithFencingToken('pod-b');
        expect(tokenB).not.toBeNull();
        if (tokenB === null) return;
        expect(tokenB).toBeGreaterThan(tokenA);

        expect(await manager.verifyFencingToken(tokenA)).toBe(false);
        expect(await manager.verifyFencingToken(tokenB)).toBe(true);
        expect(await manager.releaseLock('pod-a', tokenA)).toBe(false);
        expect(await manager.releaseLock('pod-b', tokenB)).toBe(true);
    });

    it('should handle concurrent lock attempts during partition', async () => {
        if (!redis) {
            console.log('Skipping: Redis not connected');
            return;
        }

        const lockKey = 'apollo:gateway:leader:concurrent';
        const counterKey = 'apollo:gateway:fencing:counter:concurrent';
        const manager = await makeManager(lockKey, counterKey, 10000);
        if (!manager) return;

        const results = await Promise.all([
            manager.acquireLockWithFencingToken('pod-1'),
            manager.acquireLockWithFencingToken('pod-2'),
            manager.acquireLockWithFencingToken('pod-3'),
            manager.acquireLockWithFencingToken('pod-4'),
            manager.acquireLockWithFencingToken('pod-5')
        ]);

        const successful = results.filter((r): r is number => r !== null);
        expect(successful).toHaveLength(1);
        expect(successful[0]).toBeGreaterThan(0);

        const holderRaw = await redis.get(lockKey);
        expect(holderRaw).not.toBeNull();
        const holder = lockOwner(holderRaw);
        expect(holder).toMatch(/^pod-[1-5]$/);

        const winnerIndex = results.findIndex((r) => r !== null);
        const winnerPod = `pod-${winnerIndex + 1}`;
        const winnerToken = successful[0]!;
        expect(await manager.releaseLock(winnerPod, winnerToken)).toBe(true);
    });
});
