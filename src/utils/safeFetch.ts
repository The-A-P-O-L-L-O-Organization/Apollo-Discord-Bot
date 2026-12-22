import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { promisify } from 'node:util';

const PRIVATE_IPV4_RANGES: { start: string; end: string }[] = [
    { start: '10.0.0.0', end: '10.255.255.255' },
    { start: '100.64.0.0', end: '100.127.255.255' },
    { start: '127.0.0.0', end: '127.255.255.255' },
    { start: '169.254.0.0', end: '169.254.255.255' },
    { start: '172.16.0.0', end: '172.31.255.255' },
    { start: '192.168.0.0', end: '192.168.255.255' },
    { start: '0.0.0.0', end: '0.255.255.255' }
];

function ipv4ToInt(ip: string): number {
    const parts = ip.split('.');
    if (parts.length !== 4) { return NaN; }
    return parts.reduce((acc, octet) => {
        const n = Number(octet);
        if (!Number.isFinite(n) || n < 0 || n > 255 || octet.trim() === '') { return NaN; }
        return (acc * 256) + n;
    }, 0);
}

function isPrivateIp(ip: string): boolean {
    if (ip.includes(':')) {
        const lower = ip.toLowerCase();
        if (lower === '::1' || lower === '::') { return true; }
        if (lower.startsWith('fc') || lower.startsWith('fd')) { return true; }
        if (lower.startsWith('fe80:') || lower.startsWith('fec0:')) { return true; }
        if (lower.startsWith('::ffff:')) {
            const v4 = lower.slice(7);
            if (v4.includes('.')) { return isPrivateIp(v4); }
        }
        return false;
    }
    const int = ipv4ToInt(ip);
    if (!Number.isFinite(int)) { return true; }
    return PRIVATE_IPV4_RANGES.some(({ start, end }) =>
        int >= ipv4ToInt(start) && int <= ipv4ToInt(end));
}

const dnsLookupAsync = promisify(dnsLookup);

async function resolvePublicIps(hostname: string): Promise<string[]> {
    try {
        const addresses = await dnsLookupAsync(hostname, { all: true });
        const ips = addresses.map((a: { address: string }) => a.address);
        if (ips.length === 0) {
            throw new Error(`DNS lookup failed for ${hostname}: no addresses`);
        }
        const blocked = ips.filter(ip => isPrivateIp(ip));
        if (blocked.length > 0) {
            throw new Error(`URL resolves to a private/internal address (${blocked.join(', ')}).`);
        }
        return ips;
    } catch (err) {
        if (err instanceof Error) {
            throw new Error(`DNS lookup failed for ${hostname}: ${err.message}`);
        }
        throw new Error(`DNS lookup failed for ${hostname}`);
    }
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

interface SafeFetchOptions {
    maxBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    skipDnsCheck?: boolean;
}

export interface SafeFetchResult {
    buffer: Buffer;
    contentType: string;
    finalUrl: string;
}

async function validateUrl(url: string, skipDnsCheck: boolean): Promise<URL> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
        throw new Error('Only HTTPS URLs are allowed.');
    }
    if (!skipDnsCheck) {
        await resolvePublicIps(parsed.hostname);
    }
    return parsed;
}

function isRedirect(status: number): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function readResponseBody(response: Response, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
    const body = response.body;
    if (!body || typeof (body as ReadableStream<Uint8Array>).getReader !== 'function') {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > maxBytes) {
            throw new Error(`Response exceeds ${maxBytes} byte limit.`);
        }
        return buffer;
    }

    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        while (true) {
            if (signal.aborted) {
                throw new Error('Fetch aborted');
            }
            const { done, value } = await reader.read();
            if (done) { break; }
            if (value) {
                total += value.byteLength;
                if (total > maxBytes) {
                    await reader.cancel();
                    throw new Error(`Response exceeds ${maxBytes} byte limit.`);
                }
                chunks.push(Buffer.from(value));
            }
        }
    } finally {
        try { reader.releaseLock(); } catch { /* noop */ }
    }
    return Buffer.concat(chunks, total);
}

