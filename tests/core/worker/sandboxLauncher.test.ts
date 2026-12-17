import { describe, it, expect } from 'vitest';
import { buildBwrapArgs } from '../../../src/core/worker/sandboxLauncher.js';
import { realpathSync } from 'node:fs';
import path from 'node:path';

function real(p: string): string {
    try { return realpathSync(p); } catch { return path.resolve(p); }
}

describe('sandboxLauncher', () => {
    it('does not bind the host root filesystem', () => {
        const args = buildBwrapArgs({
            backend: 'bwrap',
            pluginId: 'demo',
            pluginDir: '/tmp/opencode/plugin-dir',
            workerChildPath: '/tmp/opencode/workerChild.ts',
            execArgv: ['--import=tsx'],
            env: {},
            networkIsolation: true
        });

        for (let i = 0; i < args.length - 1; i += 1) {
            expect(!(args[i] === '--ro-bind' && args[i + 1] === '/')).toBe(true);
        }
    });

    it('binds plugin and worker paths read-only and enforces network isolation', () => {
        const pluginDir = real(process.cwd());
        const workerChildPath = real(path.join(process.cwd(), 'src/core/worker/workerChild.ts'));
        const args = buildBwrapArgs({
            backend: 'bwrap',
            pluginId: 'demo',
            pluginDir,
            workerChildPath,
            execArgv: ['--import=tsx'],
            env: {},
            networkIsolation: true
        });

        expect(args).toContain('--unshare-net');
        expect(args).toContain('--ro-bind');
        expect(args).toContain(pluginDir);
        expect(args).toContain(workerChildPath);
        expect(args).toContain('--die-with-parent');
        expect(args).toContain('--new-session');
    });

    it('omits --unshare-net only when networkIsolation is explicitly disabled', () => {
        const args = buildBwrapArgs({
            backend: 'bwrap',
            pluginId: 'demo',
            pluginDir: process.cwd(),
            workerChildPath: path.join(process.cwd(), 'src/core/worker/workerChild.ts'),
            execArgv: [],
            env: {},
            networkIsolation: false
        });
        expect(args).not.toContain('--unshare-net');
    });
});
