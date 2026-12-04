import { emitBailoutCancel } from "./bailout-cancel";
import { markBailoutDirty } from "./bailout-dirty";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";

export const TIMED_WAKE_SCHEDULES_KEY = "ai_phone_timed_wake_schedules_v1";

registerKvMigration(TIMED_WAKE_SCHEDULES_KEY);

export type TimedWakeSchedule = {
    id: string;
    sessionId: string;
    characterId: string;
    fireAt: number;
    createdAt: number;
    delayMinutes: number;
    intent: string;
    /** 创建来源：tool=角色自己约的（"你当时想着"视角）/ user=用户预约（"TA拜托你"视角）。缺省按 tool。 */
    source?: "tool" | "user";
    purpose?: "vocabulary_daily";
    localTime?: string;
    timeZone?: string;
};

export function makeTimedWakeId(sessionId: string): string {
    return `timed_wake_${sessionId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadTimedWakeSchedules(): TimedWakeSchedule[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(TIMED_WAKE_SCHEDULES_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(parsed)) return [];
        return parsed.filter(isTimedWakeSchedule);
    } catch {
        return [];
    }
}

function saveTimedWakeSchedules(schedules: TimedWakeSchedule[]): void {
    if (typeof window === "undefined") return;
    kvSet(TIMED_WAKE_SCHEDULES_KEY, JSON.stringify(schedules));
    // 排期一变就请监听方立刻把任务挂到服务端——不能等到「启动 20 秒后」或
    // 「切后台」那两个时点才组装上传，否则新建后很快退出/被杀会整单丢失。
    markBailoutDirty();
}

export function saveTimedWakeSchedule(schedule: TimedWakeSchedule): void {
    const all = loadTimedWakeSchedules();
    const isVocabularyReminder = schedule.purpose === "vocabulary_daily";
    const next = all.filter(item => item.id !== schedule.id && (
        item.sessionId !== schedule.sessionId
        || (isVocabularyReminder ? item.purpose !== "vocabulary_daily" : item.purpose === "vocabulary_daily")
    ));
    next.push(schedule);
    saveTimedWakeSchedules(next);
}

export function clearTimedWakeSchedule(sessionId: string, purpose?: "vocabulary_daily"): void {
    // 普通「稍后联系」的取消不应误删背单词的每日监督排期。
    const shouldRemove = (item: TimedWakeSchedule) => item.sessionId === sessionId
        && (purpose ? item.purpose === purpose : item.purpose !== "vocabulary_daily");
    const removing = loadTimedWakeSchedules().filter(shouldRemove);
    saveTimedWakeSchedules(loadTimedWakeSchedules().filter(item => !shouldRemove(item)));
    for (const item of removing) emitBailoutCancel({ key: `timedwake:${item.id}` });
}

export function removeTimedWakeSchedule(id: string): void {
    saveTimedWakeSchedules(loadTimedWakeSchedules().filter(item => item.id !== id));
    // 同上：本地删除必须同步撤销服务端预约。
    emitBailoutCancel({ key: `timedwake:${id}` });
}

function isTimedWakeSchedule(value: unknown): value is TimedWakeSchedule {
    if (!value || typeof value !== "object") return false;
    const item = value as Partial<TimedWakeSchedule>;
    return typeof item.id === "string"
        && typeof item.sessionId === "string"
        && typeof item.characterId === "string"
        && typeof item.fireAt === "number"
        && typeof item.createdAt === "number"
        && typeof item.delayMinutes === "number"
        && typeof item.intent === "string"
        && (item.purpose === undefined || item.purpose === "vocabulary_daily")
        && (item.localTime === undefined || typeof item.localTime === "string")
        && (item.timeZone === undefined || typeof item.timeZone === "string");
}