async function fetchWithManualRedirects(
    initialUrl: string,
    options: { maxBytes: number; timeoutMs: number; fetchImpl: typeof fetch; skipDnsCheck: boolean }
): Promise<SafeFetchResult> {
    let currentUrl = initialUrl;
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        await validateUrl(currentUrl, options.skipDnsCheck);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeoutMs);
        let response: Response;
        try {
            response = await options.fetchImpl(currentUrl, { signal: controller.signal, redirect: 'manual' } as RequestInit);
        } catch (err) {
            clearTimeout(timer);
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`Fetch failed: ${message}`, { cause: err });
        }

        if (isRedirect(response.status)) {
            const location = response.headers.get('location');
            clearTimeout(timer);
            if (!location) {
                throw new Error(`Fetch failed: redirect missing location header (${response.status})`);
            }
            if (redirectCount === MAX_REDIRECTS) {
                throw new Error(`Fetch failed: too many redirects (max ${MAX_REDIRECTS})`);
            }
            currentUrl = new URL(location, currentUrl).toString();
            continue;
        }

        if (!response.ok) {
            clearTimeout(timer);
            throw new Error(`Fetch failed: ${response.status} ${response.statusText}`);
        }

        try {
            const buffer = await readResponseBody(response, options.maxBytes, controller.signal);
            return {
                buffer,
                contentType: response.headers.get('content-type') ?? '',
                finalUrl: response.url || currentUrl
            };
        } finally {
            clearTimeout(timer);
        }
    }

    throw new Error(`Fetch failed: too many redirects (max ${MAX_REDIRECTS})`);
}

async function fetchPinned(url: string, ips: string[], maxBytes: number, timeoutMs: number): Promise<SafeFetchResult> {
    const parsed = new URL(url);
    let pinned = ips[0];
    if (!pinned) {
        throw new Error(`DNS lookup failed for ${parsed.hostname}: no safe address`);
    }

    return new Promise<SafeFetchResult>((resolve, reject) => {
        const req = httpsRequest({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            headers: { host: parsed.host },
            timeout: timeoutMs,
            lookup: (_hostname, _options, callback) => {
                callback(null, pinned, pinned.includes(':') ? 6 : 4);
            }
        }, (res) => {
            const status = res.statusCode ?? 0;
            if (isRedirect(status)) {
                res.resume();
                const location = res.headers.location;
                if (!location) {
                    reject(new Error(`Fetch failed: redirect missing location header (${status})`));
                    return;
                }
                reject(new Error(`REDIRECT:${new URL(location, url).toString()}`));
                return;
            }
            if (status < 200 || status >= 300) {
                res.resume();
                reject(new Error(`Fetch failed: ${status} ${res.statusMessage ?? ''}`.trim()));
                return;
            }

            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (chunk: Buffer) => {
                total += chunk.length;
                if (total > maxBytes) {
                    req.destroy(new Error(`Response exceeds ${maxBytes} byte limit.`));
                    return;
                }
                chunks.push(Buffer.from(chunk));
            });
            res.on('end', () => {
                const contentTypeHeader = res.headers['content-type'];
                const contentType = Array.isArray(contentTypeHeader) ? (contentTypeHeader[0] ?? '') : (contentTypeHeader ?? '');
                resolve({ buffer: Buffer.concat(chunks, total), contentType, finalUrl: url });
            });
            res.on('error', (err) => reject(new Error(`Fetch failed: ${err.message}`, { cause: err })));
        });

        req.on('timeout', () => {
            req.destroy(new Error(`Fetch failed: timeout after ${timeoutMs}ms`));
        });
        req.on('error', (err) => {
            if (err.message.startsWith('REDIRECT:')) {
                reject(err);
                return;
            }
            reject(new Error(`Fetch failed: ${err.message}`, { cause: err }));
        });
        req.end();
    });
}

async function fetchPinnedWithRedirects(
    initialUrl: string,
    options: { maxBytes: number; timeoutMs: number; skipDnsCheck: boolean }
): Promise<SafeFetchResult> {
    let currentUrl = initialUrl;
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
        const parsed = await validateUrl(currentUrl, options.skipDnsCheck);
        const ips = options.skipDnsCheck ? [parsed.hostname] : await resolvePublicIps(parsed.hostname);
        try {
            return await fetchPinned(currentUrl, ips, options.maxBytes, options.timeoutMs);
        } catch (err) {
            if (err instanceof Error && err.message.startsWith('REDIRECT:')) {
                if (redirectCount === MAX_REDIRECTS) {
                    throw new Error(`Fetch failed: too many redirects (max ${MAX_REDIRECTS})`);
                }
                currentUrl = err.message.slice('REDIRECT:'.length);
                continue;
            }
            throw err;
        }
    }
    throw new Error(`Fetch failed: too many redirects (max ${MAX_REDIRECTS})`);
}

export async function safeFetch(
    url: string,
    options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
    const {
        maxBytes = DEFAULT_MAX_BYTES,
        timeoutMs = DEFAULT_TIMEOUT_MS,
        fetchImpl,
        skipDnsCheck = false
    } = options;

    if (fetchImpl) {
        return fetchWithManualRedirects(url, { maxBytes, timeoutMs, fetchImpl, skipDnsCheck });
    }

    return fetchPinnedWithRedirects(url, { maxBytes, timeoutMs, skipDnsCheck });
}
