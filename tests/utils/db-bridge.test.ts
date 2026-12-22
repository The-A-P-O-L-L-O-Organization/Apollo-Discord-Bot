import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
    appendToGuildArray,
    generateId,
    getData,
    getGuildData,
    getUserData,
    removeFromGuildArray,
    setData,
    setGuildData,
    setUserData
} from '../../src/utils/db.js';
import { resolveSqliteDataDir, resolveSqliteFilename } from '../../src/db/knex.js';

describe('DB bridge (utils/db.js)', () => {
    it('should export all expected functions as async', async () => {
        const db = await import('../../src/utils/db.js');
        const fns = [
            'getGuildData',
            'setGuildData',
            'updateGuildData',
            'appendToGuildArray',
            'removeFromGuildArray',
            'getAllGuildData',
            'getUserData',
            'setUserData',
            'appendToUserArray',
            'removeFromUserArray',
            'getAllUserData',
            'getData',
            'setData',
            'generateId'
        ];
        for (const fn of fns) {
            expect(typeof db[fn as keyof typeof db]).toBe('function');
        }
    });

    it('should have close function', async () => {
        const db = await import('../../src/utils/db.js');
        expect(typeof db.close).toBe('function');
    });

    it('generateId returns unique non-empty ids', () => {
        const first = generateId();
        const second = generateId();

        expect(typeof first).toBe('string');
        expect(first.length).toBeGreaterThan(0);
        expect(typeof second).toBe('string');
        expect(second.length).toBeGreaterThan(0);
        expect(first).not.toBe(second);
    });

    it('round-trips guild data through the isolated migrated DB', async () => {
        const store = 'bridge_guild_store';
        const guildId = 'guild-round-trip';

        expect(await getGuildData(store, guildId)).toEqual({});

        const payload = { enabled: true, count: 2, label: 'ok' };
        await setGuildData(store, guildId, payload);

        await expect(getGuildData(store, guildId)).resolves.toEqual(payload);
    });

    it('appends and removes guild array items', async () => {
        const store = 'bridge_guild_array';
        const guildId = 'guild-array';

        await appendToGuildArray(store, guildId, 'items', { id: 'a' });
        await appendToGuildArray(store, guildId, 'items', { id: 'b' });

        await expect(getGuildData(store, guildId)).resolves.toMatchObject({
            items: [{ id: 'a' }, { id: 'b' }]
        });

        const removed = await removeFromGuildArray(
            store,
            guildId,
            'items',
            (item) => typeof item === 'object' && item !== null && (item as { id?: string }).id === 'a'
        );

        expect(removed).toBe(1);
        await expect(getGuildData(store, guildId)).resolves.toMatchObject({
            items: [{ id: 'b' }]
        });
    });

    it('round-trips user data', async () => {
        const store = 'bridge_user_store_roundtrip';
        const guildId = 'guild-user-roundtrip';
        const userId = `user-roundtrip-${Date.now()}-${Math.random()}`;

        expect(await getUserData(store, guildId, userId)).toBeUndefined();

        await setUserData(store, guildId, userId, { score: 1, name: 'tester' });
        await expect(getUserData(store, guildId, userId)).resolves.toEqual({ score: 1, name: 'tester' });
    });

    it('round-trips global store data', async () => {
        const store = 'bridge_global_store';

        expect(await getData(store)).toEqual({});

        const payload = { hello: 'world', nested: { ok: true } };
        await setData(store, payload);

        await expect(getData(store)).resolves.toEqual(payload);
    });

    it('resolves sqlite data dir to stable project src/data path by default', () => {
        const originalDataDir = process.env['APOLLO_DATA_DIR'];
        const originalSqlitePath = process.env['SQLITE_PATH'];
        const originalSqliteFilename = process.env['SQLITE_FILENAME'];
        delete process.env['APOLLO_DATA_DIR'];
        delete process.env['SQLITE_PATH'];
        delete process.env['SQLITE_FILENAME'];

        try {
            const dataDir = resolveSqliteDataDir();
            const filename = resolveSqliteFilename();
            expect(dataDir).toBe(path.resolve(process.cwd(), 'src', 'data'));
            expect(filename).toBe(path.resolve(process.cwd(), 'src', 'data', 'apollo.db'));
            expect(path.basename(filename)).toBe('apollo.db');
        } finally {
            if (originalDataDir === undefined) delete process.env['APOLLO_DATA_DIR']; else process.env['APOLLO_DATA_DIR'] = originalDataDir;
            if (originalSqlitePath === undefined) delete process.env['SQLITE_PATH']; else process.env['SQLITE_PATH'] = originalSqlitePath;
            if (originalSqliteFilename === undefined) delete process.env['SQLITE_FILENAME']; else process.env['SQLITE_FILENAME'] = originalSqliteFilename;
        }
    });
});
