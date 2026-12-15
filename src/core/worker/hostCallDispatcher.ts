import { z } from 'zod';

export type HostCallName = 'api:sendMessage' | 'api:getOwnConfig' | 'api:setOwnConfig' | 'api:commandReply' | 'api:i18n';

export interface HostCallContext {
    pluginId: string;
    grantedCapabilities: ReadonlySet<string>;
}

export interface HostCallHandlerDeps {
    sendMessage: (input: { channelId: string; content?: string; embeds?: unknown[]; replyToMessageId?: string }) => Promise<unknown>;
    getOwnConfig: (pluginId: string) => Promise<unknown>;
    setOwnConfig: (pluginId: string, config: Record<string, unknown>) => Promise<unknown>;
    commandReply: (input: { interactionId?: string; channelId?: string; content?: string; ephemeral?: boolean }) => Promise<unknown>;
    i18n: (input: { key: string; locale?: string; ns?: string; vars?: Record<string, string | number | boolean>; count?: number }) => Promise<string>;
}

const nonEmptyString = z.string().min(1).max(2000);
const snowflake = z.string().regex(/^\d{1,32}$/);

const schemas: Record<HostCallName, z.ZodTypeAny> = {
    'api:sendMessage': z.object({
        channelId: snowflake,
        content: z.string().max(2000).optional(),
        embeds: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
        replyToMessageId: snowflake.optional()
    }).refine((value) => typeof value.content === 'string' || Array.isArray(value.embeds), { message: 'content or embeds required' }),
    'api:getOwnConfig': z.object({}).strict(),
    'api:setOwnConfig': z.object({
        config: z.record(z.string().min(1).max(100), z.unknown())
    }).strict(),
    'api:commandReply': z.object({
        interactionId: nonEmptyString.optional(),
        channelId: snowflake.optional(),
        content: z.string().max(2000).optional(),
        ephemeral: z.boolean().optional()
    }).refine((value) => typeof value.content === 'string' && value.content.length > 0, { message: 'content required' }),
    'api:i18n': z.object({
        key: z.string().min(1).max(500),
        locale: z.string().min(2).max(32).optional(),
        ns: z.string().min(1).max(64).optional(),
        vars: z.record(z.string().min(1).max(64), z.union([z.string(), z.number(), z.boolean()])).optional(),
        count: z.number().int().min(0).max(1_000_000).optional()
    }).strict()
};

export const HOST_CALL_NAMES = Object.keys(schemas) as HostCallName[];

export function isHostCallName(value: string): value is HostCallName {
    return Object.prototype.hasOwnProperty.call(schemas, value);
}

export async function dispatchHostCall(
    deps: HostCallHandlerDeps,
    ctx: HostCallContext,
    method: string,
    payload: unknown
): Promise<{ ok: boolean; error?: string; [key: string]: unknown }> {
    if (!isHostCallName(method)) {
        return { ok: false, error: `Unknown host call: ${method}` };
    }
    if (!ctx.grantedCapabilities.has(method)) {
        return { ok: false, error: `Capability '${method}' is not granted.` };
    }

    const parsed = schemas[method].safeParse(payload);
    if (!parsed.success) {
        return { ok: false, error: 'Invalid host call payload' };
    }

    switch (method) {
        case 'api:sendMessage': {
            const value = parsed.data as { channelId: string; content?: string; embeds?: unknown[]; replyToMessageId?: string };
            const result = await deps.sendMessage(value);
            return { ok: true, result: result as Record<string, unknown> };
        }
        case 'api:getOwnConfig': {
            const config = await deps.getOwnConfig(ctx.pluginId);
            return { ok: true, config: config as Record<string, unknown> };
        }
        case 'api:setOwnConfig': {
            const value = parsed.data as { config: Record<string, unknown> };
            const config = await deps.setOwnConfig(ctx.pluginId, value.config);
            return { ok: true, config: config as Record<string, unknown> };
        }
        case 'api:commandReply': {
            const value = parsed.data as { interactionId?: string; channelId?: string; content?: string; ephemeral?: boolean };
            const result = await deps.commandReply(value);
            return { ok: true, result: result as Record<string, unknown> };
        }
        case 'api:i18n': {
            const value = parsed.data as { key: string; locale?: string; ns?: string; vars?: Record<string, string | number | boolean>; count?: number };
            const text = await deps.i18n(value);
            return { ok: true, text };
        }
        default:
            return { ok: false, error: `Unhandled host call: ${String(method)}` };
    }
}
