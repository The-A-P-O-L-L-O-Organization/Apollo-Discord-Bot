import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep, dirname } from 'node:path';
import { logSecurityEvent } from './securityLog.js';
import { logger } from '../utils/logger.js';
import { isPluginVerificationBypassAllowed } from './startupChecks.js';

function hashFile(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function isCompiledOutput(name: string): boolean {
    return name.endsWith('.js') || name.endsWith('.js.map') || name.endsWith('.d.ts') || name.endsWith('.d.ts.map');
}

function walk(dir: string, base: string, files: { rel: string; full: string }[] = []): { rel: string; full: string }[] {
    if (!existsSync(dir)) {
        return files;
    }
    for (const name of readdirSync(dir)) {
        if (isCompiledOutput(name)) {
            continue;
        }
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
        return Promise.resolve({ ok: false, errors: [`Manifest file not found: ${manifestPath}`] });
    }

    const expected: Record<string, string> = manifestData ?? JSON.parse(readFileSync(manifestPath, 'utf8'));
    const actualFiles = walk(join(pluginsRoot, 'plugins'), dirname(pluginsRoot));
    const actual: Record<string, string> = {};
    for (const { rel, full } of actualFiles) {
        actual[rel] = hashFile(full);
    }

    const errors: string[] = [];

    for (const [rel, hash] of Object.entries(expected)) {
        if (!actual[rel]) {
            errors.push(`Manifest entry ${rel} no longer exists (missing on disk).`);
        } else if (actual[rel] !== hash) {
            errors.push(`Hash mismatch for ${rel}.`);
        }
    }

    for (const rel of Object.keys(actual)) {
        if (!expected[rel]) {
            errors.push(`File ${rel} is not in the manifest (no longer exists).`);
        }
    }

    if (errors.length > 0) {
        logger.error('[SECURITY] Plugin integrity verification failed:');
        for (const err of errors) {
            logger.error('  - ' + err);
        }
        return Promise.resolve({ ok: false, errors });
    }

    return Promise.resolve({ ok: true, checked: Object.keys(expected).length });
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
