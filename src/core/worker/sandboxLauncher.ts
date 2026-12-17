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

function pushRoBind(args: string[], src: string, dest: string = src): void {
    args.push('--ro-bind', src, dest);
}

function pushRoBindIfExists(args: string[], src: string, dest: string = src): void {
    if (existsSync(src)) {
        pushRoBind(args, src, dest);
    }
}

function collectNodeRuntimeBinds(nodePath: string): string[] {
    const binds = new Set<string>();
    const nodeDir = path.dirname(nodePath);
    binds.add(nodeDir);

    const resolved = real(nodePath);
    binds.add(path.dirname(resolved));

    const fnmDir = process.env['FNM_DIR'];
    if (fnmDir) {
        binds.add(real(fnmDir));
    }
    const nvmDir = process.env['NVM_DIR'];
    if (nvmDir) {
        binds.add(real(nvmDir));
    }

    return [...binds].filter((p) => existsSync(p));
}

export function buildBwrapArgs(opts: SandboxLaunchOptions): string[] {
    const nodePath = real(process.execPath);
    const pluginDir = real(opts.pluginDir);
    const workerChildPath = real(opts.workerChildPath);
    const cwd = real(process.cwd());
    const workerChildDir = path.dirname(workerChildPath);
    const helper = real(opts.sandboxHelperPath ?? path.join(cwd, 'bin', 'sandbox-helper'));
    const useHelper = existsSync(helper);

    const args: string[] = [
        '--die-with-parent',
        '--new-session',
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts'
    ];
    if (opts.networkIsolation !== false) {
        args.push('--unshare-net');
    }

    // Minimal read-only runtime filesystem. No host root bind.
    for (const systemDir of ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc/alternatives', '/etc/ssl', '/etc/pki']) {
        pushRoBindIfExists(args, systemDir);
    }

    // Node runtime (supports fnm/nvm/home-installed node paths outside /usr).
    for (const bindPath of collectNodeRuntimeBinds(nodePath)) {
        pushRoBind(args, bindPath);
    }

    // Provide a minimal view of the project root: only src/, node_modules/, package files, and plugin dir.
    // Repo root itself is a tmpfs to avoid exposing .env/.git/data.
    args.push('--tmpfs', cwd);
    pushRoBindIfExists(args, path.join(cwd, 'src'));
    pushRoBindIfExists(args, path.join(cwd, 'node_modules'));
    pushRoBindIfExists(args, path.join(cwd, 'package.json'));
    pushRoBindIfExists(args, path.join(cwd, 'tsconfig.json'));
    pushRoBind(args, pluginDir);
    if (!workerChildDir.startsWith(path.join(cwd, 'src'))) {
        pushRoBind(args, workerChildDir);
    }

    // Helper binary if used (may live outside workerChildDir).
    if (useHelper) {
        pushRoBind(args, helper);
    }


    args.push(
        '--proc', '/proc',
        '--dev', '/dev',
        '--tmpfs', '/tmp',
        '--tmpfs', '/var/tmp',
        '--chdir', cwd
    );

    const command = useHelper
        ? [helper, '--cwd', cwd, '--plugin-dir', pluginDir, '--', nodePath, ...opts.execArgv, workerChildPath]
        : [nodePath, ...opts.execArgv, workerChildPath];

    args.push('--', ...command);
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
