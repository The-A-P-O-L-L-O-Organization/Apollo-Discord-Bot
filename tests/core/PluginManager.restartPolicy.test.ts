import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import PluginManager from '../../src/core/PluginManager.js';
import EventBus from '../../src/core/EventBus.js';
import type { TypedClient as PluginClient } from '../../src/core/Plugin.js';
import type { TypedClient as ManagerClient } from '../../src/core/PluginManager.js';

describe('PluginManager restart policy', () => {
    let client: PluginClient & ManagerClient;
    let bus: EventBus;
    let manager: PluginManager;

    beforeEach(() => {
        vi.useFakeTimers();
        process.env['NODE_ENV'] = 'test';
        client = { commands: new Map(), config: { plugins: { enabled: [], directory: './src/plugins', paths: { core: './src/plugins', installed: './data/plugins' }, optionalDirectory: './data/plugins' }, discord: { clientId: '123' } }, on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), rest: { put: vi.fn().mockResolvedValue(undefined) } } as unknown as PluginClient & ManagerClient;
        bus = new EventBus();
        manager = new PluginManager(client, bus);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('stops restarting after max attempts and disables plugin', async () => {
        const pluginId = 'crashy';
        (manager.installedPlugins as Map<string, any>).set(pluginId, { origin: 'installed', dir: '/tmp/crashy', userDisabled: false, worker: { granted: [] } });
        (manager as any)._pluginStates.set(pluginId, 'active');

        const disablePlugin = vi.fn().mockResolvedValue(undefined);
        (manager as any).disablePlugin = disablePlugin;
        (manager as any).reloadPlugin = vi.fn().mockRejectedValue(new Error('boom'));
        manager.workerHost.isDisabled = vi.fn().mockReturnValue(false);
        manager.workerHost.disablePlugin = vi.fn();
        manager.workerHost.getBackoffMs = vi.fn().mockReturnValue(1);
        manager.workerHost.clearCrashHistory = vi.fn();

        for (let i = 0; i < 6; i += 1) {
            (manager as any).scheduleWorkerRestart(pluginId);
            await vi.advanceTimersByTimeAsync(5);
        }

        expect(manager.workerHost.disablePlugin).toHaveBeenCalledWith(pluginId);
        expect(disablePlugin).toHaveBeenCalledWith(pluginId);
        expect((manager as any).reloadPlugin).toHaveBeenCalledTimes(5);
    });
});
