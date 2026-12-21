// ── 容错 SSE-JSON 解析器 ─────────────────────────────
// 非规范中转站会把超长 JSON data 行从中间冲刷切开（典型症状：JSON Parse error:
// Unterminated string），甚至在断口处插入空行使其被切成两个"事件"。
// 这里做碎片重组：解析失败的记录先暂存（carry），与后续片段直接拼接再试；
// 拼接后仍失败但新片段自身可解析时，判定旧暂存为垃圾（keepalive 等）丢弃。
// 三条流式路径（主聊天文本流 / 原生工具流 / 工坊文本流）共用。

const MAX_CARRY_CHARS = 8_000_000;

export type SseJsonParser = {
    /** 喂入一个完整 SSE 事件的文本（已按空行切分），返回解析出的 JSON 值列表 */
    pushEvent: (eventText: string) => unknown[];
    /** 流结束：清算残留暂存（可解析则返回，否则丢弃） */
    flush: () => unknown[];
    /** 上游已发送终止标记（[DONE] / finish_reason / message_stop）。 */
    isDone: () => boolean;
};

export function createSseJsonParser(): SseJsonParser {
    let carry = "";
    let done = false;

    const isTerminalPayload = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false;
        const payload = value as Record<string, unknown>;
        if (payload.type === "message_stop") return true;
        const choices = Array.isArray(payload.choices) ? payload.choices : [];
        if (choices.some((choice) => {
            if (!choice || typeof choice !== "object") return false;
            return Boolean((choice as Record<string, unknown>).finish_reason);
        })) return true;
        const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
        return candidates.some((candidate) => {
            if (!candidate || typeof candidate !== "object") return false;
            return Boolean((candidate as Record<string, unknown>).finishReason);
        });
    };

    const emitParsed = (value: unknown, out: unknown[]): void => {
        out.push(value);
        if (isTerminalPayload(value)) done = true;
    };

    const tryParse = (text: string): { ok: true; value: unknown } | { ok: false } => {
        try {
            return { ok: true, value: JSON.parse(text) as unknown };
        } catch {
            return { ok: false };
        }
    };

    const consumeRecord = (record: string, out: unknown[]): void => {
        if (!record || record === "[DONE]") {
            if (record === "[DONE]") {
                carry = "";
                done = true;
            }
            return;
        }
        if (carry) {
            const joined = tryParse(carry + record);
            if (joined.ok) {
                carry = "";
                emitParsed(joined.value, out);
                return;
            }
            const alone = tryParse(record);
            if (alone.ok) {
                // 新片段自身完整：旧暂存是拼不回去的垃圾，丢弃止损
                carry = "";
                emitParsed(alone.value, out);
                return;
            }
            carry = carry.length + record.length > MAX_CARRY_CHARS ? "" : carry + record;
            return;
        }
        const alone = tryParse(record);
        if (alone.ok) {
            emitParsed(alone.value, out);
            return;
        }
        carry = record.length > MAX_CARRY_CHARS ? "" : record;
    };

    return {
        pushEvent(eventText: string): unknown[] {
            const out: unknown[] = [];
            if (eventText.split(/\\r?\\n/).some((line) => /^event:\\s*message_stop\\s*$/i.test(line))) done = true;
            const records: string[] = [];
            for (const line of eventText.split("\n")) {
                if (line.startsWith("data:")) {
                    // SSE 规范：冒号后至多一个空格是分隔符；不能用 trim，
                    // 否则会破坏被切开的 JSON 字符串里的边界空格
                    records.push(line.slice(5).replace(/^ /, ""));
                } else if (/^(event:|id:|retry:|:)/.test(line)) {
                    continue; // SSE 字段/注释行（keepalive）
                } else if (line) {
                    // 无 data: 前缀的裸行：中转把长行切开产生的延续片段
                    if (records.length > 0) records[records.length - 1] += line;
                    else records.push(line);
                }
            }
            for (const record of records) consumeRecord(record, out);
            return out;
        },
        flush(): unknown[] {
            if (!carry) return [];
            const last = tryParse(carry);
            carry = "";
            if (!last.ok) return [];
            const out: unknown[] = [];
            emitParsed(last.value, out);
            return out;
        },
        isDone: () => done,
    };
}
