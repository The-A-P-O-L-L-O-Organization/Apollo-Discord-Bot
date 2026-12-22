// Process Command Job - TypeScript migration
// Handles command processing in worker mode with HMAC verification

import { REST } from '@discordjs/rest';
import { Collection } from 'discord.js';
import { existsSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config/config.js';
import RemoteInteraction from '../remoteInteraction.js';
import { serializeInteraction, serializeInteractionForWorker } from '../serializeInteraction.js';
import { registerHandler } from '../jobHandler.js';
import { createQueue } from '../queue.js';
import { recordCommand, recordCommandDuration, recordError, queueJobsTotal, recordQueueEnqueue } from '../../utils/metrics.js';
import { logger } from '../../utils/logger.js';
import { i18n } from '../../i18n/index.js';
import { encode } from 'msgpackr';
import type { Job } from 'bullmq';
import { NonceStore } from '../nonceStore.js';
import { createRedisClientFromEnv } from '../../utils/redisCluster.js';
import { currentTraceparent, runWithExtractedTrace } from '../../observability/traceparent.js';
import { WorkerHost } from '../../core/worker/workerHost.js';
import { createRequest, isResponse } from '../../core/worker/rpc.js';
import { readFileSync } from 'node:fs';
import { createHostCallDeps } from '../../core/worker/hostCallDeps.js';

export const JobNames = {
    PROCESS_COMMAND: 'process-command'
} as const;

let rest: REST | null = null;
let workerPluginHost: WorkerHost | null = null;

export function getWorkerPluginHost(): WorkerHost {
    if (!workerPluginHost) {
        workerPluginHost = new WorkerHost();
        workerPluginHost.setHostCallDeps(createHostCallDeps({
            sendMessage: async ({ channelId, content, embeds, replyToMessageId }) => {
                const r = getRest();
                const body: Record<string, unknown> = {};
                if (typeof content === 'string') {
                    body['content'] = content;
                }
                if (Array.isArray(embeds)) {
                    body['embeds'] = embeds;
                }
                if (typeof replyToMessageId === 'string') {
                    body['message_reference'] = { message_id: replyToMessageId };
                }
                const sent = await r.post(`/channels/${channelId}/messages`, { body }) as { id?: string; channel_id?: string };
                return { id: String(sent.id ?? ''), channelId: String(sent.channel_id ?? channelId) };
            },
            commandReply: async ({ channelId, content }) => {
                if (!channelId || typeof content !== 'string') {
                    throw new Error('commandReply requires channelId and content');
                }
                const r = getRest();
                const sent = await r.post(`/channels/${channelId}/messages`, { body: { content } }) as { id?: string; channel_id?: string };
                return { id: String(sent.id ?? ''), channelId: String(sent.channel_id ?? channelId) };
            }
        }));
    }
    return workerPluginHost;
}

function waitForWorkerReady(host: WorkerHost, pluginId: string, timeoutMs = 15000): Promise<void> {
    return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
            host.off('workerMessage', onMsg);
            reject(new Error(`timeout waiting for worker ready: ${pluginId}`));
        }, timeoutMs);
        const onMsg = (msg: unknown): void => {
            if (typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'lifecycle:ready' && (msg as { pluginId?: unknown }).pluginId === pluginId) {
                clearTimeout(timer);
                host.off('workerMessage', onMsg);
                resolvePromise();
            }
        };
        host.on('workerMessage', onMsg);
    });
}

function waitForWorkerResponse(host: WorkerHost, correlationId: string, timeoutMs = 30000): Promise<{ ok: boolean; error?: string; [key: string]: unknown }> {
    return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
            host.off('workerMessage', onMsg);
            reject(new Error(`timeout waiting for worker response: ${correlationId}`));
        }, timeoutMs);
        const onMsg = (msg: unknown): void => {
            if (isResponse(msg) && (msg as { correlationId?: unknown }).correlationId === correlationId) {
                clearTimeout(timer);
                host.off('workerMessage', onMsg);
                resolvePromise((msg as { result: { ok: boolean; error?: string; [key: string]: unknown } }).result);
            }
        };
        host.on('workerMessage', onMsg);
    });
}

