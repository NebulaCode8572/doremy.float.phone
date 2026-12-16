import { kvGet, kvSet, registerKvMigration } from "@/lib/kv-db";

export const STICKER_KEYWORDS_UPDATED_EVENT = "float:sticker-keywords-updated";
const KEYWORDS_KEY = "ai_phone_sticker_keywords_v1";
registerKvMigration(KEYWORDS_KEY);

type KeywordMap = Record<string, string[]>;

function readKeywordMap(): KeywordMap {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(KEYWORDS_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const result: KeywordMap = {};
        for (const [id, values] of Object.entries(parsed as Record<string, unknown>)) {
            if (Array.isArray(values)) result[id] = values.filter((value): value is string => typeof value === "string").map(value => value.trim()).filter(Boolean);
        }
        return result;
    } catch { return {}; }
}

function normalizeKeywords(value: string | string[]): string[] {
    const values = Array.isArray(value) ? value : value.split(/[，,、;；\\s]+/);
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of values) {
        const keyword = raw.trim().slice(0, 32);
        const key = keyword.toLocaleLowerCase();
        if (!keyword || seen.has(key)) continue;
        seen.add(key);
        result.push(keyword);
        if (result.length >= 30) break;
    }
    return result;
}

export function getStickerKeywords(stickerId: string): string[] {
    return readKeywordMap()[stickerId] ?? [];
}

export function setStickerKeywords(stickerId: string, value: string | string[]): void {
    if (!stickerId.trim()) return;
    const map = readKeywordMap();
    const keywords = normalizeKeywords(value);
    if (keywords.length) map[stickerId] = keywords;
    else delete map[stickerId];
    kvSet(KEYWORDS_KEY, JSON.stringify(map));
    if (typeof window !== "undefined") window.dispatchEvent(new Event(STICKER_KEYWORDS_UPDATED_EVENT));
}

export function deleteStickerKeywords(stickerId: string): void {
    const map = readKeywordMap();
    if (!(stickerId in map)) return;
    delete map[stickerId];
    kvSet(KEYWORDS_KEY, JSON.stringify(map));
    if (typeof window !== "undefined") window.dispatchEvent(new Event(STICKER_KEYWORDS_UPDATED_EVENT));
}
