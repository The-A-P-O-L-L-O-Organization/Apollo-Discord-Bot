import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync, cpSync } from 'node:fs';
import { dirname, join, resolve, sep, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { lookup as dnsLookup } from 'node:dns';
import { createHash } from 'node:crypto';
import https from 'node:https';
import AdmZip from 'adm-zip';
import { verifySigstoreSignature, SigstoreVerificationError } from './pluginSigstore.js';
import { verifySigstore } from './pluginSigstore.js';
import { verifyArchiveIntegrity } from './pluginInstallRecord.js';
import { validatePluginEntry } from './pluginValidator.js';
import { logger } from '../utils/logger.js';
import type { PluginManifest } from './pluginValidator.js';
import { isPluginVerificationBypassAllowed } from '../utils/startupChecks.js';
import { assertValidPluginId, assertContainedPath, resolveContainedPath } from './pluginIdentity.js';
import { writeInstallRecord, hashObjectSha256, type PluginInstallRecord } from './pluginInstallRecord.js';

export interface RegistryEntry {
    id: string;
    downloadUrl: string;
    version: string;
    sigstoreBundle?: unknown;
    sigstorePublicKey?: string;
}

export interface InstallPluginOptions {
    verifySignature?: boolean;
    destDir?: string;
    sigstoreBundle?: unknown;
    sigstorePublicKey?: string;
    skipDnsCheck?: boolean;
    fetchImpl?: (url: string, init?: { signal?: AbortSignal; redirect?: string }) => Promise<PluginFetchResponse>;
}

export interface InstallResult {
    success: boolean;
    pluginId: string;
    pluginDir: string;
    signer?: string;
    skipped?: boolean;
}

export async function installPlugin(entry: RegistryEntry, options: InstallPluginOptions = {}): Promise<InstallResult> {
    const verifySignature = options.verifySignature ?? true;
    const allowUnverified = process.env['ALLOW_UNVERIFIED_PLUGINS'] === '1';
    const safeRegistryId = assertValidPluginId(entry.id, 'registry plugin id');
    const destDir = options.destDir ?? mkdtempSync(join(tmpdir(), 'apollo-plugin-install-'));
    const resolvedDestDir = resolve(destDir);
    const allowedRoots = [resolve(process.cwd(), 'data', 'plugins'), resolve(tmpdir())];
    const contained = allowedRoots.some((root) => {
        try {
            assertContainedPath(root, resolvedDestDir);
            return true;
        } catch {
            return false;
        }
    });
    if (!contained) {
        throw new Error(`Plugin install destination escapes allowed roots: ${resolvedDestDir}`);
    }
    mkdirSync(resolvedDestDir, { recursive: true });
    let archiveSha256: string | null = null;
    try {
        if (entry.downloadUrl.startsWith('file://')) {
            cpSync(fileURLToPath(entry.downloadUrl), resolvedDestDir, { recursive: true });
        } else {
            const downloaded = await downloadAndExtractPlugin(entry.downloadUrl, resolvedDestDir, {
                skipDnsCheck: options.skipDnsCheck,
                fetchImpl: options.fetchImpl
            });
            archiveSha256 = downloaded.archiveSha256;
        }
        const manifestPath = join(resolvedDestDir, 'plugin.json');
        if (!existsSync(manifestPath)) {
            throw new Error('Plugin manifest not found');
        }
        const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
        const manifestId = assertValidPluginId(raw['id'], 'manifest plugin id');
        if (manifestId !== safeRegistryId) {
            throw new Error(`Plugin manifest id mismatch: ${manifestId} !== ${safeRegistryId}`);
        }
        const manifestEntry = typeof raw['entry'] === 'string' && raw['entry'].length > 0 ? raw['entry'] : 'plugin.js';
        if (manifestEntry !== 'plugin.js') {
            throw new Error(`Plugin manifest entry must be plugin.js: ${manifestEntry}`);
        }
        const manifest: PluginManifest = {
            capabilities: Array.isArray(raw['capabilities'])
                ? (raw['capabilities'] as unknown[]).filter((cap): cap is string => typeof cap === 'string')
                : [],
            entry: 'plugin.js',
            id: manifestId
        };
        const entryPath = resolveContainedPath(resolvedDestDir, manifest.entry);
        const validation = await validatePluginEntry(entryPath, manifest);
        if (!validation.valid) {
            throw new Error(`Plugin validation failed: ${validation.errors.join('; ')}`);
        }
        let signer: string | undefined;
        let skipped = false;
        if (!verifySignature) {
            if (!allowUnverified) {
                throw new Error('Plugin signature verification cannot be disabled without ALLOW_UNVERIFIED_PLUGINS=1 in a non-production runtime');
            }
            const bypassAllowed = isPluginVerificationBypassAllowed('plugin.install.unsigned', { pluginId: manifest.id, downloadUrl: entry.downloadUrl, verifySignature });
            if (bypassAllowed) {
                logger.warn('Plugin signature verification disabled for non-production runtime');
                skipped = true;
            }
        } else if (allowUnverified) {
            const bypassAllowed = isPluginVerificationBypassAllowed('plugin.install', { pluginId: manifest.id, downloadUrl: entry.downloadUrl });
            if (bypassAllowed) {
                logger.warn('ALLOW_UNVERIFIED_PLUGINS=1 set; skipping signature verification for non-production runtime');
                skipped = true;
            }
        } else {
            const bundle = options.sigstoreBundle ?? entry.sigstoreBundle;
            const publicKey = options.sigstorePublicKey ?? entry.sigstorePublicKey;
            const sigResult = verifySigstore(resolvedDestDir, bundle, publicKey);
            if (!sigResult.verified) {
                throw new Error(`Sigstore verification failed: ${sigResult.error ?? 'unknown error'}`);
            }
            signer = sigResult.signer;
            if (sigResult.manifest !== undefined) {
                const integrity = verifyArchiveIntegrity(destDir, sigResult.manifest);
                if (!integrity.valid) {
                    throw new Error(`Archive integrity check failed: ${integrity.errors.join('; ')}`);
                }
            }
        }
        const dirCheck = await validatePluginDirectory(resolvedDestDir);
        if (!dirCheck.valid) {
            throw new Error(dirCheck.error ?? 'Plugin directory validation failed');
        }

        const recordBaseDir = dirname(resolvedDestDir);
        const files: Record<string, string> = {};
        const stack: string[] = [resolvedDestDir];
        while (stack.length > 0) {
            const current = stack.pop();
            if (current === undefined) {
                break;
            }
            for (const name of (await import('node:fs')).readdirSync(current)) {
                const full = join(current, name);
                const st = (await import('node:fs')).lstatSync(full);
                const rel = relative(resolvedDestDir, full).split(sep).join('/');
                if (st.isDirectory()) {
                    stack.push(full);
                } else if (st.isFile()) {
                    files[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
                }
            }
        }
        const installRecord: PluginInstallRecord = {
            pluginId: manifest.id,
            version: entry.version,
            sourceUrl: entry.downloadUrl,
            installedAt: new Date().toISOString(),
            archiveSha256,
            manifestSha256: hashObjectSha256(files),
            signer: signer ?? null,
            keyId: null,
            files,
            entry: manifest.entry,
            capabilities: manifest.capabilities
        };
        const installedPluginsRoot = resolve(process.cwd(), 'data', 'plugins');
        const isManagedInstall = (() => {
            try {
                assertContainedPath(installedPluginsRoot, resolvedDestDir);
                return true;
            } catch {
                return false;
            }
        })();
        if (isManagedInstall) {
            writeInstallRecord(recordBaseDir, installRecord);
        }

        const result: InstallResult = { pluginDir: resolvedDestDir, pluginId: manifest.id, success: true };
        if (signer !== undefined) {
            result.signer = signer;
        }
        if (skipped) {
            result.skipped = true;
        }
        return result;
    } catch (err) {
        if (options.destDir === undefined) {
            rmSync(resolvedDestDir, { recursive: true, force: true });
        }
        throw err;
    }
}

export interface IpRange {
    start: string;
    end: string;
}

export interface PluginFetchResponse {
    ok: boolean;
    status: number;
    statusText: string;
    headers: { get(_name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer | Buffer | null>;
}

export interface PluginFetchInit {
    signal?: AbortSignal;
    redirect?: 'follow' | 'error' | 'manual';
}

export type PluginFetchImpl = (_url: string, _init: PluginFetchInit) => Promise<PluginFetchResponse>;

export interface DownloadPluginOptions {
    maxBytes?: number;
    timeoutMs?: number;
    maxRedirects?: number;
    fetchImpl?: PluginFetchImpl;
    expectedSha256?: string | null;
    skipDnsCheck?: boolean;
    // Sigstore verification options
    sigstorePublicKey?: string;
    sigstoreBundleUrlBase?: string;
}

export interface DownloadPluginResult {
    buffer: Buffer;
    contentType: string;
    finalUrl: string;
}

export interface ExtractZipOptions {
    maxUncompressedBytes?: number;
}

export interface PluginValidationResult {
    valid: boolean;
    id?: string;
    error?: string;
}

const PRIVATE_IPV4_RANGES: IpRange[] = [
    { start: '0.0.0.0', end: '0.255.255.255' },
    { start: '10.0.0.0', end: '10.255.255.255' },
    { start: '100.64.0.0', end: '100.127.255.255' },
    { start: '127.0.0.0', end: '127.255.255.255' },
    { start: '169.254.0.0', end: '169.254.255.255' },
    { start: '172.16.0.0', end: '172.31.255.255' },
    { start: '192.0.2.0', end: '192.0.2.255' },
    { start: '192.168.0.0', end: '192.168.255.255' },
    { start: '198.18.0.0', end: '198.19.255.255' },
    { start: '198.51.100.0', end: '198.51.100.255' },
    { start: '203.0.113.0', end: '203.0.113.255' },
    { start: '224.0.0.0', end: '239.255.255.255' },
    { start: '240.0.0.0', end: '255.255.255.255' }
];

function ipv4ToInt(ip: string): number {
    return ip.split('.').reduce((acc, octet) => (acc * 256) + Number(octet), 0);
}

export function isPrivateIp(ip: string): boolean {
    if (ip.includes(':')) {
        const lower = ip.toLowerCase();
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
        if (mapped !== null) {
            const inner = mapped[1];
            if (typeof inner === 'string') { return isPrivateIp(inner); }
        }
        return lower === '::1'
            || lower === '::'
            || lower.startsWith('fc')
            || lower.startsWith('fd')
            || lower.startsWith('fe80')
            || lower.startsWith('ff')
            || lower.startsWith('fec0::')
            || lower.startsWith('2001:db8')
            || lower.startsWith('64:ff9b:')
            || lower.startsWith('100::');
    }
    const int = ipv4ToInt(ip);
    if (!Number.isFinite(int)) { return true; }
    return PRIVATE_IPV4_RANGES.some(({ start, end }) =>
        int >= ipv4ToInt(start) && int <= ipv4ToInt(end));
}

export function isAllowedProtocol(protocol: string): boolean {
    return protocol === 'https:';
}

export function resolvePublicIps(hostname: string): Promise<string[]> {
    return new Promise((resolvePromise, reject) => {
        dnsLookup(hostname, { all: true }, (err, addresses) => {
            if (err) { return reject(new Error(`DNS lookup failed for ${hostname}`)); }
            const ips = addresses.map(a => a.address);
            const blocked = ips.filter(ip => isPrivateIp(ip));
            if (blocked.length > 0) {
                return reject(new Error(`Plugin URL resolves to a private/internal address (${blocked.join(', ')}).`));
            }
            resolvePromise(ips);
        });
    });
}

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_REDIRECTS = 5;

export function createPinnedLookup(resolvedIps: string[]): (hostname: string, options: unknown, callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => void {
    return (_hostname, _options, callback) => {
        const address = resolvedIps[0];
        if (!address) {
            callback(new Error('No validated IP address available'), '', 4);
            return;
        }
        const family = address.includes(':') ? 6 : 4;
        callback(null, address, family);
    };
}

async function fetchPinned(url: string, resolvedIps: string[], signal?: AbortSignal): Promise<PluginFetchResponse> {
    const parsed = new URL(url);
    return await new Promise<PluginFetchResponse>((resolvePromise, reject) => {
        const req = https.request(parsed, {
            method: 'GET',
            signal,
            servername: parsed.hostname,
            lookup: createPinnedLookup(resolvedIps),
            headers: {
                host: parsed.host
            }
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
            res.on('end', () => {
                const body = Buffer.concat(chunks);
                const headers = {
                    get: (name: string): string | null => {
                        const value = res.headers[name.toLowerCase()];
                        if (Array.isArray(value)) {
                            return value.join(',');
                        }
                        return typeof value === 'string' ? value : null;
                    }
                };
                resolvePromise({
                    ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300,
                    status: res.statusCode ?? 500,
                    statusText: res.statusMessage ?? '',
                    headers,
                    arrayBuffer: async () => body
                });
            });
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

export async function downloadPluginArchive(url: string, {
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    fetchImpl = fetch,
    expectedSha256 = null,
    skipDnsCheck = false
}: DownloadPluginOptions = {}): Promise<DownloadPluginResult> {
    if (!url) {
        throw new Error('Plugin download URL is required.');
    }

    const parsed = new URL(url);
    if (!isAllowedProtocol(parsed.protocol)) {
        throw new Error('Plugin downloads must use https.');
    }

    let currentResolvedIps = skipDnsCheck ? [] : await resolvePublicIps(parsed.hostname);

    let currentUrl = url;
    let redirects = 0;

    const deadline = Date.now() + timeoutMs;

    while (true) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            throw new Error('Plugin download timed out.');
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remaining);
        let response: PluginFetchResponse;
        try {
            const currentParsed = new URL(currentUrl);
            if (currentParsed.protocol !== 'https:') {
                throw new Error('Plugin downloads must use https.');
            }
            const safeUrl = currentParsed.href;
            if (!safeUrl.startsWith('https://')) {
                throw new Error('Plugin downloads must use https.');
            }
            if (skipDnsCheck) {
                response = await fetchImpl(safeUrl, { signal: controller.signal, redirect: 'manual' });
            } else if (fetchImpl !== globalThis.fetch) {
                response = await fetchImpl(safeUrl, { signal: controller.signal, redirect: 'manual' });
            } else {
                response = await fetchPinned(safeUrl, currentResolvedIps, controller.signal);
            }
        } catch (err) {
            clearTimeout(timer);
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`Plugin download failed: ${message}`, { cause: err });
        }
        clearTimeout(timer);

        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get('location');
            if (!location) {
                throw new Error('Plugin download redirect missing Location header.');
            }
            redirects += 1;
            if (redirects > maxRedirects) {
                throw new Error('Plugin download exceeded maximum redirects.');
            }
            const next = new URL(location, currentUrl);
            if (!isAllowedProtocol(next.protocol)) {
                throw new Error('Plugin download redirects must use https.');
            }
            if (!skipDnsCheck) {
                currentResolvedIps = await resolvePublicIps(next.hostname);
            }
            currentUrl = next.href;
            continue;
        }

        if (!response.ok) {
            throw new Error(`Download failed: ${response.status} ${response.statusText}`);
        }

        const data = await response.arrayBuffer();
        if (data === null) {
            throw new Error('Plugin download returned an empty body.');
        }
        const buffer = data instanceof Buffer ? data : Buffer.from(new Uint8Array(data));
        if (buffer.length > maxBytes) {
            throw new Error(`Plugin download exceeds ${maxBytes} byte limit.`);
        }

        if (expectedSha256) {
            const actual = createHash('sha256').update(buffer).digest('hex');
            if (actual !== expectedSha256.toLowerCase()) {
                throw new Error('Plugin download hash mismatch.');
            }
        }

        return {
            buffer,
            contentType: response.headers.get('content-type') ?? '',
            finalUrl: currentUrl
        };
    }
}

export async function downloadAndExtractPlugin(url: string, destDir: string, options: DownloadPluginOptions & ExtractZipOptions = {}): Promise<{ archiveSha256: string }> {
    if (!url) {
        throw new Error('Plugin download URL is required.');
    }

    const { buffer, contentType } = await downloadPluginArchive(url, options);
    const archiveSha256 = createHash('sha256').update(buffer).digest('hex');

    const isZip = buffer.length >= 4 && hasZipMagic(buffer)
        || url.endsWith('.zip')
        || contentType.toLowerCase().includes('zip');

    if (isZip) {
        extractZip(buffer, destDir, options);

        // Verify sigstore signature if configured
        if (options.sigstorePublicKey && options.sigstoreBundleUrlBase) {
            // Find the plugin.ts file in the extracted directory
            const pluginFilePath = join(destDir, 'plugin.ts');
            if (existsSync(pluginFilePath)) {
                const parsedUrl = new URL(url);
                const pluginId = parsedUrl.pathname.split('/').pop()?.replace('.zip', '') ?? 'unknown';
                const bundleUrl = `${options.sigstoreBundleUrlBase}/${pluginId}.sigstore.json`;

                try {
                    await verifySigstoreSignature({
                        artifactPath: pluginFilePath,
                        bundleUrl,
                        publicKey: options.sigstorePublicKey
                    });
                } catch (err) {
                    // Clean up on verification failure
                    rmSync(destDir, { recursive: true, force: true });
                    if (err instanceof SigstoreVerificationError) {
                        throw err;
                    }
                    throw new SigstoreVerificationError(`Sigstore verification failed: ${err instanceof Error ? err.message : String(err)}`, 'DOWNLOAD_VERIFICATION_FAILED');
                }
            }
        }

        return { archiveSha256 };
    }

    if (url.endsWith('.tar.gz') || url.endsWith('.tgz')) {
        throw new Error('tar.gz extraction not yet implemented');
    }

    throw new Error('Unsupported archive format');
}

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

function hasZipMagic(buffer: Buffer): boolean {
    return buffer.length >= 4
        && buffer[0] === 0x50 && buffer[1] === 0x4b
        && (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
}

export function extractZip(buffer: Buffer, destDir: string, { maxUncompressedBytes = DEFAULT_MAX_UNCOMPRESSED_BYTES }: ExtractZipOptions = {}): void {
    if (!hasZipMagic(buffer)) {
        throw new Error('Downloaded file is not a valid zip archive.');
    }

    const zip = new AdmZip(buffer);
    const entries = zip.getEntries().filter(entry => !entry.isDirectory);

    const totalUncompressed = entries.reduce((sum, entry) => sum + (entry.header.size || 0), 0);
    if (totalUncompressed > maxUncompressedBytes) {
        throw new Error(`Archive exceeds ${maxUncompressedBytes} byte uncompressed limit (possible zip bomb).`);
    }

    for (const entry of entries) {
        const mode = (entry.header.attr & 0xF000);
        if (mode === 0xA000) {
            throw new Error('Archive contains a symlink entry, which is not allowed.');
        }
    }

    const entryNames = entries.map(entry => entry.entryName);
    const commonPrefix = findCommonPrefix(entryNames);

    rmSync(destDir, { recursive: true, force: true });
    mkdirSync(destDir, { recursive: true });

    const resolvedDest = resolve(destDir) + sep;
    for (const entry of entries) {
        const relativePath = entry.entryName.startsWith(commonPrefix)
            ? entry.entryName.slice(commonPrefix.length)
            : entry.entryName;

        if (!relativePath) {
            continue;
        }

        const targetPath = join(destDir, relativePath);
        const resolved = resolve(targetPath);
        if (!resolved.startsWith(resolvedDest)) {
            throw new Error('Invalid archive entry (path traversal).');
        }

        mkdirSync(dirname(resolved), { recursive: true });
        writeFileSync(resolved, entry.getData());
    }
}

function findCommonPrefix(paths: string[]): string {
    if (paths.length === 0) { return ''; }
    const parts = paths.map(p => p.split('/'));
    const first = parts[0];
    if (first === undefined) { return ''; }
    const prefix: string[] = [];
    for (let i = 0; i < first.length; i++) {
        const part = first[i];
        if (part === undefined) { break; }
        if (parts.every(p => p[i] === part)) {
            prefix.push(part);
        } else {
            break;
        }
    }
    const result = prefix.join('/');
    return result ? result + '/' : '';
}

export async function validatePluginDirectory(dir: string): Promise<PluginValidationResult> {
    const manifestPath = join(dir, 'plugin.json');
    if (!existsSync(manifestPath)) {
        return { valid: false, error: 'Plugin manifest (plugin.json) not found' };
    }
    let manifest: PluginManifest;
    try {
        const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown;
        if (typeof raw !== 'object' || raw === null) {
            return { valid: false, error: 'Plugin manifest (plugin.json) is not an object' };
        }
        const record = raw as Record<string, unknown>;
        if (typeof record['id'] !== 'string' || record['id'].length === 0) {
            return { valid: false, error: 'Plugin manifest (plugin.json) is missing "id"' };
        }
        manifest = { id: record['id'], entry: typeof record['entry'] === 'string' ? record['entry'] : 'plugin.js', capabilities: [] };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { valid: false, error: `Plugin manifest (plugin.json) is invalid: ${message}` };
    }

    const pluginPath = join(dir, manifest.entry);
    if (!existsSync(pluginPath)) {
        return { valid: false, error: 'No plugin.js found' };
    }

    try {
        const validation = await validatePluginEntry(pluginPath, manifest);
        if (!validation.valid) {
            return { valid: false, error: `Plugin validation failed: ${validation.errors.join('; ')}` };
        }
        return { valid: true, id: validation.pluginId };
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { valid: false, error: message };
    }
}
