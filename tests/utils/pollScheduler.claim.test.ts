import { beforeEach, describe, expect, it, vi } from 'vitest';

const store: { polls: Record<string, { active: Array<Record<string, unknown>> }> } = { polls: {} };

vi.mock('../../src/utils/db.js', () => ({
    getData: vi.fn(async () => JSON.parse(JSON.stringify(store.polls))),
    updateData: vi.fn(async (_store: string, updater: (data: unknown) => unknown) => {
        const next = updater(JSON.parse(JSON.stringify(store.polls))) as typeof store.polls;
        store.polls = JSON.parse(JSON.stringify(next ?? {}));
        return next;
    }),
    setData: vi.fn(async (_store: string, data: unknown) => {
        store.polls = JSON.parse(JSON.stringify(data ?? {}));
    })
}));

vi.mock('../../src/utils/logger.js', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

vi.mock('../../src/utils/lock.js', () => ({
    getLockRedis: vi.fn(async () => null),
    withLock: vi.fn(async (_r: unknown, _k: string, _id: string, fn: () => Promise<void>) => { await fn(); return true; })
}));

vi.mock('../../src/config/config.js', () => ({
    config: { podId: 'test' }
}));

import { checkPolls } from '../../src/utils/pollScheduler.js';

describe('poll scheduler claim/ack', () => {
    beforeEach(() => {
        store.polls = {};
        vi.clearAllMocks();
    });

    it('keeps poll for retry when tally fails', async () => {
        store.polls = {
            g1: {
                active: [{
                    id: 'p1',
                    question: 'Q',
                    options: ['A', 'B'],
                    channelId: 'c1',
                    messageId: 'm1',
                    endTime: Date.now() - 1000
                }]
            }
        };

        const message = {
            reactions: { cache: new Map([['1', { count: 2 }], ['2', { count: 1 }]]) },
            embeds: [{ fields: [] }],
            edit: vi.fn(async () => undefined)
        };
        const channel = {
            isTextBased: () => true,
            messages: { fetch: vi.fn(async () => message) },
            send: vi.fn(async () => { throw new Error('send failed'); })
        };
        const guild = { channels: { fetch: vi.fn(async () => channel) } };
        const client = { guilds: { fetch: vi.fn(async () => guild) } };

        await checkPolls(client as never);

        expect(store.polls['g1']?.active).toHaveLength(1);
        expect(store.polls['g1']?.active[0]?.['id']).toBe('p1');
        expect(store.polls['g1']?.active[0]?.['claimedAt']).toBeUndefined();
        expect(typeof store.polls['g1']?.active[0]?.['attempts']).toBe('number');
    });

    it('removes poll after successful tally', async () => {
        store.polls = {
            g1: {
                active: [{
                    id: 'p2',
                    question: 'Q2',
                    options: ['A', 'B'],
                    channelId: 'c1',
                    messageId: 'm2',
                    endTime: Date.now() - 1000
                }]
            }
        };

        const send = vi.fn(async () => undefined);
        const edit = vi.fn(async () => undefined);
        const message = {
            reactions: { cache: new Map([['1', { count: 2 }], ['2', { count: 1 }]]) },
            embeds: [{ fields: [] }],
            edit
        };
        const channel = {
            isTextBased: () => true,
            messages: { fetch: vi.fn(async () => message) },
            send
        };
        const guild = { channels: { fetch: vi.fn(async () => channel) } };
        const client = { guilds: { fetch: vi.fn(async () => guild) } };

        await checkPolls(client as never);

        expect(send).toHaveBeenCalledTimes(1);
        expect(store.polls['g1']?.active).toHaveLength(0);
    });
});
