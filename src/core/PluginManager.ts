import { logger } from '../utils/logger.js';
import { readdirSync, existsSync, rmSync, readFileSync } from 'fs';
import path from 'path';
import { verifyPluginManifest } from '../utils/manifest.js';
import { WorkerHost } from './worker/workerHost.js';
import { parsePluginManifest, type ParsedPluginManifest } from './worker/pluginManifest.js';
import type { WorkerInfo } from './worker/workerHost.js';
import type { Client, REST } from 'discord.js';
import type { EventBusImpl } from '../core/EventBus.js';
import type { Plugin as PluginBase } from '../core/Plugin.js';
import type { ApolloConfig } from '../types/config.js';
import type { ApolloClient, CommandModule } from '../types/shared.js';
import { PluginLoader } from './PluginLoader.js';
import { PluginEnabler } from './PluginEnabler.js';
import { PluginDisabler } from './PluginDisabler.js';
import { PluginReloader } from './PluginReloader.js';
import { WorkerPluginProxy } from './WorkerPluginProxy.js';
import { sortByDependencies, enablePluginsParallel } from './PluginDependencyResolver.js';
import { CommandSync } from './CommandSync.js';
import { BuiltinPluginLoader } from './BuiltinPluginLoader.js';
import { getData, setData } from '../utils/db.js';
import i18next from 'i18next';
import { createHostCallDeps } from './worker/hostCallDeps.js';

const ALL_PLUGIN_CAPABILITIES = [
    'events:ready',
    'events:messageCreate',
    'events:messageDelete',
    'events:messageUpdate',
    'events:guildMemberAdd',
    'events:guildMemberRemove',
    'events:channelCreate',
    'api:sendMessage',
    'api:getOwnConfig',
    'api:setOwnConfig',
    'api:commandReply',
    'api:i18n'
];

type PluginRuntimeState = 'discovered' | 'verified' | 'loaded' | 'starting' | 'active' | 'disabling' | 'disabled' | 'failed';

interface PluginInfo {
    origin: 'built-in' | 'installed';
    dir: string;
    worker?: { granted: string[] };
    proxy?: WorkerPluginProxy;
    commandNames?: string[];
    userDisabled?: boolean;
    dependencies?: string[];
    state?: PluginRuntimeState;
}

export interface PluginConstructor {
    id: string;
    dependencies: string[];
    version: string;
    requiredIntents: number[];
    requiredPartials: string[];
    new (_client: TypedClient, _manager: PluginManager): PluginBase;
}

export interface TypedClient extends Client {
    config: ApolloConfig;
    rest: REST;
    commands?: Map<string, unknown>;
}

export default class PluginManager {
    client: TypedClient;
    bus: EventBusImpl;
    plugins: Map<string, PluginBase>;
    _pluginRegistry: Map<string, PluginConstructor>;
    installedPlugins: Map<string, PluginInfo>;
    config: ApolloConfig | null;
    workerHost: WorkerHost;
    _capabilityIndex: Map<string, Set<string>>;
    _socketHandlers?: Map<string, (...args: unknown[]) => Promise<unknown>>;

    private _loader: PluginLoader;
    private _commandSync: CommandSync;
    private _enabler: PluginEnabler;
    private _disabler: PluginDisabler;
    private _reloader: PluginReloader;
    private _builtinLoader = new BuiltinPluginLoader();

    private _restartTimers: Map<string, NodeJS.Timeout>;
    private _restartAttempts: Map<string, { count: number; windowStartedAt: number }>;
    private _pluginStates: Map<string, PluginRuntimeState>;

