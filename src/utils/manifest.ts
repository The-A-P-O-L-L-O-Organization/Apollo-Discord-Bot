import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';
import { logSecurityEvent } from './securityLog.js';
import { logger } from '../utils/logger.js';
import { isPluginVerificationBypassAllowed } from './startupChecks.js';

function hashFile(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function walk(dir: string, base: string, files: { rel: string; full: string }[] = []): { rel: string; full: string }[] {
    if (!existsSync(dir)) {
        return files;
    }
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
            walk(full, base, files);
        } else {
            files.push({ rel: relative(base, full).split(sep).join('/'), full });
        }
    }
    return files;
}

export interface VerifyPluginManifestOptions {
    pluginsRoot?: string;
    manifestPath?: string;
    manifestData?: Record<string, string> | null;
    allowUnverified?: boolean;
}

export interface VerifyPluginManifestResult {
    ok: boolean;
    skipped?: boolean;
    checked?: number;
    errors?: string[];
}

export async function verifyPluginManifest({
    pluginsRoot = join(process.cwd(), 'src'),
    manifestPath = join(process.cwd(), 'plugin-manifest.json'),
    manifestData = null,
    allowUnverified = process.env['ALLOW_UNVERIFIED_PLUGINS'] === '1'
}: VerifyPluginManifestOptions = {}): Promise<VerifyPluginManifestResult> {
    if (allowUnverified) {
        const bypassAllowed = isPluginVerificationBypassAllowed('manifest.verify', { manifestPath, pluginsRoot });
        if (bypassAllowed) {
            logSecurityEvent({ event: 'manifest.verification_skipped', reason: 'ALLOW_UNVERIFIED_PLUGINS is set', manifestPath, pluginsRoot });
            return { ok: true, skipped: true, checked: 0 };
        }
    }

    if (!manifestData && !existsSync(manifestPath)) {
        return { ok: false, errors: [`Manifest file not found: ${manifestPath}`] };
    }

    const expected: Record<string, string> = manifestData ?? JSON.parse(readFileSync(manifestPath, 'utf8'));
    const errors: string[] = [];
    let checked = 0;
    const isProduction = process.env['NODE_ENV'] === 'production';

    const srcEntries = Object.entries(expected).filter(([rel]) => rel.startsWith('src/plugins/'));
    const distEntries = Object.entries(expected).filter(([rel]) => rel.startsWith('dist/plugins/'));

    const verifyScope = (scopeRoot: string, scopeBase: string, entries: [string, string][]): void => {
        const actualFiles = walk(scopeRoot, scopeBase);
        const actual: Record<string, string> = {};
        for (const { rel, full } of actualFiles) {
            actual[rel] = hashFile(full);
        }
        for (const [rel, hash] of entries) {
            if (!actual[rel]) {
                errors.push(`Manifest entry ${rel} no longer exists (missing on disk).`);
            } else if (actual[rel] !== hash) {
                errors.push(`Hash mismatch for ${rel}.`);
            } else {
                checked += 1;
            }
        }
        for (const rel of Object.keys(actual)) {
            if (!(rel in expected)) {
                errors.push(`File ${rel} is not in the manifest (no longer exists).`);
            }
        }
    };

    if (isProduction) {
        if (distEntries.length === 0 && srcEntries.length === 0) {
            errors.push('Manifest has no plugin entries for production runtime.');
        }
        if (distEntries.length > 0) {
            verifyScope(join(process.cwd(), 'dist', 'plugins'), process.cwd(), distEntries);
        }
        if (srcEntries.length > 0) {
            verifyScope(join(process.cwd(), 'src', 'plugins'), process.cwd(), srcEntries);
        }
    } else {
        if (srcEntries.length === 0) {
            errors.push(`Manifest has no src/plugins entries for ${process.env['NODE_ENV'] ?? 'unknown'} runtime.`);
        } else {
            verifyScope(join(pluginsRoot, 'plugins'), dirname(pluginsRoot), srcEntries);
        }
    }

    if (errors.length > 0) {
        logger.error('[SECURITY] Plugin integrity verification failed:');
        for (const err of errors) {
            logger.error('  - ' + err);
        }
        return { ok: false, errors };
    }

    if (checked === 0) {
        return { ok: false, errors: ['No plugin manifest entries were verified.'] };
    }

    return { ok: true, checked };
}

export function verifyPluginFile(pluginPath: string, expectedHash: string): boolean {
    const hash = createHash('sha256').update(readFileSync(pluginPath)).digest('hex');
    if (hash !== expectedHash) {
        logSecurityEvent({
            event: 'plugin.toctou_hash_mismatch',
            pluginPath,
            expectedHash: expectedHash,
            actualHash: hash
        });
        throw new Error(`[SECURITY] Plugin file hash mismatch for ${pluginPath}. Expected ${expectedHash}, got ${hash}.`);
    }
    logSecurityEvent({ event: 'plugin.file_verified', pluginPath, actualHash: hash });
    return true;
}
