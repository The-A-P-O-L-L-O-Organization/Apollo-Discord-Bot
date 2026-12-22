import { logger } from '../utils/logger.js';
import type { Client, TextChannel } from 'discord.js';
import { EmbedBuilder } from 'discord.js';
import { getData, updateData } from './db.js';
import { config } from '../config/config.js';
import { getLockRedis, withLock } from './lock.js';
import type { GlobalConfig } from '../db/schemas.js';

let client: Client | null = null;
let schedulerInterval: NodeJS.Timeout | null = null;

interface PerformanceStats {
    checksPerformed: number;
    remindersSent: number;
    totalCheckTime: number;
    lastCheckTime: number;
    errors: number;
}

const performanceStats: PerformanceStats = {
    checksPerformed: 0,
    remindersSent: 0,
    totalCheckTime: 0,
    lastCheckTime: 0,
    errors: 0
};

interface Reminder {
    id: string;
    userId: string;
    channelId: string | null;
    message: string;
    remindAt: number;
    createdAt: number;
    claimedAt?: number;
    claimId?: string;
    attempts?: number;
}

interface RemindersData {
    reminders: Reminder[];
}

const STALE_CLAIM_MS = 2 * 60 * 1000;
const MAX_REMINDER_ATTEMPTS = 5;

async function loadRemindersFromDatabase(): Promise<void> {
    try {
        const data = await getData('reminders');
        const reminders = (data['reminders'] as Reminder[] | undefined) ?? [];
        logger.info({ msg: `[INFO] Loaded ${reminders.length} reminders from database` });
    } catch (error) {
        logger.error({ err: error as Error, msg: '[ERROR] Failed to load reminders from database' });
    }
}

export async function initReminderScheduler(discordClient: Client): Promise<void> {
    client = discordClient;

    await loadRemindersFromDatabase();

    schedulerInterval = setInterval(() => { void (async () => {
        const redis = await getLockRedis();
        if (redis) {
            await withLock(redis, 'scheduler:reminders', config.podId ?? 'default', checkReminders, config.reminders.checkInterval);
        } else {
            await checkReminders();
        }
    })(); }, config.reminders.checkInterval);

    logger.info({ msg: `[INFO] Reminder scheduler started (checking every ${config.reminders.checkInterval / 1000}s)` });

    checkReminders().catch(err => logger.error({ err: err as Error, msg: '[ERROR] Reminder check failed' }));
}

export function stopReminderScheduler(): void {
    if (schedulerInterval) {
        clearInterval(schedulerInterval);
        schedulerInterval = null;
        logger.info({ msg: '[INFO] Reminder scheduler stopped' });
    }
}

function isClaimStale(reminder: Reminder, now: number): boolean {
    return typeof reminder.claimedAt === 'number' && reminder.claimedAt > 0 && (now - reminder.claimedAt) > STALE_CLAIM_MS;
}

export async function checkReminders(clientOverride?: Client): Promise<void> {
    const activeClient = clientOverride ?? client;
    if (!activeClient) { return; }

    const startTime = Date.now();

    try {
        const now = Date.now();
        const claimed: Reminder[] = [];

        await updateData('reminders', (data: GlobalConfig) => {
            const reminders = ((data['reminders'] as Reminder[] | undefined) ?? []).map((r) => ({ ...r }));
            for (const reminder of reminders) {
                const attempts = typeof reminder.attempts === 'number' ? reminder.attempts : 0;
                const hasActiveClaim = typeof reminder.claimedAt === 'number' && reminder.claimedAt > 0 && !isClaimStale(reminder, now);
                if (reminder.remindAt <= now && !hasActiveClaim && attempts < MAX_REMINDER_ATTEMPTS) {
                    reminder.claimedAt = now;
                    reminder.claimId = `${now}-${Math.random().toString(36).slice(2, 10)}`;
                    reminder.attempts = attempts + 1;
                    claimed.push({ ...reminder });
                } else if (isClaimStale(reminder, now) && attempts < MAX_REMINDER_ATTEMPTS) {
                    reminder.claimedAt = undefined;
                    reminder.claimId = undefined;
                }
            }
            data['reminders'] = reminders;
            return data;
        });

        if (claimed.length === 0) {
            performanceStats.checksPerformed++;
            performanceStats.lastCheckTime = Date.now() - startTime;
            performanceStats.totalCheckTime += performanceStats.lastCheckTime;
            return;
        }

        let sentCount = 0;
        for (const reminder of claimed) {
            const ok = await sendReminder(activeClient, reminder);
            if (ok) {
                await updateData('reminders', (data: GlobalConfig) => {
                    const reminders = ((data['reminders'] as Reminder[] | undefined) ?? []) as Reminder[];
                    data['reminders'] = reminders.filter((r) => !(r.id === reminder.id && r.claimId === reminder.claimId));
                    return data;
                });
                sentCount++;
            } else {
                await updateData('reminders', (data: GlobalConfig) => {
                    const reminders = ((data['reminders'] as Reminder[] | undefined) ?? []).map((r) => ({ ...r }));
                    data['reminders'] = reminders.map((r) => {
                        if (r.id === reminder.id && r.claimId === reminder.claimId) {
                            return { ...r, claimedAt: undefined, claimId: undefined };
                        }
                        return r;
                    });
                    return data;
                });
            }
        }

        performanceStats.checksPerformed++;
        performanceStats.remindersSent += sentCount;
        performanceStats.lastCheckTime = Date.now() - startTime;
        performanceStats.totalCheckTime += performanceStats.lastCheckTime;

        if (sentCount > 0) {
            logger.info({ msg: `[INFO] Sent ${sentCount} reminder(s) in ${performanceStats.lastCheckTime}ms` });
        }
    } catch (error) {
        performanceStats.errors++;
        logger.error({ err: error as Error, msg: '[ERROR] Reminder scheduler error' });
    }
}