    constructor(client: TypedClient, bus: EventBusImpl) {
        this.client = client;
        this.bus = bus;
        this.plugins = new Map();
        this._pluginRegistry = new Map();
        this.installedPlugins = new Map();
        this.config = null;
        this.workerHost = new WorkerHost();
        this._capabilityIndex = new Map();
        this._restartTimers = new Map();
        this._restartAttempts = new Map();
        this._pluginStates = new Map();

        // Initialize modular components - using type assertions to satisfy structural typing
        this._loader = new PluginLoader({ workerHost: this.workerHost as unknown as { startPlugin: (opts: { pluginId: string; dir: string; capabilities: string[]; manifest: unknown }) => Promise<{ child: unknown; granted: string[]; manifest: unknown }>; terminateWorker: (id: string) => boolean; isDisabled: (id: string) => boolean }, eventBus: this.bus });
        this._commandSync = new CommandSync(client);
        this._enabler = new PluginEnabler({ workerHost: this.workerHost as unknown as { startPlugin: (opts: { pluginId: string; dir: string; capabilities: string[]; manifest: unknown }) => Promise<{ child: unknown; granted: string[]; manifest: unknown }>; terminateWorker: (id: string) => boolean; isDisabled: (id: string) => boolean }, eventBus: this.bus, commandSync: this._commandSync });
        this._disabler = new PluginDisabler({ workerHost: this.workerHost, eventBus: this.bus });
        this._reloader = new PluginReloader({ loader: this._loader, disabler: this._disabler, enabler: this._enabler });
        this.workerHost.onPluginDisabled = (pluginId: string) => {
            void this.disablePlugin(pluginId).catch((err) => {
                logger.error({ err, pluginId, msg: '[PluginManager] Failed to disable crash-threshold plugin' });
            });
        };
        const anyHost = this.workerHost as unknown as { on?: (event: string, cb: (...args: any[]) => void) => void; setHostCallDeps?: (deps: unknown) => void };
        if (typeof anyHost.on === 'function') {
            anyHost.on('crash', ({ pluginId }: { pluginId: string }) => {
                this.scheduleWorkerRestart(pluginId);
            });
        }
        if (typeof anyHost.setHostCallDeps === 'function') {
            this.workerHost.setHostCallDeps(createHostCallDeps({
                sendMessage: async ({ channelId, content, embeds, replyToMessageId }) => {
                    const channel = await this.client.channels.fetch(channelId);
                    if (!channel || !('send' in channel) || typeof (channel as { send?: unknown }).send !== 'function') {
                        throw new Error('Channel not sendable');
                    }
                    const payload: Record<string, unknown> = {};
                    if (typeof content === 'string') {
                        payload['content'] = content;
                    }
                    if (Array.isArray(embeds)) {
                        payload['embeds'] = embeds;
                    }
                    if (typeof replyToMessageId === 'string') {
                        payload['reply'] = { messageReference: replyToMessageId };
                    }
                    const sent = await (channel as { send: (p: Record<string, unknown>) => Promise<{ id: string; channelId: string }> }).send(payload);
                    return { id: sent.id, channelId: sent.channelId };
                },
                commandReply: async ({ channelId, content }) => {
                    if (!channelId || typeof content !== 'string') {
                        throw new Error('commandReply requires channelId and content');
                    }
                    const channel = await this.client.channels.fetch(channelId);
                    if (!channel || !('send' in channel) || typeof (channel as { send?: unknown }).send !== 'function') {
                        throw new Error('Channel not sendable');
                    }
                    const sent = await (channel as { send: (p: Record<string, unknown>) => Promise<{ id: string; channelId: string }> }).send({ content });
                    return { id: sent.id, channelId: sent.channelId };
                }
            }));
        }
    }

    async loadAll(config: ApolloConfig): Promise<void> {
        const verify = await verifyPluginManifest();
        if (!verify.ok) {
            throw new Error('Plugin integrity verification failed. Run `pnpm manifest` and commit the updated plugin-manifest.json.');
        }
        this.config = config;
        const enabled = config.plugins.enabled;
        const disabledConfigured = new Set((config.plugins as unknown as { disabled?: string[] }).disabled ?? []);
        const disabledState = await this.getDisabledPluginState();
        for (const id of disabledState) disabledConfigured.add(id);
        const paths = config.plugins.paths;
        const directory: string = paths.core;
        const enabledArray: string[] = (Array.isArray(enabled) ? enabled : [enabled]).filter(id => !disabledConfigured.has(id));
        this._rebuildInstalledPlugins();
        const allIds: string[] = [...enabledArray];

        const loadPromises = allIds.map(id => {
            const installed = this.installedPlugins.get(id);
            if (installed !== undefined) {
                return this.loadInstalledPlugin(id, installed.dir);
            }
            return this.loadPlugin(id, directory);
        });
        await Promise.all(loadPromises);

        const sorted = this._sortByDependencies(allIds);
        await this._enablePluginsParallel(sorted.filter(id => !disabledConfigured.has(id)));
        await this._syncDiscordCommands();
    }

