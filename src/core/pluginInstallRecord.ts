import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { assertValidPluginId } from './pluginIdentity.js';

export interface PluginInstallRecord {
    pluginId: string;
    version: string;
    sourceUrl: string;
    installedAt: string;
    archiveSha256: string | null;
    manifestSha256: string;
    signer: string | null;
    keyId: string | null;
    files: Record<string, string>;
    entry: string;
    capabilities: string[];
    recordHmac?: string;
}

export function installRecordPath(baseDir: string, pluginId: string): string {
    const safeId = assertValidPluginId(pluginId, 'install record plugin id');
    return join(baseDir, '.install-records', `${safeId}.json`);
}

function installRecordSecret(): string | undefined {
    const secret = process.env['PLUGIN_INSTALL_RECORD_SECRET'] ?? process.env['PLUGIN_CAPABILITY_SECRET'] ?? process.env['QUEUE_HMAC_SECRET'];
    if (typeof secret === 'string' && secret.length > 0) {
        return secret;
    }
    return undefined;
}

function canonicalInstallRecord(record: PluginInstallRecord): string {
    const normalized: PluginInstallRecord = {
        pluginId: record.pluginId,
        version: record.version,
        sourceUrl: record.sourceUrl,
        installedAt: record.installedAt,
        archiveSha256: record.archiveSha256,
        manifestSha256: record.manifestSha256,
        signer: record.signer,
        keyId: record.keyId,
        files: Object.fromEntries(Object.entries(record.files).sort(([a], [b]) => a.localeCompare(b))),
        entry: record.entry,
        capabilities: [...record.capabilities]
    };
    return JSON.stringify(normalized);
}

function computeInstallRecordHmac(record: PluginInstallRecord, secret: string): string {
    return createHmac('sha256', secret).update(canonicalInstallRecord(record)).digest('hex');
}

export function writeInstallRecord(baseDir: string, record: PluginInstallRecord): string {
    assertValidPluginId(record.pluginId, 'install record plugin id');
    const filePath = installRecordPath(baseDir, record.pluginId);
    mkdirSync(dirname(filePath), { recursive: true });
    const secret = installRecordSecret();
    const toWrite = secret ? { ...record, recordHmac: computeInstallRecordHmac(record, secret) } : { ...record };
    writeFileSync(filePath, JSON.stringify(toWrite, null, 2) + '\n', 'utf8');
    return filePath;
}

export function readInstallRecord(baseDir: string, pluginId: string): PluginInstallRecord {
    const filePath = installRecordPath(baseDir, pluginId);
    if (!existsSync(filePath)) {
        throw new Error(`Install record not found for plugin ${pluginId}`);
    }
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (raw['pluginId'] !== pluginId) {
        throw new Error(`Install record plugin id mismatch for ${pluginId}`);
    }
    if (typeof raw['manifestSha256'] !== 'string' || raw['manifestSha256'].length === 0) {
        throw new Error(`Install record missing manifest hash for ${pluginId}`);
    }
    if (!raw['files'] || typeof raw['files'] !== 'object') {
        throw new Error(`Install record missing file inventory for ${pluginId}`);
    }
    const record = raw as unknown as PluginInstallRecord;
    const secret = installRecordSecret();
    const provided = typeof raw['recordHmac'] === 'string' ? raw['recordHmac'] : '';
    if (secret) {
        if (!provided) {
            throw new Error(`Install record missing integrity signature for ${pluginId}`);
        }
        const expected = computeInstallRecordHmac(record, secret);
        const a = Buffer.from(provided, 'hex');
        const b = Buffer.from(expected, 'hex');
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
            throw new Error(`Install record integrity signature mismatch for ${pluginId}`);
        }
    } else if (provided) {
        throw new Error(`Install record integrity signature cannot be verified for ${pluginId}`);
    } else if (process.env['NODE_ENV'] === 'production') {
        throw new Error(`Install record integrity signature is required for ${pluginId}`);
    }
    return record;
}

export function hashBufferSha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

