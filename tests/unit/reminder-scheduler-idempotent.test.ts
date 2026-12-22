import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client } from 'discord.js';

vi.mock('../../src/utils/db.js', () => ({
    getData: vi.fn(),
    setData: vi.fn(),
    updateData: vi.fn()
}));

import { getData, setData, updateData } from '../../src/utils/db.js';
import { checkReminders } from '../../src/utils/reminderScheduler.js';

const mockGetData = vi.mocked(getData);
const mockSetData = vi.mocked(setData);
const mockUpdateData = vi.mocked(updateData);

function createMockClient(dmImpl?: () => Promise<unknown>, channelSendImpl?: () => Promise<unknown>) {
    const dmSend = vi.fn(() => dmImpl ? dmImpl() : Promise.resolve({}));
    const channelSend = vi.fn(() => channelSendImpl ? channelSendImpl() : Promise.resolve({}));
    const channel = { isTextBased: () => true, send: channelSend };
    return {
        client: {
            users: { fetch: vi.fn(() => Promise.resolve({ send: dmSend })) },
            channels: { fetch: vi.fn(() => Promise.resolve(channel)) }
        } as unknown as Client,
        dmSend,
        channelSend
    };
}

describe('reminderScheduler idempotency', () => {
    let store: Record<string, unknown>;

    beforeEach(() => {
        vi.resetAllMocks();
        store = { reminders: [] };
        mockUpdateData.mockImplementation(async (_key: string, updater: (data: unknown) => unknown) => {
            store = updater(structuredClone(store)) as Record<string, unknown>;
            return store;
        });
        mockGetData.mockImplementation(async () => structuredClone(store) as never);
    });

    it('claims due reminders in the database before sending', async () => {
        const now = Date.now();
        const due = { id: 'r1', userId: 'u1', channelId: 'c1', message: 'hello', remindAt: now - 1000, createdAt: now - 5000 };
        const future = { id: 'r2', userId: 'u1', channelId: 'c1', message: 'later', remindAt: now + 60000, createdAt: now - 5000 };
        store = { reminders: [due, future] };

        const { client, dmSend } = createMockClient();
        await checkReminders(client);

        expect(mockUpdateData).toHaveBeenCalled();
        expect(dmSend).toHaveBeenCalledTimes(1);
        const reminders = (store as { reminders: Array<Record<string, unknown>> }).reminders;
        expect(reminders).toHaveLength(1);
        expect(reminders[0]?.['id']).toBe('r2');
        expect(mockUpdateData.mock.invocationCallOrder[0]).toBeLessThan(
            dmSend.mock.invocationCallOrder[0] ?? 0
        );
        expect(mockSetData).not.toHaveBeenCalled();
    });

    it('does not re-send claimed reminders on the next run', async () => {
        const now = Date.now();
        const due = { id: 'r1', userId: 'u1', channelId: 'c1', message: 'hello', remindAt: now - 1000, createdAt: now - 5000 };
        store = { reminders: [due] };

        const { client, dmSend } = createMockClient();
        await checkReminders(client);
        await checkReminders(client);

        expect(dmSend).toHaveBeenCalledTimes(1);
    });

    it('falls back to the channel when the DM fails and does not requeue', async () => {
        const now = Date.now();
        const due = { id: 'r1', userId: 'u1', channelId: 'c1', message: 'hello', remindAt: now - 1000, createdAt: now - 5000 };
        store = { reminders: [due] };

        const { client, dmSend, channelSend } = createMockClient(() => Promise.reject(new Error('DMs closed')));
        await checkReminders(client);

        expect(dmSend).toHaveBeenCalledTimes(1);
        expect(channelSend).toHaveBeenCalledTimes(1);
        expect((store as { reminders: unknown[] }).reminders).toEqual([]);
    });

    it('requeues the reminder when all delivery paths fail', async () => {
        const now = Date.now();
        const due = { id: 'r1', userId: 'u1', channelId: 'c1', message: 'hello', remindAt: now - 1000, createdAt: now - 5000 };
        store = { reminders: [due] };

        const { client, channelSend } = createMockClient(
            () => Promise.reject(new Error('DMs closed')),
            () => Promise.reject(new Error('Missing access'))
        );
        await checkReminders(client);

        expect(channelSend).toHaveBeenCalledTimes(1);
        const reminders = (store as { reminders: Array<Record<string, unknown>> }).reminders;
        expect(reminders).toHaveLength(1);
        expect(reminders[0]?.['id']).toBe('r1');
        expect(reminders[0]?.['claimedAt']).toBeUndefined();
        expect(reminders[0]?.['claimId']).toBeUndefined();
        expect(typeof reminders[0]?.['attempts']).toBe('number');
    });

    it('does nothing when no client is available', async () => {
        store = { reminders: [{ id: 'r1', remindAt: 1 }] };

        await checkReminders(undefined);

        expect(mockGetData).not.toHaveBeenCalled();
        expect(mockSetData).not.toHaveBeenCalled();
        expect(mockUpdateData).not.toHaveBeenCalled();
    });
});
