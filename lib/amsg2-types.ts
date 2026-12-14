/**
 * AMSG2-only contracts.
 *
 * Keep these types separate from TimedWakeSchedule / push_jobs payloads. The new
 * path follows SullyOS's fire_pack model: the client refreshes a per-session pack
 * as chat state changes; the cloud runner reads the latest revision at fire time.
 */

export type Amsg2AnnounceMode = "silent" | "chat_bubble";
export type Amsg2Mode = "auto" | "prompted";
export type Amsg2TaskStatus = "pending" | "running" | "done" | "cancelled" | "failed";

export type Amsg2FirePackEnvelope = {
    version: 1;
    sessionId: string;
    characterId: string;
    builtAt: number;
    revision: number;
    /** Encrypted serialized pack; plaintext is never stored in this envelope. */
    encryptedPack: {
        version: 1;
        iv: string;
        tag: string;
        ciphertext: string;
    };
};

export type Amsg2Task = {
    id: string;
    userId: string;
    sessionId: string;
    characterId: string;
    fireAt: number;
    mode: Amsg2Mode;
    intent: string;
    announceMode: Amsg2AnnounceMode;
    firePackRevision: number;
    status: Amsg2TaskStatus;
    createdAt: number;
    updatedAt: number;
};

export type Amsg2OutboxItem = {
    id: string;
    taskId: string;
    sessionId: string;
    rawText: string;
    createdAt: number;
    consumedAt?: number;
};

export const AMSG2_TASK_PREFIX = "amsg2:";
export const AMSG2_FIRE_PACK_VERSION = 1;
