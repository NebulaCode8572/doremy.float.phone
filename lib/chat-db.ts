// lib/chat-db.ts
// IndexedDB persistence layer for chat data using Dexie.js.
// Provides async persistence behind the synchronous in-memory cache in chat-storage.ts.

import Dexie from "dexie";
import type { ChatMessage, ChatSession, ChatContact } from "./chat-storage";

// ── Database Schema ──────────────────────────────

class ChatDatabase extends Dexie {
    messages!: Dexie.Table<ChatMessage, string>;
    sessions!: Dexie.Table<ChatSession, string>;
    contacts!: Dexie.Table<ChatContact, string>;

    constructor() {
        super("AiPhoneChatDB");
        this.version(1).stores({
            messages: "id, sessionId, createdAt",
            sessions: "id, contactId",
            contacts: "id, characterId",
        });
        // Compound ordering index enables true per-session message paging.
        // Existing records are preserved; records without "order" remain readable
        // through the compatibility fallback in the page-query helpers.
        this.version(2).stores({
            messages: "id, sessionId, createdAt, [sessionId+order+createdAt+id]",
            sessions: "id, contactId",
            contacts: "id, characterId",
        });
        // Character state lookup can now find the newest state-bearing message
        // without hydrating every conversation into memory.
        this.version(4).stores({
            messages: "id, sessionId, createdAt, senderCharacterId, [sessionId+order+createdAt+id], [senderCharacterId+createdAt+id]",
            sessions: "id, contactId",
            contacts: "id, characterId",
        });
    }
}

export const chatDb = new ChatDatabase();

export type ChatMessagePageCursor = {
    order?: number;
    createdAt: string;
    id: string;
};

export type ChatMessagePage = {
    messages: ChatMessage[];
    hasMore: boolean;
    totalCount: number;
    /** Cursor for the oldest message in this page. */
    nextCursor: ChatMessagePageCursor | null;
};

function compareMessageRows(a: ChatMessage, b: ChatMessage): number {
    const aHasOrder = typeof a.order === "number" && Number.isFinite(a.order);
    const bHasOrder = typeof b.order === "number" && Number.isFinite(b.order);
    if (aHasOrder && bHasOrder && a.order !== b.order) return a.order! - b.order!;
    const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (timeDiff !== 0) return timeDiff;
    if (aHasOrder && !bHasOrder) return -1;
    if (!aHasOrder && bHasOrder) return 1;
    return a.id.localeCompare(b.id);
}

/** One-time backfill for legacy rows missing the compound pagination order key. */
async function loadAndBackfillSessionOrder(sessionId: string): Promise<ChatMessage[]> {
    const rows = await chatDb.messages.where("sessionId").equals(sessionId).toArray();
    rows.sort(compareMessageRows);
    const normalized = rows.map((message, index) =>
        message.order === index ? message : { ...message, order: index },
    );
    if (normalized.some((message, index) => message !== rows[index])) {
        await chatDb.messages.bulkPut(normalized);
    }
    return normalized;
}

function toPageCursor(message: ChatMessage): ChatMessagePageCursor {
    return {
        ...(typeof message.order === "number" && Number.isFinite(message.order) ? { order: message.order } : {}),
        createdAt: message.createdAt,
        id: message.id,
    };
}

/**
 * Read the newest messages for one session directly from IndexedDB.
 * The compound index avoids hydrating or sorting the entire message table.
 * Legacy rows without an order value use a correctness-first session fallback.
 */