export function hashObjectSha256(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

import { readdirSync, lstatSync } from 'node:fs';
import { relative, sep } from 'node:path';

export interface VerifyInstalledPluginResult {
    ok: boolean;
    errors: string[];
}

export function verifyInstalledPlugin(pluginDir: string, baseDir: string, pluginId: string): VerifyInstalledPluginResult {
    const record = readInstallRecord(baseDir, pluginId);
    const errors: string[] = [];
    const expectedFiles = record.files;

    for (const [rel, expectedHash] of Object.entries(expectedFiles)) {
        const full = join(pluginDir, rel);
        if (!existsSync(full)) {
            errors.push(`Missing file: ${rel}`);
            continue;
        }
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) {
            errors.push(`Invalid file type: ${rel}`);
            continue;
        }
        const actual = createHash('sha256').update(readFileSync(full)).digest('hex');
        if (actual !== expectedHash) {
            errors.push(`Hash mismatch: ${rel}`);
        }
    }

    const stack: string[] = [pluginDir];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current === undefined) {
            break;
        }
        for (const name of readdirSync(current)) {
            const full = join(current, name);
            const rel = relative(pluginDir, full).split(sep).join('/');
            const st = lstatSync(full);
            if (st.isDirectory()) {
                stack.push(full);
                continue;
            }
            if (st.isSymbolicLink()) {
                errors.push(`Unexpected symlink: ${rel}`);
                continue;
            }
            if (!st.isFile()) {
                errors.push(`Unexpected special file: ${rel}`);
                continue;
            }
            if (!(rel in expectedFiles)) {
                errors.push(`Unexpected file not in install record: ${rel}`);
            }
        }
    }

    if (record.entry !== 'plugin.js') {
        errors.push(`Invalid entry in install record: ${record.entry}`);
    }

    return { ok: errors.length === 0, errors };
}

export interface ArchiveIntegrityResult {
    valid: boolean;
    errors: string[];
}

export interface ArchiveManifestLike {
    files: Record<string, string>;
    entry: string;
    pluginId: string;
    capabilities: string[];
}

function walkFiles(dir: string, base: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const rel = relative(base, full).split(sep).join('/');
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
            out.push(rel + '?symlink');
        } else if (st.isDirectory()) {
            walkFiles(full, base, out);
        } else if (st.isFile()) {
            out.push(rel);
        } else {
            out.push(rel + '?special');
        }
    }
    return out;
}

export function verifyArchiveIntegrity(
    pluginDir: string,
    manifest: ArchiveManifestLike
): ArchiveIntegrityResult {
    const errors: string[] = [];
    const manifestFiles = manifest.files ?? {};

    for (const [filePath, expectedHash] of Object.entries(manifestFiles)) {
        const fullPath = join(pluginDir, filePath);
        if (!existsSync(fullPath)) {
            errors.push(`Missing file: ${filePath}`);
            continue;
        }
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) {
            errors.push(`Symlink not allowed: ${filePath}`);
            continue;
        }
        if (!st.isFile()) {
            errors.push(`Non-regular file not allowed: ${filePath}`);
            continue;
        }
        const actual = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
        if (actual !== expectedHash) {
            errors.push(`Hash mismatch for ${filePath}: expected ${expectedHash}, got ${actual}`);
        }
    }

    const actualFiles = walkFiles(pluginDir, pluginDir);
    for (const rel of actualFiles) {
        if (rel.endsWith('?symlink')) {
            errors.push(`Unexpected symlink: ${rel.slice(0, -'?symlink'.length)}`);
            continue;
        }
        if (rel.endsWith('?special')) {
            errors.push(`Unexpected special file: ${rel.slice(0, -'?special'.length)}`);
            continue;
        }
        if (!(rel in manifestFiles)) {
            errors.push(`Unexpected file not in manifest: ${rel}`);
        }
    }

    const pluginJsonPath = join(pluginDir, 'plugin.json');
    if (existsSync(pluginJsonPath)) {
        let pluginJson: Record<string, unknown>;
        try {
            pluginJson = JSON.parse(readFileSync(pluginJsonPath, 'utf-8')) as Record<string, unknown>;
        } catch {
            return { valid: false, errors: [...errors, 'plugin.json is not valid JSON'] };
        }
        if (pluginJson['id'] !== manifest.pluginId) {
            errors.push(`plugin.json id mismatch: ${String(pluginJson['id'])} vs ${manifest.pluginId}`);
        }
        const manifestCaps = new Set(manifest.capabilities ?? []);
        const caps = pluginJson['capabilities'];
        if (Array.isArray(caps)) {
            for (const cap of caps as unknown[]) {
                if (typeof cap === 'string' && !manifestCaps.has(cap)) {
                    errors.push(`Plugin requests undeclared capability: ${cap}`);
                }
            }
        }
    }
    return { valid: errors.length === 0, errors };
}
