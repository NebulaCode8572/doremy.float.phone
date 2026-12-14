import { NextResponse } from "next/server";

import { getCurrentAccount } from "@/lib/server/account-auth";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: true, engine: "legacy" }, { headers: { "Cache-Control": "no-store" } });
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

