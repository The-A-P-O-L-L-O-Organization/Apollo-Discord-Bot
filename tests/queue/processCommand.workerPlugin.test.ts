import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeInstallRecord } from '../../src/core/pluginInstallRecord.js';

function hash(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

describe('executeWorkerPluginCommand host-call deps', () => {
    const root = join(process.cwd(), 'data', 'plugins');
    const pluginId = 'queue-hostcall-demo';
    const pluginDir = join(root, pluginId);

    beforeEach(() => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records', `${pluginId}.json`), { force: true });
        mkdirSync(pluginDir, { recursive: true });

        const pluginJs = `export default class QDemo {\n  static id = 'queue-hostcall-demo';\n  constructor(host){ this.host = host; }\n  async onLoad(){}\n  async onEnable(){}\n  async onDisable(){}\n  async onUnload(){}\n  async onCommand(payload) {\n    const cfg = await this.host.call('api:getOwnConfig', {});\n    const t = await this.host.call('api:i18n', { key: 'hello', locale: 'en-US', ns: 'common' });\n    const hasConfig = !!cfg && typeof cfg === 'object' && (cfg.ok === true || typeof cfg.error === 'string');\n    const hasI18n = !!t && t.ok === true && typeof t.text === 'string';\n    return { ok: true, output: { hasConfig, hasI18n, command: payload?.command ?? null } };\n  }\n}`;
        const pluginJson = JSON.stringify({ id: pluginId, entry: 'plugin.js', version: '1.0.0', capabilities: ['api:getOwnConfig', 'api:i18n'] });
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
            capabilities: ['api:getOwnConfig', 'api:i18n']
        });
    });

    afterEach(() => {
        rmSync(pluginDir, { recursive: true, force: true });
        rmSync(join(root, '.install-records', `${pluginId}.json`), { force: true });
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
        vi.resetModules();
    });

    it('services worker plugin host API calls in queue worker execution path', async () => {
        vi.resetModules();
        const { executeWorkerPluginCommand } = await import('../../src/queue/jobs/processCommand.js');
        const interaction = {
            id: 'i1',
            guildId: 'g1',
            channelId: 'c1',
            user: { id: 'u1' },
            locale: 'en-US',
            options: { data: [] }
        } as any;

        const handled = await executeWorkerPluginCommand(pluginId, 'ping', interaction);
        expect(handled).toBeTruthy();
        expect(typeof handled).toBe('object');
        const result = handled as unknown as { ok?: boolean; output?: { hasConfig?: boolean; hasI18n?: boolean; command?: string | null } };
        expect(result.ok).toBe(true);
        expect(result.output?.hasConfig).toBe(true);
        expect(result.output?.hasI18n).toBe(true);
        expect(result.output?.command).toBe('ping');
    }, 30000);
});