    private async getDisabledPluginState(): Promise<string[]> {
        try {
            const store = await getData('plugin_disabled_state');
            const ids = (store && typeof store === 'object') ? (store as Record<string, unknown>)['ids'] : undefined;
            return Array.isArray(ids) ? ids.filter((v): v is string => typeof v === 'string') : [];
        } catch {
            return [];
        }
    }

    private async setPluginDisabledState(pluginId: string, disabled: boolean): Promise<void> {
        const current = new Set(await this.getDisabledPluginState());
        if (disabled) current.add(pluginId); else current.delete(pluginId);
        await setData('plugin_disabled_state', { ids: [...current] });
    }

    private scheduleWorkerRestart(pluginId: string): void {
        if (this.workerHost.isDisabled(pluginId)) {
            return;
        }
        const info = this.installedPlugins.get(pluginId);
        if (!info || info.origin !== 'installed' || info.userDisabled) {
            return;
        }
        if (this._restartTimers.has(pluginId)) {
            return;
        }
        const now = Date.now();
        const windowMs = 5 * 60 * 1000;
        const maxAttempts = 5;
        const state = this._restartAttempts.get(pluginId) ?? { count: 0, windowStartedAt: now };
        if (now - state.windowStartedAt > windowMs) {
            state.count = 0;
            state.windowStartedAt = now;
        }
        if (state.count >= maxAttempts) {
            logger.error({ pluginId, attempts: state.count, windowMs, msg: '[PluginManager] Worker restart limit exceeded; disabling plugin' });
            this.workerHost.disablePlugin(pluginId);
            void this.disablePlugin(pluginId).catch((err) => {
                logger.error({ err, pluginId, msg: '[PluginManager] Failed to disable plugin after restart limit' });
            });
            return;
        }
        state.count += 1;
        this._restartAttempts.set(pluginId, state);
        const delay = this.workerHost.getBackoffMs(pluginId);
        const timer = setTimeout(() => {
            void (async () => {
                this._restartTimers.delete(pluginId);
                const current = this.installedPlugins.get(pluginId);
                if (this.workerHost.isDisabled(pluginId) || !current || current.userDisabled) {
                    return;
                }
                try {
                    logger.warn({ pluginId, delay, attempt: state.count, msg: '[PluginManager] Restarting crashed worker plugin' });
                    await this.reloadPlugin(pluginId);
                    this.workerHost.clearCrashHistory(pluginId);
                    this._restartAttempts.delete(pluginId);
                } catch (err) {
                    logger.error({ err, pluginId, msg: '[PluginManager] Worker restart failed' });
                    this.scheduleWorkerRestart(pluginId);
                }
            })();
        }, delay);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        this._restartTimers.set(pluginId, timer);
    }

    /**
     * Enables plugins in parallel where possible, respecting dependencies
     * Groups plugins by dependency level and enables each level in parallel
     */
    async _enablePluginsParallel(sortedIds: string[]): Promise<void> {
        await enablePluginsParallel(sortedIds, id => this._pluginRegistry.get(id)?.dependencies ?? [], id => this.enablePlugin(id));
    }

    private thirdPartyPluginsAllowed(): boolean {
        return process.env['NODE_ENV'] !== 'production' || process.env['ENABLE_THIRD_PARTY_PLUGINS'] === '1';
    }

    _rebuildInstalledPlugins(): void {
        if (!this.thirdPartyPluginsAllowed()) {
            return;
        }
        const optionalDir = path.join(
            process.cwd(),
            this.config?.plugins?.paths?.installed ?? './data/plugins'
        );
        if (!existsSync(optionalDir)) { return; }
        const entries = readdirSync(optionalDir);
        for (const entry of entries) {
            if (!this.installedPlugins.has(entry) && existsSync(path.join(optionalDir, entry, 'plugin.json')) && existsSync(path.join(optionalDir, entry, 'plugin.js'))) {
                let dependencies: string[] = [];
                try {
                    const raw = JSON.parse(readFileSync(path.join(optionalDir, entry, 'plugin.json'), 'utf8')) as Record<string, unknown>;
                    const deps = raw['dependencies'];
                    if (Array.isArray(deps)) dependencies = deps.filter((d): d is string => typeof d === 'string');
                } catch {
                    dependencies = [];
                }
                this.installedPlugins.set(entry, {
                    origin: 'installed',
                    dir: path.join(optionalDir, entry),
                    dependencies
                });
            }
        }
    }

