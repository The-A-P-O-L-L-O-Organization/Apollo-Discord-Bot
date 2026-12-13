import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const OUTPUT = join(ROOT, 'plugin-manifest.json');

function walk(dir, base, files = []) {
    if (!existsSync(dir)) {
        return files;
    }
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
            walk(full, base, files);
        } else {
            const rel = relative(base, full).split(sep).join('/');
            files.push({ rel, full });
        }
    }
    return files;
}

const manifest = {};

for (const { rel, full } of walk(join(ROOT, 'src', 'plugins'), ROOT)) {
    manifest[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
}

for (const { rel, full } of walk(join(ROOT, 'dist', 'plugins'), ROOT)) {
    manifest[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
}

writeFileSync(OUTPUT, JSON.stringify(manifest, null, 2) + '\n');
console.log(`[MANIFEST] Wrote ${Object.keys(manifest).length} file hash(es) to plugin-manifest.json`);
