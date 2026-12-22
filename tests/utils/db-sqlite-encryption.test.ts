import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import SqliteDatabase from 'better-sqlite3';
import { getDb, runMigrations } from '../../src/db/knex.js';
import { resolveSqliteFilename } from '../../src/db/knex.js';
import { getGuildData, getUserData, setGuildData, setUserData } from '../../src/utils/db.js';

describe('SQLite db bridge encryption parity', () => {
    const originalKey = process.env['ENCRYPTION_KEY'];
    const testKey = crypto.randomBytes(32).toString('base64');

    beforeAll(async () => {
        process.env['ENCRYPTION_KEY'] = testKey;
        await runMigrations();
    });

    afterAll(() => {
        if (originalKey === undefined) {
            delete process.env['ENCRYPTION_KEY'];
        } else {
            process.env['ENCRYPTION_KEY'] = originalKey;
        }
    });

    it('encrypts sensitive guild fields at rest and decrypts on read', async () => {
        const store = 'enc_guild_store';
        const guildId = 'guild-enc-1';
        await setGuildData(store, guildId, { token: 'super-secret-token', name: 'visible' });

        const db = getDb();
        const row = await db('guild_store').select('data').where({ store, guild_id: guildId }).first();
        const raw = JSON.parse(String((row as { data: string }).data)) as Record<string, unknown>;
        expect(raw['name']).toBe('visible');
        expect(raw['token']).not.toBe('super-secret-token');
        expect(typeof raw['token']).toBe('string');

        const read = await getGuildData(store, guildId);
        expect((read as Record<string, unknown>)['token']).toBe('super-secret-token');
        expect((read as Record<string, unknown>)['name']).toBe('visible');
    });

    it('encrypts sensitive user fields at rest and decrypts on read', async () => {
        const store = 'enc_user_store';
        const guildId = 'guild-enc-2';
        const userId = 'user-enc-1';
        await setUserData(store, guildId, userId, { access_token: 'user-secret', level: 3 });

        const db = new SqliteDatabase(resolveSqliteFilename());
        try {
            const row = db.prepare('SELECT data FROM guild_user_store WHERE store = ? AND guild_id = ? AND user_id = ?').get(store, guildId, userId) as { data: string } | undefined;
            const raw = JSON.parse(String(row?.data)) as Record<string, unknown>;
            expect(raw['level']).toBe(3);
            expect(raw['access_token']).not.toBe('user-secret');
        } finally {
            db.close();
        }

        const read = await getUserData(store, guildId, userId);
        expect((read as Record<string, unknown> | undefined)?.['access_token']).toBe('user-secret');
        expect((read as Record<string, unknown> | undefined)?.['level']).toBe(3);
    });

    it('reads legacy plaintext sensitive fields for backward compatibility', async () => {
        const store = 'enc_legacy_store';
        const guildId = 'guild-legacy-1';
        const db = getDb();
        await db.raw(
            'INSERT INTO guild_store (store, guild_id, data) VALUES (?, ?, ?) ON CONFLICT(store, guild_id) DO UPDATE SET data = excluded.data',
            [store, guildId, JSON.stringify({ token: 'legacy-plain', ok: true })]
        );

        const read = await getGuildData(store, guildId);
        expect((read as Record<string, unknown>)['token']).toBe('legacy-plain');
        expect((read as Record<string, unknown>)['ok']).toBe(true);
    });
});
