import path from 'node:path';

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function isValidPluginId(pluginId: unknown): pluginId is string {
    if (typeof pluginId !== 'string') {
        return false;
    }
    if (pluginId.length === 0 || pluginId.length > 64) {
        return false;
    }
    if (pluginId === '.' || pluginId === '..') {
        return false;
    }
    if (pluginId.includes('/') || pluginId.includes('\\')) {
        return false;
    }
    return PLUGIN_ID_PATTERN.test(pluginId);
}

export function assertValidPluginId(pluginId: unknown, context = 'plugin id'): string {
    if (!isValidPluginId(pluginId)) {
        throw new Error(`Invalid ${context}: ${String(pluginId)}`);
    }
    return pluginId;
}

export function resolveContainedPath(rootDir: string, ...segments: string[]): string {
    const root = path.resolve(rootDir);
    const resolved = path.resolve(root, ...segments);
    const relative = path.relative(root, resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return resolved;
    }
    throw new Error(`Path escapes allowed root: ${root}`);
}

export function assertContainedPath(rootDir: string, targetPath: string): string {
    const root = path.resolve(rootDir);
    const resolved = path.resolve(targetPath);
    const relative = path.relative(root, resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return resolved;
    }
    throw new Error(`Path escapes allowed root: ${root}`);
}
