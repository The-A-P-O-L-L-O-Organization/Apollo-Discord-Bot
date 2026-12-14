import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from 'vitest';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';

const { dnsLookupMock } = vi.hoisted(() => ({
    dnsLookupMock: vi.fn()
}));

vi.mock('node:dns', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:dns')>();
    return {
        ...actual,
        lookup: dnsLookupMock
    };
});

import { downloadPluginArchive } from '../../src/core/pluginDownloader.js';

describe('pluginDownloader real default-path rebinding protection', () => {
    let server: HttpsServer;
    let port: number;
    let certDir: string;
    let hits = 0;

    beforeAll(async () => {
        certDir = mkdtempSync(join(tmpdir(), 'apollo-rebind-cert-'));
        const keyPath = join(certDir, 'key.pem');
        const certPath = join(certDir, 'cert.pem');
        execSync(`openssl req -x509 -newkey rsa:2048 -keyout ${keyPath} -out ${certPath} -days 1 -nodes -subj '/CN=localhost' 2>/dev/null`);
        const key = readFileSync(keyPath, 'utf8');
        const cert = readFileSync(certPath, 'utf8');
        server = createHttpsServer({ key, cert }, (_req, res) => {
            hits += 1;
            res.statusCode = 200;
            res.end('ok');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address();
        if (!address || typeof address === 'string') {
            throw new Error('failed to bind test server');
        }
        port = address.port;
        writeFileSync(join(certDir, 'port.txt'), String(port));
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(certDir, { recursive: true, force: true });
    });

    beforeEach(() => {
        hits = 0;
        dnsLookupMock.mockReset();
    });

    it('rejects private target on real default path before connecting', async () => {
        dnsLookupMock.mockImplementation((_hostname: string, _opts: unknown, cb: (err: Error | null, addresses: Array<{ address: string; family: number }>) => void) => {
            cb(null, [{ address: '127.0.0.1', family: 4 }]);
        });

        await expect(downloadPluginArchive(`https://localhost:${port}/plugin.zip`, {
            timeoutMs: 1000
        })).rejects.toThrow(/private|internal/i);
        expect(hits).toBe(0);
    });

    it('does not connect to local rebinding target when DNS resolves to public IP (pinned path)', async () => {
        dnsLookupMock.mockImplementation((_hostname: string, _opts: unknown, cb: (err: Error | null, addresses: Array<{ address: string; family: number }>) => void) => {
            cb(null, [{ address: '93.184.216.34', family: 4 }]);
        });

        await expect(downloadPluginArchive(`https://localhost:${port}/plugin.zip`, {
            timeoutMs: 1000
        })).rejects.toThrow();
        expect(hits).toBe(0);
    });
});
