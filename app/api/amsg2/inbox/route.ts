import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { encodeSupabaseFilter, formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type InboxRow = {
  id: string;
  session_id: string;
  task_id: string;
  raw_text: string;
  meta: Record<string, unknown>;
  created_at: string;
};

export async function GET(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });
    const url = new URL(request.url);
    const requestedSessions = (url.searchParams.get("sessions") || "")
      .split(",")
      .map(value => cleanAccountText(value, 180))
      .filter(Boolean)
      .slice(0, 100);
    if (requestedSessions.length === 0) {
      return NextResponse.json({ ok: true, entries: [] }, { headers: { "Cache-Control": "no-store" } });
    }
    const sessionFilter = encodeSupabaseFilter(`(${requestedSessions.join(",")})`);
    const result = await supabaseRestFetch<InboxRow[]>(
      `amsg2_outbox?user_id=eq.${encodeSupabaseFilter(account.id)}&session_id=in.${sessionFilter}&consumed_at=is.null&select=id,session_id,task_id,raw_text,meta,created_at&order=created_at.asc&limit=50`,
    );
    if (!result.ok) throw new Error(result.error);
    return NextResponse.json({ ok: true, entries: result.data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });
    const account = await getCurrentAccount(request);
    if (!account) return NextResponse.json({ ok: false, error: "未登录。" }, { status: 401 });
    const parsed = await readLimitedJson(request, 8_000);
    if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: parsed.status });
    const rawIds = Array.isArray(parsed.value.ids) ? parsed.value.ids : [];
    const ids = [...new Set(rawIds.map(value => cleanAccountText(value, 180)).filter(Boolean))].slice(0, 50);
    if (ids.length === 0) return NextResponse.json({ ok: true, acknowledged: 0 });
    const result = await supabaseRestFetch<Array<{ id: string }>>(
      `amsg2_outbox?user_id=eq.${encodeSupabaseFilter(account.id)}&id=in.${encodeSupabaseFilter(`(${ids.join(",")})`)}&consumed_at=is.null&select=id`,
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ consumed_at: new Date().toISOString() }),
      },
    );
    if (!result.ok) throw new Error(result.error);
    return NextResponse.json({ ok: true, acknowledged: result.data.length });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
