import { describe, it, expect } from 'vitest';
import { acquireGlobalLeaderLease, FENCING_COUNTER_KEY, GLOBAL_LEADER_LOCK_KEY } from '../../src/gateway/leader.js';
import { FencingTokenManager } from '../../src/gateway/fencing.js';
import type { RedisClient } from '../../src/utils/redisCluster.js';

const CHAOS_ENABLED = process.env['CHAOS_TESTS'] === '1';

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
}

class FakeRedis {
    private store = new Map<string, { value: string; expiresAt: number | null }>();
    public available = true;

    private failIfPartitioned(): void {
        if (!this.available) {
            throw new Error('ECONNREFUSED: simulated network partition');
        }
    }

    private read(key: string): string | null {
        const entry = this.store.get(key);
        if (!entry) return null;
        if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
            this.store.delete(key);
            return null;
        }
        return entry.value;
    }

    async get(key: string): Promise<string | null> {
        this.failIfPartitioned();
        return this.read(key);
    }

    async set(key: string, value: string, ...args: Array<string | number>): Promise<'OK' | null> {
        this.failIfPartitioned();
        const upper = args.map((a) => String(a).toUpperCase());
        const pxIdx = upper.indexOf('PX');
        const ttl = pxIdx >= 0 ? Number(args[pxIdx + 1]) : null;
        const hasNx = upper.includes('NX');
        const hasXx = upper.includes('XX');
        const cur = this.read(key);
        if (hasNx && cur !== null) return null;
        if (hasXx && cur === null) return null;
        this.store.set(key, { value, expiresAt: ttl === null ? null : Date.now() + ttl });
        return 'OK';
    }

    async del(...keys: string[]): Promise<number> {
        this.failIfPartitioned();
        let removed = 0;
        for (const key of keys) {
            if (this.read(key) !== null) {
                this.store.delete(key);
                removed += 1;
            }
        }
        return removed;
    }

    async script(_subcommand: string, _text: string): Promise<string> {
        this.failIfPartitioned();
        return 'sha-mock';
    }

    async eval(scriptText: string, _numKeys: number, ...args: string[]): Promise<number | null> {
        this.failIfPartitioned();
        return this.runScript(scriptText, args);
    }

    async evalsha(_sha: string, _numKeys: number, ...args: string[]): Promise<number | null> {
        this.failIfPartitioned();
        // tests call through evalsha after initialize; delegate by looking at args shape not possible.
        // manager stores sha and calls evalsha with same args layout as eval.
        return this.runScriptByArgs(args);
    }

    async quit(): Promise<'OK'> { return 'OK'; }

    forceExpire(key: string): void { this.store.delete(key); }

    private runScript(scriptText: string, args: string[]): number | null {
        if (scriptText.includes("INCR', counterKey") || scriptText.includes("redis.call('INCR'")) {
            return this.runAcquire(args);
        }
        if (scriptText.includes('PEXPIRE') || scriptText.includes("redis.call('SET', lockKey, current")) {
            return this.runRenew(args);
        }
        if (scriptText.includes("redis.call('DEL', lockKey)")) {
            return this.runRelease(args);
        }
        return this.runScriptByArgs(args);
    }

    private runScriptByArgs(args: string[]): number | null {
        // acquire: [counterKey, lockKey, podId, ttlMs]
        // renew: [lockKey, podId, token, ttlMs]
        // release: [lockKey, podId, token]
        if (args.length === 4 && args[0]?.includes('counter')) return this.runAcquire(args);
        if (args.length === 4) return this.runRenew(args);
        if (args.length === 3) return this.runRelease(args);
        return 0;
    }

    private runAcquire(args: string[]): number | null {
        const [counterKey, lockKey, podId, ttlRaw] = args;
        const ttl = Number(ttlRaw ?? '0');
        if (this.read(lockKey!)) return 0;
        const current = this.read(counterKey!);
        const next = (current === null ? 0 : Number.parseInt(current, 10)) + 1;
        this.store.set(counterKey!, { value: String(next), expiresAt: null });
        this.store.set(lockKey!, { value: JSON.stringify({ podId, token: next }), expiresAt: Date.now() + ttl });
        return next;
    }

    private runRenew(args: string[]): number | null {
        const [lockKey, podId, tokenRaw, ttlRaw] = args;
        const cur = this.read(lockKey!);
        if (!cur) return 0;
        try {
            const data = JSON.parse(cur) as { podId?: string; token?: number };
            if (data.podId !== podId || Number(data.token) !== Number(tokenRaw)) return 0;
            this.store.set(lockKey!, { value: cur, expiresAt: Date.now() + Number(ttlRaw ?? '0') });
            return 1;
        } catch {
            return 0;
        }
    }

    private runRelease(args: string[]): number | null {
        const [lockKey, podId, tokenRaw] = args;
        const cur = this.read(lockKey!);
        if (!cur) return 0;
        try {
            const data = JSON.parse(cur) as { podId?: string; token?: number };
            if (data.podId !== podId || Number(data.token) !== Number(tokenRaw)) return 0;
            this.store.delete(lockKey!);
            return 1;
        } catch {
            return 0;
        }
    }
}

describe.skipIf(!CHAOS_ENABLED)('chaos: leader failover', () => {
    it('fails over after lease expiry and stale leader cannot reacquire/renew', async () => {
        const redis = new FakeRedis();
        const client = redis as unknown as RedisClient;
        const leaseA = await acquireGlobalLeaderLease(client as any, 'pod-a', 200);
        expect(leaseA).not.toBeNull();

        await sleep(250);
        redis.forceExpire(GLOBAL_LEADER_LOCK_KEY);

        const leaseB = await acquireGlobalLeaderLease(client as any, 'pod-b', 200);
        expect(leaseB).not.toBeNull();
        expect(leaseB!.token).toBeGreaterThan(leaseA!.token);

        // stale leader cannot release/overwrite
        const staleManager = new FencingTokenManager(client, { lockKey: GLOBAL_LEADER_LOCK_KEY, ttlMs: 200, counterKey: FENCING_COUNTER_KEY });
        await staleManager.initialize();
        expect(await staleManager.releaseLock('pod-a', leaseA!.token)).toBe(false);
        expect(await redis.get(GLOBAL_LEADER_LOCK_KEY)).toContain('"podId":"pod-b"');

        await leaseB!.release();
    });

    it('does not advance fencing token on failed contention', async () => {
        const redis = new FakeRedis();
        const client = redis as unknown as RedisClient;

        const leaseA = await acquireGlobalLeaderLease(client as any, 'pod-a', 5000);
        expect(leaseA?.token).toBe(1);

        const leaseB = await acquireGlobalLeaderLease(client as any, 'pod-b', 5000);
        expect(leaseB).toBeNull();

        // failed contender must not advance token
        expect(await redis.get(FENCING_COUNTER_KEY)).toBe('1');

        await leaseA!.release();
    });
});
