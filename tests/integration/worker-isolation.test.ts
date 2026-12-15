import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequest } from '../../src/core/worker/rpc.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const childEntry = join(__dirname, '../fixtures/worker-plugins/child-entry.ts');
const sourceFixtureDir = join(__dirname, '../fixtures/worker-plugins/demo');
const fixtureDir = join(process.cwd(), 'data', 'plugins', 'demoi');

describe('worker isolation integration', () => {
    let child: ChildProcess;
    let pending: Map<string, (value: unknown) => void>;

    beforeAll(async() => {
        mkdirSync(join(process.cwd(), 'data', 'plugins'), { recursive: true });
        rmSync(fixtureDir, { recursive: true, force: true });
        cpSync(sourceFixtureDir, fixtureDir, { recursive: true });
        writeFileSync(join(fixtureDir, 'plugin.json'), JSON.stringify({ id: 'demoi', name: 'Demo', capabilities: ['events:messageCreate', 'api:sendMessage'] }));
        writeFileSync(join(fixtureDir, 'plugin.js'), readFileSync(join(fixtureDir, 'plugin.js'), 'utf8').replace(/'demo'/g, "'demoi'"));
        child = fork(childEntry, [], {
            execArgv: ['--import', 'tsx'],
            env: {
                ...process.env,
                PLUGIN_ID: 'demoi',
                PLUGIN_DIR: fixtureDir,
                PLUGIN_CAPABILITIES: JSON.stringify(['events:messageCreate', 'api:sendMessage'])
            },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc']
        });
        pending = new Map();
        child.on('message', (msg: unknown) => {
            const m = msg as { correlationId?: unknown; result?: unknown };
            if (typeof m.correlationId === 'string' && pending.has(m.correlationId)) {
                pending.get(m.correlationId)!(m.result);
                pending.delete(m.correlationId);
            }
        });
        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
    });

    afterAll(() => {
        child.kill();
        rmSync(fixtureDir, { recursive: true, force: true });
    });

    function rpc(method: string, payload: unknown): Promise<any> {
        const req = createRequest('demoi', method, payload);
        return new Promise((resolve) => {
            pending.set(req.correlationId, resolve);
            child.send(req);
        });
    }

    it('should load a plugin in a child process', async() => {
        const result = await rpc('lifecycle:load', {});
        expect(result.ok).toBe(true);
    });

    it('should dispatch events to the plugin', async() => {
        const event = await rpc('event:emit', { event: 'events:messageCreate', data: { id: 'm1', content: 'hello' } });
        expect(event.ok).toBe(true);
    });

    it('should run a command handler', async() => {
        const result = await rpc('command:run', { name: 'apollo' });
        expect(result.ok).toBe(true);
        expect(result.echoed).toBe('apollo');
    });

    it('should deny capabilities not granted', async() => {
        const result = await rpc('api:setOwnConfig', {});
        expect(result.ok).toBe(false);
    });
});
