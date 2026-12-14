import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { verifyArchiveIntegrity } from '../../src/core/pluginInstallRecord.js';
import { writeInstallRecord, verifyInstalledPlugin } from '../../src/core/pluginInstallRecord.js';

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('plugin archive/install integrity', () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'apollo-integrity-'));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ id: 'demo', entry: 'plugin.js', capabilities: [] }));
        writeFileSync(join(dir, 'plugin.js'), 'export default class {}');
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('rejects extra unsigned files', () => {
        writeFileSync(join(dir, 'evil.js'), 'pwn()');
        const manifest = {
            pluginId: 'demo',
            entry: 'plugin.js',
            capabilities: [],
            files: {
                'plugin.json': hash(readFileSync(join(dir, 'plugin.json'), 'utf8')),
                'plugin.js': hash(readFileSync(join(dir, 'plugin.js'), 'utf8'))
            }
        };
        const result = verifyArchiveIntegrity(dir, manifest);
        expect(result.valid).toBe(false);
        expect(result.errors.some(e => e.includes('Unexpected file not in manifest'))).toBe(true);
    });

    it('rejects post-install file mutation via install record verification', () => {
        const base = mkdtempSync(join(tmpdir(), 'apollo-install-base-'));
        const pluginDir = join(base, 'demo');
        mkdirSync(pluginDir, { recursive: true });
        const js = 'export default class {}';
        const json = JSON.stringify({ id: 'demo', entry: 'plugin.js', capabilities: [] });
        writeFileSync(join(pluginDir, 'plugin.js'), js);
        writeFileSync(join(pluginDir, 'plugin.json'), json);
        writeInstallRecord(base, {
            pluginId: 'demo',
            version: '1.0.0',
            sourceUrl: 'file:///tmp/demo',
            installedAt: new Date().toISOString(),
            archiveSha256: null,
            manifestSha256: 'x',
            signer: null,
            keyId: null,
            files: { 'plugin.js': hash(js), 'plugin.json': hash(json) },
            entry: 'plugin.js',
            capabilities: []
        });

        writeFileSync(join(pluginDir, 'plugin.js'), 'export default class { pwn() {} }');
        const result = verifyInstalledPlugin(pluginDir, base, 'demo');
        expect(result.ok).toBe(false);
        expect(result.errors.some(e => e.includes('Hash mismatch'))).toBe(true);
        rmSync(base, { recursive: true, force: true });
    });
});
