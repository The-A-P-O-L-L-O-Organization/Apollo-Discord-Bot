// Unified PG/SQLite interface with adapter pattern
import { config } from '../config/config.js';
import { getDb, resolveSqliteDataDir, resolveSqliteFilename, runMigrations } from '../db/knex.js';
import { decryptFields, encryptFields } from './encryption.js';
import { SENSITIVE_GUILD_FIELDS, SENSITIVE_USER_FIELDS } from '../db/adapter.js';
import SqliteDatabase from 'better-sqlite3';
import { validateGuildData, validateUserData, type GuildConfig, type UserConfig, type GlobalConfig } from '../db/schemas.js';

export type { UserConfig, GuildConfig, GlobalConfig };

let _testMigrationsReady: Promise<void> | null = null;
async function ensureTestMigrations(): Promise<void> {
    if (!_testMigrationsReady) {
        _testMigrationsReady = runMigrations().catch((err: unknown) => {
            _testMigrationsReady = null;
            throw err;
        });
    }
    await _testMigrationsReady;
}

const USE_PG = config.database.type === 'postgres';

let _pgAdapter: DbAdapter | null = null;
let _sqliteDb: SqliteDatabase.Database | null = null;
let _adapterPromise: Promise<AdapterHandle> | null = null;

interface DbAdapter {
    getGuildData: (store: string, guildId: string) => Promise<GuildConfig>;
    setGuildData: (store: string, guildId: string, data: GuildConfig) => Promise<void>;
    updateGuildData: (store: string, guildId: string, updater: (data: GuildConfig) => GuildConfig) => Promise<GuildConfig>;
    getAllGuildData: (store: string) => Promise<{ guildId: string; data: GuildConfig }[]>;
    getUserData: (store: string, guildId: string, userId: string) => Promise<UserConfig | undefined>;
    setUserData: (store: string, guildId: string, userId: string, data: UserConfig) => Promise<void>;
    updateUserData: (store: string, guildId: string, userId: string, updater: (data: UserConfig) => UserConfig) => Promise<UserConfig>;
    getAllUserData: (store: string, guildId: string) => Promise<{ userId: string; data: UserConfig }[]>;
    getData: (store: string) => Promise<GlobalConfig>;
    setData: (store: string, data: GlobalConfig) => Promise<void>;
}

type AdapterHandle = DbAdapter | { db: SqliteDatabase.Database };

async function getAdapter(): Promise<AdapterHandle> {
    if (_adapterPromise) { return _adapterPromise; }
    _adapterPromise = _initAdapter().catch((err: unknown) => {
        _adapterPromise = null;
        throw err;
    });
    return _adapterPromise;
}

async function _initAdapter(): Promise<AdapterHandle> {
    if (USE_PG) {
        const { createAdapter, getGuildData, setGuildData, updateGuildData, updateUserData,
            getAllGuildData, getUserData, setUserData, getAllUserData,
            getData, setData } = await import('../db/adapter.js');
        const { getDb } = await import('../db/knex.js');
        createAdapter(getDb());
        _pgAdapter = { getGuildData, setGuildData, updateGuildData, updateUserData,
            getAllGuildData, getUserData, setUserData, getAllUserData,
            getData, setData };
        return _pgAdapter;
    }

    const path = (await import('path')).default;
    const { existsSync, mkdirSync, chmodSync } = await import('fs');
    const DATA_DIR = resolveSqliteDataDir();
    if (!existsSync(DATA_DIR)) { mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }); }
    try { chmodSync(DATA_DIR, 0o700); } catch { /* non-POSIX/unsupported */ }

    const dbPath = resolveSqliteFilename();
    const db = new SqliteDatabase(dbPath);
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try { if (existsSync(p)) chmodSync(p, 0o600); } catch { /* non-POSIX/unsupported */ }
    }

    db.pragma('journal_mode = WAL');
    db.pragma('wal_autocheckpoint = 1000');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
        try { if (existsSync(p)) chmodSync(p, 0o600); } catch { /* non-POSIX/unsupported */ }
    }

    db.exec(`
        CREATE TABLE IF NOT EXISTS guild_store (
        store TEXT NOT NULL, guild_id TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (store, guild_id));
        CREATE TABLE IF NOT EXISTS guild_user_store (
        store TEXT NOT NULL, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
        data TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (store, guild_id, user_id));`);

    _sqliteDb = db;
    return { db };
}

