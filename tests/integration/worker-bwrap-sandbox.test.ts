import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { probeBwrap } from '../../src/core/worker/sandboxBackend.js';
import { buildBwrapArgs } from '../../src/core/worker/sandboxLauncher.js';

const bwrap = probeBwrap();

describe.skipIf(!bwrap.ok)('worker bwrap OS sandbox (integration)', () => {
    it('enforces read-only root, masked secrets/data, and network isolation', () => {
        const cwd = process.cwd();
        const pluginDir = path.join(cwd, 'data', 'plugins', 'bwrap-proof');
        const secretFile = path.join(cwd, '.env.bwrap-proof');
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(path.join(pluginDir, 'plugin.json'), '{"id":"bwrap-proof"}');
        writeFileSync(secretFile, 'SECRET=topsecret\n');

        const script = `
          const fs = require('fs');
          const { spawnSync } = require('child_process');
          const out = {};
          try { fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8'); out.secret='READABLE'; } catch(e) { out.secret=e.code; }
          try { out.data = fs.readdirSync(${JSON.stringify(path.join(cwd,'data'))}); } catch(e) { out.data=e.code; }
          try { fs.writeFileSync(${JSON.stringify(path.join(cwd,'bwrap-write-proof'))}, 'x'); out.write='WRITABLE'; } catch(e) { out.write=e.code; }
          try { fs.writeFileSync('/tmp/bwrap-tmp-proof','x'); out.tmp='WRITABLE'; } catch(e) { out.tmp=e.code; }
          const net = spawnSync(process.execPath, ['-e', "fetch('https://example.com').then(()=>console.log('NET_OK')).catch(e=>console.log('NET_ERR'))"], { timeout: 8000, encoding: 'utf8' });
          out.net = (net.stdout+net.stderr).includes('NET_ERR') ? 'BLOCKED' : ((net.stdout+net.stderr).includes('NET_OK') ? 'ALLOWED' : 'UNKNOWN');
          process.stdout.write(JSON.stringify(out));
        `;

        const args = buildBwrapArgs({
            backend: 'bwrap',
            pluginId: 'bwrap-proof',
            pluginDir,
            workerChildPath: path.join(cwd, 'src/core/worker/workerChild.ts'),
            execArgv: [],
            env: {},
            networkIsolation: bwrap.details?.['networkIsolation'] !== false
        });

        // Replace command/entry from launcher with our probe script.
        const sep = args.indexOf('--');
        const probeArgs = args.slice(0, sep + 1).concat([process.execPath, '-e', script]);
        const r = spawnSync('bwrap', probeArgs, { encoding: 'utf8', timeout: 20000 });

        const hostWriteProof = path.join(cwd, 'bwrap-write-proof');
        const hostWriteExists = existsSync(hostWriteProof);
        try { rmSync(secretFile, { force: true }); } catch {}
        try { rmSync(hostWriteProof, { force: true }); } catch {}
        try { rmSync(pluginDir, { recursive: true, force: true }); } catch {}

        expect(r.status).toBe(0);
        const out = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
        expect(out['secret'] === 'EACCES' || out['secret'] === 'ENOENT' || out['secret'] === 'EPERM').toBe(true);
        // Host repo root is not bind-mounted (tmpfs overlay). A sandbox-local write must not land on host.
        expect(hostWriteExists).toBe(false);
        expect(out['tmp']).toBe('WRITABLE');
        // Minimal mount: host data dir is not mounted; plugin dir may be explicitly bound.
        if (Array.isArray(out['data'])) {
            expect(out['data']).toContain('plugins');
        } else {
            expect(['EACCES', 'ENOENT', 'EPERM']).toContain(out['data']);
        }
        if (bwrap.details?.['networkIsolation'] !== false) {
            expect(out['net']).toBe('BLOCKED');
        }
    });
});
