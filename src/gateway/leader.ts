import type { Redis as RedisType } from 'ioredis';
import type { Cluster as ClusterType } from 'ioredis';
import { createLogger } from '../utils/logger.js';
import type { LeaderElectionConfig } from '../types/gateway.js';
import { acquireLeaderLease as acquireLease, type LeaderLease } from './fencing.js';
import type { RedisClient } from '../utils/redisCluster.js';
import { gatewayConnected } from '../utils/metrics.js';

const logger = createLogger({ component: 'leader' });

export type LeaderRedis = RedisType | ClusterType;

export const GLOBAL_LEADER_LOCK_KEY = 'apollo:gateway:leader:global';
export const FENCING_COUNTER_KEY = 'apollo:gateway:fencing:counter';

export function shardLockKey(shardId: number | string): string {
    return `apollo:gateway:leader:shard-${shardId}`;
}

export function shardFencingCounterKey(shardId: number | string): string {
    return `apollo:gateway:fencing:counter:shard-${shardId}`;
}

const DEFAULT_TTL_MS = 10000;

export function defaultLeaderElectionConfig(): LeaderElectionConfig {
    return {
        enabled: false,
        lockKey: GLOBAL_LEADER_LOCK_KEY,
        lockTtl: DEFAULT_TTL_MS,
        retryInterval: 5000,
        retryJitter: 0
    };
}

export async function acquireGlobalLeaderLease(
    redis: LeaderRedis,
    podId: string,
    ttlMs: number = DEFAULT_TTL_MS,
    onLost?: () => void
): Promise<LeaderLease | null> {
    const lease = await acquireLease(redis as unknown as RedisClient, {
        podId,
        lockKey: GLOBAL_LEADER_LOCK_KEY,
        ttlMs,
        counterKey: FENCING_COUNTER_KEY,
        onLost: () => {
            gatewayConnected.set(0);
            logger.error({ podId }, '[Leader] Global lease lost');
            onLost?.();
        }
    });
    if (lease) {
        gatewayConnected.set(1);
    }
    return lease;
}

export async function acquireShardLeaderLease(
    redis: LeaderRedis,
    shardId: number | string,
    podId: string,
    ttlMs: number = DEFAULT_TTL_MS,
    onLost?: () => void
): Promise<LeaderLease | null> {
    const lease = await acquireLease(redis as unknown as RedisClient, {
        podId,
        lockKey: shardLockKey(shardId),
        ttlMs,
        counterKey: shardFencingCounterKey(shardId),
        onLost: () => {
            logger.error({ podId, shardId }, '[Leader] Shard lease lost');
            onLost?.();
        }
    });
    return lease;
}

export type { LeaderLease };