    private getPluginDependencies(id: string): string[] {
        const reg = this._pluginRegistry.get(id);
        if (reg?.dependencies?.length) return reg.dependencies;
        const plugin = this.plugins.get(id);
        const ctorDeps = (plugin?.constructor as unknown as { dependencies?: string[] } | undefined)?.dependencies;
        if (Array.isArray(ctorDeps) && ctorDeps.length > 0) return ctorDeps;
        const info = this.installedPlugins.get(id);
        if (info?.dependencies?.length) return info.dependencies;
        return [];
    }

    _sortByDependencies(ids: string[]): string[] {
        return sortByDependencies(ids, id => this.getPluginDependencies(id));
    }

    async _syncDiscordCommands(changedPluginId: string | null = null): Promise<void> {
        if (changedPluginId) {
            const plugin = this.plugins.get(changedPluginId);
            if (!plugin) { return; }
            const maybeCommands = plugin.getCommands?.() as CommandModule[] | Promise<CommandModule[]> | undefined;
            await this._commandSync.syncCommands(changedPluginId, await maybeCommands ?? []);
        } else {
            await this._commandSync.syncAllCommands();
        }
    }

    async syncCommands(pluginId: string, commands: unknown[]): Promise<void> {
        await this._commandSync.syncCommands(pluginId, commands);
    }

    async loadPlugin(id: string, baseDir = './src/plugins'): Promise<PluginBase> {
        if (this.plugins.has(id)) { return this.plugins.get(id)!; }

        const loaded = this._loader.getLoadedPlugin(id);
        if (loaded) {
            this.plugins.set(id, loaded.plugin);
            return loaded.plugin;
        }

        // Check if this is an installed plugin (has plugin.json) or built-in
        const manifestPath = path.join(process.cwd(), baseDir, id, 'plugin.json');
        let plugin: PluginBase;

        if (existsSync(manifestPath)) {
            const dir = path.join(process.cwd(), baseDir, id);
            await this.loadInstalledPlugin(id, dir);
            const proxy = this.plugins.get(id);
            if (!proxy) {
                throw new Error(`Plugin ${id} failed to start in sandboxed worker`);
            }
            return proxy;
        } else {
            plugin = await this.loadBuiltinPlugin(id, baseDir);
        }

        // Register in PluginManager's registry and plugins map
        const PluginClass = plugin.constructor as PluginConstructor;
        this._pluginRegistry.set(id, PluginClass);
        this.plugins.set(id, plugin);

        // Set directory and call onLoad
        plugin.setDirectory(plugin.directory ?? '');
        await plugin.onLoad();
        plugin.loaded = true;

        const optionalDir = (this.client.config.plugins as { optionalDirectory?: string })?.optionalDirectory ?? './data/plugins';
        const pluginDirValue = plugin.directory;
        const isOptional = pluginDirValue?.startsWith(path.join(process.cwd(), optionalDir));
        this.installedPlugins.set(id, {
            origin: isOptional ? 'installed' : 'built-in',
            dir: pluginDirValue ?? ''
        });

        return plugin;
    }

    async loadBuiltinPlugin(id: string, baseDir = './src/plugins'): Promise<PluginBase> {
        let PluginClass = this._pluginRegistry.get(id);
        let pluginDir = path.join(process.cwd(), baseDir, id);
        if (!PluginClass) {
            const preferJs = process.env['NODE_ENV'] === 'production';
            const installedDir = this.config?.plugins?.paths?.installed ?? './data/plugins';
            const result = await this._builtinLoader.load(id, baseDir, preferJs, installedDir);
            PluginClass = result.PluginClass as unknown as PluginConstructor;
            pluginDir = result.pluginDir;
            this._pluginRegistry.set(id, PluginClass);
        }

        const plugin = new PluginClass(this.client, this);
        plugin.setDirectory(pluginDir);
        return plugin;
    }

    async unloadPlugin(id: string): Promise<void> {
        const plugin = this.plugins.get(id);
        if (!plugin) { throw new Error(`Plugin ${id} not loaded`); }
        if (plugin.enabled) { throw new Error(`Disable plugin ${id} before unloading`); }
        await plugin.onUnload();
        plugin.loaded = false;
        this.plugins.delete(id);
        this._loader.clearCache(id);
    }

