import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { fetchAmsg2Provider } from "@/lib/server/amsg2-provider-url";

import { buildProviderRequest, parseProviderResponse, type LlmRequestMessage } from "@/lib/llm-provider-adapter";
import { renderAmsg2FirePack, type Amsg2FirePack, type Amsg2SelfLogEntry } from "@/lib/amsg2-fire-pack";
import type { ApiConfig, PresetConfig } from "@/lib/settings-types";
import {
  decryptAmsg2FirePack,
  decryptAmsg2ProviderProfile,
  type Amsg2EncryptedPack,
} from "@/lib/server/amsg2-fire-pack-crypto";
import { getOrCreatePushPayloadKey, resolvePushSubject, sendPushToUser } from "@/lib/server/push-service";
import { encodeSupabaseFilter, formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type ClaimedTask = {
  id: string;
  user_id: string;
  session_id: string;
  character_id: string;
  fire_at: string;
  mode: "auto" | "prompted";
  intent: string;
  announce_mode: "silent" | "chat_bubble";
  attempts: number;
  claim_token: string;
};

type EncryptedRow = {
  character_id: string;
  fire_pack?: Amsg2EncryptedPack;
  provider_profile?: Amsg2EncryptedPack;
};

type ProviderProfile = {
  v: 1;
  sessionId: string;
  characterId: string;
  apiConfig: ApiConfig;
  preset: Partial<PresetConfig>;
};

function isAuthorized(request: Request): boolean {
  const expected = process.env.AMSG2_RUNNER_SECRET || "";
  const supplied = request.headers.get("x-amsg2-runner-secret") || "";
  if (expected.length < 24 || supplied.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

async function readEngine(userId: string): Promise<string> {
  const result = await supabaseRestFetch<Array<{ active_engine: string }>>(
    `amsg2_user_settings?user_id=eq.${encodeSupabaseFilter(userId)}&select=active_engine&limit=1`,
  );
  if (!result.ok) throw new Error(result.error);
  return result.data[0]?.active_engine || "legacy";
}

async function processTask(task: ClaimedTask, key: string, pushSubject: string): Promise<"done" | "cancelled" | "retry" | "failed"> {
  let providerApiKey = "";
  try {
    if (await readEngine(task.user_id) !== "amsg2") {
      await supabaseRestFetch("rpc/amsg2_fail_task", {
        method: "POST",
        body: JSON.stringify({ p_task_id: task.id, p_claim_token: task.claim_token, p_error: "AMSG2 is no longer active", p_max_attempts: 1 }),
      });
      return "cancelled";
    }

    const authorization = await supabaseRestFetch<string>("rpc/amsg2_authorize_fire_task", {
      method: "POST",
      body: JSON.stringify({ p_task_id: task.id, p_claim_token: task.claim_token }),
    });
    if (!authorization.ok) throw new Error(authorization.error);
    if (authorization.data === "deferred") return "retry";
    if (authorization.data === "cancelled" || authorization.data === "not_running") return "cancelled";
    if (authorization.data !== "allowed") throw new Error("Unexpected AMSG2 fire authorization result");

    const [packResult, profileResult, logResult] = await Promise.all([
      supabaseRestFetch<EncryptedRow[]>(
        `amsg2_fire_packs?user_id=eq.${encodeSupabaseFilter(task.user_id)}&session_id=eq.${encodeSupabaseFilter(task.session_id)}&select=character_id,fire_pack&limit=1`,
      ),
      supabaseRestFetch<EncryptedRow[]>(
        `amsg2_provider_profiles?user_id=eq.${encodeSupabaseFilter(task.user_id)}&session_id=eq.${encodeSupabaseFilter(task.session_id)}&select=character_id,provider_profile&limit=1`,
      ),
      supabaseRestFetch<Array<{ raw_text: string; created_at: string }>>("rpc/amsg2_get_self_log", {
        method: "POST",
        body: JSON.stringify({ p_user_id: task.user_id, p_session_id: task.session_id, p_limit: 6 }),
      }),
    ]);
    if (!packResult.ok) throw new Error(packResult.error);
    if (!profileResult.ok) throw new Error(profileResult.error);
    if (!logResult.ok) throw new Error(logResult.error);
    const packRow = packResult.data[0];
    const profileRow = profileResult.data[0];
    if (!packRow?.fire_pack || packRow.character_id !== task.character_id) throw new Error("Current Fire Pack is missing or belongs to another character");
    if (!profileRow?.provider_profile || profileRow.character_id !== task.character_id) throw new Error("Current bound chat provider profile is missing");

    const packJson = decryptAmsg2FirePack(packRow.fire_pack, key, task.user_id, task.session_id);
    const pack = JSON.parse(packJson) as Amsg2FirePack;
    const profileJson = decryptAmsg2ProviderProfile(profileRow.provider_profile, key, task.user_id, task.session_id);
    const profile = JSON.parse(profileJson) as ProviderProfile;
    if (pack.version !== 1 || pack.sessionId !== task.session_id || pack.characterId !== task.character_id) {
      throw new Error("Fire Pack identity or version mismatch");
    }
    if (profile.v !== 1 || profile.sessionId !== task.session_id || profile.characterId !== task.character_id) {
      throw new Error("Provider profile identity or version mismatch");
    }

    const selfLog: Amsg2SelfLogEntry[] = logResult.data.map(row => ({
      text: row.raw_text,
      createdAt: Date.parse(row.created_at) || Date.now(),
    }));
    const rendered = renderAmsg2FirePack(pack, {
      now: Date.now(),
      taskInstruction: task.mode === "prompted" && task.intent.trim()
        ? task.intent
        : "结合最新聊天上下文、角色状态和现实时间，自主决定是否有自然且具体的内容值得主动告诉用户。没有合适内容时只输出 [[AMSG2_SKIP]]。",
      selfLog,
    });
    const messages: LlmRequestMessage[] = rendered
      .filter(message => ["system", "user", "assistant"].includes(message.role))
      .map(message => ({
        role: message.role as "system" | "user" | "assistant",
        content: message.content,
      }));

    const config = profile.apiConfig;
    if (!config?.apiKey || !config.defaultModel || !config.provider) throw new Error("Stored provider profile is incomplete");
    providerApiKey = config.apiKey;
    const preset = profile.preset as PresetConfig;
    const providerRequest = buildProviderRequest(config, preset, messages);
    const response = await fetchAmsg2Provider(providerRequest.url, {
      method: "POST",
      headers: providerRequest.headers,
      body: JSON.stringify(providerRequest.body),
      signal: AbortSignal.timeout(45_000),
      cache: "no-store",
    });
    const responseText = response.text;
    if (!response.ok) throw new Error(`Provider returned HTTP ${response.status}`);
    let responseData: unknown;
    try { responseData = JSON.parse(responseText); }
    catch { throw new Error("Provider returned invalid JSON"); }
    const parsed = parseProviderResponse(providerRequest.providerKind, responseData);
    const rawText = parsed.content.trim();
    if (rawText === "[[AMSG2_SKIP]]") {
      const skipped = await supabaseRestFetch<boolean>("rpc/amsg2_skip_task", {
        method: "POST",
        body: JSON.stringify({ p_task_id: task.id, p_claim_token: task.claim_token }),
      });
      if (!skipped.ok) throw new Error(skipped.error);
      return skipped.data ? "done" : "cancelled";
    }
    if (!rawText) throw new Error("Provider returned an empty message");

    // Atomic completion re-checks active_engine and writes only to AMSG2 outbox.
    const completed = await supabaseRestFetch<string>("rpc/amsg2_complete_task", {
      method: "POST",
      body: JSON.stringify({
        p_task_id: task.id,
        p_claim_token: task.claim_token,
        p_raw_text: rawText.slice(0, 12_000),
        p_outbox_id: `amsg2_out_${crypto.randomUUID()}`,
      }),
    });
    if (!completed.ok) throw new Error(completed.error);
    if (completed.data === "deferred") return "retry";
    if (completed.data === "failed") return "failed";
    if (completed.data !== "done") return "cancelled";

    // Push is only a wake-up hint. The durable source remains the AMSG2-only outbox.
    try {
      await sendPushToUser(task.user_id, {
        title: pack.characterName || "新消息",
        body: "有一条新的主动消息",
        tag: "amsg2-" + task.id,
        url: `/#open-chat=${encodeURIComponent(task.session_id)}`,
        sessionId: task.session_id,
        ttl: 3600,
      }, pushSubject);
    } catch {
      // A missed notification must not undo a message already committed to outbox.
    }
    return "done";
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = (providerApiKey ? rawMessage.split(providerApiKey).join("[redacted]") : rawMessage).slice(0, 700);
    const failed = await supabaseRestFetch<string>("rpc/amsg2_fail_task", {
      method: "POST",
      body: JSON.stringify({ p_task_id: task.id, p_claim_token: task.claim_token, p_error: message, p_max_attempts: 3 }),
    });
    if (!failed.ok) throw new Error(`${message}; failure-state update failed: ${failed.error}`);
    return failed.data === "failed" ? "failed" : failed.data === "cancelled" ? "cancelled" : "retry";
  }
}

export async function POST(request: Request) {
  if (!isAuthorized(request)) return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  if (!getSupabaseServerConfig()) return NextResponse.json({ ok: false, error: "Supabase 环境变量未配置。" }, { status: 503 });

  try {
    const key = await getOrCreatePushPayloadKey();
    const claimed = await supabaseRestFetch<ClaimedTask[]>("rpc/amsg2_claim_due_tasks", {
      method: "POST",
      body: JSON.stringify({ p_limit: 1 }),
    });
    if (!claimed.ok) throw new Error(claimed.error);

    const counts = { claimed: claimed.data.length, done: 0, cancelled: 0, retry: 0, failed: 0 };
    for (const task of claimed.data) {
      const result = await processTask(task, key, resolvePushSubject(request.url));
      counts[result] += 1;
    }
    return NextResponse.json({ ok: true, ...counts }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
