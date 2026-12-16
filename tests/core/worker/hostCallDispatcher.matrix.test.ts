import { describe, it, expect, vi } from 'vitest';
import { dispatchHostCall, HOST_CALL_NAMES, type HostCallHandlerDeps } from '../../../src/core/worker/hostCallDispatcher.js';

function makeDeps(overrides: Partial<HostCallHandlerDeps> = {}): HostCallHandlerDeps {
    return {
        sendMessage: vi.fn(async () => ({ id: 'msg-1' })),
        getOwnConfig: vi.fn(async () => ({ enabled: true })),
        setOwnConfig: vi.fn(async (_pluginId: string, config: Record<string, unknown>) => config),
        commandReply: vi.fn(async () => ({ id: 'reply-1' })),
        i18n: vi.fn(async () => 'translated'),
        ...overrides
    };
}

describe('hostCallDispatcher operation matrix', () => {
    it('covers all supported host call names explicitly', () => {
        expect(HOST_CALL_NAMES.sort()).toEqual([
            'api:commandReply',
            'api:getOwnConfig',
            'api:i18n',
            'api:sendMessage',
            'api:setOwnConfig'
        ]);
    });

    const authorizedCases: Array<{ method: string; payload: unknown; expectedKey: string; dep: keyof HostCallHandlerDeps }> = [
        { method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' }, expectedKey: 'result', dep: 'sendMessage' },
        { method: 'api:getOwnConfig', payload: {}, expectedKey: 'config', dep: 'getOwnConfig' },
        { method: 'api:setOwnConfig', payload: { config: { enabled: true } }, expectedKey: 'config', dep: 'setOwnConfig' },
        { method: 'api:commandReply', payload: { channelId: '123', content: 'ok', ephemeral: true }, expectedKey: 'result', dep: 'commandReply' },
        { method: 'api:i18n', payload: { key: 'hello', locale: 'en-US', ns: 'moderation' }, expectedKey: 'text', dep: 'i18n' }
    ];

    for (const c of authorizedCases) {
        it(`authorized success: ${c.method}`, async () => {
            const deps = makeDeps();
            const res = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set([c.method]) }, c.method, c.payload);
            expect(res.ok).toBe(true);
            expect(res[c.expectedKey]).toBeDefined();
            expect(deps[c.dep]).toHaveBeenCalledTimes(1);
        });

        it(`denied when capability missing: ${c.method}`, async () => {
            const deps = makeDeps();
            const res = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set() }, c.method, c.payload);
            expect(res.ok).toBe(false);
            expect(String(res.error)).toMatch(/not granted/i);
            expect(deps[c.dep]).not.toHaveBeenCalled();
        });

        it(`malformed payload rejected: ${c.method}`, async () => {
            const deps = makeDeps();
            const res = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set([c.method]) }, c.method, { bad: '__proto__' });
            expect(res.ok).toBe(false);
            expect(String(res.error)).toMatch(/Invalid host call payload|not granted|Unknown/i);
            expect(deps[c.dep]).not.toHaveBeenCalled();
        });
    }

    it('rejects unknown host call method (not in allowlist)', async () => {
        const deps = makeDeps();
        const res = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:sendMessage']) }, 'api:exec', {});
        expect(res.ok).toBe(false);
        expect(String(res.error)).toMatch(/Unknown host call/);
    });

    it('does not trust pluginId from payload for config operations (uses host context)', async () => {
        const deps = makeDeps();
        const res = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:setOwnConfig']) }, 'api:setOwnConfig', { config: { x: 1 }, pluginId: 'other' } as unknown);
        // strict schema rejects unknown keys
        expect(res.ok).toBe(false);
        expect(deps.setOwnConfig).not.toHaveBeenCalled();
    });

    it('propagates handler timeout/error as failure result (caller enforces timeout)', async () => {
        const deps = makeDeps({ sendMessage: vi.fn(async () => { throw new Error('timeout'); }) });
        await expect(dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:sendMessage']) }, 'api:sendMessage', { channelId: '123', content: 'hi' })).rejects.toThrow('timeout');
    });

    const timeoutCases: Array<{ method: string; payload: unknown; hang: keyof HostCallHandlerDeps }> = [
        { method: 'api:sendMessage', payload: { channelId: '123', content: 'hi' }, hang: 'sendMessage' },
        { method: 'api:getOwnConfig', payload: {}, hang: 'getOwnConfig' },
        { method: 'api:setOwnConfig', payload: { config: { enabled: true } }, hang: 'setOwnConfig' },
        { method: 'api:commandReply', payload: { channelId: '123', content: 'ok' }, hang: 'commandReply' },
        { method: 'api:i18n', payload: { key: 'hello' }, hang: 'i18n' }
    ];

    for (const c of timeoutCases) {
        it(`timeout handling per api method (caller-enforced): ${c.method}`, async () => {
            const hanging = vi.fn(() => new Promise(() => {}));
            const deps = makeDeps({ [c.hang]: hanging } as Partial<HostCallHandlerDeps>);
            const call = dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set([c.method]) }, c.method, c.payload);
            const timed = await Promise.race([
                call.then(() => ({ kind: 'resolved' as const })),
                new Promise<{ kind: 'timeout' }>((resolve) => setTimeout(() => resolve({ kind: 'timeout' }), 30))
            ]);
            expect(timed.kind).toBe('timeout'); // proves caller must enforce timeout (WorkerHost does)
            expect(hanging).toHaveBeenCalledTimes(1);
        });
    }
});
