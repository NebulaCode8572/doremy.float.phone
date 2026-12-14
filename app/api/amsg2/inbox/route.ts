import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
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
    const deviceId = cleanAccountText(url.searchParams.get("deviceId"), 64);
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(deviceId)) {
      return NextResponse.json({ ok: false, error: "设备标识无效。" }, { status: 400 });
    }
    const requestedSessions = (url.searchParams.get("sessions") || "")
      .split(",")
      .map(value => cleanAccountText(value, 180))
      .filter(Boolean)
      .slice(0, 100);
    if (requestedSessions.length === 0) {
      return NextResponse.json({ ok: true, entries: [] }, { headers: { "Cache-Control": "no-store" } });
    }
    const result = await supabaseRestFetch<InboxRow[]>("rpc/amsg2_get_inbox_for_device", {
      method: "POST",
      body: JSON.stringify({
        p_user_id: account.id,
        p_device_id: deviceId,
        p_session_ids: requestedSessions,
        p_limit: 50,
      }),
    });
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
    const deviceId = cleanAccountText(parsed.value.deviceId, 64);
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(deviceId)) {
      return NextResponse.json({ ok: false, error: "设备标识无效。" }, { status: 400 });
    }
    const rawIds = Array.isArray(parsed.value.ids) ? parsed.value.ids : [];
    const ids = [...new Set(rawIds.map(value => cleanAccountText(value, 180)).filter(Boolean))].slice(0, 50);
    if (ids.length === 0) return NextResponse.json({ ok: true, acknowledged: 0 });
    const result = await supabaseRestFetch<number>("rpc/amsg2_ack_outbox_for_device", {
      method: "POST",
      body: JSON.stringify({ p_user_id: account.id, p_device_id: deviceId, p_ids: ids }),
    });
    if (!result.ok) throw new Error(result.error);
    return NextResponse.json({ ok: true, acknowledged: Number(result.data) || 0 });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
