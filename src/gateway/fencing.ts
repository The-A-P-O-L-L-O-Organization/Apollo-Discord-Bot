import type { RedisClient } from '../utils/redisCluster.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger({ component: 'fencing' });

const ACQUIRE_LOCK_SCRIPT = `
local counterKey = KEYS[1]
local lockKey = KEYS[2]
local podId = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local current = redis.call('GET', lockKey)
if current then
  return 0
end

local token = redis.call('INCR', counterKey)
local value = cjson.encode({ podId = podId, token = token })
redis.call('SET', lockKey, value, 'PX', ttlMs)
return token
`;

const RELEASE_LOCK_SCRIPT = `
local lockKey = KEYS[1]
local podId = ARGV[1]
local token = tonumber(ARGV[2])

local current = redis.call('GET', lockKey)
if not current then
  return 0
end

local ok, data = pcall(cjson.decode, current)
if not ok or type(data) ~= 'table' then
  return 0
end

if data.podId == podId and tonumber(data.token) == token then
  return redis.call('DEL', lockKey)
end

return 0
`;

const HEARTBEAT_SCRIPT = `
local lockKey = KEYS[1]
local podId = ARGV[1]
local token = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])

local current = redis.call('GET', lockKey)
if not current then
  return 0
end

local ok, data = pcall(cjson.decode, current)
if not ok or type(data) ~= 'table' then
  return 0
end

if data.podId == podId and tonumber(data.token) == token then
  redis.call('SET', lockKey, current, 'PX', ttlMs)
  return 1
end

return 0
`;

export interface FencingTokenOptions {
    lockKey: string;
    ttlMs: number;
    counterKey: string;
}

export interface LeaderLease {
    podId: string;
    token: number;
    lockKey: string;
    ttlMs: number;
    acquiredAt: number;
    stopHeartbeat: () => void;
    release: () => Promise<boolean>;
    isLost: () => boolean;
}

export class FencingTokenManager {
    private redis: RedisClient;
    private lockKey: string;
    private ttlMs: number;
    private counterKey: string;
    private acquireSha: string | null = null;
    private releaseSha: string | null = null;
    private heartbeatSha: string | null = null;
    private closed = false;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private watchdogTimer: ReturnType<typeof setInterval> | null = null;
    private refreshInFlight = false;
    private lost = false;
    private onLost?: () => void;
    private lastSuccessfulRenewalAt = 0;

    constructor(redis: RedisClient, options: FencingTokenOptions) {
        this.redis = redis;
        this.lockKey = options.lockKey;
        this.ttlMs = options.ttlMs;
        this.counterKey = options.counterKey;
    }

    async initialize(): Promise<void> {
        this.acquireSha = await this.redis.script('LOAD', ACQUIRE_LOCK_SCRIPT) as string;
        this.releaseSha = await this.redis.script('LOAD', RELEASE_LOCK_SCRIPT) as string;
        this.heartbeatSha = await this.redis.script('LOAD', HEARTBEAT_SCRIPT) as string;
    }

    async acquireLockWithFencingToken(podId: string): Promise<number | null> {
        if (this.closed) {
            throw new Error('FencingTokenManager is closed');
        }

        try {
            const result = this.acquireSha
                ? await this.redis.evalsha(this.acquireSha, 2, this.counterKey, this.lockKey, podId, this.ttlMs.toString()) as number
                : await this.redis.eval(ACQUIRE_LOCK_SCRIPT, 2, this.counterKey, this.lockKey, podId, this.ttlMs.toString()) as number;
            return result === 0 ? null : result;
        } catch (error) {
            if (error instanceof Error && error.message.includes('NOSCRIPT')) {
                await this.initialize();
                return this.acquireLockWithFencingToken(podId);
            }
            throw error;
        }
    }

    async verifyFencingToken(token: number): Promise<boolean> {
        if (this.closed) {
            throw new Error('FencingTokenManager is closed');
        }
        const raw = await this.redis.get(this.lockKey);
        if (!raw) {
            return false;
        }
        try {
            const parsed = JSON.parse(raw) as { token?: unknown };
            return Number(parsed.token) === token;
        } catch {
            return false;
        }
    }

