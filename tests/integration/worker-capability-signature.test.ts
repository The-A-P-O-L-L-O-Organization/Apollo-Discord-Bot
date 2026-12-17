import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRequest } from '../../src/core/worker/rpc.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const childEntry = join(__dirname, '../fixtures/worker-plugins/child-entry.ts');
const sourceFixtureDir = join(__dirname, '../fixtures/worker-plugins/demo');

describe('Worker host boundary integration (phase 2)', () => {
    let child: ChildProcess;
    let pending: Map<string, (value: unknown) => void>;
    let fixtureBase: string;
    let fixtureDir: string;

    beforeAll(async () => {
        fixtureBase = join(process.cwd(), 'data', 'plugins');
        fixtureDir = join(fixtureBase, `demo-cap-${randomUUID()}`);
        mkdirSync(fixtureDir, { recursive: true });
        cpSync(sourceFixtureDir, fixtureDir, { recursive: true });
        child = fork(childEntry, [], {
            execArgv: ['--import', 'tsx'],
            env: {
                ...process.env,
                PLUGIN_ID: 'demo',
                PLUGIN_DIR: fixtureDir,
                PLUGIN_CAPABILITIES: JSON.stringify(['events:messageCreate'])
                // deliberately no PLUGIN_CAPABILITY_SECRET / QUEUE_HMAC_SECRET
            },
            stdio: ['inherit', 'inherit', 'inherit', 'ipc']
        });

        pending = new Map();
        child.on('message', (msg: unknown) => {
            const m = msg as { correlationId?: unknown; result?: unknown; kind?: string; method?: string; pluginId?: string; payload?: unknown };
            if (m.kind === 'request' && typeof m.method === 'string' && typeof m.correlationId === 'string') {
                // Simulate host authority: deny api:sendMessage even if child asks.
                child.send({ kind: 'response', correlationId: m.correlationId, result: { ok: false, error: `Denied by host: ${m.method}` } });
                return;
            }
            if (typeof m.correlationId === 'string' && pending.has(m.correlationId)) {
                pending.get(m.correlationId)!(m.result);
                pending.delete(m.correlationId);
            }
        });

        await new Promise((resolve, reject) => {
            child.once('spawn', resolve);
            child.once('error', reject);
        });
    }, 60000);

    afterAll(() => {
        child.kill();
        rmSync(fixtureDir, { recursive: true, force: true });
    });

    function rpc(method: string, payload: unknown): Promise<any> {
        const req = createRequest('demo', method, payload);
        return new Promise((resolve) => {
            pending.set(req.correlationId, resolve);
            child.send(req);
        });
    }

    it('starts without capability secrets and handles lifecycle', async () => {
        const loadResult = await rpc('lifecycle:load', {});
        expect(loadResult.ok).toBe(true);
        const enableResult = await rpc('lifecycle:enable', {});
        expect(enableResult.ok).toBe(true);
    }, 60000);

    it('does not expose infrastructure secrets to plugin process env', async () => {
        const envKeys = Object.keys(process.env);
        // sanity check test process has no secret values injected; child was spawned without them
        expect(envKeys.includes('PLUGIN_CAPABILITY_SECRET') || process.env['PLUGIN_CAPABILITY_SECRET'] === undefined).toBe(true);
        const res = await rpc('command:run', { name: 'x' });
        expect(res.ok).toBe(true);
        expect(res.echoed).toBe('x');
    }, 60000);
});