async function sendWorkerRequest(host: WorkerHost, pluginId: string, method: string, payload: unknown): Promise<{ ok: boolean; error?: string; [key: string]: unknown }> {
    const req = createRequest(pluginId, method, payload);
    const pending = waitForWorkerResponse(host, req.correlationId);
    const sent = host.send(pluginId, req);
    if (!sent) {
        throw new Error(`Failed to send worker request: ${method}`);
    }
    return pending;
}

export async function executeWorkerPluginCommand(
    pluginId: string,
    commandName: string,
    interaction: RemoteInteraction
): Promise<boolean | { ok: boolean; error?: string; output?: unknown; [key: string]: unknown }> {
    const cwd = process.cwd();
    const pluginDir = path.join(cwd, 'data', 'plugins', pluginId);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!existsSync(manifestPath)) {
        return false;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id?: string; capabilities?: string[]; entry?: string };
    const host = getWorkerPluginHost();
    try {
        let worker = host.getWorker(pluginId);
        if (!worker) {
            const readyPromise = waitForWorkerReady(host, pluginId);
            await host.startPlugin({ pluginId, dir: pluginDir, capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [], manifest: { id: manifest.id ?? pluginId, entry: manifest.entry ?? 'plugin.js', capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities : [] } });
            await readyPromise;
            worker = host.getWorker(pluginId);
        }
        if (!worker) {
            return false;
        }

        const loadResult = await sendWorkerRequest(host, pluginId, 'lifecycle:load', {});
        if (!loadResult.ok) {
            throw new Error(loadResult.error ?? 'Worker plugin load failed');
        }
        const enableResult = await sendWorkerRequest(host, pluginId, 'lifecycle:enable', {});
        if (!enableResult.ok) {
            throw new Error(enableResult.error ?? 'Worker plugin enable failed');
        }

        const runResult = await sendWorkerRequest(host, pluginId, 'command:run', {
            command: commandName,
            interaction: serializeInteractionForWorker(interaction, commandName)
        });
        if (!runResult.ok) {
            throw new Error(runResult.error ?? 'Worker plugin command failed');
        }
        const disableResult = await sendWorkerRequest(host, pluginId, 'lifecycle:disable', {});
        if (!disableResult.ok) {
            throw new Error(disableResult.error ?? 'Worker plugin disable failed');
        }
        const unloadResult = await sendWorkerRequest(host, pluginId, 'lifecycle:unload', {});
        if (!unloadResult.ok) {
            throw new Error(unloadResult.error ?? 'Worker plugin unload failed');
        }
        return runResult;
    } finally {
        host.terminateWorker(pluginId);
    }
}

// Command module cache to avoid re-importing on every job
export const commandModuleCache = new Map<string, { execute: (_interaction: unknown) => Promise<unknown> }>();

// Redis-backed nonce store for HMAC replay protection
let nonceStore: NonceStore | null = null;

async function getNonceStore(): Promise<NonceStore> {
    if (!nonceStore) {
        const redis = createRedisClientFromEnv();
        nonceStore = new NonceStore(redis, { ttlSeconds: 600 }); // 10 minutes default
        await nonceStore.initialize();
    }
    return nonceStore;
}

function getRest(): REST {
    rest ??= new REST({ version: '10' }).setToken(config.discord.token);
    return rest;
}

const MAX_JOB_AGE_MS = 5 * 60 * 1000;
const MAX_JOB_FUTURE_SKEW_MS = 30 * 1000;

function getQueueHmacSecret(): string | undefined {
    const secret = (config.queue as Record<string, unknown>)['hmacSecret'] as string | undefined;
    if (typeof secret === 'string' && secret.length > 0) {
        return secret;
    }
    return undefined;
}

function isQueueHmacRequired(): boolean {
    return process.env['NODE_ENV'] === 'production' && config.queue.enabled === true;
}

function isValidTimestamp(timestamp: unknown): timestamp is number {
    return typeof timestamp === 'number' && Number.isInteger(timestamp) && Number.isFinite(timestamp) && timestamp > 0;
}

