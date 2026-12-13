import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

describe('RUN_MODE=worker entry validation', () => {
    it('fails fast on missing required config in production worker mode', () => {
        const dir = mkdtempSync(join(tmpdir(), 'apollo-worker-mode-'));
        const envFile = join(dir, '.env');
        writeFileSync(envFile, '');

        const result = spawnSync(process.execPath, [
            '--import', 'tsx',
            '-e',
            "import('dotenv/config'); process.env.RUN_MODE='worker'; process.env.NODE_ENV='production'; process.env.DISCORD_TOKEN=''; process.env.QUEUE_ENABLED='true'; process.env.ALLOW_UNVERIFIED_PLUGINS='0'; await import('./src/index.ts');"
        ], {
            cwd: process.cwd(),
            env: {
                ...process.env,
                DOTENV_CONFIG_PATH: envFile,
                RUN_MODE: 'worker',
                NODE_ENV: 'production',
                DISCORD_TOKEN: '',
                QUEUE_ENABLED: 'true',
                ALLOW_UNVERIFIED_PLUGINS: '0'
            },
            encoding: 'utf8',
            timeout: 30000
        });

        const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
        expect(result.status).not.toBe(0);
        expect(output).toContain('[INFO] Starting in WORKER mode');
        expect(output).toContain('[FATAL] DISCORD_TOKEN is missing or unset.');
    });
});
