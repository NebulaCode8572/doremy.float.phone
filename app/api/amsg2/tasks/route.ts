import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });
    const parsed = await readLimitedJson(request, 12_000);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: parsed.status });
    const body = parsed.value;
    const sessionId = cleanAccountText(body.sessionId, 180);
    const characterId = cleanAccountText(body.characterId, 180);
    const mode = body.mode === "prompted" ? "prompted" : "auto";
    const intent = typeof body.intent === "string" ? body.intent.trim().slice(0, 300) : "";
    const fireAtRaw = typeof body.fireAt === "string" ? body.fireAt : "";
    const fireAt = fireAtRaw ? new Date(fireAtRaw) : null;
    const announceMode = body.announceMode === "chat_bubble" ? "chat_bubble" : "silent";
    if (!sessionId || !characterId || !fireAt || Number.isNaN(fireAt.getTime()) || fireAt.getTime() < Date.now() + 60_000) {
      return NextResponse.json({ ok: false, error: "预约时间或会话信息无效，至少需要提前一分钟。" }, { status: 400 });
    }
    if (mode === "prompted" && !intent) {
      return NextResponse.json({ ok: false, error: "prompted 模式需要填写联系提示。" }, { status: 400 });
    }

    const result = await supabaseRestFetch<Array<{ id: string; fire_at: string; mode: string; status: string }>>(
      "rpc/amsg2_create_task",
      {
        method: "POST",
        body: JSON.stringify({
          p_id: `amsg2_task_${crypto.randomUUID()}`,
          p_user_id: account.id,
          p_session_id: sessionId,
          p_character_id: characterId,
          p_fire_at: fireAt.toISOString(),
          p_intent: intent,
          p_announce_mode: announceMode,
          p_mode: mode,
        }),
      },
    );
    if (!result.ok) {
      const status = /not the active|requires at least|limit reached|Fire Pack|provider profile|scheduled at least/i.test(result.error) ? 409 : 500;
      return NextResponse.json({ ok: false, error: result.error }, { status });
    }
    const task = Array.isArray(result.data) ? result.data[0] : result.data as unknown as { id: string; fire_at: string; mode: string; status: string };
    return NextResponse.json({ ok: true, task }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
