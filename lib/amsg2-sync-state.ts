const readySessions = new Set<string>();

/** A task may be scheduled only after both the current Fire Pack and provider profile sync. */
export function setAmsg2ContextSyncReady(sessionId: string, ready: boolean): void {
  if (!sessionId) return;
  if (ready) readySessions.add(sessionId);
  else readySessions.delete(sessionId);
}

export function isAmsg2ContextSyncReady(sessionId: string): boolean {
  return Boolean(sessionId && readySessions.has(sessionId));
}
