import { createLogger } from './logger.js';
import { assertPluginVerificationPolicy, canBypassPluginVerification, getPluginVerificationPolicy } from './pluginVerificationPolicy.js';

const logger = createLogger({ component: 'startupChecks' });

const TOKEN_PLACEHOLDERS = new Set(['your-token-here', 'your-discord-bot-token-here']);

export function warnUnverifiedPlugins(): void {
    assertPluginVerificationPolicy('startup');
    const policy = getPluginVerificationPolicy();
    if (policy.allowUnverified && !policy.isProduction) {
        logger.warn('[SECURITY] ALLOW_UNVERIFIED_PLUGINS is enabled. Plugin integrity verification is bypassed for this non-production runtime.');
    }
}

export function assertPluginVerificationStartupPolicy(): void {
    const policy = getPluginVerificationPolicy();
    if (policy.allowUnverified) {
        assertPluginVerificationPolicy('startup');
        logger.warn('[SECURITY] ALLOW_UNVERIFIED_PLUGINS is enabled. Plugin integrity verification is bypassed for this non-production runtime.');
        return;
    }
    if (policy.isProduction) {
        logger.info('[SECURITY] Plugin verification policy enforced for production runtime.');
    }
}

export function isPluginVerificationBypassAllowed(operation: string, context: Record<string, unknown> = {}): boolean {
    return canBypassPluginVerification(operation, process.env, context);
}

