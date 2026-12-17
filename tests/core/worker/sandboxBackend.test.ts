import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resolveSandboxBackend } from '../../../src/core/worker/sandboxBackend.js';

describe('sandboxBackend', () => {
    const oldEnv = { ...process.env };

    beforeEach(() => {
        process.env = { ...oldEnv };
        delete process.env['APOLLO_WORKER_SANDBOX'];
        delete process.env['ALLOW_UNSAFE_WORKER_SANDBOX'];
        process.env['NODE_ENV'] = 'test';
    });

    afterEach(() => {
        process.env = oldEnv;
    });

    it('fails closed by default', () => {
        const result = resolveSandboxBackend({ pluginId: 'demo', isThirdParty: true });
        expect(result.allowed).toBe(false);
        expect(result.backend).toBe('none');
    });

    it('fails closed for unsupported backend', () => {
        process.env['APOLLO_WORKER_SANDBOX'] = 'docker';
        const result = resolveSandboxBackend({ pluginId: 'demo', isThirdParty: true });
        expect(result.allowed).toBe(false);
    });

    it('allows explicit unsafe process backend only in non-production with explicit opt-in', () => {
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        const result = resolveSandboxBackend({ pluginId: 'demo', isThirdParty: true });
        expect(result.allowed).toBe(true);
        expect(result.backend).toBe('process');
    });

    it('rejects process backend in production', () => {
        process.env['NODE_ENV'] = 'production';
        process.env['APOLLO_WORKER_SANDBOX'] = 'process';
        process.env['ALLOW_UNSAFE_WORKER_SANDBOX'] = '1';
        const result = resolveSandboxBackend({ pluginId: 'demo', isThirdParty: true });
        expect(result.allowed).toBe(false);
    });

    it('rejects bwrap backend when network namespace isolation is unavailable in production', () => {
        process.env['NODE_ENV'] = 'production';
        process.env['APOLLO_WORKER_SANDBOX'] = 'bwrap';
        const result = resolveSandboxBackend(
            { pluginId: 'demo', isThirdParty: true },
            { probeBwrap: () => ({ ok: true, details: { networkIsolation: false } }) }
        );
        expect(result.allowed).toBe(false);
        expect(String(result.reason)).toMatch(/network/i);
    });

    it('rejects auto backend when only non-network-isolated bwrap is available in production', () => {
        process.env['NODE_ENV'] = 'production';
        process.env['APOLLO_WORKER_SANDBOX'] = 'auto';
        const result = resolveSandboxBackend(
            { pluginId: 'demo', isThirdParty: true },
            { probeBwrap: () => ({ ok: true, details: { networkIsolation: false } }) }
        );
        expect(result.allowed).toBe(false);
        expect(String(result.reason)).toMatch(/network/i);
    });

    it('allows non-network-isolated bwrap only with explicit local unsafe override in development', () => {
        process.env['NODE_ENV'] = 'test';
        process.env['APOLLO_WORKER_SANDBOX'] = 'bwrap';
        process.env['ALLOW_UNSAFE_WORKER_NO_NETNS'] = '1';
        const result = resolveSandboxBackend(
            { pluginId: 'demo', isThirdParty: true },
            { probeBwrap: () => ({ ok: true, details: { networkIsolation: false } }) }
        );
        expect(result.allowed).toBe(true);
        expect(result.backend).toBe('bwrap');
        expect(result.details?.['networkIsolation']).toBe(false);
    });
});
