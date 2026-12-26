// lib/stream-preview.ts
// 流式生成预览的文本净化：AI 回复里混着富媒体指令（[状态栏]/[内心]/[照片]）、
// 工具标签（[执行动作]/[获取指令]）等不直接给用户看的协议内容。流式增量是碎片，
// 标签可能未闭合，所以这里做的是「幂等净化」——对完整累积文本反复应用也安全：
// 已经剥掉的不会再剥，未闭合的标签残留会在下一批增量到来时随全文重算被清掉。

import { stripTextToolDirectives } from "./text-tool-protocol";
import { stripHallucinatedTimestamps } from "./api-helpers";

const TOOL_DIRECTIVE_START_RE = /\[[^\]\r\n]*?(?:执行动作|获取指令|获取工具|工具调用)\s*[:：]/;
const MEDIA_DIRECTIVE_RE = /\[(?:代付请求|音乐分享|语音条|表情包|照片|红包|转账|位置|名片|音乐|礼物)\s*[:：][^\]\r\n]*\]/g;
const INCOMPLETE_MEDIA_DIRECTIVE_RE = /\[(?:代付请求|音乐分享|语音条|表情包|照片|红包|转账|位置|名片|音乐|礼物)\s*[:：][^\]\r\n]*$/g;

/** 按标签名剥掉 <tag>…</tag> 整块（含未闭合的 <tag>…直到结尾），供思维链/摘要类
 *  配置型标签在预览阶段隐藏。幂等：已剥净的文本重复调用无变化。 */
export function stripXmlTagBlocks(text: string, tags: readonly string[]): string {
    let result = text;
    for (const tag of tags) {
        const trimmed = tag.trim();
        if (!trimmed) continue;
        const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        result = result.replace(new RegExp(`<${escaped}>[\\s\\S]*?</${escaped}>`, "gi"), "");
        // 流式碎片阶段标签未闭合：从开标签起全部隐藏，等闭合后随全文重算恢复正文
        result = result.replace(new RegExp(`<${escaped}>[\\s\\S]*$`, "gi"), "");
    }
    return result;
}

