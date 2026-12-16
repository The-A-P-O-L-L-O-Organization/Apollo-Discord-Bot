import { describe, it, expect, vi, beforeEach } from 'vitest';

const captured: { args: unknown[] }[] = [];

vi.mock('ioredis', () => {
    return {
        default: class {
            options: unknown;
            status = 'ready';
            on = vi.fn();
            connect = vi.fn();
            quit = vi.fn();
            ping = vi.fn();
            constructor(...args: unknown[]) {
                captured.push({ args });
                const [urlOrOptions, maybeOptions] = args;
                this.options = typeof urlOrOptions === 'string' ? (maybeOptions ?? {}) : urlOrOptions;
            }
        }
    };
});

import { createRedisClient } from '../../src/utils/redis.js';

describe('Redis protocol version', () => {
    beforeEach(() => {
        captured.length = 0;
        vi.clearAllMocks();
    });

    it('creates client with protocol: 2 for RESP2 compatibility', () => {
        const client = createRedisClient({ mode: 'standalone', url: 'redis://localhost:6379' });
        const ctor = captured[0];
        const options = (typeof ctor?.args[0] === 'string' ? ctor?.args[1] : ctor?.args[0]) as Record<string, unknown> | undefined;
        expect(options?.['protocol'] ?? (client as any).options?.['protocol']).toBe(2);
        (client as any).quit?.();
    });
});
