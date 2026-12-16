import { describe, it, expect, vi } from 'vitest';

describe('worker sandbox i18n capability', () => {
    it('allows api:i18n in manifests while rejecting unknown capabilities', async () => {
        const { normalizeCapabilities, KNOWN_CAPABILITIES } = await import('../src/core/worker/pluginManifest.js');
        expect(KNOWN_CAPABILITIES.has('api:i18n')).toBe(true);
        expect(normalizeCapabilities(['api:i18n'])).toEqual(['api:i18n']);
        expect(() => normalizeCapabilities(['totally:fake'])).toThrow(/unknown capability/i);
    });

    it('resolves es via host dispatcher when granted', async () => {
        const { i18n } = await import('../src/i18n/index.js');
        await i18n.init();
        const { dispatchHostCall } = await import('../src/core/worker/hostCallDispatcher.js');
        const deps = {
            sendMessage: vi.fn(),
            getOwnConfig: vi.fn(),
            setOwnConfig: vi.fn(),
            commandReply: vi.fn(),
            i18n: vi.fn(async ({ key, locale, ns }: { key: string; locale?: string; ns?: string }) => {
                const fixed = i18n.getFixedT(locale ?? 'en-US', ns ?? 'common');
                return fixed(key);
            })
        };
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:i18n']) }, 'api:i18n', { key: 'ok', locale: 'es-ES', ns: 'common' });
        expect(result).toMatchObject({ ok: true, text: 'OK' });
    });

    it('denies api:i18n when the capability was not granted', async () => {
        const { dispatchHostCall } = await import('../src/core/worker/hostCallDispatcher.js');
        const deps = {
            sendMessage: vi.fn(),
            getOwnConfig: vi.fn(),
            setOwnConfig: vi.fn(),
            commandReply: vi.fn(),
            i18n: vi.fn(async () => 'OK')
        };
        const result = await dispatchHostCall(deps, { pluginId: 'plain', grantedCapabilities: new Set(['api:sendMessage']) }, 'api:i18n', { key: 'ok', locale: 'es-ES', ns: 'common' });
        expect(result.ok).toBe(false);
        expect(String(result.error)).toMatch(/not granted/i);
    });

    it('rejects malformed/oversize i18n payloads', async () => {
        const { dispatchHostCall } = await import('../src/core/worker/hostCallDispatcher.js');
        const deps = {
            sendMessage: vi.fn(),
            getOwnConfig: vi.fn(),
            setOwnConfig: vi.fn(),
            commandReply: vi.fn(),
            i18n: vi.fn(async () => 'OK')
        };
        const result = await dispatchHostCall(deps, { pluginId: 'demo', grantedCapabilities: new Set(['api:i18n']) }, 'api:i18n', { key: 'x'.repeat(600), locale: 'es-ES', ns: 'common' });
        expect(result.ok).toBe(false);
        expect(String(result.error)).toMatch(/invalid/i);
    });

    it('child helper resolves es through host.call api:i18n', async () => {
        const { requestWorkerTranslation } = await import('../src/core/worker/workerChild.js');
        const call = vi.fn(async () => ({ ok: true, text: 'Vale' }));
        const host = { allowedCapabilities: new Set(['api:i18n']), call };
        const text = await requestWorkerTranslation(host as any, { key: 'ok', locale: 'es-ES', ns: 'common' });
        expect(text).toBe('Vale');
        expect(call).toHaveBeenCalledWith('api:i18n', expect.objectContaining({ key: 'ok', locale: 'es-ES' }));
    });
});

describe('interlink raw-locale (Option A)', () => {
    it('callee translates the caller locale, never pre-translated strings', async () => {
        const callerLocale = 'es-ES';
        const { dispatchHostCall } = await import('../src/core/worker/hostCallDispatcher.js');
        const deps = {
            sendMessage: vi.fn(),
            getOwnConfig: vi.fn(),
            setOwnConfig: vi.fn(),
            commandReply: vi.fn(),
            i18n: vi.fn(async ({ locale }: { locale?: string }) => (locale === 'es-ES' ? 'Hola' : 'Hello'))
        };
        const translated = await dispatchHostCall(deps, { pluginId: 'remote', grantedCapabilities: new Set(['api:i18n']) }, 'api:i18n', { key: 'greeting', locale: callerLocale, ns: 'common' });
        expect((translated as any).text).toBe('Hola');
    });
});
