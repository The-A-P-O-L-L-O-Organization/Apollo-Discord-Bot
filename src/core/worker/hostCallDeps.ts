import type { HostCallHandlerDeps } from './hostCallDispatcher.js';
import i18next from 'i18next';

export interface HostCallDepsOptions {
    sendMessage: HostCallHandlerDeps['sendMessage'];
    commandReply?: HostCallHandlerDeps['commandReply'];
}

export function createHostCallDeps(options: HostCallDepsOptions): HostCallHandlerDeps {
    return {
        sendMessage: options.sendMessage,
        getOwnConfig: async (pluginId: string) => {
            const { getData } = await import('../../utils/db.js');
            const store = await getData('plugin_runtime_config');
            const all = (store && typeof store === 'object') ? (store as Record<string, unknown>) : {};
            const value = all[pluginId];
            return (value && typeof value === 'object' && !Array.isArray(value)) ? value as Record<string, unknown> : {};
        },
        setOwnConfig: async (pluginId: string, pluginConfig: Record<string, unknown>) => {
            const { getData, setData } = await import('../../utils/db.js');
            const store = await getData('plugin_runtime_config');
            const all = (store && typeof store === 'object') ? { ...(store as Record<string, unknown>) } : {};
            all[pluginId] = pluginConfig;
            await setData('plugin_runtime_config', all);
            return pluginConfig;
        },
        commandReply: options.commandReply ?? (async () => {
            throw new Error('commandReply is unavailable in this context');
        }),
        i18n: async ({ key, locale, ns, vars, count }) => {
            const fixed = i18next.getFixedT(locale ?? 'en-US', ns ?? 'common');
            return fixed(key, { ...(vars ?? {}), ...(typeof count === 'number' ? { count } : {}) });
        }
    };
}