// 与糯米机预览规则对齐：特殊协议块只在最终解析阶段处理，不提前显示原始标签。
const STREAM_PREVIEW_BLOCK_TAGS = [
    { open: /\[\[ACTION:CONTRACT\b/i, close: /\]\]/i },
    { open: /\[\[(?:FS_)?DIARY_START\b/i, close: /\[\[(?:FS_)?DIARY_END\]\]/i },
    { open: /\[html\]/i, close: /\[\/html\]/i },
    { open: /^\s*\x60\x60\x60html\b/i, close: /^\s*\x60\x60\x60\s*$/i },
    { open: /<[语語]音[^>]*>/i, close: /<\/\s*[语語]音\s*>/i },
    { open: /<字幕>/i, close: /<\/字幕>/i },
    { open: /<翻译>/i, close: /<\/翻译>/i },
    { open: /<原文>/i, close: /<\/原文>/i },
    { open: /<译文>/i, close: /<\/译文>/i },
];

function stripUnsafeStreamPreviewLines(input: string): string {
    // 内嵌思考块不进入可见预览；未闭合时从开标签起隐藏到当前流尾。
    let text = input.replace(/<(?:think|thinking|thought)\b[^>]*>[\s\S]*?(?:<\/\s*(?:think|thinking|thought)\s*>|$)/gi, "");
    const kept: string[] = [];
    let blockedBy: RegExp | null = null;
    for (const line of text.split(/\r?\n/)) {
        if (blockedBy) {
            if (blockedBy.test(line)) blockedBy = null;
            continue;
        }
        let blocked = false;
        for (const block of STREAM_PREVIEW_BLOCK_TAGS) {
            const open = block.open.exec(line);
            if (!open) continue;
            const close = block.close.exec(line);
            if (!close || close.index <= open.index) blockedBy = block.close;
            blocked = true;
            break;
        }
        if (blocked) continue;
        // 与糯米机一致：控制指令、定时消息和双语标记所在行不作为普通文字预览。
        if (line.includes("[[") || /^\s*\[schedule_message\s*\|/i.test(line)
            || /%%BILINGUAL%%|%%TRANS%%/i.test(line)) continue;
        if (/<\/?(?:[语語]音|字幕|翻译|原文|译文|think|thinking|thought)\b/i.test(line)) continue;
        kept.push(line);
    }
    return kept.join("\n");
}

/** 按字面量删除文本片段（预设 strip_texts）。与引擎 stripPresetTexts 同语义：
 *  纯 split/join，不走正则。预览侧供「先清洗原文再解析」使用，保证与最终清洗顺序一致。 */
export function stripLiteralTexts(text: string, literals: readonly string[]): string {
    let result = text;
    for (const literal of literals) {
        if (literal) result = result.split(literal).join("");
    }
    return result;
}

/** 将完整行作为独立预览气泡；普通空格不切分。
 * 语音及其字幕是原子块，先用占位符保护，切行后再还原，避免流式预览拆坏语音协议。
 * 这是预览层规则；最终富媒体解析仍由 rich-message-parser 负责。 */
export function splitStreamPreviewSegments(text: string): string[] {
    const atom = String.fromCharCode(2);
    const voiceBlocks: string[] = [];
    const guarded = text.replace(
        /(?:<字幕>[\s\S]*?<\/字幕>\s*)?<[语語]音[^>]*>[\s\S]*?<\/\s*[语語]音\s*>(?:\s*<字幕>[\s\S]*?<\/字幕>)?/g,
        match => {
            const index = voiceBlocks.push(match) - 1;
            return `\n${atom}${index}${atom}\n`;
        },
    );
    const atomPattern = new RegExp(`${atom}(\\d+)${atom}`, "g");
    return guarded
        .split(/(?:\r\n|\r|\n|\u2028|\u2029)+/)
        .map(segment => segment.trim())
        .filter(Boolean)
        .map(segment => segment.replace(atomPattern, (_match, index: string) => voiceBlocks[Number(index)] ?? ""))
        .filter(Boolean);
}

const STREAM_BLOCK_RULES: Array<{ open: RegExp; close: RegExp }> = [
    { open: /\[\[ACTION:CONTRACT\b/i, close: /\]\]/ },
    { open: /\[\[(?:FS_)?DIARY_START/i, close: /\[\[(?:FS_)?DIARY_END\]\]/i },
    { open: /\[html\]/i, close: /\[\/html\]/i },
    { open: /<[语語]音[^>]*>/, close: /<\/\s*[语語]音\s*>/ },
    { open: /<字幕>/, close: /<\/字幕>/ },
    { open: /<翻译>/, close: /<\/翻译>/ },
];

function isStreamPreviewLineSafe(line: string): boolean {
    if (!line) return false;
    if (line.includes("[[")) return false;
    if (/^\[schedule_message\s*\|/i.test(line)) return false;
    if (/%%BILINGUAL%%|%%TRANS%%/i.test(line)) return false;
    if (/<\/?(?:[语語]音|字幕|翻译|原文|译文|think|thinking|thought)\b/i.test(line)) return false;
    return true;
}

/** 预览气泡：文字、语音条占位或拍一拍灰条。三者共用同一个 1.4s 放出队列，
 *  保证预览顺序、位置与正式落库消息一致，交接时不会突然在中间插进一条语音或灰条。 */
export type StreamPreviewSegment =
    | { kind: "text"; text: string }
    | { kind: "audio"; label: string; duration: number }
    | { kind: "poke"; sender: string; target: string };

const AUDIO_DIRECTIVE_RE = /\[语音条\s*[：:]\s*([^\]\r\n]+)\]/g;
const AUDIO_TOKEN_RE = /\x02AUDIO(\d+)\x02/g;
const POKE_DIRECTIVE_RE = /\[([^\]\r\n]{1,20})拍了拍([^\]\r\n]{1,80})\]/g;
const POKE_TOKEN_RE = /\x02POKE(\d+)\x02/g;
// 与 rich-message-parser.parseAIResponse 完全同款：角色偶尔把拍一拍和对白写进同一个
// 方括号，预览侧必须先拆成「灰条 + 对白」，否则预览是一条巨型灰条、落库变两条气泡，
// 交接时会突然从中间跳出一条消息。
const POKE_WITH_DIALOGUE_RE = /\[([^\]\n]{1,20})拍了拍([^\]\n]{1,80})\]/g;
function splitPokeDialogue(text: string): string {
    return text.replace(POKE_WITH_DIALOGUE_RE, (match, sender: string, rest: string) => {
        const withDialogue = rest.match(/^(.+?)\s*说\s*[：:]?\s*(.+)$/)
            || rest.match(/^(\S+)\s+(.+)$/);
        if (!withDialogue) return match;
        return `[${sender.trim()}拍了拍${withDialogue[1].trim()}]\n${withDialogue[2].trim()}`;
    });
}

/** 把净化后的单行展开为一条或多条预览气泡，保留语音条与拍一拍在原行中的位置。 */
function expandPreviewSegments(
    line: string,
    audioDirectives: readonly string[],
    pokeDirectives: readonly { sender: string; target: string }[],
): StreamPreviewSegment[] {
    const out: StreamPreviewSegment[] = [];
    const tokens: Array<{ index: number; length: number; segment: StreamPreviewSegment }> = [];
    for (const match of line.matchAll(AUDIO_TOKEN_RE)) {
        const label = audioDirectives[Number(match[1])];
        if (!label) continue;
        // 与最终 VoiceMessageBubble 的时长估算对齐（双语时只按原文计）
        const speechText = label.includes("|") ? label.split("|")[0].trim() : label;
        tokens.push({
            index: match.index ?? 0,
            length: match[0].length,
            segment: { kind: "audio", label, duration: Math.max(2, Math.ceil(speechText.length / 4)) },
        });
    }
    for (const match of line.matchAll(POKE_TOKEN_RE)) {
        const poke = pokeDirectives[Number(match[1])];
        if (!poke) continue;
        tokens.push({
            index: match.index ?? 0,
            length: match[0].length,
            segment: { kind: "poke", sender: poke.sender, target: poke.target },
        });
    }
    tokens.sort((a, b) => a.index - b.index);
    let last = 0;
    for (const token of tokens) {
        const before = line.slice(last, token.index).trim();
        if (before) out.push({ kind: "text", text: before });
        out.push(token.segment);
        last = token.index + token.length;
    }
    const after = line.slice(last).trim();
    if (after) out.push({ kind: "text", text: after });
    return out;
}

/** 以累计全文计算安全的临时气泡。完整行可定型；控制块一律等最终解析。
 *  includeTrailing=false 时只返回已收到换行、内容已定型的完整行，未写完的尾行不提前露出，
 *  避免「先弹一个气泡、再往里一个个填字」；SSE 结束后再把它作为最后一段补进队列。
 *  完成的 [语音条:...] 与 [A拍了拍B] 以占位气泡参与同一节奏，未闭合的仍静默隐藏。 */
export function computeStreamPreviewSegments(
    raw: string,
    options?: { stripXmlTags?: readonly string[]; stripLiterals?: readonly string[]; includeTrailing?: boolean },
): StreamPreviewSegment[] {
    if (!raw) return [];
    // 先保护完整语音条与拍一拍指令：cleanStreamText 会隐藏媒体标签，这里换成占位符，
    // 让它们作为独立气泡按原顺序进入预览队列；不完整的协议仍由 cleanStreamText 隐去。
    const audioDirectives: string[] = [];
    const pokeDirectives: Array<{ sender: string; target: string }> = [];
    const guardedRaw = splitPokeDialogue(raw)
        .replace(AUDIO_DIRECTIVE_RE, (_match, label: string) => {
            const index = audioDirectives.push(label.trim()) - 1;
            return `\x02AUDIO${index}\x02`;
        })
        .replace(POKE_DIRECTIVE_RE, (_match, sender: string, target: string) => {
            const index = pokeDirectives.push({ sender: sender.trim(), target: target.trim() }) - 1;
            return `\x02POKE${index}\x02`;
        });
    // cleanStreamText 末尾会 trim 掉换行，先记住原文是否已以换行收尾，
    // 这样收到换行符的那一帧就能把整段定型为独立气泡，不必等下一行首字。
    const rawEndsWithNewline = /[\r\n]$/.test(guardedRaw);
    let fullText = cleanStreamText(guardedRaw, options);
    fullText = fullText.replace(/<(?:think|thinking|thought)(?=\s|>)[^>]*$/i, "");
    const lastNewline = fullText.lastIndexOf("\n");
    const completed = rawEndsWithNewline ? fullText : (lastNewline < 0 ? "" : fullText.slice(0, lastNewline));
    const trailing = rawEndsWithNewline ? "" : (lastNewline < 0 ? fullText : fullText.slice(lastNewline + 1));
    const visible: StreamPreviewSegment[] = [];
    let suppressUntil: RegExp | null = null;

    for (const rawLine of completed.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (suppressUntil) {
            if (suppressUntil.test(line)) suppressUntil = null;
            continue;
        }
        const opened = STREAM_BLOCK_RULES.find(rule => rule.open.test(line));
        if (opened) {
            const openAt = line.search(opened.open);
            const closeAt = line.search(opened.close);
            if (closeAt < 0 || closeAt <= openAt) suppressUntil = opened.close;
            continue;
        }
        if (isStreamPreviewLineSafe(line)) visible.push(...expandPreviewSegments(line, audioDirectives, pokeDirectives));
    }

    if (!suppressUntil && options?.includeTrailing !== false && trailing.trim()) {
        const markerIndexes = [trailing.indexOf("["), trailing.indexOf("<"), trailing.indexOf("%%")]
            .filter(index => index >= 0);
        const safeEnd = markerIndexes.length ? Math.min(...markerIndexes) : trailing.length;
        const safeTail = trailing.slice(0, safeEnd).trim();
        if (safeTail && isStreamPreviewLineSafe(safeTail)) visible.push(...expandPreviewSegments(safeTail, audioDirectives, pokeDirectives));
    }
    return visible;
}

/** 剥掉不在气泡正文里展示的协议标签，保留对话正文（含群聊 [角色名]: 前缀）。
 *  stripXmlTags：额外剥掉的配置型 XML 标签块（如预设的线上思维链标签）；
 *  stripLiterals：按字面量直接删除的文本片段（预设 strip_texts，与引擎最终清洗对齐）。
 *  两者都由调用方按当前会话生效的预设传入——净化器本身不猜协议标签名。 */
export function cleanStreamText(raw: string, options?: { stripXmlTags?: readonly string[]; stripLiterals?: readonly string[] }): string {
    if (!raw) return "";
    // 与最终落库使用同一套时间戳清理，避免内部时间戳在流式气泡里闪现。
    let text = stripHallucinatedTimestamps(raw);
    if (options?.stripXmlTags?.length) text = stripXmlTagBlocks(text, options.stripXmlTags);
    if (options?.stripLiterals?.length) text = stripLiteralTexts(text, options.stripLiterals);
    // 成对富媒体块整块剥掉
    text = text.replace(/\[状态栏\][\s\S]*?\[\/状态栏\]/gi, "");
    text = text.replace(/\[内心\][\s\S]*?\[\/内心\]/gi, "");
    // 单边开标签（还没闭合）也剥掉，避免预览里露出协议残片
    text = text.replace(/\[状态栏\][\s\S]*?$/gi, "");
    text = text.replace(/\[内心\][\s\S]*?$/gi, "");
    // 工具指令参数允许嵌套数组、括号及字符串里的 ]，复用项目统一解析器，不能用 [^]] 截断。
    text = stripTextToolDirectives(text);
    const incompleteTool = text.match(TOOL_DIRECTIVE_START_RE);
    if (incompleteTool?.index !== undefined) text = text.slice(0, incompleteTool.index);
    // 流式预览不提前创建附件占位：完整或未闭合的媒体协议都先隐藏，
    // 避免模型刚输出 [照片: / [语音条: 时先出现只有回形针图标的空气泡。
    // 正式附件由最终消息解析器在整条回复完成后创建。
    text = text.replace(MEDIA_DIRECTIVE_RE, "");
    text = text.replace(INCOMPLETE_MEDIA_DIRECTIVE_RE, "");
    // 引用壳只隐藏标签，保留后面的实际回复。
    text = text.replace(/\[引用\s*[:：][^\]\r\n]*\]/g, "");
    text = text.replace(/\[引用\s*[:：][^\]\r\n]*$/g, "");
    // 动作标签（朋友圈/发帖/静默等）与拍一拍通知不进入正文预览。
    text = text.replace(/\[(?:发朋友圈|发微博|发帖|静默|骰子|领取红包|拒收红包|接受转账|领取转账|拒收转账|接受代付|拒绝代付)[^\]\r\n]*\]/g, "");
    text = text.replace(/\[[^\]\r\n]{0,32}拍了拍[^\]\r\n]*\]/g, "");
    // 行内状态值支持中文字段名，同时保留群聊的 [角色名]: 前缀。
    text = text.replace(/\[[^\]\r\n：:]{1,24}\s*[:：]\s*-?\d+(?:\.\d+)?\s*\]/g, "");
    // 控制协议行、双语/语音/字幕块不提前作为普通聊天文字展示。
    text = stripUnsafeStreamPreviewLines(text);
    // 未完成尾句遇到潜在 XML 或双中括号协议起始符时，先截断危险尾部。
    const lastLineBreak = text.lastIndexOf("\n");
    const trailing = lastLineBreak >= 0 ? text.slice(lastLineBreak + 1) : text;
    const markerIndexes = [trailing.indexOf("[["), trailing.indexOf("<"), trailing.indexOf("%%")].filter(index => index >= 0);
    if (markerIndexes.length) {
        const safeEnd = Math.min(...markerIndexes);
        text = lastLineBreak >= 0
            ? text.slice(0, lastLineBreak + 1) + trailing.slice(0, safeEnd)
            : trailing.slice(0, safeEnd);
    }
    // 压缩多余空行
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    return text;
}
