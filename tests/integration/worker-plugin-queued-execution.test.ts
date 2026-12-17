import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('queued worker-plugin execution across processes', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'queued-demo';
    const pluginDir = join(root, pluginId);

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records', `${pluginId}.json`), { force: true });
        mkdirSync(pluginDir, { recursive: true });

        const pluginJs = `export default class QDemo {\n  static id = 'queued-demo';\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload) { return { ok: true, output: { seen: payload?.command ?? null } }; }\n}`;
        const pluginJson = JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: [] });
        writeFileSync(join(pluginDir, 'plugin.js'), pluginJs);
        writeFileSync(join(pluginDir, 'plugin.json'), pluginJson);
        writeInstallRecord(root, {
            pluginId,
            version: '1.0.0',
            sourceUrl: 'https://example.test/q.zip',
            installedAt: new Date().toISOString(),
            archiveSha256: 'test',
            manifestSha256: hash(pluginJson),
            signer: 'test',
            keyId: 'test-key',
            files: { 'plugin.js': hash(pluginJs), 'plugin.json': hash(pluginJson) },
            entry: 'plugin.js',
            capabilities: []
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records', `${pluginId}.json`), { force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
    });

    it('executes an installed worker plugin command via queue worker path', async () => {
        const { executeWorkerPluginCommand } = await import('../../src/queue/jobs/processCommand.js');
        const interaction = {
            id: 'i1',
            guildId: 'g1',
            channelId: 'c1',
            user: { id: 'u1' },
            locale: 'en-US',
            options: {}
        } as any;

        const handled = await executeWorkerPluginCommand(pluginId, 'ping', interaction);
        expect(handled).toBeTruthy();
        expect(typeof handled).toBe('object');
        const result = handled as unknown as { ok?: boolean; output?: { seen?: string | null } };
        expect(result.ok).toBe(true);
        expect(result.output?.seen).toBe('ping');
    }, 30000);
});
