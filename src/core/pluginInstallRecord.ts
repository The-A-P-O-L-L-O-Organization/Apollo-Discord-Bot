import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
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
}

export function installRecordPath(baseDir: string, pluginId: string): string {
    const safeId = assertValidPluginId(pluginId, 'install record plugin id');
    return join(baseDir, '.install-records', `${safeId}.json`);
}

export function writeInstallRecord(baseDir: string, record: PluginInstallRecord): string {
    assertValidPluginId(record.pluginId, 'install record plugin id');
    const filePath = installRecordPath(baseDir, record.pluginId);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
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
    return raw as unknown as PluginInstallRecord;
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
