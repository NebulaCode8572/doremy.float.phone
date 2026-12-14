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
    const sessionIds = [...new Set(loadChatSessions().map(session => session.id).filter(Boolean))];
    if (sessionIds.length === 0) return;
    // Query bounded session batches so accounts with more than 100 local chats
    // cannot permanently starve sessions that sort after the old hard cap.
    const entries: Amsg2InboxEntry[] = [];
    for (let offset = 0; offset < sessionIds.length; offset += 50) {
      const query = new URLSearchParams({ sessions: sessionIds.slice(offset, offset + 50).join(",") });
      const response = await fetch(`/api/amsg2/inbox?${query.toString()}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => null);
      if (!response?.ok) break;
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; entries?: Amsg2InboxEntry[] };
      if (!payload.ok || !Array.isArray(payload.entries)) break;
      entries.push(...payload.entries);
    }
    entries.sort((a, b) => a.created_at.localeCompare(b.created_at));

    const acknowledged: string[] = [];
    for (const entry of entries) {
      try {
        const sessionId = typeof entry.session_id === "string" ? entry.session_id : "";
        if (!sessionId || !loadChatSessions().some(session => session.id === sessionId)) continue;
        const responseBatchId = `amsg2_${entry.id}`;
        const rawText = typeof entry.raw_text === "string" ? entry.raw_text.trim() : "";
        if (!rawText) {
          acknowledged.push(entry.id);
          continue;
        }
        // Hydrate the full local session first so an existing stable message ID
        // keeps its original order and a prior cache-only write can be retried.
        await loadChatMessagesAsync(sessionId);
        // Always replay the idempotent stable-ID write, even after a prior ACK
        // failure. This also repairs a cache-only message left by a failed IDB put.
        const result = await parseAndSaveResponse(
          rawText,
          sessionId,
          0,
          undefined,
          [],
          {
            silent: true,
            responseBatchId,
            createdAt: entry.created_at,
            awaitPersistence: true,
            plainTextOnly: true,
          },
        );
        if (result.hasVisible) {
          window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
        }
        acknowledged.push(entry.id);
      } catch (error) {
        console.warn("[AMSG2] Inbox merge failed; leaving item unacknowledged for retry.", entry.id, error);
      }
    }

    for (let offset = 0; offset < acknowledged.length; offset += 50) {
      const ids = acknowledged.slice(offset, offset + 50);
      await fetch("/api/amsg2/inbox", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
        cache: "no-store",
      }).catch(() => null);
    }
  } finally {
    consuming = false;
  }
}
