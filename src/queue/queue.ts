import { createLogger } from '../utils/logger.js';
import { Queue, type QueueOptions } from 'bullmq';
import { config } from '../config/config.js';
import { createRedisClientFromEnv } from '../utils/redis.js';
import { encode, decode } from 'msgpackr';
import type { WorkerRuntimeConfig } from '../types/queue.js';
import { getBullMqTelemetry } from '../observability/otel.js';

const logger = createLogger({ component: 'queue' });

export const JobNames = {
    PROCESS_COMMAND: 'process-command',
    HEAVY_OPERATION: 'heavy-operation',
    SCHEDULED_TASK: 'scheduled-task',
    NSFW_ANALYZE: 'nsfw:analyze'
} as const;

export type JobName = typeof JobNames[keyof typeof JobNames];

export const queues = new Map<string, Queue | NoopQueue>();

function serializeJobData(data: unknown): Buffer {
    return encode(data);
}

function deserializeJobData(data: Buffer): unknown {
    return decode(data);
}

export function getQueueDefaultJobOptions(workerConfig: WorkerRuntimeConfig = config.queue.worker): NonNullable<QueueOptions['defaultJobOptions']> {
    const retry = workerConfig.retry ?? { attempts: 3, backoffDelay: 1000 };

    return {
        attempts: retry.attempts,
        backoff: { type: 'exponential', delay: retry.backoffDelay },
        removeOnComplete: { age: 3600 },
        removeOnFail: { age: 86400, count: 1000 }
    };
}

interface NoopQueue {
    name: string;
    _enabled: false;
    add: (_jobName: string, _data: unknown, _opts?: unknown) => Promise<{ id: string; name: string; data: unknown }>;
    close: () => Promise<void>;
}

export function resolveQueuePrefix(queueConfig = config.queue): string {
    const shardId = process.env['SHARD_ID'] ? parseInt(process.env['SHARD_ID'], 10) : undefined;
    const isShardWorker = typeof shardId !== 'undefined' && !Number.isNaN(shardId);
    return isShardWorker
        ? `${config.shard.queuePrefixBase}:shard-${shardId}`
        : queueConfig.prefix;
}

export function resolveQueueName(name: string, queueConfig = config.queue): string {
    const prefix = resolveQueuePrefix(queueConfig);
    if (name === prefix || name.startsWith(`${prefix}:`)) {
        return name;
    }
    return `${prefix}:${name}`;
}

export async function createQueue(name: string, queueConfig = config.queue): Promise<Queue | NoopQueue> {
    if (queues.has(name)) {
        return queues.get(name)!;
    }

    const queueName = resolveQueueName(name, queueConfig);

    let q: Queue | NoopQueue;
    if (queueConfig.enabled) {
        const conn = createRedisClientFromEnv({
            family: 4,
            maxRetriesPerRequest: null,
            lazyConnect: true
        });
        await conn.connect();

        const queueOptions: QueueOptions = {
            connection: conn,
            defaultJobOptions: getQueueDefaultJobOptions(queueConfig.worker),
            telemetry: getBullMqTelemetry()
        };

        // @ts-expect-error serializer is supported by BullMQ but not in QueueOptions type
        queueOptions.serializer = {
            serialize: serializeJobData,
            deserialize: deserializeJobData
        };

        q = new Queue(queueName, queueOptions);
    } else {
        q = {
            name: queueName,
            _enabled: false,
            add(_jobName: string, _data: unknown, _opts?: unknown) {
                logger.info(`[Queue] Would add job ${_jobName} (queue disabled)`);
                return Promise.resolve({ id: 'noop', name: _jobName, data: _data });
            },
            close() {
                return Promise.resolve();
            }
        };
    }

    queues.set(name, q);
    return q;
}

export async function closeAll(): Promise<void> {
    for (const [, q] of queues) {
        await q.close();
    }
    queues.clear();
}

export function getQueue(name: string): Queue | NoopQueue | undefined {
    return queues.get(name);
}