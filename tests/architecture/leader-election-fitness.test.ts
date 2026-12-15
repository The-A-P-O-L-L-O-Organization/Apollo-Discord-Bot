import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FencingTokenManager } from '../../src/gateway/fencing.js';
import { acquireGlobalLeaderLease, defaultLeaderElectionConfig, type LeaderRedis } from '../../src/gateway/leader.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

class FakeRedis {
    private kv = new Map<string, string>();
    public setCalls = 0;

    async script(): Promise<string> { return 'sha'; }
    async evalsha(_sha: string, _numKeys: number, ...args: string[]): Promise<number> { return this.run(args); }
    async eval(_body: string, _numKeys: number, ...args: string[]): Promise<number> { return this.run(args); }
    async get(key: string): Promise<string | null> { return this.kv.get(key) ?? null; }
    async set(key: string, value: string): Promise<string> { this.setCalls += 1; this.kv.set(key, value); return 'OK'; }
    async quit(): Promise<string> { return 'OK'; }

    private run(args: string[]): number {
        // acquire: [counterKey, lockKey, podId, ttlMs]
        // renew: [lockKey, podId, token, ttlMs]
        // release: [lockKey, podId, token]
        if (args.length === 4 && args[0]!.includes('counter')) {
            const [counterKey, lockKey, podId] = args;
            if (this.kv.has(lockKey!)) return 0;
            const token = Number(this.kv.get(counterKey!) ?? '0') + 1;
            this.kv.set(counterKey!, String(token));
            this.kv.set(lockKey!, JSON.stringify({ podId, token }));
            return token;
        }
        if (args.length === 4) {
            const [lockKey, podId, token] = args;
            const raw = this.kv.get(lockKey!);
            if (!raw) return 0;
            const data = JSON.parse(raw) as { podId: string; token: number };
            if (data.podId !== podId || Number(data.token) !== Number(token)) return 0;
            this.setCalls += 1;
            return 1;
        }
        if (args.length === 3) {
            const [lockKey, podId, token] = args;
            const raw = this.kv.get(lockKey!);
            if (!raw) return 0;
            const data = JSON.parse(raw) as { podId: string; token: number };
            if (data.podId !== podId || Number(data.token) !== Number(token)) return 0;
            this.kv.delete(lockKey!);
            return 1;
        }
        return 0;
    }
}

describe('Leader election fitness functions', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('fencing token increases monotonically across leadership changes', async () => {
        const redis = new FakeRedis() as unknown as RedisClient;
        const first = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-1', 10000);
        expect(first?.token).toBe(1);
        await first!.release();

        const second = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-2', 10000);
        expect(second?.token).toBe(2);
        await second!.release();
    });

    it('only one pod holds the lock at a time (no split-brain)', async () => {
        const redis = new FakeRedis() as unknown as RedisClient;
        const holder = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-1', 10000);
        expect(holder).not.toBeNull();
        const contender = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-2', 10000);
        expect(contender).toBeNull();
        await holder!.release();
    });

    it('failover completes within the 30s budgeted window', async () => {
        const config = defaultLeaderElectionConfig();
        expect(config.lockTtl).toBeLessThanOrEqual(10000);
        expect(config.lockTtl / 3).toBeLessThan(30000);
        expect(config.lockTtl + config.retryInterval).toBeLessThan(30000);
    });
});