export function signJobData(payload: Record<string, unknown>): Record<string, unknown> {
    const secret = getQueueHmacSecret();
    if (!secret) {
        if (isQueueHmacRequired()) {
            throw new Error('[HMAC] QUEUE_HMAC_SECRET is required in production when queue is enabled');
        }
        logger.warn('[HMAC] QUEUE_HMAC_SECRET not set — creating unsigned job (non-production mode)');
        return { ...payload, _hmacUnsigned: true };
    }
    const timestamp = Date.now();
    const nonce = randomBytes(16).toString('hex');
    const signable = encode({ ...payload, timestamp, nonce });
    const hmac = createHmac('sha256', secret).update(signable).digest('hex');
    return { ...payload, timestamp, nonce, hmac };
}

export async function verifyJobData(payload: Record<string, unknown>): Promise<boolean> {
    const secret = getQueueHmacSecret();
    if (!secret) {
        if (isQueueHmacRequired()) {
            logger.warn('[HMAC] QUEUE_HMAC_SECRET missing in production — rejecting job');
            return false;
        }
        if (payload['_hmacUnsigned'] === true) {
            logger.warn('[HMAC] QUEUE_HMAC_SECRET not set — accepting unsigned job (non-production mode)');
            return true;
        }
        logger.warn('[HMAC] QUEUE_HMAC_SECRET not set and job is not marked unsigned — rejecting job');
        return false;
    }

    const { hmac, timestamp, nonce, ...rest } = payload;
    if (typeof hmac !== 'string' || typeof nonce !== 'string' || nonce.length === 0) {
        logger.warn('[HMAC] Missing or invalid HMAC fields — rejecting job');
        return false;
    }
    if (!isValidTimestamp(timestamp)) {
        logger.warn('[HMAC] Invalid timestamp — rejecting job');
        return false;
    }

    const now = Date.now();
    if (timestamp > now + MAX_JOB_FUTURE_SKEW_MS) {
        logger.warn('[HMAC] Job timestamp is outside allowed future skew — rejecting job');
        return false;
    }
    if (now - timestamp > MAX_JOB_AGE_MS) {
        logger.warn('[HMAC] Job timestamp expired — rejecting job');
        return false;
    }

    const signable = encode({ ...rest, timestamp, nonce });
    const expectedHmac = createHmac('sha256', secret).update(signable).digest('hex');
    const payloadHmacBuffer = Buffer.from(hmac, 'hex');
    const expectedHmacBuffer = Buffer.from(expectedHmac, 'hex');
    if (payloadHmacBuffer.length !== expectedHmacBuffer.length || !timingSafeEqual(payloadHmacBuffer, expectedHmacBuffer)) {
        logger.warn('[HMAC] HMAC mismatch — rejecting job');
        return false;
    }

    const store = await getNonceStore();
    const nonceSet = await store.checkAndSet(nonce, timestamp);
    if (!nonceSet) {
        logger.warn('[HMAC] Duplicate nonce — rejecting job (replay attack)');
        return false;
    }

    return true;
}

export async function enqueueCommand(_interaction: {
    client: { commands: Map<string, { pluginId?: string; execute: (_interaction: unknown) => Promise<unknown> }> };
    commandName: string;
    id: string;
    token: string;
    commandId: string;
    createdTimestamp: number;
    guildId: string | null;
    channelId: string;
    locale?: string | null;
    guildLocale?: string | null;
    resolvedLocale?: string | null;
    user: { id: string };
    member?: { permissions?: { toArray?: () => string[] }; roles?: { cache?: Map<string, { id: string }> } };
    options: { data?: { name: string; type: number; value: unknown; focused?: boolean; options?: unknown[] }[] };
}): Promise<{ id: string; name: string; data: unknown } | null> {
    const command = _interaction.client.commands.get(_interaction.commandName);
    if (!command) { return null; }

    const data = serializeInteraction(_interaction);
    // @ts-expect-error pluginId added to serialized interaction
    data.pluginId = command.pluginId ?? null;
    data.resolvedLocale = _interaction.resolvedLocale ?? await i18n.resolveLocale({
        locale: _interaction.locale ?? null,
        guildLocale: _interaction.guildLocale ?? null,
        guildId: _interaction.guildId
    });

    const traceparent = currentTraceparent();
    if (traceparent) {
        (data as unknown as Record<string, unknown>)['traceparent'] = traceparent;
    }

    // Sign job data with HMAC
    const signedData = signJobData(data as unknown as Record<string, unknown>);

    const queue = await createQueue(config.queue.prefix ? JobNames.PROCESS_COMMAND : JobNames.PROCESS_COMMAND);
    const job = await queue.add(JobNames.PROCESS_COMMAND, signedData, {
        jobId: _interaction.id,
        deduplication: { id: _interaction.id, ttl: 300000 }
    });
    recordQueueEnqueue(config.queue.prefix, JobNames.PROCESS_COMMAND);

    return { id: job.id!, name: job.name, data: job.data };
}

