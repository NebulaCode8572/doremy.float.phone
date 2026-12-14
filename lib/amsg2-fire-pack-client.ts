import { buildAmsg2FirePack, type Amsg2PromptMessage } from "@/lib/amsg2-fire-pack";
import type { LLMMessage } from "@/lib/llm-prompt-assembler";

// A single browser context can finish multiple prompt builds in the same millisecond.
// Keep the per-session timestamp strictly increasing so the database can reject stale
// concurrent writes with a strict comparison.
const lastBuildAtBySession = new Map<string, number>();

function nextBuildTimestamp(sessionId: string): number {
  const next = Math.max(Date.now(), (lastBuildAtBySession.get(sessionId) ?? 0) + 1);
  lastBuildAtBySession.set(sessionId, next);
  return next;
}

function promptContent(content: LLMMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.map(part => part.type === "text" ? part.text : "[图片]").filter(Boolean).join("\n");
}

/** Upload the latest normal-chat context; the server encrypts it before storage. */
export async function syncAmsg2FirePack(input: {
  sessionId: string;
  characterId: string;
  characterName: string;
  userName: string;
  timeZone: string;
  messages: LLMMessage[];
  lastUserMessageAt: number | null;
}): Promise<void> {
  const messages: Amsg2PromptMessage[] = input.messages.flatMap(message => {
    const content = promptContent(message.content).trim();
    if (!content) return [];
    if (message.role === "tool") {
      return [{ role: "user", content: `【工具结果：${message.name || "tool"}】\n${content}` }];
    }
    if (message.role !== "system" && message.role !== "user" && message.role !== "assistant") return [];
    return [{ role: message.role, content }];
  });
  const pack = buildAmsg2FirePack({
    sessionId: input.sessionId,
    characterId: input.characterId,
    characterName: input.characterName,
    userName: input.userName,
    timeZone: input.timeZone,
    messages,
    lastUserMessageAt: input.lastUserMessageAt,
    builtAt: nextBuildTimestamp(input.sessionId),
  });
  const response = await fetch("/api/amsg2/fire-pack", {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: input.sessionId, characterId: input.characterId, pack }),
    cache: "no-store",
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(result.error || `AMSG2 Fire Pack sync failed (${response.status})`);
  }
}
