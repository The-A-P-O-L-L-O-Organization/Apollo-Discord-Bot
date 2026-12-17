import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FencingTokenManager } from '../../src/gateway/fencing.js';

function makeRedis() {
    return {
        script: vi.fn().mockResolvedValue('sha'),
        evalsha: vi.fn(),
        eval: vi.fn().mockResolvedValue(1),
        get: vi.fn()
    };
}

describe('FencingTokenManager heartbeat fail-closed', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('marks lease lost when heartbeat errors exceed renewal deadline', async () => {
        const redis = makeRedis();
        redis.eval.mockResolvedValue(1);
        const manager = new FencingTokenManager(redis as any, {
            lockKey: 'lock',
            ttlMs: 3000,
            counterKey: 'counter'
        });
        const onLost = vi.fn();
        await manager.startHeartbeat('pod-a', 1, onLost);

        redis.eval.mockRejectedValue(new Error('redis down'));
        await vi.advanceTimersByTimeAsync(3100);

        expect(manager.isLost()).toBe(true);
        expect(onLost).toHaveBeenCalledTimes(1);
        await manager.close();
    });

    it('does not demote on a transient error when a later heartbeat succeeds before deadline', async () => {
        const redis = makeRedis();
        redis.eval.mockResolvedValue(1);
        const manager = new FencingTokenManager(redis as any, {
            lockKey: 'lock',
            ttlMs: 3000,
            counterKey: 'counter'
        });
        const onLost = vi.fn();
        await manager.startHeartbeat('pod-a', 1, onLost);

        redis.eval.mockRejectedValueOnce(new Error('temporary'));
        await vi.advanceTimersByTimeAsync(1000);
        expect(manager.isLost()).toBe(false);

        redis.eval.mockResolvedValue(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(manager.isLost()).toBe(false);
        expect(onLost).not.toHaveBeenCalled();
        await manager.close();
    });

    it('marks lease lost when a renewal request never resolves', async () => {
        const redis = makeRedis();
        redis.eval.mockResolvedValueOnce(1);
        const manager = new FencingTokenManager(redis as any, {
            lockKey: 'lock',
            ttlMs: 3000,
            counterKey: 'counter'
        });
        const onLost = vi.fn();
        await manager.startHeartbeat('pod-a', 1, onLost);

        redis.eval.mockImplementation(() => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(3100);

        expect(manager.isLost()).toBe(true);
        expect(onLost).toHaveBeenCalledTimes(1);
        await manager.close();
    });

    it('clears initial refresh poll timer after startup', async () => {
        const redis = makeRedis();
        redis.eval.mockResolvedValue(1);
        const manager = new FencingTokenManager(redis as any, {
            lockKey: 'lock',
            ttlMs: 3000,
            counterKey: 'counter'
        });
        await manager.startHeartbeat('pod-a', 1, vi.fn());

        expect(vi.getTimerCount()).toBe(2);

        await manager.close();
        expect(vi.getTimerCount()).toBe(0);
    });
});