    async enablePlugin(id: string): Promise<void> {
        const plugin = this.plugins.get(id);
        if (!plugin) { throw new Error(`Plugin ${id} not loaded`); }
        if (plugin.enabled) { return; }
        this.setPluginState(id, 'starting');

        const info = this.installedPlugins.get(id);
        if (info?.origin === 'installed') {
            const proxy = plugin as unknown as WorkerPluginProxy;
            if (this.workerHost.isDisabled(id)) {
                this.workerHost.clearDisabled(id);
                this.workerHost.clearCrashHistory(id);
            }
            if (!this.workerHost.getWorker(id)) {
                const { verifyInstalledPlugin } = await import('./pluginInstallRecord.js');
                const verification = verifyInstalledPlugin(info.dir, path.dirname(info.dir), id);
                if (!verification.ok) {
                    throw new Error(`Installed plugin integrity verification failed for ${id}: ${verification.errors.join('; ')}`);
                }
                const manifest = await parsePluginManifest({ dir: info.dir });
                const worker = await this.workerHost.startPlugin({ pluginId: id, dir: info.dir, capabilities: ALL_PLUGIN_CAPABILITIES, manifest: manifest as unknown as { id?: string; resourceLimits?: { memoryMB?: number; cpuPercent?: number }; capabilities?: string[]; [key: string]: unknown } });
                if (!worker) {
                    throw new Error(`Worker was not started for plugin ${id}`);
                }
                await this.waitForWorkerReady(id);
                info.worker = worker;
            }
            await proxy.onEnable();
            (plugin as unknown as { enabled: boolean }).enabled = true;
            await proxy.getCommands();
            info.commandNames = this.registerWorkerCommands(id, proxy);
            this.registerWorkerCapabilities(id, info.worker?.granted);
            info.userDisabled = false;
            await this.setPluginDisabledState(id, false).catch(() => undefined);
            this.setPluginState(id, 'active');
            await this._syncDiscordCommands();
            return;
        }

        const deps = this.getPluginDependencies(id);
        for (const depId of deps) {
            const dep = this.plugins.get(depId);
            if (!dep?.enabled) {
                throw new Error(`Dependency ${depId} not enabled for plugin ${id}`);
            }
        }

        this.bus.removeAll(id);
        const loaded = this._loader.getLoadedPlugin(id);
        const manifest = loaded?.manifest ?? { id, name: id, capabilities: [], dependencies: [] };

        await this._enabler.enable(id, plugin, manifest);
        plugin.enabled = true;
        this.setPluginState(id, 'active');
        await this.setPluginDisabledState(id, false).catch(() => undefined);
    }

    async disablePlugin(id: string): Promise<void> {
        const plugin = this.plugins.get(id);
        if (!plugin) { throw new Error(`Plugin ${id} not loaded`); }
        if (!plugin.enabled) { return; }
        this.setPluginState(id, 'disabling');
        const restartTimer = this._restartTimers?.get(id);
        if (restartTimer) { clearTimeout(restartTimer); this._restartTimers?.delete(id); }

        this.unregisterPluginCommands(id);
        await this._disabler.disable(id, plugin);
        this.bus.viewFor(id)?.dispose();
        this.bus.removeAll(id);
        plugin.enabled = false;

        const info = this.installedPlugins.get(id);
        if (info) info.userDisabled = true;
        if (info?.origin === 'installed') {
            this.unregisterWorkerCapabilities(id, info.worker?.granted);
        }
        await this.setPluginDisabledState(id, true).catch(() => undefined);
        this.setPluginState(id, 'disabled');
        await this._syncDiscordCommands();
    }

