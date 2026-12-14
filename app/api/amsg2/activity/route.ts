import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Server-timestamped user activity cancels pending/running AMSG2 work for this session. */
export async function POST(request: Request) {
  try {
    if (!getSupabaseServerConfig()) {
      return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    }
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });

    const parsed = await readLimitedJson(request, 4_000);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: parsed.status });
    const sessionId = cleanAccountText(parsed.value.sessionId, 180);
    if (!sessionId) return NextResponse.json({ ok: false, error: "会话标识无效。" }, { status: 400 });

    const result = await supabaseRestFetch<boolean>("rpc/amsg2_record_user_activity", {
      method: "POST",
      body: JSON.stringify({
        p_user_id: account.id,
        p_session_id: sessionId,
      }),
    });
    if (!result.ok) throw new Error(result.error);

    return NextResponse.json({ ok: true, active: result.data === true }, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
