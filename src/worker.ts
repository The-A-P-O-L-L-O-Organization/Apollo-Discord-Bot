import { Worker, type WorkerOptions as BullWorkerOptions } from 'bullmq';
import type { Redis as RedisType } from 'ioredis';
import { config } from './config/config.js';
import { getDb, runMigrations, closeDb } from './db/knex.js';
import { createAdapter } from './db/adapter.js';
import { handleJob } from './queue/jobHandler.js';
import { closeAll as closeQueues, JobNames, resolveQueueName } from './queue/queue.js';
import registerProcessCommand from './queue/jobs/processCommand.js';
import registerNsfwAnalyze from './queue/jobs/nsfwAnalyze.js';
import { createLogger } from './utils/logger.js';
import { validateRuntimeConfig, warnMissingOtelEndpoint } from './utils/startupChecks.js';
import { closeLockRedis } from './utils/lock.js';
import { createRedisClientFromEnv } from './utils/redisCluster.js';
import { initializeOtel, shutdownOtel, getBullMqTelemetry } from './observability/otel.js';
import { performance } from 'node:perf_hooks';
import {
    recordQueueJobDuration,
    recordQueueOutcome,
    recordQueueStart,
    recordRedisOperation,
    setWorkerMemory,
    startPerformanceMetrics,
    stopPerformanceMetrics
} from './utils/metrics.js';
import type { WorkerRuntimeConfig } from './types/queue.js';

const logger = createLogger({ component: 'worker' });

const workers: Worker[] = [];

export function getWorkerOptions(workerConfig: WorkerRuntimeConfig, connection: RedisType): BullWorkerOptions {
    return {
        connection,
        concurrency: workerConfig.concurrency,
        lockDuration: workerConfig.lockDuration,
        limiter: workerConfig.limiter,
        telemetry: getBullMqTelemetry()
    };
}

async function createWorkerForQueue(queueName: string, connection: RedisType): Promise<Worker> {
    const worker = new Worker(queueName, async (job: Parameters<typeof handleJob>[0]) => {
        logger.info(`[Worker] Received job: ${String(job.name)} (${String(job.id)}) on ${queueName}`);
        const startedAt = performance.now();
        recordQueueStart(config.queue.prefix, job.name, Math.max(0, Date.now() - job.timestamp) / 1000);
        try {
            return await handleJob(job);
        } finally {
            recordQueueJobDuration(config.queue.prefix, job.name, performance.now() - startedAt);
            setWorkerMemory('worker', process.memoryUsage().rss);
        }
    }, getWorkerOptions(config.queue.worker, connection));

    worker.on('completed', (job) => {
        logger.info(`[Worker] Job ${String(job.id)} completed`);
        recordQueueOutcome(config.queue.prefix, job.name, 'success');
    });

    worker.on('failed', (job, err) => {
        logger.error({ err }, `[Worker] Job ${job?.id ? String(job.id) : 'unknown'} failed`);
        if (job) {
            const attempts = job.opts.attempts ?? 1;
            recordQueueOutcome(config.queue.prefix, job.name, job.attemptsMade < attempts ? 'retry' : 'failure');
        }
    });

    workers.push(worker);
    return worker;
}

export async function startWorker(): Promise<Worker> {
    logger.info('[Worker] Starting in worker mode...');
    startPerformanceMetrics();
    setWorkerMemory('worker', process.memoryUsage().rss);

    await validateRuntimeConfig({
        requireDiscordToken: true,
        requireQueueHmac: process.env['NODE_ENV'] === 'production' && config.queue.enabled,
        requireRedisAuth: process.env['NODE_ENV'] === 'production' && config.queue.enabled
    });

    const otelEndpoint = process.env['OTEL_ENDPOINT'];
    if (otelEndpoint) {
        try {
            initializeOtel({ serviceName: 'apollo-worker', endpoint: otelEndpoint });
            logger.info('[Worker] OpenTelemetry initialized');
        } catch (error: unknown) {
            logger.warn({ err: error as Error }, '[WARN] OpenTelemetry failed to initialize');
        }
    } else {
        warnMissingOtelEndpoint();
    }

    const db = getDb();
    await runMigrations();
    createAdapter(db);
    logger.info('[Worker] Database ready');

    registerProcessCommand();
    registerNsfwAnalyze();
    logger.info('[Worker] Job handlers registered');

    const connection = createRedisClientFromEnv({
        maxRetriesPerRequest: null,
        lazyConnect: true
    }) as RedisType;
    const redisStartedAt = performance.now();
    await connection.connect();
    await connection.ping();
    recordRedisOperation('ping', performance.now() - redisStartedAt);

    const commandWorker = await createWorkerForQueue(resolveQueueName(JobNames.PROCESS_COMMAND), connection);
    await createWorkerForQueue(resolveQueueName(JobNames.NSFW_ANALYZE), connection);

    logger.info('[Worker] Ready and waiting for jobs');
    return commandWorker;
}

export async function stopWorker(): Promise<void> {
    while (workers.length > 0) {
        const w = workers.pop();
        if (w) {
            await w.close();
        }
    }
    setWorkerMemory('worker', process.memoryUsage().rss);
    stopPerformanceMetrics();
    await closeQueues();
    await closeDb();
    await closeLockRedis();
    await shutdownOtel();
}

// Entry point is now src/index.ts with RUN_MODE=worker
// This module only exports startWorker/stopWorker for programmatic use
