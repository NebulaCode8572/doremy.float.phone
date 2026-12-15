import { lookup as dnsLookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

type PinnedAddress = { address: string; family: number };

function ipv4IsPublic(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 0 || b === 168)) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255) return false;
  return true;
}

function ipv6ToBigInt(address: string): bigint | null {
  let value = address.toLowerCase().split("%")[0];
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    if (lastColon < 0) return null;
    const ipv4 = value.slice(lastColon + 1).split(".").map(Number);
    if (ipv4.length !== 4 || ipv4.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    value = value.slice(0, lastColon + 1) + high + ":" + low;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right];
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.reduce((result, group) => (result << 16n) | BigInt(parseInt(group, 16)), 0n);
}

function ipv6IsPublic(address: string): boolean {
  const value = ipv6ToBigInt(address);
  if (value === null) return false;
  const prefix = value >> 125n;
  // Only global-unicast 2000::/3 is eligible; exclude special-use and
  // transition ranges whose embedded addresses can route to private IPv4.
  if (prefix !== 1n) return false;
  if ((value >> 96n) === 0x20010db8n) return false; // documentation
  if ((value >> 96n) === 0x20010010n) return false; // ORCHID
  if ((value >> 112n) === 0x2002n) return false; // 6to4
  return true;
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family === 4 ? ipv4IsPublic(address) : family === 6 ? ipv6IsPublic(address) : false;
}

export async function resolveSafeAmsg2ProviderUrl(rawUrl: string): Promise<{
  url: URL;
  addresses: PinnedAddress[];
}> {
  let url: URL;
  try { url = new URL(rawUrl); }
  catch { throw new Error("Provider URL is invalid"); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password
    || url.hash || url.port === "0") {
    throw new Error("AMSG2 provider URL must be a plain HTTPS endpoint without credentials or fragment");
  }
  const queryEntries = [...url.searchParams.entries()];
  // Google Gemini's native endpoint carries its API key in ?key=... .
  // No other query parameters are accepted from a stored provider profile.
  if (queryEntries.length > 0 && !(queryEntries.length === 1
    && queryEntries[0][0] === "key" && queryEntries[0][1])) {
    throw new Error("AMSG2 provider URL contains unsupported query parameters");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname.startsWith("[") || hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname.endsWith(".local") || hostname.endsWith(".internal") || isIP(hostname)) {
    throw new Error("AMSG2 provider host is not allowed");
  }

  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  let records: PinnedAddress[];
  try {
    records = await Promise.race([
      dnsLookup(hostname, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(() => reject(new Error("AMSG2 provider DNS lookup timed out")), 5_000);
      }),
    ]);
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  if (!records.length || records.some(record => !isPublicAddress(record.address))) {
    throw new Error("AMSG2 provider host resolves to a non-public network address");
  }
  return { url, addresses: records.map(record => ({ address: record.address, family: record.family })) };
}

export async function fetchAmsg2Provider(
  rawUrl: string,
  init: RequestInit,
): Promise<{ status: number; statusText: string; ok: boolean; text: string }> {
  const { url, addresses } = await resolveSafeAmsg2ProviderUrl(rawUrl);
  const selected = addresses[0];
  const pinnedLookup = ((
    _hostname: string,
    options: { all?: boolean },
    callback: (error: NodeJS.ErrnoException | null, address: string | PinnedAddress[], family?: number) => void,
  ) => {
    if (options?.all) callback(null, addresses);
    else callback(null, selected.address, selected.family);
  }) as unknown as LookupFunction;
  const dispatcher = new Agent({ connect: { lookup: pinnedLookup } });
  try {
    const response = await undiciFetch(url, {
      ...init,
      dispatcher,
      redirect: "error",
    });
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 4 * 1024 * 1024) {
          await reader.cancel();
          throw new Error("AMSG2 provider response exceeded 4 MiB");
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      text: new TextDecoder().decode(merged),
    };
  } finally {
    await dispatcher.close();
  }
}
