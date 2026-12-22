import { describe, expect, it } from 'vitest';
import { assertEncryptionKey } from '../../src/utils/startupChecks.js';

describe('assertEncryptionKey', () => {
    it('accepts a single valid 32-byte base64 key', () => {
        expect(() => assertEncryptionKey(Buffer.alloc(32, 1).toString('base64'))).not.toThrow();
    });

    it('accepts comma-separated rotated keys when each key is valid', () => {
        const current = Buffer.alloc(32, 2).toString('base64');
        const legacy = Buffer.alloc(32, 3).toString('base64');
        expect(() => assertEncryptionKey(`${current},${legacy}`)).not.toThrow();
    });

    it('rejects empty segments in rotated keys', () => {
        const current = Buffer.alloc(32, 4).toString('base64');
        expect(() => assertEncryptionKey(`${current},`)).toThrow(/empty segment/);
    });
});
