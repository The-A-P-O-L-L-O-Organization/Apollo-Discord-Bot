import { beforeEach, describe, expect, it, vi } from 'vitest';

const store: { reminders: Array<Record<string, unknown>> } = { reminders: [] };

vi.mock('../../src/utils/db.js', () => ({
    getData: vi.fn(async () => ({ reminders: store.reminders.map((r) => ({ ...r })) })),
    updateData: vi.fn(async (_store: string, updater: (data: { reminders: Array<Record<string, unknown>> }) => { reminders: Array<Record<string, unknown>> }) => {
        const next = updater({ reminders: store.reminders.map((r) => ({ ...r })) });
        store.reminders = (next.reminders ?? []).map((r) => ({ ...r }));
        return next;
    }),
    setData: vi.fn(async (_store: string, data: { reminders: Array<Record<string, unknown>> }) => {
        store.reminders = (data.reminders ?? []).map((r) => ({ ...r }));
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
    config: { podId: 'test', reminders: { checkInterval: 30000 } }
}));

import { checkReminders } from '../../src/utils/reminderScheduler.js';

describe('reminder scheduler claim/ack', () => {
    beforeEach(() => {
        store.reminders = [];
        vi.clearAllMocks();
    });

    it('keeps reminder for retry when delivery fails', async () => {
        store.reminders = [{
            id: 'r1',
            userId: 'u1',
            channelId: 'c1',
            message: 'hello',
            remindAt: Date.now() - 1000,
            createdAt: Date.now() - 2000
        }];

        const client = {
            users: { fetch: vi.fn(async () => { throw new Error('dm failed'); }) },
            channels: { fetch: vi.fn(async () => { throw new Error('channel failed'); }) }
        };

        await checkReminders(client as never);

        expect(store.reminders).toHaveLength(1);
        expect(store.reminders[0]?.['id']).toBe('r1');
        expect(store.reminders[0]?.['claimedAt']).toBeUndefined();
        expect(store.reminders[0]?.['claimId']).toBeUndefined();
        expect(typeof store.reminders[0]?.['attempts']).toBe('number');
    });

    it('removes reminder after successful delivery', async () => {
        store.reminders = [{
            id: 'r2',
            userId: 'u2',
            channelId: null,
            message: 'done',
            remindAt: Date.now() - 1000,
            createdAt: Date.now() - 2000
        }];

        const send = vi.fn(async () => undefined);
        const client = {
            users: { fetch: vi.fn(async () => ({ send })) },
            channels: { fetch: vi.fn() }
        };

        await checkReminders(client as never);

        expect(send).toHaveBeenCalledTimes(1);
        expect(store.reminders).toHaveLength(0);
    });
});