async function sendReminder(activeClient: Client, reminder: Reminder): Promise<boolean> {
    try {
        const embed = new EmbedBuilder()
            .setColor('#0099FF')
            .setTitle('[Reminder]')
            .setDescription(reminder.message)
            .addFields({
                name: 'Set',
                value: `<t:${Math.floor(reminder.createdAt / 1000)}:R>`,
                inline: true
            })
            .setTimestamp()
            .setFooter({ text: `Reminder ID: ${reminder.id}` });

        try {
            const user = await activeClient.users.fetch(reminder.userId);
            await user.send({ embeds: [embed] });
            return true;
        } catch {
            logger.info({ msg: `[INFO] Could not DM user ${reminder.userId}, trying channel` });
        }

        if (reminder.channelId) {
            try {
                const channel = await activeClient.channels.fetch(reminder.channelId);
                if (channel?.isTextBased()) {
                    await (channel as TextChannel).send({
                        content: `<@${reminder.userId}>`,
                        embeds: [embed]
                    });
                    return true;
                }
            } catch (channelError) {
                logger.error({ err: channelError as Error, msg: `[ERROR] Could not send reminder to channel ${reminder.channelId}` });
            }
        }

        return false;
    } catch (error) {
        logger.error({ err: error as Error, msg: `[ERROR] Failed to send reminder ${reminder.id}` });
        return false;
    }
}

export async function addReminder(reminderData: Reminder): Promise<Reminder> {
    await updateData('reminders', (data: GlobalConfig) => {
        const reminders = ((data['reminders'] as Reminder[] | undefined) ?? []) as Reminder[];
        reminders.push(reminderData);
        data['reminders'] = reminders;
        return data;
    });
    return reminderData;
}

export async function getUserReminders(userId: string): Promise<Reminder[]> {
    const data = await getData('reminders') as unknown as RemindersData | null;
    const reminders = data?.reminders ?? [];
    return reminders.filter(r => r.userId === userId);
}

export async function cancelReminder(reminderId: string, userId: string): Promise<boolean> {
    let cancelled = false;
    await updateData('reminders', (data: GlobalConfig) => {
        const reminders = ((data['reminders'] as Reminder[] | undefined) ?? []) as Reminder[];
        const index = reminders.findIndex((r) => r.id === reminderId && r.userId === userId);
        if (index === -1) {
            data['reminders'] = reminders;
            return data;
        }
        reminders.splice(index, 1);
        data['reminders'] = reminders;
        cancelled = true;
        return data;
    });
    return cancelled;
}

export function getReminderSchedulerStats(): PerformanceStats & { averageCheckTime: number; uptime: number } {
    const avgCheckTime = performanceStats.checksPerformed > 0
        ? performanceStats.totalCheckTime / performanceStats.checksPerformed
        : 0;

    return {
        ...performanceStats,
        averageCheckTime: Math.round(avgCheckTime),
        uptime: schedulerInterval ? Date.now() - (performanceStats.checksPerformed * config.reminders.checkInterval) : 0
    };
}

export function parseTimeString(timeStr: string): number | null {
    const match = /^(\d+)([smhdw])$/i.exec(timeStr);
    if (!match) { return null; }

    const value = parseInt(match[1] ?? '');
    const unit = (match[2] ?? '').toLowerCase();

    const multipliers: Record<string, number> = {
        's': 1000,
        'm': 60000,
        'h': 3600000,
        'd': 86400000,
        'w': 604800000
    };

    return value * (multipliers[unit] ?? 0);
}
