import { describe, it, expect } from 'vitest';
import { createPinnedLookup, isPrivateIp, resolvePublicIps } from '../../src/core/pluginDownloader.js';

describe('pluginDownloader DNS pinning', () => {
    it('pinned lookup returns validated address instead of performing fresh DNS', async () => {
        const lookup = createPinnedLookup(['93.184.216.34']);
        const result = await new Promise<{ address: string; family: number }>((resolve, reject) => {
            lookup('example.com', {}, (err, address, family) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ address, family });
            });
        });
        expect(result.address).toBe('93.184.216.34');
        expect(result.family).toBe(4);
    });

    it('pinned lookup preserves IPv6 validated address', async () => {
        const lookup = createPinnedLookup(['2606:2800:220:1:248:1893:25c8:1946']);
        const result = await new Promise<{ address: string; family: number }>((resolve, reject) => {
            lookup('example.com', {}, (err, address, family) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ address, family });
            });
        });
        expect(result.address).toBe('2606:2800:220:1:248:1893:25c8:1946');
        expect(result.family).toBe(6);
    });

    it('rejects DNS results that resolve to private addresses (rebinding target)', async () => {
        await expect(resolvePublicIps('127.0.0.1')).rejects.toThrow(/private|internal/i);
        await expect(resolvePublicIps('10.0.0.1')).rejects.toThrow(/private|internal/i);
    });

    it('treats expanded reserved ranges as private/internal', () => {
        expect(isPrivateIp('224.0.0.1')).toBe(true);
        expect(isPrivateIp('255.255.255.255')).toBe(true);
        expect(isPrivateIp('198.18.0.1')).toBe(true);
        expect(isPrivateIp('203.0.113.10')).toBe(true);
        expect(isPrivateIp('::1')).toBe(true);
        expect(isPrivateIp('ff02::1')).toBe(true);
        expect(isPrivateIp('2001:db8::1')).toBe(true);
        expect(isPrivateIp('64:ff9b::1')).toBe(true);
        expect(isPrivateIp('8.8.8.8')).toBe(false);
    });
});