    async reloadPlugin(id: string): Promise<void> {
        const info = this.installedPlugins.get(id);
        if (info?.origin === 'installed') {
            const plugin = this.plugins.get(id);
            if (plugin?.enabled) {
                this.setPluginState(id, 'disabling');
                this.unregisterPluginCommands(id);
                await this._disabler.disable(id, plugin).catch(() => undefined);
                this.bus.viewFor(id)?.dispose();
                this.bus.removeAll(id);
                (plugin as unknown as { enabled: boolean }).enabled = false;
                this.setPluginState(id, 'disabled');
            }
            const restartTimer = this._restartTimers?.get(id);
            if (restartTimer) { clearTimeout(restartTimer); this._restartTimers?.delete(id); }
            this.unregisterWorkerCapabilities(id, info.worker?.granted);
            this.workerHost.terminateWorker(id);
            this.plugins.delete(id);
            this._pluginRegistry.delete(id);
            this._loader.clearCache(id);
            await this.loadInstalledPlugin(id, info.dir);
            return;
        }
        const result = await this._reloader.reload(id, './src/plugins', this.client as unknown as ApolloClient, this);
        this.plugins.set(id, result.plugin);
        await this._syncDiscordCommands(id);
    }

    async installPlugin(id: string): Promise<void> {
        this.assertThirdPartyPluginsAllowed(`install:${id}`);
        if (this.plugins.has(id)) { throw new Error(`Plugin ${id} is already loaded`); }

        const { default: PluginRegistry } = await import('./PluginRegistry.js');
        const pluginsConfig = this.client.config.plugins as { registryFile?: string; paths?: { installed?: string }; enabled: string[] };
        const registry = new PluginRegistry(
            pluginsConfig.registryFile ?? './data/plugins/registry.json'
        );

        const entry = registry.get(id);
        if (!entry) { throw new Error(`Plugin ${id} not found in registry`); }

        const { installPlugin: installVerifiedPlugin } = await import('./pluginDownloader.js');

        const destDir = path.join(
            process.cwd(),
            pluginsConfig.paths?.installed ?? './data/plugins',
            id
        );

        if (existsSync(destDir)) {
            throw new Error(`Plugin ${id} is already installed at ${destDir}`);
        }

        logger.info({ msg: `[PluginManager] Downloading ${id} from ${entry.downloadUrl}...` });
        try {
            await installVerifiedPlugin({ downloadUrl: entry.downloadUrl, id, version: entry.version }, { destDir, verifySignature: true });
        } catch (err) {
            rmSync(destDir, { recursive: true, force: true });
            throw err;
        }

        const enabled = this.client.config.plugins.enabled;
        if (!enabled.includes(id)) {
            enabled.push(id);
        }

        await this.loadInstalledPlugin(id, destDir);
        await this._syncDiscordCommands(id);

        logger.info({ msg: `[PluginManager] Successfully installed plugin ${id}` });
    }

    private getCommandName(command: unknown): string | null {
        if (!command || typeof command !== 'object') return null;
        const record = command as Record<string, unknown>;
        if (typeof record['name'] === 'string' && record['name'].length > 0) return record['name'];
        const data = record['data'] as { name?: unknown } | undefined;
        if (data && typeof data.name === 'string' && data.name.length > 0) return data.name;
        return null;
    }

    private setPluginState(id: string, state: PluginRuntimeState): void {
        if (!this._pluginStates) this._pluginStates = new Map();
        const prev = this._pluginStates.get(id);
        const allowed: Record<PluginRuntimeState, PluginRuntimeState[]> = {
            discovered: ['verified', 'failed', 'disabled'],
            verified: ['loaded', 'starting', 'failed', 'disabled'],
            loaded: ['starting', 'disabled', 'failed'],
            starting: ['loaded', 'active', 'failed', 'disabled'],
            active: ['disabling', 'failed'],
            disabling: ['disabled', 'failed'],
            disabled: ['discovered', 'verified', 'starting', 'loaded', 'failed'],
            failed: ['discovered', 'verified', 'disabled']
        };
        if (prev && prev !== state) {
            if (!allowed[prev].includes(state)) {
                throw new Error(`Invalid plugin state transition for ${id}: ${prev} -> ${state}`);
            }
        }
        this._pluginStates.set(id, state);
        const info = this.installedPlugins?.get(id);
        if (info) info.state = state;
    }

    getPluginState(id: string): PluginRuntimeState | undefined {
        return this._pluginStates.get(id);
    }