export async function dbLoadLatestChatMessagePage(
    sessionId: string,
    pageSize: number,
): Promise<ChatMessagePage> {
    const limit = Math.max(1, Math.floor(pageSize) || 1);
    const sessionRows = chatDb.messages.where("sessionId").equals(sessionId);
    const totalCount = await sessionRows.count();
    const orderedRows = chatDb.messages
        .where("[sessionId+order+createdAt+id]")
        .between(
            [sessionId, Dexie.minKey, Dexie.minKey, Dexie.minKey],
            [sessionId, Dexie.maxKey, Dexie.maxKey, Dexie.maxKey],
        );
    const orderedCount = await orderedRows.count();

    let descending: ChatMessage[];
    if (orderedCount !== totalCount) {
        // Compatibility for older records that predate stable per-session order.
        const all = await loadAndBackfillSessionOrder(sessionId);
        descending = all.slice(-(limit + 1)).reverse();
    } else {
        descending = await orderedRows.reverse().limit(limit + 1).toArray();
    }

    const hasMore = descending.length > limit;
    const pageDescending = descending.slice(0, limit);
    const messages = pageDescending.reverse();
    return {
        messages,
        hasMore,
        totalCount,
        nextCursor: messages.length > 0 ? toPageCursor(messages[0]) : null,
    };
}

/**
 * Read the page immediately older than the supplied oldest-message cursor.
 * Results are returned in normal chronological/display order.
 */
export async function dbLoadOlderChatMessagePage(
    sessionId: string,
    cursor: ChatMessagePageCursor,
    pageSize: number,
): Promise<ChatMessagePage> {
    const limit = Math.max(1, Math.floor(pageSize) || 1);
    const sessionRows = chatDb.messages.where("sessionId").equals(sessionId);
    const totalCount = await sessionRows.count();
    const orderedRows = chatDb.messages
        .where("[sessionId+order+createdAt+id]")
        .between(
            [sessionId, Dexie.minKey, Dexie.minKey, Dexie.minKey],
            [sessionId, Dexie.maxKey, Dexie.maxKey, Dexie.maxKey],
        );
    const orderedCount = await orderedRows.count();

    let descending: ChatMessage[];
    if (orderedCount !== totalCount || typeof cursor.order !== "number") {
        // Legacy compatibility: preserve the exact comparator semantics.
        const all = await loadAndBackfillSessionOrder(sessionId);
        const cursorMessage = all.find(message => message.id === cursor.id);
        if (!cursorMessage) {
            return { messages: [], hasMore: false, totalCount, nextCursor: null };
        }
        const older = all.filter(message => compareMessageRows(message, cursorMessage) < 0);
        descending = older.slice(-(limit + 1)).reverse();
    } else {
        const olderRows = chatDb.messages
            .where("[sessionId+order+createdAt+id]")
            .between(
                [sessionId, Dexie.minKey, Dexie.minKey, Dexie.minKey],
                [sessionId, cursor.order, cursor.createdAt, cursor.id],
                false,
                false,
            );
        descending = await olderRows.reverse().limit(limit + 1).toArray();
    }

    const hasMore = descending.length > limit;
    const messages = descending.slice(0, limit).reverse();
    return {
        messages,
        hasMore,
        totalCount,
        nextCursor: messages.length > 0 ? toPageCursor(messages[0]) : null,
    };
}


/**
 * Find the latest state-bearing message for one character across private sessions
 * and group messages authored by that character. Uses compound indexes and only
 * falls back to per-session reads for legacy rows without stable order values.
 */
