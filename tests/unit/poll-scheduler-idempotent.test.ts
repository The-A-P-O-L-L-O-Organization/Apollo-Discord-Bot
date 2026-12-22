import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client } from 'discord.js';

vi.mock('../../src/utils/db.js', () => ({
    getData: vi.fn(),
    setData: vi.fn(),
    updateData: vi.fn()
}));

import { getData, setData, updateData } from '../../src/utils/db.js';
import { checkPolls } from '../../src/utils/pollScheduler.js';

const mockGetData = vi.mocked(getData);
const mockSetData = vi.mocked(setData);
const mockUpdateData = vi.mocked(updateData);

function createMockChannel(sendImpl?: () => Promise<unknown>) {
    const send = vi.fn(() => sendImpl ? sendImpl() : Promise.resolve({}));
    return {
        channel: {
            isTextBased: () => true,
            messages: {
                fetch: vi.fn(() => Promise.resolve({
                    reactions: { cache: { get: vi.fn(() => undefined) } },
                    embeds: [],
                    edit: vi.fn(() => Promise.resolve({}))
                }))
            },
            send
        },
        send
    };
}

function createMockClient(channel: unknown) {
    return {
        guilds: {
            fetch: vi.fn(() => Promise.resolve({
                channels: { fetch: vi.fn(() => Promise.resolve(channel)) }
            }))
        }
    } as unknown as Client;
}

describe('pollScheduler idempotency', () => {
    let store: Record<string, unknown>;

    beforeEach(() => {
        vi.resetAllMocks();
        store = {};
        mockUpdateData.mockImplementation(async (_key: string, updater: (data: unknown) => unknown) => {
            store = updater(structuredClone(store)) as Record<string, unknown>;
            return store;
        });
        mockGetData.mockImplementation(async () => structuredClone(store) as never);
    });

    it('claims expired polls in the database before tallying', async () => {
        const now = Date.now();
        const expired = { id: 'p1', question: 'Q?', options: ['A', 'B'], channelId: 'c1', messageId: 'm1', endTime: now - 1000 };
        const active = { id: 'p2', question: 'Q2?', options: ['A'], channelId: 'c1', messageId: 'm2', endTime: now + 60000 };
        store = { g1: { active: [expired, active] } };

        const { channel, send } = createMockChannel();
        await checkPolls(createMockClient(channel));

        expect(send).toHaveBeenCalledTimes(1);
        expect(mockUpdateData).toHaveBeenCalled();
        const current = (store as { g1: { active: Array<Record<string, unknown>> } }).g1.active;
        expect(current).toHaveLength(1);
        expect(current[0]?.['id']).toBe('p2');
        expect(mockUpdateData.mock.invocationCallOrder[0]).toBeLessThan(
            send.mock.invocationCallOrder[0] ?? 0
        );
        expect(mockSetData).not.toHaveBeenCalled();
    });

    it('does not re-tally claimed polls on the next run', async () => {
        const now = Date.now();
        const expired = { id: 'p1', question: 'Q?', options: ['A', 'B'], channelId: 'c1', messageId: 'm1', endTime: now - 1000 };
        store = { g1: { active: [expired] } };

        const { channel, send } = createMockChannel();
        const client = createMockClient(channel);

        await checkPolls(client);
        await checkPolls(client);

        expect(send).toHaveBeenCalledTimes(1);
    });

    it('treats a deleted poll message as handled without requeueing', async () => {
        const now = Date.now();
        const expired = { id: 'p1', question: 'Q?', options: ['A'], channelId: 'c1', messageId: 'm1', endTime: now - 1000 };
        store = { g1: { active: [expired] } };

        const channel = {
            isTextBased: () => true,
            messages: { fetch: vi.fn(() => Promise.reject(new Error('Unknown Message'))) },
            send: vi.fn()
        };
        await checkPolls(createMockClient(channel));

        expect(channel.send).not.toHaveBeenCalled();
        expect((store as { g1: { active: unknown[] } }).g1.active).toEqual([]);
    });

    it('requeues the poll when posting results fails', async () => {
        const now = Date.now();
        const expired = { id: 'p1', question: 'Q?', options: ['A'], channelId: 'c1', messageId: 'm1', endTime: now - 1000 };
        store = { g1: { active: [expired] } };

        const { channel, send } = createMockChannel(() => Promise.reject(new Error('Missing access')));
        await checkPolls(createMockClient(channel));

        expect(send).toHaveBeenCalledTimes(1);
        const current = (store as { g1: { active: Array<Record<string, unknown>> } }).g1.active;
        expect(current).toHaveLength(1);
        expect(current[0]?.['id']).toBe('p1');
        expect(current[0]?.['claimedAt']).toBeUndefined();
        expect(current[0]?.['claimId']).toBeUndefined();
        expect(typeof current[0]?.['attempts']).toBe('number');
    });

    it('does nothing when no client is available', async () => {
        store = { g1: { active: [{ id: 'p1', endTime: 1 }] } };

        await checkPolls(undefined);

        expect(mockGetData).not.toHaveBeenCalled();
        expect(mockSetData).not.toHaveBeenCalled();
        expect(mockUpdateData).not.toHaveBeenCalled();
    });
});
