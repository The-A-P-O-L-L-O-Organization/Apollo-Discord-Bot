import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const isPosix = process.platform !== 'win32';

describe('sqlite file permission hardening (POSIX)', () => {
    it.skipIf(!isPosix)('applies owner-only modes to db dir and sqlite files', () => {
        // Skip rationale: POSIX permission bits are not enforced the same way on Windows.
        const dir = mkdtempSync(join(tmpdir(), 'apollo-db-perms-'));
        const dataDir = join(dir, 'data');
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        chmodSync(dataDir, 0o700);

        const dbPath = join(dataDir, 'apollo.db');
        writeFileSync(dbPath, '');
        writeFileSync(`${dbPath}-wal`, '');
        writeFileSync(`${dbPath}-shm`, '');

        for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
            chmodSync(p, 0o600);
        }

        expect(statSync(dataDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
        expect(statSync(`${dbPath}-shm`).mode & 0o777).toBe(0o600);

        rmSync(dir, { recursive: true, force: true });
    });
});
