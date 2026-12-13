import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';

const { dnsLookup, httpsRequest } = vi.hoisted(() => ({
    dnsLookup: vi.fn(),
    httpsRequest: vi.fn()
}));

vi.mock('node:dns', () => ({
    lookup: dnsLookup
}));

vi.mock('node:https', () => ({
    default: { request: httpsRequest }
}));

import { downloadPluginArchive } from '../../src/core/pluginDownloader.js';

describe('pluginDownloader pinned default fetch path', () => {
    beforeEach(() => {
        dnsLookup.mockReset();
        httpsRequest.mockReset();
    });

    it('uses validated resolved IP for connection while preserving TLS SNI/host', async () => {
        dnsLookup.mockImplementation((_hostname: string, _opts: unknown, cb: (err: Error | null, addresses: Array<{ address: string; family: number }>) => void) => {
            cb(null, [{ address: '93.184.216.34', family: 4 }]);
        });

        httpsRequest.mockImplementation((_url: URL, options: Record<string, unknown>, cb: (res: EventEmitter & { statusCode: number; statusMessage: string; headers: Record<string, string> }) => void) => {
            const res = new EventEmitter() as EventEmitter & { statusCode: number; statusMessage: string; headers: Record<string, string> };
            res.statusCode = 200;
            res.statusMessage = 'OK';
            res.headers = { 'content-type': 'application/zip' };
            process.nextTick(() => {
                cb(res);
                res.emit('data', Buffer.from('PK\x03\x04'));
                res.emit('end');
            });
            const req = new EventEmitter() as EventEmitter & { end: () => void };
            req.end = () => undefined;
            return req;
        });

        const result = await downloadPluginArchive('https://example.com/plugin.zip', {
            skipDnsCheck: false,
            maxBytes: 1024
        });

        expect(dnsLookup).toHaveBeenCalled();
        expect(httpsRequest).toHaveBeenCalledTimes(1);
        const [, options] = httpsRequest.mock.calls[0] as [URL, Record<string, unknown>];
        expect(options['servername']).toBe('example.com');
        expect(options['headers']).toEqual(expect.objectContaining({ host: 'example.com' }));

        const lookup = options['lookup'] as (hostname: string, options: unknown, cb: (err: Error | null, address: string, family: number) => void) => void;
        const pinned = await new Promise<{ address: string; family: number }>((resolve, reject) => {
            lookup('example.com', {}, (err, address, family) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve({ address, family });
            });
        });
        expect(pinned.address).toBe('93.184.216.34');
        expect(result.buffer).toBeInstanceOf(Buffer);
    });
});