    private registerWorkerCommands(pluginId: string, proxy: WorkerPluginProxy): string[] {
        const commands = Array.isArray(proxy.commands) ? proxy.commands : [];
        const names: string[] = [];
        for (const command of commands) {
            const name = this.getCommandName(command);
            if (!name) continue;
            const cmdRecord = command as unknown as Record<string, unknown>;
            const wrapper: Record<string, unknown> = {
                ...cmdRecord,
                pluginId,
                canQueue: cmdRecord['canQueue'] === true,
                execute: async (interaction: unknown) => proxy.executeCommand(name, interaction)
            };
            this.client.commands?.set(name, wrapper);
            names.push(name);
        }
        return names;
    }

    private registerWorkerCapabilities(pluginId: string, granted: string[] | undefined): void {
        for (const cap of granted ?? []) {
            if (!this._capabilityIndex.has(cap)) {
                this._capabilityIndex.set(cap, new Set());
            }
            this._capabilityIndex.get(cap)!.add(pluginId);
        }
    }

    private unregisterWorkerCapabilities(pluginId: string, granted?: string[]): void {
        if (!this._capabilityIndex) {
            return;
        }
        const caps = granted ?? Array.from(this._capabilityIndex.keys());
        for (const cap of caps) {
            const set = this._capabilityIndex.get(cap);
            if (!set) {
                continue;
            }
            set.delete(pluginId);
            if (set.size === 0) {
                this._capabilityIndex.delete(cap);
            }
        }
    }

    private unregisterPluginCommands(pluginId: string): void {
        const commands = this.client.commands;
        if (!commands) {
            return;
        }
        for (const [name, command] of commands.entries()) {
            const record = command as { pluginId?: unknown };
            if (record?.pluginId === pluginId) {
                commands.delete(name);
            }
        }
        const info = this.installedPlugins.get(pluginId);
        if (info) {
            info.commandNames = [];
        }
    }

    private assertThirdPartyPluginsAllowed(operation: string): void {
        if (process.env['NODE_ENV'] === 'production' && process.env['ENABLE_THIRD_PARTY_PLUGINS'] !== '1') {
            throw new Error(`[SECURITY] Third-party plugins are disabled in production (${operation}). Set ENABLE_THIRD_PARTY_PLUGINS=1 only after isolation controls are verified.`);
        }
    }

    async loadInstalledPlugin(pluginId: string, dir: string, manifest?: ParsedPluginManifest): Promise<WorkerInfo> {
        this.assertThirdPartyPluginsAllowed(`load:${pluginId}`);
        this.setPluginState(pluginId, 'discovered');
        const { verifyInstalledPlugin } = await import('./pluginInstallRecord.js');
        const verification = verifyInstalledPlugin(dir, path.dirname(dir), pluginId);
        if (!verification.ok) {
            this.setPluginState(pluginId, 'failed');
            throw new Error(`Installed plugin integrity verification failed for ${pluginId}: ${verification.errors.join('; ')}`);
        }
        this.setPluginState(pluginId, 'verified');
        manifest ??= await parsePluginManifest({ dir });
        this.setPluginState(pluginId, 'starting');
        const worker = await this.workerHost.startPlugin({
            pluginId,
            dir,
            capabilities: ALL_PLUGIN_CAPABILITIES,
            manifest: manifest as unknown as { id?: string; resourceLimits?: { memoryMB?: number; cpuPercent?: number }; capabilities?: string[]; [key: string]: unknown }
        });
        if (!worker) {
            this.setPluginState(pluginId, 'failed');
            throw new Error(`Worker was not started for plugin ${pluginId}`);
        }
        await this.waitForWorkerReady(pluginId);
        const proxy = new WorkerPluginProxy(pluginId, this.workerHost, { dir });
        proxy.setDirectory(dir);
        this.plugins.set(pluginId, proxy as unknown as PluginBase);
        this.installedPlugins.set(pluginId, { origin: 'installed', dir, worker, proxy, commandNames: [], userDisabled: false, dependencies: manifest.dependencies ?? [], state: 'starting' });
        this.registerWorkerCapabilities(pluginId, worker.granted);
        await proxy.onLoad();
        proxy.loaded = true;
        this.setPluginState(pluginId, 'loaded');
        await proxy.getCommands();
        const commandNames = this.registerWorkerCommands(pluginId, proxy);
        const info = this.installedPlugins.get(pluginId);
        if (info) {
            info.commandNames = commandNames;
            info.worker = worker;
        }
        this.setPluginState(pluginId, 'starting');
        await proxy.onEnable();
        proxy.enabled = true;
        this.registerWorkerCapabilities(pluginId, worker.granted);
        this.setPluginState(pluginId, 'active');
        await this._syncDiscordCommands();
        return worker;
    }

