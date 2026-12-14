/**
 * SullyOS AMSG2-style fire pack for Float.
 *
 * The pack stores the latest structured prompt template, not a frozen model request.
 * Dynamic clock / elapsed-time / task-instruction values are rendered by the cloud
 * runner immediately before generation. Keep this module runtime-neutral so the
 * browser and Supabase Edge Function can share the same slot contract.
 */

export const AMSG2_FIRE_SLOTS = {
    currentTime: "{{AMSG2_CURRENT_TIME}}",
    elapsedSinceUser: "{{AMSG2_ELAPSED_SINCE_USER}}",
    taskInstruction: "{{AMSG2_TASK_INSTRUCTION}}",
} as const;

export type Amsg2PromptMessage = {
    role: string;
    content: string;
    name?: string;
};

export type Amsg2FirePack = {
    version: 1;
    sessionId: string;
    characterId: string;
    characterName: string;
    userName: string;
    timeZone: string;
    builtAt: number;
    lastUserMessageAt: number | null;
    messages: Amsg2PromptMessage[];
};

export type Amsg2FireRenderOptions = {
    now: number;
    taskInstruction: string;
    lastUserMessageAt?: number | null;
    selfLog?: Amsg2SelfLogEntry[];
};

const formatDateTime = (timestamp: number, timeZone: string): string => {
    try {
        return new Intl.DateTimeFormat("zh-CN", {
            timeZone,
            year: "numeric",
            month: "long",
            day: "numeric",
            weekday: "long",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        }).format(new Date(timestamp));
    } catch {
        return new Intl.DateTimeFormat("zh-CN", {
            year: "numeric",
            month: "long",
            day: "numeric",
            weekday: "long",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        }).format(new Date(timestamp));
    }
};

const formatElapsed = (now: number, lastUserMessageAt: number | null): string => {
    if (lastUserMessageAt == null || !Number.isFinite(lastUserMessageAt)) {
        return "目前没有可用的最近发言时间记录";
    }
    const minutes = Math.max(0, Math.floor((now - lastUserMessageAt) / 60_000));
    if (minutes < 1) return "不到一分钟";
    if (minutes < 60) return `${minutes} 分钟`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours < 24) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
    const days = Math.floor(hours / 24);
    const remainHours = hours % 24;
    return remainHours ? `${days} 天 ${remainHours} 小时` : `${days} 天`;
};

const fill = (value: string, slot: string, replacement: string): string =>
    value.split(slot).join(replacement);

/**
 * Create a fresh pack from the prompt messages produced by Float's normal prompt
 * builder. The caller must only invoke this after a successful normal chat turn,
 * and must upload the returned pack before allowing AMSG2 scheduling.
 *
 * The normal prompt builder supplies character definition, preset, worldbooks,
 * memory, regex transformations and recent history. This helper deliberately
 * does not reconstruct those systems independently.
 */
export const buildAmsg2FirePack = (input: {
    sessionId: string;
    characterId: string;
    characterName: string;
    userName: string;
    timeZone: string;
    messages: Amsg2PromptMessage[];
    lastUserMessageAt: number | null;
    builtAt?: number;
}): Amsg2FirePack => {
    const messages = input.messages.map(message => ({ ...message }));
    messages.push({
        role: "system",
        content: [
            "【新版主动联系任务】",
            "你现在不是在回复用户刚刚发来的消息，而是由角色主动发起一条新的私聊。",
            "只输出最终要发送的消息正文，不要输出分析、任务说明、时间戳或系统提示。若本次没有自然、具体且合适的联系理由，必须只输出 [[AMSG2_SKIP]]，不要硬找话题。",
            "请结合上方角色设定和最近对话，自然地决定这次想对用户说什么；不要编造用户没有分享过的事实。",
            `当前时刻：${AMSG2_FIRE_SLOTS.currentTime}`,
            `距离用户上次发言：${AMSG2_FIRE_SLOTS.elapsedSinceUser}`,
            `本次联系目的：${AMSG2_FIRE_SLOTS.taskInstruction}`,
        ].join("\n"),
    });
    return {
        version: 1,
        sessionId: input.sessionId,
        characterId: input.characterId,
        characterName: input.characterName,
        userName: input.userName,
        timeZone: input.timeZone,
        builtAt: input.builtAt ?? Date.now(),
        lastUserMessageAt: input.lastUserMessageAt,
        messages,
    };
};

export type Amsg2SelfLogEntry = {
    text: string;
    createdAt: number;
};

const MAX_SELF_LOG_ENTRIES = 6;
const MAX_SELF_LOG_TEXT_LENGTH = 2_000;

/** Insert successfully delivered AMSG2 messages before the current task directive. */
export const appendAmsg2SelfLog = (
    messages: Amsg2PromptMessage[],
    entries: Amsg2SelfLogEntry[] = [],
): Amsg2PromptMessage[] => {
    const valid = entries
        .filter(entry => typeof entry.text === "string" && entry.text.trim())
        .slice(-MAX_SELF_LOG_ENTRIES)
        .map(entry => ({
            role: "assistant",
            content: entry.text.trim().slice(0, MAX_SELF_LOG_TEXT_LENGTH),
        }));
    if (!valid.length) return messages.map(message => ({ ...message }));

    const instructionIndex = messages.findIndex(message =>
        message.role === "system" && message.content.startsWith("【新版主动联系任务】"),
    );
    const insertAt = instructionIndex >= 0 ? instructionIndex : messages.length;
    return [
        ...messages.slice(0, insertAt).map(message => ({ ...message })),
        {
            role: "system",
            content: "【角色离线期间自己发出的消息】以下内容已经实际发送给用户，请视为最近对话的一部分，避免重复表达或假装尚未联系过：",
        },
        ...valid,
        ...messages.slice(insertAt).map(message => ({ ...message })),
    ];
};

/** Render dynamic slots at fire time; the stored pack itself remains unchanged. */
export const renderAmsg2FirePack = (
    pack: Amsg2FirePack,
    options: Amsg2FireRenderOptions,
): Amsg2PromptMessage[] => {
    const lastUserMessageAt = options.lastUserMessageAt === undefined
        ? pack.lastUserMessageAt
        : options.lastUserMessageAt;
    return appendAmsg2SelfLog(pack.messages, options.selfLog).map(message => ({
        ...message,
        content: fill(
            fill(
                fill(message.content, AMSG2_FIRE_SLOTS.currentTime, formatDateTime(options.now, pack.timeZone)),
                AMSG2_FIRE_SLOTS.elapsedSinceUser,
                formatElapsed(options.now, lastUserMessageAt),
            ),
            AMSG2_FIRE_SLOTS.taskInstruction,
            options.taskInstruction.trim(),
        ),
    }));
};