export async function dbLoadLatestCharacterStateMessage(
    characterId: string,
    privateSessionIds: string[],
    before?: { createdAt: string; id: string },
): Promise<ChatMessage | null> {
    if (!characterId) return null;
    const candidates: ChatMessage[] = [];
    const isEligible = (message: ChatMessage): boolean => {
        if (!Array.isArray(message.stateValues) || message.stateValues.length === 0) return false;
        if (!before) return true;
        const timeDiff = new Date(message.createdAt).getTime() - new Date(before.createdAt).getTime();
        return timeDiff < 0 || (timeDiff === 0 && message.id < before.id);
    };

    for (const sessionId of privateSessionIds) {
        const rows = chatDb.messages.where("sessionId").equals(sessionId);
        const total = await rows.count();
        if (total === 0) continue;
        const ordered = chatDb.messages
            .where("[sessionId+order+createdAt+id]")
            .between(
                [sessionId, Dexie.minKey, Dexie.minKey, Dexie.minKey],
                [sessionId, Dexie.maxKey, Dexie.maxKey, Dexie.maxKey],
            );
        if (await ordered.count() === total) {
            const latest = await ordered.reverse().filter(isEligible).first();
            if (latest) candidates.push(latest);
        } else {
            const legacy = await rows.toArray();
            legacy.sort(compareMessageRows);
            const latest = legacy.reverse().find(isEligible);
            if (latest) candidates.push(latest);
        }
    }

    const authoredRows = chatDb.messages.where("senderCharacterId").equals(characterId);
    const authoredCount = await authoredRows.count();
    if (authoredCount > 0) {
        // order is local to each conversation, so cross-session author history
        // must be ordered by absolute timestamp rather than per-session order.
        const authoredByTime = chatDb.messages
            .where("[senderCharacterId+createdAt+id]")
            .between(
                [characterId, Dexie.minKey, Dexie.minKey],
                [characterId, Dexie.maxKey, Dexie.maxKey],
            );
        if (await authoredByTime.count() === authoredCount) {
            const latest = await authoredByTime.reverse().filter(isEligible).first();
            if (latest) candidates.push(latest);
        } else {
            const legacy = await authoredRows.toArray();
            legacy.sort((a, b) => {
                const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
                return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
            });
            const latest = legacy.reverse().find(isEligible);
            if (latest) candidates.push(latest);
        }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
        const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
    });
    return candidates[candidates.length - 1];
}


/**
 * Redirect only the affected duplicate-session histories. This avoids scanning the
 * global messages table when session normalization discovers an old duplicate.
 */
export async function dbRedirectChatMessages(redirects: Array<[string, string]>): Promise<number> {
    let movedCount = 0;
    for (const [fromSessionId, toSessionId] of redirects) {
        if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) continue;
        const [source, target] = await Promise.all([
            chatDb.messages.where("sessionId").equals(fromSessionId).toArray(),
            chatDb.messages.where("sessionId").equals(toSessionId).toArray(),
        ]);
        if (source.length === 0) continue;
        const combined = [...target, ...source.map(message => ({ ...message, sessionId: toSessionId }))];
        // Duplicate sessions each have their own order sequence; merge by absolute
        // timestamp first, then assign one contiguous order sequence for the target.
        combined.sort((a, b) => {
            const timeDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
            return timeDiff !== 0 ? timeDiff : a.id.localeCompare(b.id);
        });
        const normalized = combined.map((message, index) => ({ ...message, order: index }));
        await chatDb.transaction("rw", chatDb.messages, async () => {
            await chatDb.messages.bulkPut(normalized);
            await chatDb.messages.where("sessionId").equals(fromSessionId).delete();
        });
        movedCount += source.length;
    }
    return movedCount;
}


// ── Initialization + Migration from localStorage ──

const LS_MESSAGES_KEY = "ai_phone_chat_messages_v1";
const LS_SESSIONS_KEY = "ai_phone_chat_sessions_v1";
const LS_CONTACTS_KEY = "ai_phone_chat_contacts_v1";
const LS_MIGRATED_FLAG = "ai_phone_idb_migrated_v1";

/**
 * Initialize IndexedDB and migrate data from localStorage if needed.
 * Returns the loaded data for the in-memory caches.
 */