    async releaseLock(podId: string, token: number): Promise<boolean> {
        if (this.closed) {
            throw new Error('FencingTokenManager is closed');
        }

        try {
            const result = this.releaseSha
                ? await this.redis.evalsha(this.releaseSha, 1, this.lockKey, podId, token.toString()) as number
                : await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, this.lockKey, podId, token.toString()) as number;
            return result === 1;
        } catch (error) {
            if (error instanceof Error && error.message.includes('NOSCRIPT')) {
                await this.initialize();
                return this.releaseLock(podId, token);
            }
            throw error;
        }
    }

    private renewalDeadlineMs(): number {
        const safetyMargin = Math.min(Math.floor(this.ttlMs / 2), Math.max(1000, Math.floor(this.ttlMs / 10)));
        return Math.max(1, this.ttlMs - safetyMargin);
    }

    private markLost(): void {
        if (this.lost) {
            return;
        }
        this.lost = true;
        this.stopHeartbeat();
        this.onLost?.();
    }

    private checkDeadline(): void {
        if (this.closed || this.lost) {
            return;
        }
        const elapsed = Date.now() - this.lastSuccessfulRenewalAt;
        if (elapsed >= this.renewalDeadlineMs()) {
            logger.error({ elapsedMs: elapsed, ttlMs: this.ttlMs }, '[Fencing] Lease renewal deadline exceeded; demoting leader');
            this.markLost();
        }
    }

    async startHeartbeat(podId: string, token: number, onLost?: () => void): Promise<() => void> {
        if (this.closed) {
            throw new Error('FencingTokenManager is closed');
        }
        this.onLost = onLost;
        this.lost = false;
        this.lastSuccessfulRenewalAt = Date.now();

        const refresh = async (): Promise<void> => {
            if (this.closed || this.lost || this.refreshInFlight) {
                return;
            }
            this.refreshInFlight = true;
            try {
                const result = this.heartbeatSha
                    ? await this.redis.evalsha(this.heartbeatSha, 1, this.lockKey, podId, token.toString(), this.ttlMs.toString()) as number
                    : await this.redis.eval(HEARTBEAT_SCRIPT, 1, this.lockKey, podId, token.toString(), this.ttlMs.toString()) as number;
                if (result === 0) {
                    this.markLost();
                    return;
                }
                this.lastSuccessfulRenewalAt = Date.now();
            } catch (err) {
                logger.error({ err: err as Error }, '[Fencing] Heartbeat failed');
                this.checkDeadline();
            } finally {
                this.refreshInFlight = false;
            }
        };

        this.heartbeatTimer = setInterval(() => { void refresh(); }, this.ttlMs / 3);
        if (this.heartbeatTimer.unref) {
            this.heartbeatTimer.unref();
        }

        const watchdogMs = Math.max(50, Math.min(250, Math.floor(this.renewalDeadlineMs() / 4)));
        this.watchdogTimer = setInterval(() => {
            this.checkDeadline();
        }, watchdogMs);
        if (this.watchdogTimer.unref) {
            this.watchdogTimer.unref();
        }

        const initial = refresh();
        let poll: ReturnType<typeof setInterval> | null = null;
        try {
            await Promise.race([
                initial,
                new Promise<void>((resolve) => {
                    poll = setInterval(() => {
                        if (this.lost || this.closed) {
                            resolve();
                        }
                    }, 25);
                    if (poll.unref) {
                        poll.unref();
                    }
                })
            ]);
        } finally {
            if (poll) {
                clearInterval(poll);
            }
        }

        return () => {
            this.stopHeartbeat();
        };
    }

    stopHeartbeat(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    async close(): Promise<void> {
        if (!this.closed) {
            this.closed = true;
            this.stopHeartbeat();
        }
    }

    isClosed(): boolean {
        return this.closed;
    }

    isLost(): boolean {
        return this.lost;
    }
}

export async function acquireLeaderLease(
    redis: RedisClient,
    options: { podId: string; lockKey: string; ttlMs: number; counterKey: string; onLost?: () => void }
): Promise<LeaderLease | null> {
    const manager = new FencingTokenManager(redis, {
        lockKey: options.lockKey,
        ttlMs: options.ttlMs,
        counterKey: options.counterKey
    });
    await manager.initialize();
    const token = await manager.acquireLockWithFencingToken(options.podId);
    if (token === null) {
        await manager.close();
        return null;
    }
    const stop = await manager.startHeartbeat(options.podId, token, options.onLost);
    return {
        podId: options.podId,
        token,
        lockKey: options.lockKey,
        ttlMs: options.ttlMs,
        acquiredAt: Date.now(),
        stopHeartbeat: stop,
        release: async () => {
            stop();
            const released = await manager.releaseLock(options.podId, token);
            await manager.close();
            return released;
        },
        isLost: () => manager.isLost()
    };
}

export default FencingTokenManager;
