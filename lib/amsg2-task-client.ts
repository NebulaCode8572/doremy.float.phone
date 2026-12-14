export type Amsg2ScheduleInput = {
  sessionId: string;
  characterId: string;
  delayMinutes: number;
  mode: "auto" | "prompted";
  intent?: string;
};

export async function scheduleAmsg2Task(input: Amsg2ScheduleInput): Promise<{ id: string; fireAt: string }> {
  const response = await fetch("/api/amsg2/tasks", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: input.sessionId,
      characterId: input.characterId,
      fireAt: new Date(Date.now() + input.delayMinutes * 60_000).toISOString(),
      mode: input.mode,
      intent: input.intent || "",
      announceMode: "silent",
    }),
    cache: "no-store",
  });
  const result = await response.json().catch(() => ({})) as {
    ok?: boolean;
    error?: string;
    task?: { id?: string; fire_at?: string };
  };
  if (!response.ok || !result.ok || !result.task?.id || !result.task.fire_at) {
    throw new Error(result.error || `AMSG2 task scheduling failed (${response.status})`);
  }
  return { id: result.task.id, fireAt: result.task.fire_at };
}


/** Record a user reply using server time and cancel this session's AMSG2 tasks. */
export async function notifyAmsg2UserActivity(sessionId: string): Promise<void> {
  const response = await fetch("/api/amsg2/activity", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId }),
    cache: "no-store",
  });
  const result = await response.json().catch(() => ({})) as {
    ok?: boolean;
    active?: boolean;
    error?: string;
  };
  if (!response.ok || result.ok !== true || result.active !== true) {
    throw new Error(result.error || `AMSG2 activity sync failed (${response.status})`);
  }
}
