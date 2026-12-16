import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { SandboxBackendName } from './sandboxBackend.js';

export interface SandboxLaunchOptions {
    backend: SandboxBackendName;
    pluginId: string;
    pluginDir: string;
    workerChildPath: string;
    execArgv: string[];
    env: NodeJS.ProcessEnv;
    networkIsolation?: boolean;
    sandboxHelperPath?: string;
}

export interface SandboxLaunchResult {
    child: ChildProcess;
    command: string;
    args: string[];
}

function real(p: string): string {
    try { return realpathSync(p); } catch { return path.resolve(p); }
}

export function buildBwrapArgs(opts: SandboxLaunchOptions): string[] {
    const nodePath = real(process.execPath);
    const cwd = real(process.cwd());
    const pluginDir = real(opts.pluginDir);

    const args: string[] = [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
    ];
    if (opts.networkIsolation !== false) {
        args.push('--unshare-net');
    }
    args.push(
        '--ro-bind', '/', '/',
        '--remount-ro', '/',
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--tmpfs', '/var/tmp',
        '--chdir', cwd,
    );

    // Mask sensitive project files/dirs even though host root is ro-bound.
    try {
        for (const name of readdirSync(cwd)) {
            if (name === '.env' || name.startsWith('.env.')) {
                const p = path.join(cwd, name);
                if (existsSync(p)) args.push('--bind', '/dev/null', p);
            }
        }
    } catch {
        // best-effort fallback
        for (const name of ['.env', '.env.local', '.env.production', '.env.development', '.env.test']) {
            const p = path.join(cwd, name);
            if (existsSync(p)) args.push('--bind', '/dev/null', p);
        }
    }

    // Hide runtime data (db/logs/install records) but keep the target plugin dir readable.
    const dataDir = path.join(cwd, 'data');
    if (existsSync(dataDir)) {
        args.push('--tmpfs', dataDir);
        if (pluginDir.startsWith(dataDir) && existsSync(pluginDir)) {
            args.push('--ro-bind', pluginDir, pluginDir);
        }
    }

    // Hide .git and coverage
    for (const name of ['.git', 'coverage']) {
        const p = path.join(cwd, name);
        if (existsSync(p)) args.push('--tmpfs', p);
    }

    // Ensure node binary path is available (usually under /usr or fnm home; / is already bound)
    if (!existsSync(nodePath)) {
        args.push('--ro-bind', path.dirname(process.execPath), path.dirname(process.execPath));
    }

    const helper = opts.sandboxHelperPath ?? path.join(cwd, 'bin', 'sandbox-helper');
    const helperReal = real(helper);
    const useHelper = existsSync(helperReal);
    if (useHelper) {
        // helper is under ro-bound / already; ensure it's executable path is visible
        if (!helperReal.startsWith(cwd)) args.push('--ro-bind', helperReal, helperReal);
        args.push('--', helperReal, '--cwd', cwd, '--plugin-dir', pluginDir, '--', nodePath, ...opts.execArgv, real(opts.workerChildPath));
    } else {
        args.push('--', nodePath, ...opts.execArgv, real(opts.workerChildPath));
    }
    return args;
}

export function launchSandboxedWorker(opts: SandboxLaunchOptions): SandboxLaunchResult {
    if (opts.backend === 'bwrap') {
        const args = buildBwrapArgs(opts);
        const child = spawn('bwrap', args, {
            env: opts.env,
            stdio: ['pipe', 'pipe', 'pipe', 'ipc']
        });
        return { child, command: 'bwrap', args };
    }

    const child = spawn(process.execPath, [...opts.execArgv, opts.workerChildPath], {
        env: opts.env,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc']
    });
    return { child, command: process.execPath, args: [...opts.execArgv, opts.workerChildPath] };
}
