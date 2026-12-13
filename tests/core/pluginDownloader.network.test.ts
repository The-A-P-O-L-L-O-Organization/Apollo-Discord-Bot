import { describe, it, expect } from 'vitest';
import { downloadPluginArchive } from '../../src/core/pluginDownloader.js';

describe('pluginDownloader redirect and DNS rebinding protections', () => {
    it('rejects redirects to private/internal addresses', async () => {
        await expect(downloadPluginArchive('https://8.8.8.8/start.zip', {
            maxRedirects: 2,
            timeoutMs: 2000,
            skipDnsCheck: false,
            fetchImpl: async () => ({
                ok: false,
                status: 302,
                statusText: 'Found',
                headers: { get: (name: string) => name.toLowerCase() === 'location' ? 'https://127.0.0.1/private.zip' : null },
                arrayBuffer: async () => Buffer.alloc(0)
            })
        })).rejects.toThrow(/private|internal/i);
    });

    it('rejects redirect targets that resolve to reserved addresses', async () => {
        await expect(downloadPluginArchive('https://8.8.8.8/start.zip', {
            maxRedirects: 2,
            timeoutMs: 2000,
            skipDnsCheck: false,
            fetchImpl: async () => ({
                ok: false,
                status: 302,
                statusText: 'Found',
                headers: { get: (name: string) => name.toLowerCase() === 'location' ? 'https://169.254.169.254/meta.zip' : null },
                arrayBuffer: async () => Buffer.alloc(0)
            })
        })).rejects.toThrow(/private|internal/i);
    });
});
