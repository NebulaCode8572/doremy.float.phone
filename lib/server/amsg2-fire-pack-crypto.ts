import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export type Amsg2EncryptedPack = {
  v: 1;
  iv: string;
  tag: string;
  ct: string;
};

/** Separate key-derivation domain from legacy push_jobs payload encryption. */
function deriveAmsg2Key(sharedKey: string): Buffer {
  return createHash("sha256").update(`${sharedKey}:float-amsg2-fire-pack-v1`).digest();
}

function aad(userId: string, sessionId: string): Buffer {
  return Buffer.from(`amsg2|v1|${userId}|${sessionId}`, "utf8");
}

export function encryptAmsg2FirePack(
  plainJson: string,
  sharedKey: string,
  userId: string,
  sessionId: string,
): Amsg2EncryptedPack {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveAmsg2Key(sharedKey), iv);
  cipher.setAAD(aad(userId, sessionId));
  const ciphertext = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ct: ciphertext.toString("base64"),
  };
}

export function decryptAmsg2FirePack(
  encrypted: Amsg2EncryptedPack,
  sharedKey: string,
  userId: string,
  sessionId: string,
): string {
  if (encrypted.v !== 1) throw new Error("Unsupported AMSG2 fire-pack encryption version");
  const iv = Buffer.from(encrypted.iv, "base64");
  const tag = Buffer.from(encrypted.tag, "base64");
  const ciphertext = Buffer.from(encrypted.ct, "base64");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Malformed AMSG2 encrypted fire pack");
  }
  const decipher = createDecipheriv("aes-256-gcm", deriveAmsg2Key(sharedKey), iv);
  decipher.setAAD(aad(userId, sessionId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}


export type Amsg2EncryptedProviderProfile = Amsg2EncryptedPack;

/** Provider credentials use a separate cryptographic domain from Fire Packs. */
function deriveAmsg2ProviderKey(sharedKey: string): Buffer {
  return createHash("sha256").update(`${sharedKey}:float-amsg2-provider-profile-v1`).digest();
}

function providerAad(userId: string, sessionId: string): Buffer {
  return Buffer.from(`amsg2-provider|v1|${userId}|${sessionId}`, "utf8");
}

export function encryptAmsg2ProviderProfile(
  plainJson: string,
  sharedKey: string,
  userId: string,
  sessionId: string,
): Amsg2EncryptedProviderProfile {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveAmsg2ProviderKey(sharedKey), iv);
  cipher.setAAD(providerAad(userId, sessionId));
  const ciphertext = Buffer.concat([cipher.update(plainJson, "utf8"), cipher.final()]);
  return { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ciphertext.toString("base64") };
}

export function decryptAmsg2ProviderProfile(
  encrypted: Amsg2EncryptedProviderProfile,
  sharedKey: string,
  userId: string,
  sessionId: string,
): string {
  if (encrypted.v !== 1) throw new Error("Unsupported AMSG2 provider profile encryption version");
  const iv = Buffer.from(encrypted.iv, "base64");
  const tag = Buffer.from(encrypted.tag, "base64");
  const ciphertext = Buffer.from(encrypted.ct, "base64");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Malformed AMSG2 encrypted provider profile");
  }
  const decipher = createDecipheriv("aes-256-gcm", deriveAmsg2ProviderKey(sharedKey), iv);
  decipher.setAAD(providerAad(userId, sessionId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
