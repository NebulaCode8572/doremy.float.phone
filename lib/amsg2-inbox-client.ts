import { parseAndSaveResponse } from "@/lib/follow-up-service";
import { loadChatMessagesAsync, loadChatSessions } from "@/lib/chat-storage";

type Amsg2InboxEntry = {
  id: string;
  session_id: string;
  task_id: string;
  raw_text: string;
  meta?: Record<string, unknown> | null;
  created_at: string;
};

let consuming = false;
let lastConsumeAt = 0;
const CHECK_INTERVAL_MS = 60_000;

export async function consumeAmsg2Inbox(options?: { force?: boolean }): Promise<void> {
  if (typeof window === "undefined" || consuming) return;
  if (options?.force !== true && Date.now() - lastConsumeAt < CHECK_INTERVAL_MS) return;
  consuming = true;
  lastConsumeAt = Date.now();
  try {
    const localSessions = loadChatSessions();
    const sessionIds = localSessions.map(session => session.id).filter(Boolean);
    if (sessionIds.length === 0) return;
    const query = new URLSearchParams({ sessions: sessionIds.join(",") });
    const response = await fetch(`/api/amsg2/inbox?${query.toString()}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    }).catch(() => null);
    if (!response?.ok) return;
    const payload = await response.json().catch(() => ({})) as { ok?: boolean; entries?: Amsg2InboxEntry[] };
    if (!payload.ok || !Array.isArray(payload.entries)) return;

    const acknowledged: string[] = [];
    for (const entry of payload.entries) {
      try {
        const sessionId = typeof entry.session_id === "string" ? entry.session_id : "";
        if (!sessionId || !loadChatSessions().some(session => session.id === sessionId)) continue;
        const existing = await loadChatMessagesAsync(sessionId);
        const responseBatchId = `amsg2_${entry.id}`;
        if (!existing.some(message => message.responseBatchId === responseBatchId)) {
          const rawText = typeof entry.raw_text === "string" ? entry.raw_text.trim() : "";
          if (!rawText) {
            acknowledged.push(entry.id);
            continue;
          }
          const result = await parseAndSaveResponse(
            rawText,
            sessionId,
            0,
            undefined,
            existing,
            {
              silent: true,
              responseBatchId,
              createdAt: entry.created_at,
              awaitPersistence: true,
            },
          );
          if (result.hasVisible) {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
          }
        }
        acknowledged.push(entry.id);
      } catch (error) {
        console.warn("[AMSG2] Inbox merge failed; leaving item unacknowledged for retry.", entry.id, error);
      }
    }

    if (acknowledged.length > 0) {
      await fetch("/api/amsg2/inbox", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: acknowledged }),
        cache: "no-store",
      }).catch(() => null);
    }
  } finally {
    consuming = false;
  }
}
