import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const PROACTIVE_MESSAGE_SETTINGS_KEY = "ai_phone_proactive_message_settings_v1";
const PROACTIVE_MESSAGE_ACTIVITY_KEY = "ai_phone_proactive_message_activity_v1";

registerKvMigration(PROACTIVE_MESSAGE_SETTINGS_KEY);
registerKvMigration(PROACTIVE_MESSAGE_ACTIVITY_KEY);

export type ProactiveMessageMode = "scheduled" | "autonomous";

export type ProactiveMessageSettings = {
    mode: ProactiveMessageMode;
    dailyLimit: number;
    minIntervalHours: number;
    maxConsecutiveNoReply: number;
};

export type AutonomousProactiveActivity = {
    id: string;
    sessionId: string;
    userMessageAt: number;
    scheduledAt: number;
    fireAt?: number;
    sentAt?: number;
    status: "scheduled" | "sent" | "cancelled";
};

const DEFAULT_SETTINGS: ProactiveMessageSettings = {
    mode: "scheduled",
    dailyLimit: 3,
    minIntervalHours: 4,
    maxConsecutiveNoReply: 2,
};

export function loadProactiveMessageSettings(): ProactiveMessageSettings {
    if (typeof window === "undefined") return { ...DEFAULT_SETTINGS };
    try {
        const raw = kvGet(PROACTIVE_MESSAGE_SETTINGS_KEY);
        if (!raw) return { ...DEFAULT_SETTINGS };
        const value = JSON.parse(raw) as Partial<ProactiveMessageSettings>;
        return {
            mode: value.mode === "autonomous" ? "autonomous" : "scheduled",
            dailyLimit: typeof value.dailyLimit === "number" ? Math.max(1, Math.min(10, Math.round(value.dailyLimit))) : DEFAULT_SETTINGS.dailyLimit,
            minIntervalHours: typeof value.minIntervalHours === "number" ? Math.max(1, Math.min(24, value.minIntervalHours)) : DEFAULT_SETTINGS.minIntervalHours,
            maxConsecutiveNoReply: typeof value.maxConsecutiveNoReply === "number" ? Math.max(1, Math.min(5, Math.round(value.maxConsecutiveNoReply))) : DEFAULT_SETTINGS.maxConsecutiveNoReply,
        };
    } catch {
        return { ...DEFAULT_SETTINGS };
    }
}

export function saveProactiveMessageSettings(settings: ProactiveMessageSettings): void {
    if (typeof window === "undefined") return;
    const normalized: ProactiveMessageSettings = {
        mode: settings.mode === "autonomous" ? "autonomous" : "scheduled",
        dailyLimit: Math.max(1, Math.min(10, Math.round(settings.dailyLimit))),
        minIntervalHours: Math.max(1, Math.min(24, settings.minIntervalHours)),
        maxConsecutiveNoReply: Math.max(1, Math.min(5, Math.round(settings.maxConsecutiveNoReply))),
    };
    kvSet(PROACTIVE_MESSAGE_SETTINGS_KEY, JSON.stringify(normalized));
}

function loadActivity(): AutonomousProactiveActivity[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(PROACTIVE_MESSAGE_ACTIVITY_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is AutonomousProactiveActivity =>
            Boolean(item && typeof item.id === "string" && typeof item.sessionId === "string"
                && typeof item.userMessageAt === "number" && typeof item.scheduledAt === "number"
                && ["scheduled", "sent", "cancelled"].includes(item.status)),
        );
    } catch {
        return [];
    }
}

function saveActivity(items: AutonomousProactiveActivity[]): void {
    if (typeof window === "undefined") return;
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    kvSet(PROACTIVE_MESSAGE_ACTIVITY_KEY, JSON.stringify(items.filter(item => item.scheduledAt >= cutoff).slice(-200)));
}

function localDateKey(timestamp: number): string {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function reserveAutonomousProactiveMessage(input: {
    sessionId: string;
    userMessageAt: number;
    fireAt: number;
    now?: number;
}): { ok: true; reservationId: string } | { ok: false; reason: string } {
    const settings = loadProactiveMessageSettings();
    if (settings.mode !== "autonomous") return { ok: false, reason: "当前未启用 AI 自主选择模式" };
    const now = input.now ?? Date.now();
    const items = loadActivity().filter(item => item.status !== "cancelled");
    const todayCount = items.filter(item => localDateKey(item.sentAt ?? item.fireAt ?? item.scheduledAt) === localDateKey(input.fireAt)).length;
    if (todayCount >= settings.dailyLimit) return { ok: false, reason: `已达到每天 ${settings.dailyLimit} 条主动消息的上限` };

    const minGapMs = settings.minIntervalHours * 60 * 60 * 1000;
    const tooClose = items
        .map(item => item.sentAt ?? item.fireAt ?? item.scheduledAt)
        .map(at => Math.abs(input.fireAt - at))
        .find(gap => gap < minGapMs);
    if (typeof tooClose === "number") {
        const remaining = Math.ceil((minGapMs - tooClose) / 60000);
        return { ok: false, reason: `与另一条主动消息的预计发送时间太近，请至少错开 ${settings.minIntervalHours} 小时（还差约 ${remaining} 分钟）` };
    }

    const consecutive = items.filter(item => item.sessionId === input.sessionId
        && item.userMessageAt === input.userMessageAt).length;
    if (consecutive >= settings.maxConsecutiveNoReply) {
        return { ok: false, reason: `对方还没有回复，连续主动联系已达到 ${settings.maxConsecutiveNoReply} 次上限` };
    }

    const reservationId = `autonomous_${now}_${Math.random().toString(36).slice(2, 9)}`;
    items.push({
        id: reservationId,
        sessionId: input.sessionId,
        userMessageAt: input.userMessageAt,
        scheduledAt: now,
        fireAt: input.fireAt,
        status: "scheduled",
    });
    saveActivity(items);
    return { ok: true, reservationId };
}

export function cancelAutonomousProactiveMessage(reservationId?: string): void {
    if (!reservationId) return;
    const items = loadActivity();
    const item = items.find(entry => entry.id === reservationId);
    if (!item || item.status !== "scheduled") return;
    item.status = "cancelled";
    saveActivity(items);
}

export function cancelAutonomousProactiveMessagesForSession(sessionId: string): void {
    if (!sessionId) return;
    const items = loadActivity();
    let changed = false;
    for (const item of items) {
        if (item.sessionId === sessionId && item.status === "scheduled") {
            item.status = "cancelled";
            changed = true;
        }
    }
    if (changed) saveActivity(items);
}

export function markAutonomousProactiveMessageSent(reservationId?: string, sentAt = Date.now()): void {
    if (!reservationId) return;
    const items = loadActivity();
    const item = items.find(entry => entry.id === reservationId);
    if (!item || item.status !== "scheduled") return;
    item.status = "sent";
    item.sentAt = sentAt;
    saveActivity(items);
}