export default function register(): void {
    // @ts-expect-error handler type mismatch due to transitional types
    registerHandler(JobNames.PROCESS_COMMAND, async (job: Job<Record<string, unknown>>) => {
        const data = job.data;

        // Verify HMAC signature
        if (!await verifyJobData(data)) {
            logger.warn('[Worker] Job HMAC verification failed — rejecting');
            queueJobsTotal.inc({ queue: queueName(data), outcome: 'failed' });
            return { status: 'error', reason: 'hmac_verification_failed' };
        }

        return runWithExtractedTrace(data['traceparent'], () => processVerifiedCommand(data));
    });
}

function queueName(data: Record<string, unknown>): string {
    return typeof data['queueName'] === 'string' ? data['queueName'] : 'unknown';
}

async function processVerifiedCommand(data: Record<string, unknown>): Promise<{ status: string; reason?: string; commandName?: unknown; error?: string }> {
    logger.info(`[Worker] Processing /${String(data['commandName'])} in guild ${String(data['guildId'])}`);

    if (typeof data['resolvedLocale'] !== 'string' || data['resolvedLocale'].length === 0) {
        data['resolvedLocale'] = await i18n.resolveLocale({
            locale: typeof data['locale'] === 'string' ? data['locale'] : null,
            guildLocale: typeof data['guildLocale'] === 'string' ? data['guildLocale'] : null,
            guildId: typeof data['guildId'] === 'string' ? data['guildId'] : null
        });
    }
    const lng = data['resolvedLocale'] as string;

    const r = getRest();

    const interaction = new RemoteInteraction(data, r, {
        commands: new Collection(),
        config: {
            ...config,
            CLIENT_ID: config.discord.clientId
        }
    });

    const startTime = Date.now();
    try {
        const commandModule = await importCommandModule(data['commandName'] as string, data['pluginId'] as string | null);
        if (!commandModule) {
            const pluginId = typeof data['pluginId'] === 'string' ? data['pluginId'] : null;
            if (pluginId) {
                const handled = await executeWorkerPluginCommand(pluginId, String(data['commandName']), interaction);
                if (handled) {
                    logger.info({ msg: `[Worker] /${String(data['commandName'])} completed (worker plugin)` });
                    recordCommand(String(data['commandName']), 'success');
                    recordCommandDuration(String(data['commandName']), Date.now() - startTime);
                    queueJobsTotal.inc({ queue: queueName(data), outcome: 'success' });
                    return { status: 'completed', commandName: data['commandName'] };
                }
            }
            await interaction.editReply({
                embeds: [{
                    color: 0xFF0000,
                    title: i18n.t('common:errorTitle', { lng, defaultValue: 'Error' }),
                    description: i18n.t('common:queue.commandNotFound', { lng, defaultValue: `\`/${String(data['commandName'])}\` not found on worker.` })
                }]
            });
            recordCommand(String(data['commandName']), 'not_found');
            return { status: 'error', reason: 'command_not_found' };
        }

        if (typeof commandModule.execute !== 'function') {
            await interaction.editReply({
                embeds: [{
                    color: 0xFF0000,
                    title: i18n.t('common:errorTitle', { lng, defaultValue: 'Error' }),
                    description: i18n.t('common:queue.invalidCommand', { lng, defaultValue: `\`/${String(data['commandName'])}\` has invalid execute method.` })
                }]
            });
            recordCommand(String(data['commandName']), 'invalid');
            return { status: 'error', reason: 'invalid_command' };
        }

        await commandModule.execute(interaction);

        logger.info({ msg: `[Worker] /${String(data['commandName'])} completed` });
        recordCommand(String(data['commandName']), 'success');
        recordCommandDuration(String(data['commandName']), Date.now() - startTime);
        queueJobsTotal.inc({ queue: queueName(data), outcome: 'success' });
        return { status: 'completed', commandName: data['commandName'] };
    } catch (error) {
        logger.error({ err: error as Error, msg: `[Worker] Error executing /${String(data['commandName'])}` });

        const errorEmbed = {
            color: 0xFF0000,
            title: i18n.t('common:errorTitle', { lng, defaultValue: 'Error' }),
            description: i18n.t('common:error', { lng, defaultValue: 'An error occurred while executing this command.' }),
            fields: [{ name: 'Error', value: (error as Error).message ?? 'Unknown error' }],
            timestamp: new Date().toISOString()
        };

        try {
            await interaction.editReply({ embeds: [errorEmbed] });
        } catch (e) {
            logger.error({ err: e as Error, msg: '[Worker] Failed to send error response' });
        }

        recordCommand(String(data['commandName']), 'error');
        recordError('command_execution', String(data['commandName']));
        queueJobsTotal.inc({ queue: queueName(data), outcome: 'failed' });
        return { status: 'error', error: (error as Error).message };
    }
}

