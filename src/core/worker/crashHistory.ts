export interface CrashRecord {
    pluginId: string;
    timestamp: number;
    exitCode: number | null;
    signal: string | null;
}

const history: CrashRecord[] = [];
const WINDOW_MS = 10 * 60 * 1000;

export function getCrashHistory(): CrashRecord[] {
    return history;
}

export function addCrash(record: CrashRecord): void {
    history.push(record);
}

export function clearCrashes(pluginId: string): void {
    for (let i = history.length - 1; i >= 0; i--) {
        if (history[i]?.pluginId === pluginId) {
            history.splice(i, 1);
        }
    }
}

export function getRecentCrashCount(records: CrashRecord[], pluginId: string, now = Date.now()): number {
    const cutoff = now - WINDOW_MS;
    return records.filter((r) => r.pluginId === pluginId && r.timestamp >= cutoff).length;
}