    async waitForWorkerReady(pluginId: string): Promise<void> {
        if (this.workerHost.isWorkerReady(pluginId)) { return; }
        return new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.workerHost.off('workerMessage', handler);
                reject(new Error(`Worker ready timeout for plugin ${pluginId}`));
            }, 10000);
            if (typeof timeout.unref === 'function') { timeout.unref(); }
            const handler = (msg: unknown): void => {
                if (typeof msg === 'object' && msg !== null &&
                    (msg as { type?: unknown }).type === 'lifecycle:ready' &&
                    (msg as { pluginId?: unknown }).pluginId === pluginId) {
                    clearTimeout(timeout);
                    this.workerHost.off('workerMessage', handler);
                    resolve();
                }
            };
            this.workerHost.on('workerMessage', handler);
        });
    }

    async uninstallPlugin(id: string): Promise<void> {
        const restartTimer = this._restartTimers?.get(id);
        if (restartTimer) { clearTimeout(restartTimer); this._restartTimers?.delete(id); }
        const info = this.installedPlugins.get(id);
        if (this.plugins.has(id)) {
            if (info?.origin !== 'installed') {
                throw new Error(`Plugin ${id} is a built-in plugin and cannot be uninstalled`);
            }
            if (this.isEnabled(id)) {
                await this.disablePlugin(id).catch(() => undefined);
            }
            this.unregisterWorkerCapabilities(id, info?.worker?.granted);
            this.unregisterPluginCommands(id);
            this.workerHost.terminateWorker(id);
            this.plugins.delete(id);
            this._loader.clearCache(id);
            this._pluginRegistry.delete(id);
            this.installedPlugins.delete(id);
        } else {
            this.unregisterWorkerCapabilities(id, info?.worker?.granted);
            this.unregisterPluginCommands(id);
        }

        const optionalDir = path.join(
            process.cwd(),
            (this.client.config.plugins as { optionalDirectory?: string }).optionalDirectory ?? './data/plugins'
        );
        const pluginDir = info?.dir ?? path.join(optionalDir, id);

        if (existsSync(pluginDir)) {
            rmSync(pluginDir, { recursive: true, force: true });
            logger.info({ msg: `[PluginManager] Removed plugin directory ${pluginDir}` });
        } else if (!info) {
            throw new Error(`Plugin ${id} is not loaded and no install directory found at ${pluginDir}`);
        }

        const enabled = this.client.config.plugins.enabled;
        const idx = enabled.indexOf(id);
        if (idx !== -1) { enabled.splice(idx, 1); }
        await this.setPluginDisabledState(id, false).catch(() => undefined);
        this._pluginStates.delete(id);

        await this._syncDiscordCommands();
        logger.info({ msg: `[PluginManager] Successfully uninstalled plugin ${id}` });
    }

    getPlugin(id: string): PluginBase | undefined { return this.plugins.get(id); }

    isEnabled(id: string): boolean {
        const p = this.plugins.get(id);
        return p ? p.enabled : false;
    }

    listPlugins(): { id: string; version: string; loaded: boolean; enabled: boolean }[] {
        return [...this.plugins.entries()].map(([id, p]) => ({
            id,
            version: (p.constructor as { version?: string }).version ?? '1.0.0',
            loaded: p.loaded,
            enabled: p.enabled
        }));
    }

    scanPlugins(baseDir = './src/plugins'): string[] {
        const absDir = path.join(process.cwd(), baseDir);
        if (!existsSync(absDir)) { return []; }
        return readdirSync(absDir).filter(name => {
            return existsSync(path.join(absDir, name, 'plugin.ts')) || existsSync(path.join(absDir, name, 'plugin.js'));
        });
    }

    registerSocketHandler(namespace: string, handler: (...args: unknown[]) => Promise<unknown>): void {
        this._socketHandlers ??= new Map();
        this._socketHandlers.set(namespace, handler);
    }

    getSocketHandler(namespace: string): ((...args: unknown[]) => Promise<unknown>) | null {
        if (!this._socketHandlers) { return null; }
        return this._socketHandlers.get(namespace) ?? null;
    }
}