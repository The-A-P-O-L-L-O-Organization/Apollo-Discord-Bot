import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LeaderRedis } from '../../../src/gateway/leader.js';

function makeRedis() {
    return {
        eval: vi.fn(),
        evalsha: vi.fn(),
        script: vi.fn().mockResolvedValue('sha'),
        get: vi.fn(),
        set: vi.fn(),
        quit: vi.fn(),
    };
}

describe('Leader election', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
    });

    it('acquires global leader lease with fencing token', async () => {
        const redis = makeRedis();
        redis.evalsha.mockResolvedValueOnce(7); // acquire
        redis.evalsha.mockResolvedValue(1); // heartbeat renew

        const { acquireGlobalLeaderLease } = await import('../../../src/gateway/leader.js');
        const lease = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-a', 10000);

        expect(lease).not.toBeNull();
        expect(lease?.token).toBe(7);
        expect(lease?.podId).toBe('pod-a');

        const acquireCall = redis.evalsha.mock.calls[0];
        expect(acquireCall![2]).toContain('fencing');
        expect(acquireCall![3]).toContain('leader');
        expect(acquireCall![4]).toBe('pod-a');
        expect(acquireCall![5]).toBe('10000');

        await lease?.release();
    });

    it('returns null when lease is already held', async () => {
        const redis = makeRedis();
        redis.evalsha.mockResolvedValueOnce(0);

        const { acquireGlobalLeaderLease } = await import('../../../src/gateway/leader.js');
        const lease = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-b', 10000);

        expect(lease).toBeNull();
    });

    it('renews lease with owner + token and releases with owner + token', async () => {
        const redis = makeRedis();
        redis.evalsha
            .mockResolvedValueOnce(9) // acquire
            .mockResolvedValueOnce(1) // initial heartbeat
            .mockResolvedValueOnce(1); // release

        const { acquireGlobalLeaderLease } = await import('../../../src/gateway/leader.js');
        const lease = await acquireGlobalLeaderLease(redis as unknown as LeaderRedis, 'pod-a', 10000);
        expect(lease).not.toBeNull();

        const heartbeatCall = redis.evalsha.mock.calls[1];
        expect(heartbeatCall![2]).toContain('leader');
        expect(heartbeatCall![3]).toBe('pod-a');
        expect(heartbeatCall![4]).toBe('9');
        expect(heartbeatCall![5]).toBe('10000');

        const released = await lease!.release();
        expect(released).toBe(true);

        const releaseCall = redis.evalsha.mock.calls[2];
        expect(releaseCall![2]).toContain('leader');
        expect(releaseCall![3]).toBe('pod-a');
        expect(releaseCall![4]).toBe('9');
    });
});
