import { NextResponse } from "next/server";

import { getCurrentAccount } from "@/lib/server/account-auth";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });
    const result = await supabaseRestFetch<Array<{ active_engine: string }>>(
      `amsg2_user_settings?user_id=eq.${encodeURIComponent(account.id)}&select=active_engine&limit=1`,
    );
    if (!result.ok) {
      // Before the AMSG2 migration exists, absence of its settings table means
      // the safe legacy default. Network/permission failures remain hard errors.
      if (result.status === 404 && /amsg2_user_settings|schema cache|does not exist/i.test(result.error)) {
        return NextResponse.json({ ok: true, engine: "legacy" }, { headers: { "Cache-Control": "no-store" } });
      }
      throw new Error(result.error);
    }
    const engine = result.data[0]?.active_engine === "amsg2" ? "amsg2" : "legacy";
    return NextResponse.json({ ok: true, engine }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}

export async function PUT(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });
    const parsed = await readLimitedJson(request, 2_000);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: parsed.status });
    const engine = parsed.value.engine === "amsg2" ? "amsg2" : parsed.value.engine === "legacy" ? "legacy" : null;
    if (!engine) return NextResponse.json({ ok: false, error: "无效的主动消息线路。" }, { status: 400 });
    const result = await supabaseRestFetch<string>("rpc/amsg2_set_active_engine", {
      method: "POST",
      body: JSON.stringify({ p_user_id: account.id, p_engine: engine }),
    });
    if (!result.ok) throw new Error(result.error);
    return NextResponse.json({ ok: true, engine: result.data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