async function importCommandModule(commandName: string, pluginId: string | null): Promise<{ execute: (_interaction: unknown) => Promise<unknown> } | null> {
    const cacheKey = `${pluginId ?? 'global'}:${commandName}`;
    if (commandModuleCache.has(cacheKey)) {
        return commandModuleCache.get(cacheKey) ?? null;
    }

    const cwd = process.cwd();
    // Never import installed third-party plugin code in-process from data/plugins.
    // Worker-backed plugin commands must execute through the worker proxy boundary.
    const baseDirs = [
        pluginId ? path.join(cwd, 'src/plugins', pluginId) : ''
    ].filter(Boolean);

    for (const baseDir of baseDirs) {
        // Check both .ts and .js files
        const extensions = ['.ts', '.js'];
        for (const ext of extensions) {
            const cmdPath = path.join(baseDir, 'commands', `${commandName}${ext}`);
            if (existsSync(cmdPath)) {
                try {
                    const url = pathToFileURL(cmdPath);
                    // Remove cache-busting in production
                    if (process.env['NODE_ENV'] === 'development') {
                        url.searchParams.set('t', Date.now().toString());
                    }
                    const mod = await import(url.href);
                    if (mod?.default?.execute) {
                        commandModuleCache.set(cacheKey, mod.default as { execute: (_interaction: unknown) => Promise<unknown> });
                        return mod.default;
                    }
                } catch (err) {
                    logger.error({ err: err as Error, msg: `[Worker] Failed to import ${cmdPath}` });
                }
            }
        }
    }

    const srcPlugins = path.join(cwd, 'src/plugins');
    try {
        const { readdirSync } = await import('fs');
        const entries = readdirSync(srcPlugins);
        for (const entry of entries) {
            const extensions = ['.ts', '.js'];
            for (const ext of extensions) {
                const cmdPath = path.join(srcPlugins, entry, 'commands', `${commandName}${ext}`);
                if (existsSync(cmdPath)) {
                    try {
                        const url = pathToFileURL(cmdPath);
                        if (process.env['NODE_ENV'] === 'development') {
                            url.searchParams.set('t', Date.now().toString());
                        }
                        const mod = await import(url.href);
                        if (mod?.default?.execute) {
                            commandModuleCache.set(cacheKey, mod.default as { execute: (_interaction: unknown) => Promise<unknown> });
                            return mod.default;
                        }
                    } catch {}
                }
            }
        }
    } catch {}

    return null;
}