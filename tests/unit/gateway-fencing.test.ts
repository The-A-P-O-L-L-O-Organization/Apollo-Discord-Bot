import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockRedisInstance = {
    connect: vi.fn(),
    quit: vi.fn(),
    ping: vi.fn(),
    eval: vi.fn(),
    evalsha: vi.fn(),
    script: vi.fn(),
    set: vi.fn(),
    get: vi.fn(),
    incr: vi.fn(),
    status: 'ready',
    on: vi.fn(),
    options: { protocol: 2 }
};

vi.mock('ioredis', () => {
    return {
        default: class {
            options: Record<string, unknown>;
            status: string;
            on: unknown;
            connect: unknown;
            quit: unknown;
            ping: unknown;
            eval: unknown;
            evalsha: unknown;
            script: unknown;
            set: unknown;
            get: unknown;
            incr: unknown;
            constructor(options: Record<string, unknown>) {
                this.options = options;
                this.status = 'ready';
                this.on = mockRedisInstance.on;
                this.connect = mockRedisInstance.connect;
                this.quit = mockRedisInstance.quit;
                this.ping = mockRedisInstance.ping;
                this.eval = mockRedisInstance.eval;
                this.evalsha = mockRedisInstance.evalsha;
                this.script = mockRedisInstance.script;
                this.set = mockRedisInstance.set;
                this.get = mockRedisInstance.get;
                this.incr = mockRedisInstance.incr;
            }
        }
    };
});

import { FencingTokenManager } from '../../src/gateway/fencing.js';

describe('FencingTokenManager', () => {
    let fencingManager: FencingTokenManager;
    let mockRedis: typeof mockRedisInstance;

    beforeEach(async () => {
        vi.clearAllMocks();
        mockRedis = mockRedisInstance;
        mockRedis.eval.mockResolvedValue(1);
        mockRedis.evalsha.mockResolvedValue(1);
        mockRedis.script.mockResolvedValue('mock-sha');

        fencingManager = new FencingTokenManager(mockRedis as any, {
            lockKey: 'apollo:gateway:leader:global',
            ttlMs: 10000,
            counterKey: 'apollo:gateway:fencing:counter'
        });

        await fencingManager.initialize();
    });

    afterEach(async () => {
        await fencingManager.close();
        vi.restoreAllMocks();
    });

    it('acquires lock atomically and returns fencing token only on success', async () => {
        mockRedis.evalsha.mockResolvedValueOnce(42);

        const token = await fencingManager.acquireLockWithFencingToken('pod-a');

        expect(token).toBe(42);
        const call = mockRedis.evalsha.mock.calls[0]!;
        expect(call![0]).toBe('mock-sha');
        expect(call![1]).toBe(2);
        expect(call![2]).toBe('apollo:gateway:fencing:counter');
        expect(call![3]).toBe('apollo:gateway:leader:global');
        expect(call![4]).toBe('pod-a');
        expect(call![5]).toBe('10000');
    });

    it('returns null when lock is not acquired (no token advance by script contract)', async () => {
        mockRedis.evalsha.mockResolvedValueOnce(0);
        const token = await fencingManager.acquireLockWithFencingToken('pod-b');
        expect(token).toBeNull();
    });

    it('renews only with owner+token match', async () => {
        mockRedis.evalsha.mockResolvedValue(1);
        mockRedis.get.mockResolvedValue(JSON.stringify({ podId: 'pod-a', token: 42 }));

        const stop = await fencingManager.startHeartbeat('pod-a', 42);

        const call = mockRedis.evalsha.mock.calls[0]!;
        expect(call![1]).toBe(1);
        expect(call![2]).toBe('apollo:gateway:leader:global');
        expect(call![3]).toBe('pod-a');
        expect(call![4]).toBe('42');
        expect(call![5]).toBe('10000');

        stop();
    });

    it('reports lease loss when renewal is rejected', async () => {
        mockRedis.evalsha.mockResolvedValue(0);
        const onLost = vi.fn();
        const stop = await fencingManager.startHeartbeat('pod-a', 42, onLost);
        expect(onLost).toHaveBeenCalledTimes(1);
        stop();
    });

    it('releases only with owner+token match', async () => {
        mockRedis.evalsha.mockResolvedValueOnce(1);
        const result = await fencingManager.releaseLock('pod-a', 42);
        expect(result).toBe(true);
        const call = mockRedis.evalsha.mock.calls[0]!;
        expect(call![1]).toBe(1);
        expect(call![2]).toBe('apollo:gateway:leader:global');
        expect(call![3]).toBe('pod-a');
        expect(call![4]).toBe('42');
    });

    it('rejects stale token verification against current lock value', async () => {
        mockRedis.get.mockResolvedValueOnce(JSON.stringify({ podId: 'pod-b', token: 50 }));
        await expect(fencingManager.verifyFencingToken(42)).resolves.toBe(false);
    });
});
