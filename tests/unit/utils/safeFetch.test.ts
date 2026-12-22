import { describe, it, expect } from 'vitest';
import { safeFetch } from '../../../src/utils/safeFetch.js';

describe('safeFetch', () => {
    it('should reject non-https URLs', async () => {
        await expect(safeFetch('http://example.com/')).rejects.toThrow(/https/i);
    });

    it('should reject URLs resolving to private IPs', async () => {
        await expect(safeFetch('https://localhost/')).rejects.toThrow(/private|internal|localhost/i);
    });

    it('should enforce a response size cap', async () => {
        const big = Buffer.alloc(1024);
        const fetchImpl = (async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { get: () => 'application/octet-stream' },
            url: 'https://example.com/big',
            arrayBuffer: async () => big
        })) as unknown as typeof fetch;
        await expect(safeFetch('https://example.com/big', { maxBytes: 512, fetchImpl }))
            .rejects.toThrow(/too large|exceeds/i);
    });

    it('should abort on timeout', async () => {
        const fetchImpl = (async (_url: string, opts: { signal: AbortSignal }) => {
            return new Promise((_, reject) => {
                const timer = setTimeout(() => reject(new Error('timeout')), 200);
                opts.signal.addEventListener('abort', () => {
                    clearTimeout(timer);
                    reject(new Error('aborted'));
                });
            });
        }) as unknown as typeof fetch;
        await expect(safeFetch('https://example.com/slow', { timeoutMs: 50, fetchImpl }))
            .rejects.toThrow();
    });

    it('should return buffer and content-type for valid responses', async () => {
        const chunk = Buffer.from('hello');
        const fetchImpl = (async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { get: (name: string) => name === 'content-type' ? 'text/plain' : null },
            url: 'https://example.com/',
            arrayBuffer: async () => chunk
        })) as unknown as typeof fetch;
        const result = await safeFetch('https://example.com/', { fetchImpl });
        expect(result.buffer).toEqual(chunk);
        expect(result.contentType).toBe('text/plain');
    });

    it('rejects redirects to private/internal URLs', async () => {
        const fetchImpl = (async () => ({
            ok: false,
            status: 302,
            statusText: 'Found',
            headers: { get: (name: string) => name === 'location' ? 'http://127.0.0.1/secret' : null },
            url: 'https://example.com/start',
            body: null,
            arrayBuffer: async () => Buffer.from('')
        })) as unknown as typeof fetch;
        await expect(safeFetch('https://example.com/start', { fetchImpl, skipDnsCheck: true }))
            .rejects.toThrow(/Only HTTPS URLs are allowed|private|internal/i);
    });

    it('rejects oversized streamed bodies without trusting content-length only', async () => {
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encoder.encode('hello'));
                controller.enqueue(encoder.encode('world'));
                controller.close();
            }
        });
        const fetchImpl = (async () => ({
            ok: true,
            status: 200,
            statusText: 'OK',
            headers: { get: () => 'application/octet-stream' },
            url: 'https://example.com/stream',
            body: stream,
            arrayBuffer: async () => Buffer.from('helloworld')
        })) as unknown as typeof fetch;
        await expect(safeFetch('https://example.com/stream', { maxBytes: 5, fetchImpl, skipDnsCheck: true }))
            .rejects.toThrow(/exceeds|too large/i);
    });

});