export async function initChatDb(options: { includeMessages?: boolean } = {}): Promise<{
    messages: ChatMessage[];
    sessions: ChatSession[];
    contacts: ChatContact[];
}> {
    const includeMessages = options.includeMessages !== false;
    if (typeof window === "undefined") {
        return { messages: [], sessions: [], contacts: [] };
    }

    const alreadyMigrated = window.localStorage.getItem(LS_MIGRATED_FLAG);

    if (!alreadyMigrated) {
        // The migration marker can disappear independently from IndexedDB.
        // Never interpret a failed probe as an empty database and overwrite real data.
        let indexedDbHasData = false;
        try {
            const existingCount =
                (await chatDb.messages.count()) +
                (await chatDb.sessions.count()) +
                (await chatDb.contacts.count());
            indexedDbHasData = existingCount > 0;
        } catch (err) {
            console.warn("[ChatDB] Pre-migration IndexedDB check failed; recovering directly:", err);
            const recovered = await loadFromIndexedDbWithRetries(includeMessages);
            if (recovered) {
                markMigrated();
                return recovered;
            }
            throw new Error(`[ChatDB] 无法读取本地聊天数据库（${err instanceof Error ? err.message : String(err)}），已保持未水合状态以避免覆盖真实数据`);
        }

        if (indexedDbHasData) {
            const [messages, sessions, contacts] = await Promise.all([
                includeMessages ? chatDb.messages.toArray() : Promise.resolve([] as ChatMessage[]),
                chatDb.sessions.toArray(),
                chatDb.contacts.toArray(),
            ]);
            markMigrated();
            console.log(`[ChatDB] Migration flag missing; reused IndexedDB metadata: ${messages.length} messages loaded, ${sessions.length} sessions, ${contacts.length} contacts`);
            return { messages, sessions, contacts };
        }

        // First run: migrate legacy localStorage data into IndexedDB. The migration
        // itself must preserve every message, but callers may skip retaining them in RAM.
        try {
            const rawMessages = window.localStorage.getItem(LS_MESSAGES_KEY);
            const rawSessions = window.localStorage.getItem(LS_SESSIONS_KEY);
            const rawContacts = window.localStorage.getItem(LS_CONTACTS_KEY);

            const lsMessages: ChatMessage[] = rawMessages ? JSON.parse(rawMessages) : [];
            const lsSessions: ChatSession[] = rawSessions ? JSON.parse(rawSessions) : [];
            const lsContacts: ChatContact[] = rawContacts ? JSON.parse(rawContacts) : [];

            if (lsMessages.length > 0) await chatDb.messages.bulkPut(lsMessages);
            if (lsSessions.length > 0) await chatDb.sessions.bulkPut(lsSessions);
            if (lsContacts.length > 0) await chatDb.contacts.bulkPut(lsContacts);

            window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
            window.localStorage.removeItem(LS_MESSAGES_KEY);
            window.localStorage.removeItem(LS_SESSIONS_KEY);
            window.localStorage.removeItem(LS_CONTACTS_KEY);

            console.log(`[ChatDB] Migrated from localStorage: ${lsMessages.length} messages, ${lsSessions.length} sessions, ${lsContacts.length} contacts`);
            return { messages: includeMessages ? lsMessages : [], sessions: lsSessions, contacts: lsContacts };
        } catch (err) {
            console.error("[ChatDB] Migration failed, falling back to localStorage:", err);
            const fallbackMessages: ChatMessage[] = safeParse(window.localStorage.getItem(LS_MESSAGES_KEY));
            const fallbackSessions: ChatSession[] = safeParse(window.localStorage.getItem(LS_SESSIONS_KEY));
            const fallbackContacts: ChatContact[] = safeParse(window.localStorage.getItem(LS_CONTACTS_KEY));
            // Migration did not complete: retain the legacy messages in memory so
            // the metadata-only startup path cannot make them disappear from reads.
            return {
                messages: fallbackMessages,
                sessions: fallbackSessions,
                contacts: fallbackContacts,
            };
        }
    }

    const loaded = await loadFromIndexedDbWithRetries(includeMessages);
    if (!loaded) throw new Error("[ChatDB] Failed to load after 3 attempts");
    return loaded;
}

/** 写迁移标记；失败（如 localStorage 配额满）只是性能问题，不应升级成数据事故。 */
function markMigrated(): void {
    try {
        window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
    } catch (err) {
        console.warn("[ChatDB] Failed to persist migration flag:", err);
    }
}

