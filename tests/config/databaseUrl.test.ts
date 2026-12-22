import { afterEach, describe, expect, it, vi } from 'vitest';

describe('database config', () => {
    const original = process.env['DATABASE_URL'];

    afterEach(() => {
        if (original === undefined) delete process.env['DATABASE_URL'];
        else process.env['DATABASE_URL'] = original;
        vi.resetModules();
    });

    it('reads DATABASE_URL into postgres connection config', async () => {
        process.env['DATABASE_URL'] = 'postgresql://apollo:secret@postgres:5432/apollo';
        vi.resetModules();
        const { config } = await import('../../src/config/config.js');
        expect(config.database.postgres.connectionString).toBe('postgresql://apollo:secret@postgres:5432/apollo');
    });
});