export async function validatePostgresPoolMax(
    poolConfig: { max: number } | null | undefined,
    connectionString: string
): Promise<void> {
    if (!poolConfig || typeof poolConfig.max !== 'number') {
        return;
    }

    const { Pool } = await import('pg');
    const testPool = new Pool({ connectionString, max: 1 });

    try {
        const result = await testPool.query('SHOW max_connections');
        const maxConnections = parseInt(result.rows[0].max_connections as string, 10);
        const poolMax = poolConfig.max;
        const threshold = Math.floor(maxConnections * 0.8);

        if (poolMax > threshold) {
            const warning = `[WARN] DB_POOL_MAX (${poolMax}) exceeds 80% of Postgres max_connections (${maxConnections}). ` +
                `Capping pool max to ${threshold} to avoid connection exhaustion.`;
            logger.warn(warning);
            poolConfig.max = threshold;
        }
    } catch (error) {
        logger.warn(`[WARN] Could not validate Postgres pool max against max_connections: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        await testPool.end();
    }
}

export function assertDiscordToken(token: string | undefined): void {
    if (!token || TOKEN_PLACEHOLDERS.has(token)) {
        throw new Error(
            '[FATAL] DISCORD_TOKEN is missing or unset. ' +
            'Set a real bot token in your .env file (see .env.example) before starting.'
        );
    }
}

export function assertEncryptionKey(key: string | undefined): void {
    if (!key) {
        throw new Error(
            '[FATAL] ENCRYPTION_KEY is missing. ' +
            'Generate a 32-byte base64 key (e.g., `openssl rand -base64 32`) ' +
            'and set it in your .env file before starting.'
        );
    }

    const segments = key.split(',');
    if (segments.some((segment) => segment.trim().length === 0)) {
        throw new Error(
            '[FATAL] ENCRYPTION_KEY contains an empty segment. ' +
            'Provide one or more comma-separated 32-byte base64 keys with the current key first.'
        );
    }

    for (const segment of segments) {
        const trimmed = segment.trim();
        let decoded: Buffer;
        try {
            decoded = Buffer.from(trimmed, 'base64');
        } catch {
            throw new Error(
                '[FATAL] ENCRYPTION_KEY contains a value that is not valid base64. ' +
                'Generate 32-byte base64 keys (e.g., `openssl rand -base64 32`).'
            );
        }

        if (decoded.length !== 32) {
            throw new Error(
                `[FATAL] ENCRYPTION_KEY contains a key that decodes to ${decoded.length} bytes, expected 32. ` +
                'Generate 32-byte base64 keys (e.g., `openssl rand -base64 32`).'
            );
        }
    }
}

export interface OperatorConfig {
    agreed: boolean;
    contact: string;
}

export function assertOperatorAgreement(operator: OperatorConfig | null | undefined): void {
    if (!operator || typeof operator !== 'object') {
        throw new Error(
            '[FATAL] Operator configuration is missing. ' +
            'Set OPERATOR_AGREEMENT and OPERATOR_CONTACT in your .env file.'
        );
    }

    if (operator.agreed !== true) {
        throw new Error(
            '[FATAL] OPERATOR_AGREEMENT is not set to true. ' +
            'You must read legal/TOS.md and legal/PRIVACY.md, then set ' +
            'OPERATOR_AGREEMENT=true in your .env file to acknowledge the ' +
            'operator responsibilities before the bot will start.'
        );
    }

    if (!operator.contact || typeof operator.contact !== 'string' || operator.contact.trim().length === 0) {
        throw new Error(
            '[FATAL] OPERATOR_CONTACT is empty. ' +
            'You must publish a contact channel (Discord user tag, email, ' +
            'support server invite, etc.) so users of your instance can ' +
            'reach you with privacy requests, deletion requests, and ' +
            'reports of bot misbehavior. Set OPERATOR_CONTACT in your .env file.'
        );
    }
}

export function validateSocketToken(): void {
    const isProduction = process.env['NODE_ENV'] === 'production';
    const token = process.env['APOLLO_SOCKET_TOKEN'];

    if (isProduction && !token) {
        throw new Error(
            '[FATAL] APOLLO_SOCKET_TOKEN is required in production. ' +
            'Generate a secure random token (e.g., `openssl rand -hex 32`) ' +
            'and set it in your .env file before starting.'
        );
    }
}

export function assertHealthAuthToken(): void {
    const isProduction = process.env['NODE_ENV'] === 'production';
    const token = process.env['HEALTH_AUTH_TOKEN'];

    if (isProduction && !token) {
        throw new Error(
            '[FATAL] HEALTH_AUTH_TOKEN is required in production. ' +
            'Generate a secure random token (e.g., `openssl rand -hex 32`) ' +
            'and set it in your .env file; clients must send it as a Bearer token.'
        );
    }
}

export function assertAdminAuthToken(): void {
    const isProduction = process.env['NODE_ENV'] === 'production';
    const tokens = process.env['ADMIN_AUTH_TOKENS'];

    if (isProduction && !tokens) {
        throw new Error(
            '[FATAL] ADMIN_AUTH_TOKENS is required in production. ' +
            'Configure one or more userId=token entries before starting.'
        );
    }
}

export function warnMissingOtelEndpoint(): void {
    const isProduction = process.env['NODE_ENV'] === 'production';

    if (isProduction && !process.env['OTEL_ENDPOINT']) {
        logger.warn('[OBSERVABILITY] OTEL_ENDPOINT is not set in production. ' +
            'Distributed traces will not be exported and cross-service trace correlation is disabled. ' +
            'Set OTEL_ENDPOINT (e.g., http://otel-collector:4318/v1/traces) to enable tracing.');
    }
}

export interface RuntimeValidationOptions {
    requireDiscordToken?: boolean;
    requireSocketToken?: boolean;
    requireHealthAuthToken?: boolean;
    requireAdminAuthToken?: boolean;
    requireQueueHmac?: boolean;
    requireRedisAuth?: boolean;
}

export async function validateRedisConnection(): Promise<void> {
    const { createRedisClientFromEnv } = await import('./redisCluster.js');
    const redis = createRedisClientFromEnv();
    try {
        await redis.connect();
        await redis.ping();
    } catch (error) {
        const err = new Error(`[FATAL] Redis connection/authentication failed: ${error instanceof Error ? error.message : String(error)}`);
        err.cause = error;
        throw err;
    } finally {
        await redis.quit();
    }
}

export async function validateRedisAuth(): Promise<void> {
    const isProduction = process.env['NODE_ENV'] === 'production';
    const { config } = await import('../config/config.js');

    if (!isProduction || !config.queue.enabled) {
        return;
    }

    if (!config.queue.redis.password && !config.queue.redis.username) {
        throw new Error(
            '[FATAL] Redis authentication (REDIS_PASSWORD or REDIS_USERNAME) is required in production. ' +
            'Configure Redis ACL or password authentication and set it in your .env file.'
        );
    }

    await validateRedisConnection();
}

export async function validateQueueHmacSecret(): Promise<void> {
    const isProduction = process.env['NODE_ENV'] === 'production';
    const { config } = await import('../config/config.js');

    if (!isProduction || !config.queue.enabled) {
        return;
    }

    if (!config.queue.hmacSecret) {
        throw new Error(
            '[FATAL] QUEUE_HMAC_SECRET is required in production when queue is enabled. ' +
            'Generate a secure random secret (e.g., `openssl rand -hex 32`) ' +
            'and set it in your .env file before starting.'
        );
    }
}

export async function validateRuntimeConfig(options: RuntimeValidationOptions = {}): Promise<void> {
    const { config } = await import('../config/config.js');
    const isProduction = process.env['NODE_ENV'] === 'production';

    if (options.requireDiscordToken ?? true) {
        assertDiscordToken(config.discord.token);
    }
    assertEncryptionKey(config.ENCRYPTION_KEY);
    assertOperatorAgreement(config.operator);
    assertPluginVerificationPolicy('startup');

    if (options.requireHealthAuthToken ?? false) {
        assertHealthAuthToken();
    }
    if (options.requireAdminAuthToken ?? false) {
        assertAdminAuthToken();
    }
    if (options.requireSocketToken ?? false) {
        validateSocketToken();
    }

    const requireQueueHmac = options.requireQueueHmac ?? (isProduction && config.queue.enabled);
    if (requireQueueHmac) {
        await validateQueueHmacSecret();
    }

    const requireRedisAuth = options.requireRedisAuth ?? (isProduction && config.queue.enabled);
    if (requireRedisAuth) {
        await validateRedisAuth();
    }
}
