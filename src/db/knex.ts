// Knex Database Configuration - TypeScript migration
// Handles PostgreSQL and SQLite connections with migrations

import type { Knex } from 'knex';
import knex from 'knex';
import { config } from '../config/config.js';
import path from 'path';
import { existsSync, mkdirSync } from 'fs';
import { logger } from '../utils/logger.js';

let _db: Knex | null = null;

export function resolveSqliteDataDir(): string {
    const configured = process.env['APOLLO_DATA_DIR'];
    if (configured && configured.trim().length > 0) {
        return path.resolve(configured);
    }
    return path.resolve(process.cwd(), 'src', 'data');
}

export function resolveSqliteFilename(): string {
    const configured = config.database.sqlite.filename;
    if (configured && configured.trim().length > 0) {
        if (path.isAbsolute(configured)) {
            return configured;
        }
        if (configured.startsWith('./') || configured.startsWith('../')) {
            return path.resolve(process.cwd(), configured);
        }
        return path.join(resolveSqliteDataDir(), configured);
    }
    return path.join(resolveSqliteDataDir(), 'apollo.db');
}

export function getDb(): Knex {
    if (_db) { return _db; }

    const { type, postgres } = config.database;

    if (type === 'postgres') {
        const { host, port, database, user, password, ssl, pool, connectionString } = postgres;
        const connection = connectionString && connectionString.trim().length > 0
            ? { connectionString, ssl }
            : {
                host,
                port,
                database,
                user,
                password,
                ssl
            };
        _db = knex({
            client: 'pg',
            connection,
            pool,
            migrations: {
                directory: new URL('./migrations', import.meta.url).pathname,
                extension: 'js',
                loadExtensions: ['.js']
            }
        });
    } else {
        // Use in-memory database for tests to avoid conflicts
        const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
        if (isTest) {
            _db = knex({
                client: 'better-sqlite3',
                connection: { filename: ':memory:' },
                useNullAsDefault: true,
                acquireConnectionTimeout: 10000,
                pool: { min: 1, max: 1 },
                migrations: {
                    directory: new URL('./migrations', import.meta.url).pathname,
                    extension: 'js',
                    loadExtensions: ['.js']
                }
            });
        } else {
            const dataDir = resolveSqliteDataDir();
            if (!existsSync(dataDir)) { mkdirSync(dataDir, { recursive: true, mode: 0o700 }); }
            _db = knex({
                client: 'better-sqlite3',
                connection: { filename: resolveSqliteFilename() },
                useNullAsDefault: true,
                acquireConnectionTimeout: 10000,
                pool: { min: 1, max: 1 }, // SQLite: single writer
                migrations: {
                    directory: new URL('./migrations', import.meta.url).pathname,
                    extension: 'js',
                    loadExtensions: ['.js']
                }
            });
        }
    }

    return _db;
}

export async function runMigrations(): Promise<void> {
    const db = getDb();
    await db.migrate.latest();
    logger.info('[DB] Migrations up to date');
}

export async function closeDb(): Promise<void> {
    if (_db) {
        await _db.destroy();
        _db = null;
    }
}

// For tests: reset the in-memory SQLite handle so the next getDb() creates a fresh DB.
export async function resetTestDb(): Promise<void> {
    const isTest = process.env['NODE_ENV'] === 'test' || process.env['VITEST'] === 'true';
    if (!isTest) { return; }
    await closeDb();
}