function deserialize(value: string): Record<string, unknown> {
    try { return JSON.parse(value); } catch { return {}; }
}

function serialize(value: unknown): string {
    return JSON.stringify(value);
}

export async function getGuildData(store: string, guildId: string): Promise<GuildConfig> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).getGuildData(store, guildId); }
    const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
    if (isTest && config.database.type === 'sqlite') {
        await ensureTestMigrations();
        const db = getDb();
        const row = await db('guild_store')
            .select('data')
            .where({ store, guild_id: guildId })
            .first();
        try {
            const raw = row ? (JSON.parse(row.data as string) as Record<string, unknown>) : {};
            const decrypted = await decryptFields(raw, SENSITIVE_GUILD_FIELDS);
            return validateGuildData(store, decrypted as Record<string, unknown>);
        } catch { return {}; }
    }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    const row = db.prepare('SELECT data FROM guild_store WHERE store = ? AND guild_id = ?').get(store, guildId) as { data: string } | undefined;
    if (!row) { return {}; }
    const decrypted = await decryptFields(deserialize(row.data), SENSITIVE_GUILD_FIELDS);
    return validateGuildData(store, decrypted as Record<string, unknown>);
}

export async function setGuildData(store: string, guildId: string, data: GuildConfig): Promise<void> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).setGuildData(store, guildId, data); }
    const validated = validateGuildData(store, data);
    const encrypted = await encryptFields(validated as Record<string, unknown>, SENSITIVE_GUILD_FIELDS);
    const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
    if (isTest && config.database.type === 'sqlite') {
        await ensureTestMigrations();
        const db = getDb();
        await db.raw(
            'INSERT INTO guild_store (store, guild_id, data) VALUES (?, ?, ?) ON CONFLICT(store, guild_id) DO UPDATE SET data = excluded.data',
            [store, guildId, JSON.stringify(encrypted)]
        );
        return;
    }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    db.prepare('INSERT INTO guild_store (store, guild_id, data) VALUES (?, ?, ?) ON CONFLICT(store, guild_id) DO UPDATE SET data = excluded.data')
        .run(store, guildId, serialize(encrypted));
}

export async function updateGuildData(store: string, guildId: string, updater: (data: GuildConfig) => GuildConfig): Promise<GuildConfig> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).updateGuildData(store, guildId, updater); }
    const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
    if (!USE_PG && !isTest) {
        const { db } = await getAdapter() as { db: SqliteDatabase.Database };
        return db.transaction(() => {
            const row = db.prepare('SELECT data FROM guild_store WHERE store = ? AND guild_id = ?').get(store, guildId) as { data: string } | undefined;
            const current = row ? validateGuildData(store, deserialize(row.data)) : {};
            const next = updater(current);
            db.prepare('INSERT INTO guild_store (store, guild_id, data) VALUES (?, ?, ?) ON CONFLICT(store, guild_id) DO UPDATE SET data = excluded.data')
                .run(store, guildId, serialize(next));
            return next;
        })();
    }
    const current = await getGuildData(store, guildId);
    const next = updater(current);
    await setGuildData(store, guildId, next);
    return next;
}

