import { encode } from 'msgpackr';
import type { SerializedInteraction, SerializedCommandOption, SerializedCommandData, SerializedUser, SerializedMember } from '../types/shared.js';

export interface SerializedWorkerInteraction {
    id: string | null;
    commandName: string;
    guildId: string | null;
    channelId: string | null;
    userId: string | null;
    locale: string | null;
    guildLocale: string | null;
    options: unknown;
}

export function serializeInteraction(interaction: {
    id: string;
    token: string;
    commandName: string;
    commandId: string;
    createdTimestamp: number;
    guildId: string | null;
    channelId: string;
    locale?: string | null;
    guildLocale?: string | null;
    resolvedLocale?: string | null;
    user: { id: string; tag?: string; username?: string; discriminator?: string; avatar?: string };
    member?: { permissions?: { toArray?: () => string[] }; roles?: { cache?: Map<string, { id: string }> } };
    options: { data?: { name: string; type: number; value: unknown; focused?: boolean; options?: unknown[] }[] };
}): SerializedInteraction {
    const serializedUser: SerializedUser = {
        id: interaction.user.id,
        username: interaction.user.username ?? 'Unknown',
        discriminator: interaction.user.discriminator ?? '0',
        avatar: interaction.user.avatar ?? null,
        bot: false,
        system: false
    };

    const serializedMember: SerializedMember | null = interaction.member ? {
        user: serializedUser,
        roles: interaction.member.roles?.cache ? Array.from(interaction.member.roles.cache.values()).map(r => r.id) : [],
        joinedAt: null,
        premiumSince: null,
        permissions: interaction.member.permissions?.toArray?.().join(',') ?? '0',
        pending: false
    } : null;

    const serializedData: SerializedCommandData | null = interaction.options?.data ? {
        id: interaction.commandId,
        name: interaction.commandName,
        type: 1, // CHAT_INPUT
        options: serializeOptionsData(interaction.options)
    } : null;

    return {
        id: interaction.id,
        type: 2, // APPLICATION_COMMAND
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        user: serializedUser,
        member: serializedMember,
        data: serializedData,
        token: interaction.token,
        version: 1,
        appPermissions: '0',
        locale: interaction.locale ?? 'en-US',
        guildLocale: interaction.guildLocale ?? null,
        resolvedLocale: interaction.resolvedLocale ?? interaction.locale ?? interaction.guildLocale ?? 'en-US',
        entitlements: []
    };
}

function serializeOptionsData(options: { data?: { name: string; type: number; value: unknown; focused?: boolean; options?: unknown[] }[] }): SerializedCommandOption[] {
    if (!options?.data) { return []; }
    return options.data.map(o => {
        const serialized: SerializedCommandOption = {
            name: o.name,
            type: o.type,
            value: o.value,
            focused: o.focused ?? false
        };
        if (o.options) {
            serialized.options = serializeOptionsData({ data: o.options as { name: string; type: number; value: unknown; focused?: boolean; options?: unknown[] }[] });
        }
        return serialized;
    });
}

function asStringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeClone(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {};
    }
    try {
        const cloned = JSON.parse(JSON.stringify(value)) as unknown;
        if (cloned && typeof cloned === 'object' && !Array.isArray(cloned)) {
            return cloned as Record<string, unknown>;
        }
        return {};
    } catch {
        return {};
    }
}

export function serializeInteractionForWorker(interaction: unknown, commandNameFallback: string): SerializedWorkerInteraction {
    const source = (interaction && typeof interaction === 'object') ? interaction as Record<string, unknown> : {};
    const user = (source['user'] && typeof source['user'] === 'object') ? source['user'] as Record<string, unknown> : null;
    const commandName = typeof source['commandName'] === 'string' && source['commandName'].length > 0
        ? source['commandName']
        : commandNameFallback;

    let options: unknown = null;
    const rawOptions = source['options'];
    if (rawOptions && typeof rawOptions === 'object') {
        const optObj = rawOptions as Record<string, unknown>;
        if (Array.isArray(optObj['data'])) {
            options = optObj['data'];
        } else {
            options = rawOptions;
        }
    }

    const canonical: SerializedWorkerInteraction = {
        id: asStringOrNull(source['id']),
        commandName,
        guildId: asStringOrNull(source['guildId']),
        channelId: asStringOrNull(source['channelId']),
        userId: asStringOrNull(user?.['id']) ?? asStringOrNull(source['userId']),
        locale: asStringOrNull(source['locale']),
        guildLocale: asStringOrNull(source['guildLocale']),
        options
    };

    const cloned = safeClone(interaction);
    return { ...cloned, ...canonical };
}

/**
 * Serializes interaction data using msgpackr for queue transport
 * @param data - Interaction data object
 * @returns msgpackr encoded buffer
 */
export function serializeForQueue(data: unknown): Buffer {
    return encode(data);
}