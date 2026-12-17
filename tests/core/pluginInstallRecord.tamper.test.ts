import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeInstallRecord, readInstallRecord } from '../../src/core/pluginInstallRecord.js';

describe('plugin install record tamper evidence', () => {
    let dir: string;
    const oldEnv = { ...process.env };

    beforeEach(() => {
        process.env = { ...oldEnv, PLUGIN_INSTALL_RECORD_SECRET: 'test-secret' };
        dir = mkdtempSync(join(tmpdir(), 'apollo-install-record-'));
        writeFileSync(join(dir, 'plugin.js'), 'export default class {}');
    });

    afterEach(() => {
        process.env = oldEnv;
        rmSync(dir, { recursive: true, force: true });
    });

    it('rejects tampered record when HMAC secret is configured', () => {
        writeInstallRecord(dir, {
            pluginId: 'demo',
            version: '1.0.0',
            sourceUrl: 'file:///tmp/demo.zip',
            installedAt: new Date().toISOString(),
            archiveSha256: null,
            manifestSha256: 'manifest',
            signer: null,
            keyId: null,
            files: { 'plugin.js': 'abc' },
            entry: 'plugin.js',
            capabilities: []
        });

        const recordPath = join(dir, '.install-records', 'demo.json');
        const record = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
        record['files'] = { 'plugin.js': 'tampered' };
        record['manifestSha256'] = 'tampered';
        writeFileSync(recordPath, JSON.stringify(record));

        expect(() => readInstallRecord(dir, 'demo')).toThrow(/integrity signature/i);
    });
});