export async function updateUserData(store: string, guildId: string, userId: string, updater: (data: UserConfig) => UserConfig): Promise<UserConfig> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).updateUserData(store, guildId, userId, updater); }
    const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
    if (!USE_PG && !isTest) {
        const { db } = await getAdapter() as { db: SqliteDatabase.Database };
        return db.transaction(() => {
            const row = db.prepare('SELECT data FROM guild_user_store WHERE store = ? AND guild_id = ? AND user_id = ?').get(store, guildId, userId) as { data: string } | undefined;
            const current = row ? validateUserData(store, deserialize(row.data)) : {};
            const next = updater(current as UserConfig);
            db.prepare('INSERT INTO guild_user_store (store, guild_id, user_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(store, guild_id, user_id) DO UPDATE SET data = excluded.data')
                .run(store, guildId, userId, serialize(next));
            return next;
        })();
    }
    const current = await getUserData(store, guildId, userId) ?? {};
    const next = updater(current as UserConfig);
    await setUserData(store, guildId, userId, next);
    return next;
}

export async function appendToGuildArray(store: string, guildId: string, key: string, item: unknown): Promise<void> {
    await updateGuildData(store, guildId, (data: Record<string, unknown>) => {
        const existing = data[key];
        const arr: unknown[] = Array.isArray(existing) ? existing : [];
        arr.push(item);
        data[key] = arr;
        return data;
    });
}

export async function removeFromGuildArray(store: string, guildId: string, key: string, predicate: (item: unknown) => boolean): Promise<number> {
    let removed = 0;
    await updateGuildData(store, guildId, (data: Record<string, unknown>) => {
        const existing = data[key];
        if (!Array.isArray(existing)) { return data; }
        const before = existing.length;
        const next = existing.filter((item) => !predicate(item));
        data[key] = next;
        removed = before - next.length;
        return data;
    });
    return removed;
}

export async function getAllGuildData(store: string): Promise<{ guildId: string; data: GuildConfig }[]> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).getAllGuildData(store); }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    const rows = db.prepare('SELECT guild_id, data FROM guild_store WHERE store = ? AND guild_id != ?').all(store, '__global__') as { guild_id: string; data: string }[];
    return Promise.all(rows.map(async (r) => ({
        guildId: r.guild_id,
        data: validateGuildData(store, (await decryptFields(deserialize(r.data), SENSITIVE_GUILD_FIELDS)) as Record<string, unknown>),
    })));
}

export async function getAllGuildIds(store: string): Promise<string[]> {
    if (USE_PG) {
        const { getAllGuildData } = await import('../db/adapter.js');
        const data = await getAllGuildData(store);
        return data.map(d => d.guildId);
    }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    const rows = db.prepare('SELECT guild_id FROM guild_store WHERE store = ? AND guild_id != ?').all(store, '__global__') as { guild_id: string }[];
    return rows.map(r => r.guild_id);
}

export async function getUserData(store: string, guildId: string, userId: string): Promise<UserConfig | undefined> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).getUserData(store, guildId, userId); }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    const row = db.prepare('SELECT data FROM guild_user_store WHERE store = ? AND guild_id = ? AND user_id = ?').get(store, guildId, userId) as { data: string } | undefined;
    if (!row) { return undefined; }
    const decrypted = await decryptFields(deserialize(row.data), SENSITIVE_USER_FIELDS);
    return validateUserData(store, decrypted as Record<string, unknown>);
}

export async function setUserData(store: string, guildId: string, userId: string, data: UserConfig): Promise<void> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).setUserData(store, guildId, userId, data); }
    const validated = validateUserData(store, data);
    const encrypted = await encryptFields(validated as Record<string, unknown>, SENSITIVE_USER_FIELDS);
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    db.prepare('INSERT INTO guild_user_store (store, guild_id, user_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(store, guild_id, user_id) DO UPDATE SET data = excluded.data')
        .run(store, guildId, userId, serialize(encrypted));
}

export async function appendToUserArray(store: string, guildId: string, userId: string, item: unknown): Promise<void> {
    await updateUserData(store, guildId, userId, (data: UserConfig) => {
        const existing = data;
        const arr: unknown[] = Array.isArray(existing) ? [...existing] : [item];
        return arr as unknown as UserConfig;
    });
}

