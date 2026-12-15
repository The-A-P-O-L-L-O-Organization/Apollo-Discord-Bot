import type { Plugin } from './Plugin.js';
import type { ParsedPluginManifest as PluginManifest } from './worker/pluginManifest.js';

export interface WorkerHostLike {
    startPlugin: (opts: { pluginId: string; dir: string; capabilities: string[]; manifest: unknown }) => Promise<{ child: unknown; granted: string[]; manifest: unknown }>;
    terminateWorker: (pluginId: string) => boolean;
    isDisabled: (id: string) => boolean;
}

export interface EventBusLike {
    subscribe: (name: string, handler: (...args: unknown[]) => void) => void;
    unsubscribeAllForPlugin: (pluginId: string) => Promise<void>;
}

export interface CommandSyncLike {
    syncCommands: (pluginId: string, commands: unknown[]) => Promise<void>;
}

export interface PluginEnablerOptions {
    workerHost: WorkerHostLike;
    eventBus: EventBusLike;
    commandSync: CommandSyncLike;
}

export class PluginEnabler {
    private workerHost: WorkerHostLike;
    private eventBus: EventBusLike;
    private commandSync: CommandSyncLike;
    private enabledPlugins = new Set<string>();

    constructor(options: PluginEnablerOptions) {
        this.workerHost = options.workerHost;
        this.eventBus = options.eventBus;
        this.commandSync = options.commandSync;
    }

    async enable(pluginId: string, plugin: Plugin, manifest: PluginManifest): Promise<void> {
        if (plugin.onEnable) {
            await plugin.onEnable();
        }

        for (const event of plugin.eventHandlers) {
            this.eventBus.subscribe(event.name, event.handler);
        }

        if (plugin.commands?.size) {
            await this.commandSync.syncCommands(pluginId, [...plugin.commands.values()]);
        }

        this.enabledPlugins.add(pluginId);
    }

    isEnabled(pluginId: string): boolean {
        return this.enabledPlugins.has(pluginId);
    }
}
