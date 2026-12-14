import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { encryptAmsg2FirePack } from "@/lib/server/amsg2-fire-pack-crypto";
import { getOrCreatePushPayloadKey } from "@/lib/server/push-service";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_PACK_BYTES = 850_000;
const MAX_REQUEST_BYTES = 900_000;

export async function PUT(request: Request) {
  try {
    if (!getSupabaseServerConfig()) {
      return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    }
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });

    const parsed = await readLimitedJson(request, MAX_REQUEST_BYTES);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: parsed.status });
    const body = parsed.value;
    const sessionId = cleanAccountText(body.sessionId, 180);
    const characterId = cleanAccountText(body.characterId, 180);
    const pack = body.pack;
    if (!sessionId || !characterId || !pack || typeof pack !== "object" || Array.isArray(pack)) {
      return NextResponse.json({ ok: false, error: "Fire Pack 参数不完整。" }, { status: 400 });
    }
    const record = pack as Record<string, unknown>;
    const builtAt = Number(record.builtAt);
    if (record.version !== 1 || record.sessionId !== sessionId || record.characterId !== characterId
      || !Array.isArray(record.messages) || typeof record.timeZone !== "string"
      || !Number.isFinite(builtAt)
      || builtAt < Date.now() - 15 * 60_000
      || builtAt > Date.now() + 5 * 60_000) {
      return NextResponse.json({ ok: false, error: "Fire Pack 结构、时间或会话身份不匹配。" }, { status: 400 });
    }

    const plainJson = JSON.stringify(pack);
    if (Buffer.byteLength(plainJson, "utf8") > MAX_PACK_BYTES) {
      return NextResponse.json({ ok: false, error: "Fire Pack 过大。" }, { status: 413 });
    }

    // The app server authenticates the account, encrypts with an AMSG2-only
    // AES-256-GCM key domain, then persists ciphertext only. The browser never
    // receives the shared encryption key; AAD binds ciphertext to this account/session.
    const encryptedPack = encryptAmsg2FirePack(
      plainJson,
      await getOrCreatePushPayloadKey(),
      account.id,
      sessionId,
    );
    const stored = await supabaseRestFetch<number>("rpc/amsg2_put_fire_pack", {
      method: "POST",
      body: JSON.stringify({
        p_user_id: account.id,
        p_session_id: sessionId,
        p_character_id: characterId,
        p_fire_pack: encryptedPack,
        p_last_user_message_at: Number.isFinite(Number(record.lastUserMessageAt)) && record.lastUserMessageAt !== null
          ? new Date(Number(record.lastUserMessageAt)).toISOString()
          : null,
        p_context_built_at: new Date(Number(record.builtAt)).toISOString(),
      }),
    });
    if (!stored.ok) {
      const status = /AMSG2 is not the active/.test(stored.error) ? 409 : 500;
      return NextResponse.json({ ok: false, error: stored.error }, { status });
    }
    return NextResponse.json({ ok: true, revision: Number(stored.data) }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