export async function removeFromUserArray(store: string, guildId: string, userId: string, predicate: (item: unknown) => boolean): Promise<number> {
    let removed = 0;
    await updateUserData(store, guildId, userId, (data: UserConfig) => {
        const existing = data;
        if (!Array.isArray(existing)) { return existing; }
        const before = existing.length;
        const next = existing.filter((item) => !predicate(item));
        removed = before - next.length;
        return next as unknown as UserConfig;
    });
    return removed;
}

export async function getAllUserData(store: string, guildId: string): Promise<{ userId: string; data: UserConfig }[]> {
    if (USE_PG) { return (await getAdapter() as DbAdapter).getAllUserData(store, guildId); }
    const { db } = await getAdapter() as { db: SqliteDatabase.Database };
    const rows = db.prepare('SELECT user_id, data FROM guild_user_store WHERE store = ? AND guild_id = ?').all(store, guildId) as { user_id: string; data: string }[];
    return Promise.all(rows.map(async (r) => ({
        userId: r.user_id,
        data: validateUserData(store, (await decryptFields(deserialize(r.data), SENSITIVE_USER_FIELDS)) as Record<string, unknown>),
    })));
}

export async function getData(store: string): Promise<GlobalConfig> {
    return getGuildData(store, '__global__') as Promise<GlobalConfig>;
}

export async function setData(store: string, data: GlobalConfig): Promise<void> {
    return setGuildData(store, '__global__', data as GuildConfig);
}

export async function updateData(store: string, updater: (data: GlobalConfig) => GlobalConfig): Promise<GlobalConfig> {
    return updateGuildData(store, '__global__', updater);
}

export function generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
}

export async function ensureSubDir(subdir: string): Promise<string> {
    const path = (await import('path')).default;
    const { fileURLToPath } = await import('url');
    const { existsSync, mkdirSync } = await import('fs');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../data');
    const subdirPath = path.join(DATA_DIR, subdir);
    if (!existsSync(subdirPath)) { mkdirSync(subdirPath, { recursive: true }); }
    return subdirPath;
}

export async function writeToSubDir(subdir: string, filename: string, data: unknown): Promise<void> {
    const path = (await import('path')).default;
    const { writeFileSync } = await import('fs');
    const subdirPath = await ensureSubDir(subdir);
    const filePath = path.join(subdirPath, filename);
    writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export async function close(): Promise<void> {
    if (!USE_PG && _sqliteDb) {
        _sqliteDb.close();
        _sqliteDb = null;
    }
    if (USE_PG) {
        const { closeDb } = await import('../db/knex.js');
        await closeDb();
    }
    _pgAdapter = null;
    _adapterPromise = null;
    return Promise.resolve();
}

// Periodic WAL checkpoint for SQLite (call from main process)
let _walCheckpointInterval: NodeJS.Timeout | null = null;

export function startWalCheckpointInterval(intervalMs = 5 * 60 * 1000): void {
    if (_walCheckpointInterval) { return; }
    if (USE_PG) { return; } // Only for SQLite

    _walCheckpointInterval = setInterval(() => {
        if (_sqliteDb) {
            try {
                _sqliteDb.pragma('wal_checkpoint(TRUNCATE)');
            } catch (err) {
                void import('./logger.js').then(({ logger }) => {
                    logger.warn({ err: err as Error }, '[DB] WAL checkpoint failed');
                }).catch(err => {
                    void import('./logger.js').then(({ logger }) => {
                        logger.warn({ err: err as Error }, '[DB] WAL checkpoint failed (logger import error)');
                    }).catch(() => { /* logger unavailable */ });
                });
            }
        }
    }, intervalMs);

    // Don't prevent process exit
    _walCheckpointInterval.unref();
}

export function stopWalCheckpointInterval(): void {
    if (_walCheckpointInterval) {
        clearInterval(_walCheckpointInterval);
        _walCheckpointInterval = null;
    }
}