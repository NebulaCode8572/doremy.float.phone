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
    /** 上游已发送终止标记（[DONE] / finish_reason / message_stop / error）。 */
    isDone: () => boolean;
    /** 上游在 HTTP 200 SSE 流内发送的明确错误帧。 */
    getError: () => { message: string; status?: number } | null;
    /** Provider 的结束原因（例如 stop / length / max_tokens / MAX_TOKENS）。 */
    getFinishReason: () => string | null;
};

export function createSseJsonParser(): SseJsonParser {
    let carry = "";
    let done = false;
    let streamError: { message: string; status?: number } | null = null;
    let finishReason: string | null = null;

    const hasMeaningfulError = (value: unknown, depth = 0): boolean => {
        if (value == null || value === false || value === "" || value === 0) return false;
        if (typeof value === "string") return value.trim().length > 0;
        if (typeof value !== "object" || depth > 3) return false;
        if (Array.isArray(value)) return value.some((item) => hasMeaningfulError(item, depth + 1));
        const record = value as Record<string, unknown>;
        const entries = Object.entries(record);
        if (entries.length === 0) return false;
        if ((record.code === 0 || record.code === "0")
            && !hasMeaningfulError(record.message, depth + 1)
            && !hasMeaningfulError(record.msg, depth + 1)
            && !hasMeaningfulError(record.detail, depth + 1)
            && !hasMeaningfulError(record.error, depth + 1)) return false;
        return entries.some(([key, item]) => {
            if ((key === "code" || key === "status") && (item === 0 || item === "0" || item === 200 || item === "200")) return false;
            return hasMeaningfulError(item, depth + 1);
        });
    };

    const errorMessage = (value: unknown): string => {
        if (typeof value === "string") return value.trim().slice(0, 320);
        if (value && typeof value === "object") {
            const record = value as Record<string, unknown>;
            for (const key of ["message", "msg", "detail", "error"]) {
                if (hasMeaningfulError(record[key])) {
                    const nested = errorMessage(record[key]);
                    if (nested) return nested;
                }
            }
            try { return JSON.stringify(value).slice(0, 320); } catch { /* fall through */ }
        }
        return String(value ?? "上游返回了未说明原因的流式错误").slice(0, 320);
    };

    const setStreamError = (value: unknown): void => {
        const record = value && typeof value === "object" && !Array.isArray(value)
            ? value as Record<string, unknown>
            : {};
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const firstChoice = choices[0] && typeof choices[0] === "object"
            ? choices[0] as Record<string, unknown>
            : {};
        const rawError = hasMeaningfulError(record.error)
            ? record.error
            : hasMeaningfulError(firstChoice.error) ? firstChoice.error : value;
        const statusCandidate = (rawError && typeof rawError === "object"
            ? (rawError as Record<string, unknown>).status
                ?? (rawError as Record<string, unknown>).http_status
                ?? (rawError as Record<string, unknown>).code
            : undefined) ?? record.status;
        const numericStatus = Number(statusCandidate);
        const status = Number.isInteger(numericStatus) && numericStatus >= 400 && numericStatus <= 599
            ? numericStatus
            : undefined;
        streamError = {
            message: errorMessage(rawError),
            ...(status ? { status } : {}),
        };
        done = true;
        carry = "";
    };

    const isTerminalPayload = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false;
        const payload = value as Record<string, unknown>;
        if (payload.type === "message_stop") return true;
        // Anthropic 在 message_delta.delta.stop_reason 中给出 max_tokens / end_turn 等原因。
        if (payload.type === "message_delta" && payload.delta && typeof payload.delta === "object") {
            const stopReason = (payload.delta as Record<string, unknown>).stop_reason;
            if (typeof stopReason === "string" && stopReason) return true;
        }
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

    const payloadFinishReason = (value: unknown): string | null => {
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        const record = value as Record<string, unknown>;
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const choice = choices[0] && typeof choices[0] === "object" ? choices[0] as Record<string, unknown> : {};
        if (typeof choice.finish_reason === "string" && choice.finish_reason) return choice.finish_reason;
        const candidates = Array.isArray(record.candidates) ? record.candidates : [];
        const candidate = candidates[0] && typeof candidates[0] === "object" ? candidates[0] as Record<string, unknown> : {};
        if (typeof candidate.finishReason === "string" && candidate.finishReason) return candidate.finishReason;
        const delta = record.delta && typeof record.delta === "object" ? record.delta as Record<string, unknown> : {};
        if (typeof delta.stop_reason === "string" && delta.stop_reason) return delta.stop_reason;
        if (typeof record.stop_reason === "string" && record.stop_reason) return record.stop_reason;
        return null;
    };

    const emitParsed = (value: unknown, out: unknown[], eventIsError = false): void => {
        const record = value && typeof value === "object" && !Array.isArray(value)
            ? value as Record<string, unknown>
            : {};
        const choices = Array.isArray(record.choices) ? record.choices : [];
        const firstChoice = choices[0] && typeof choices[0] === "object"
            ? choices[0] as Record<string, unknown>
            : {};
        if (eventIsError || record.type === "error"
            || hasMeaningfulError(record.error) || hasMeaningfulError(firstChoice.error)) {
            setStreamError(value);
            return;
        }
        out.push(value);
        if (payloadFinishReason(value)) finishReason = payloadFinishReason(value);
        if (isTerminalPayload(value)) done = true;
    };

    const tryParse = (text: string): { ok: true; value: unknown } | { ok: false } => {
        try {
            return { ok: true, value: JSON.parse(text) as unknown };
        } catch {
            return { ok: false };
        }
    };

    const consumeRecord = (record: string, out: unknown[], eventIsError = false): void => {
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
                emitParsed(joined.value, out, eventIsError);
                return;
            }
            const alone = tryParse(record);
            if (alone.ok) {
                // 新片段自身完整：旧暂存是拼不回去的垃圾，丢弃止损
                carry = "";
                emitParsed(alone.value, out, eventIsError);
                return;
            }
            carry = carry.length + record.length > MAX_CARRY_CHARS ? "" : carry + record;
            return;
        }
        const alone = tryParse(record);
        if (alone.ok) {
            emitParsed(alone.value, out, eventIsError);
            return;
        }
        carry = record.length > MAX_CARRY_CHARS ? "" : record;
    };

    return {
        pushEvent(eventText: string): unknown[] {
            const out: unknown[] = [];
            let eventIsError = false;
            if (eventText.split(/\r?\n/).some((line) => /^event:\s*message_stop\s*$/i.test(line))) done = true;
            if (eventText.split(/\r?\n/).some((line) => /^event:\s*error\s*$/i.test(line))) eventIsError = true;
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
            for (const record of records) {
                if (eventIsError && !record) continue;
                if (eventIsError && !tryParse(record).ok) {
                    setStreamError(record);
                    break;
                }
                consumeRecord(record, out, eventIsError);
                if (done) break;
            }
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
        getError: () => streamError,
        getFinishReason: () => finishReason,
    };
}
