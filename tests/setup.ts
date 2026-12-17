// Test Setup File
// Configures the test environment

import { afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { EmbedBuilder } from 'discord.js';
import { runMigrations, closeDb, resetTestDb } from '../src/db/knex.js';

// Provide access to vi globally
(globalThis as unknown as { vi: typeof vi }).vi = vi;

// Run migrations before all tests
beforeAll(async () => {
    await resetTestDb();
    await runMigrations();

    // Initialize i18n for tests that use getFixedT
    const { i18n } = await import('../src/i18n/index.js');
    await i18n.init();
    await i18n.loadNamespaces(['moderation', 'common', 'interlink', 'plugin', 'tickets', 'automod', 'utility', 'admin']);
});

// Close database after all tests
afterAll(async () => {
    await closeDb();
});

const embedGetterMap: Record<string, string> = {
    title: 'title',
    description: 'description',
    color: 'color',
    fields: 'fields',
    footer: 'footer',
    thumbnail: 'thumbnail',
    image: 'image'
};

for (const [prop, dataKey] of Object.entries(embedGetterMap)) {
    if (!Object.getOwnPropertyDescriptor(EmbedBuilder.prototype, prop)) {
        Object.defineProperty(EmbedBuilder.prototype, prop, {
            get(this: { data?: Record<string, unknown> }): unknown {
                return this.data?.[dataKey];
            }
        });
    }
}
