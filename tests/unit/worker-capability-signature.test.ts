import { describe, it, expect } from 'vitest';
import { dispatchHostCall, isHostCallName } from '../../src/core/worker/hostCallDispatcher.js';

describe('hostCallDispatcher (phase 2)', () => {
    const deps = {
        sendMessage: async () => ({ id: 'msg1' }),
        getOwnConfig: async () => ({ enabled: true }),
        setOwnConfig: async (_pluginId: string, config: Record<string, unknown>) => config,
        commandReply: async () => ({ id: 'reply1' }),
        i18n: async () => 'translated'
    };

    it('recognizes known host call names', () => {
        expect(isHostCallName('api:sendMessage')).toBe(true);
        expect(isHostCallName('api:getOwnConfig')).toBe(true);
        expect(isHostCallName('api:nope')).toBe(false);
    });

    it('denies unknown host calls', async () => {
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:sendMessage']) }, 'api:unknown', {});
        expect(result.ok).toBe(false);
    });

    it('denies calls without grant', async () => {
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set() }, 'api:sendMessage', { channelId: '123', content: 'hi' });
        expect(result.ok).toBe(false);
        expect(String(result.error)).toMatch(/not granted/);
    });

    it('rejects malformed payloads', async () => {
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:sendMessage']) }, 'api:sendMessage', { channelId: 'not-a-snowflake' });
        expect(result.ok).toBe(false);
        expect(String(result.error)).toMatch(/invalid/i);
    });

    it('dispatches authorized valid calls', async () => {
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:i18n']) }, 'api:i18n', { key: 'hello' });
        expect(result.ok).toBe(true);
        expect((result as Record<string, unknown>)['text']).toBe('translated');
    });
});