/** 从 IndexedDB 读取全部数据，失败重试最多 3 次；全部失败返回 null（由调用方决定是否抛错）。 */
async function loadFromIndexedDbWithRetries(includeMessages = true): Promise<{
    messages: ChatMessage[];
    sessions: ChatSession[];
    contacts: ChatContact[];
} | null> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const [messages, sessions, contacts] = await Promise.all([
                includeMessages ? chatDb.messages.toArray() : Promise.resolve([] as ChatMessage[]),
                chatDb.sessions.toArray(),
                chatDb.contacts.toArray(),
            ]);
            console.log(`[ChatDB] Loaded from IndexedDB: ${messages.length} messages in memory, ${sessions.length} sessions, ${contacts.length} contacts`);
            return { messages, sessions, contacts };
        } catch (err) {
            lastErr = err;
            console.warn(`[ChatDB] Load attempt ${attempt + 1}/3 failed:`, err);
            if (attempt < 2) {
                await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                try { if (!chatDb.isOpen()) await chatDb.open(); } catch {}
            }
        }
    }
    console.error("[ChatDB] All load attempts failed:", lastErr);
    return null;
}

function safeParse<T>(raw: string | null): T[] {
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

// ── Async persistence helpers (fire-and-forget) ──

export function dbPutMessage(msg: ChatMessage): void {
    chatDb.messages.put(msg).catch(err => console.warn("[ChatDB] put message failed:", err));
}

/** Awaited single-message persistence for critical flows such as notification-reply ACK. */
export async function dbPutMessageAndWait(msg: ChatMessage): Promise<void> {
    await chatDb.messages.put(msg);
}

export function dbPutMessages(msgs: ChatMessage[]): void {
    chatDb.messages.bulkPut(msgs).catch(err => console.warn("[ChatDB] bulkPut messages failed:", err));
}

// 可等待、错误上抛、分块提交的批量写入。导入聊天记录这类大批量落库必须
// 感知真实结果（配额满/写入失败要能反馈给用户），且分块避免巨型单事务
// 卡死主线程；每块之间自然让出事件循环，页面保持可响应。
const DB_BULK_PUT_CHUNK = 2000;
export async function dbBulkPutMessages(msgs: ChatMessage[]): Promise<void> {
    if (msgs.length === 0) return;
    for (let start = 0; start < msgs.length; start += DB_BULK_PUT_CHUNK) {
        await chatDb.messages.bulkPut(msgs.slice(start, start + DB_BULK_PUT_CHUNK));
    }
}

export function dbDeleteMessage(id: string): void {
    chatDb.messages.delete(id).catch(err => console.warn("[ChatDB] delete message failed:", err));
}

export function dbDeleteMessagesBySession(sessionId: string): void {
    chatDb.messages.where("sessionId").equals(sessionId).delete()
        .catch(err => console.warn("[ChatDB] delete session messages failed:", err));
}

export function dbDeleteMessagesByIds(ids: string[]): void {
    chatDb.messages.bulkDelete(ids).catch(err => console.warn("[ChatDB] bulkDelete messages failed:", err));
}

export function dbPutSession(session: ChatSession): void {
    chatDb.sessions.put(session).catch(err => console.warn("[ChatDB] put session failed:", err));
}

export function dbPutSessions(sessions: ChatSession[]): void {
    chatDb.sessions.bulkPut(sessions).catch(err => console.warn("[ChatDB] bulkPut sessions failed:", err));
}

export function dbReplaceSessions(sessions: ChatSession[]): void {
    chatDb.transaction("rw", chatDb.sessions, async () => {
        await chatDb.sessions.clear();
        await chatDb.sessions.bulkPut(sessions);
    }).catch(err => console.warn("[ChatDB] replace sessions failed:", err));
}

export function dbDeleteSession(id: string): void {
    chatDb.sessions.delete(id).catch(err => console.warn("[ChatDB] delete session failed:", err));
}

export function dbPutContacts(contacts: ChatContact[]): void {
    chatDb.contacts.bulkPut(contacts).catch(err => console.warn("[ChatDB] bulkPut contacts failed:", err));
}

export function dbClearContacts(): void {
    chatDb.contacts.clear().catch(err => console.warn("[ChatDB] clear contacts failed:", err));
}

export function dbReplaceContacts(contacts: ChatContact[]): void {
    chatDb.transaction("rw", chatDb.contacts, async () => {
        await chatDb.contacts.clear();
        await chatDb.contacts.bulkPut(contacts);
    }).catch(err => console.warn("[ChatDB] replaceContacts failed:", err));
}
