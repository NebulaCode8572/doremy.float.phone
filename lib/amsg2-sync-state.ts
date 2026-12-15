const currentSyncBySession = new Map<string, number>();
const readySyncBySession = new Map<string, number>();

/**
 * Starts a new context sync generation for this session.
 * A later chat turn supersedes every earlier in-flight sync.
 */
export function beginAmsg2ContextSync(sessionId: string): number {
  if (!sessionId) return 0;
  const generation = (currentSyncBySession.get(sessionId) ?? 0) + 1;
  currentSyncBySession.set(sessionId, generation);
  readySyncBySession.delete(sessionId);
  return generation;
}

/**
 * Only the latest generation may mark the session ready. This prevents an
 * older, slower chat turn from overriding a newer turn's failed sync.
 */
export function finishAmsg2ContextSync(
  sessionId: string,
  generation: number,
  ready: boolean,
): void {
  if (!sessionId || !generation || currentSyncBySession.get(sessionId) !== generation) return;
  if (ready) readySyncBySession.set(sessionId, generation);
  else readySyncBySession.delete(sessionId);
}

export function isAmsg2ContextSyncReady(sessionId: string): boolean {
  if (!sessionId) return false;
  const current = currentSyncBySession.get(sessionId);
  return Boolean(current && readySyncBySession.get(sessionId) === current);
}

const lastContextBuiltAtBySession = new Map<string, number>();

export function nextAmsg2ContextBuiltAt(sessionId: string): number {
  const next = Math.max(Date.now(), (lastContextBuiltAtBySession.get(sessionId) ?? 0) + 1);
  lastContextBuiltAtBySession.set(sessionId, next);
  return next;
}
