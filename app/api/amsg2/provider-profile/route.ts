import { NextResponse } from "next/server";

import { cleanAccountText, getCurrentAccount } from "@/lib/server/account-auth";
import { encryptAmsg2ProviderProfile } from "@/lib/server/amsg2-fire-pack-crypto";
import { getOrCreatePushPayloadKey } from "@/lib/server/push-service";
import { formatSupabaseRestError, getSupabaseServerConfig, supabaseRestFetch } from "@/lib/server/supabase-rest";
import { readLimitedJson } from "@/lib/server/read-limited-json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_REQUEST_BYTES = 48_000;
const MAX_PROFILE_BYTES = 36_000;
const PRESET_NUMBER_FIELDS = [
  "temperature", "top_p", "top_k", "frequency_penalty", "presence_penalty",
  "repetition_penalty", "openai_max_tokens", "top_a", "min_p",
] as const;
const PRESET_PARAMETER_NAMES = new Set([
  "temperature", "top_p", "top_k", "frequency_penalty", "presence_penalty",
  "repetition_penalty", "max_tokens", "top_a", "min_p",
]);

function cleanPreset(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const preset: Record<string, unknown> = {};
  for (const key of PRESET_NUMBER_FIELDS) {
    const number = source[key];
    if (typeof number === "number" && Number.isFinite(number)) preset[key] = number;
  }
  if (Array.isArray(source.enabled_generation_parameters)) {
    preset.enabled_generation_parameters = source.enabled_generation_parameters
      .filter((item): item is string => typeof item === "string" && PRESET_PARAMETER_NAMES.has(item))
      .slice(0, PRESET_PARAMETER_NAMES.size);
  }
  return preset;
}

function cleanApiConfig(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const provider = cleanAccountText(source.provider, 80);
  const apiKey = typeof source.apiKey === "string" ? source.apiKey.trim() : "";
  const defaultModel = cleanAccountText(source.defaultModel, 180);
  const baseUrl = typeof source.baseUrl === "string" ? source.baseUrl.trim().slice(0, 1200) : "";
  if (!provider || !apiKey || apiKey.length > 12_000 || !defaultModel) return null;
  if (baseUrl) {
    try {
      const parsed = new URL(baseUrl);
      if (parsed.protocol !== "https:") return null;
      const host = parsed.hostname.toLowerCase();
      if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
        || host.endsWith(".internal") || /^\d+(?:\.\d+){3}$/.test(host) || host.startsWith("[")) return null;
    } catch { return null; }
  }
  return {
    provider,
    apiKey,
    defaultModel,
    ...(baseUrl ? { baseUrl } : {}),
    enableNativeTools: source.enableNativeTools !== false,
    enableImageRecognition: source.enableImageRecognition === true,
    enableImageGeneration: source.enableImageGeneration === true,
  };
}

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
    const builtAt = Number(body.builtAt);
    const apiConfig = cleanApiConfig(body.apiConfig);
    const preset = cleanPreset(body.preset);
    if (!sessionId || !characterId || !Number.isFinite(builtAt)
      || builtAt < Date.now() - 15 * 60_000 || builtAt > Date.now() + 5 * 60_000
      || !apiConfig || !preset) {
      return NextResponse.json({ ok: false, error: "当前角色绑定的 API 或生成预设无效。" }, { status: 400 });
    }

    const plainJson = JSON.stringify({ v: 1, sessionId, characterId, apiConfig, preset });
    if (Buffer.byteLength(plainJson, "utf8") > MAX_PROFILE_BYTES) {
      return NextResponse.json({ ok: false, error: "模型配置过大。" }, { status: 413 });
    }

    // Reuse the exact currently-bound chat API and sampling preset. Credentials are
    // encrypted on the server and stored separately from the prompt Fire Pack.
    const encryptedProfile = encryptAmsg2ProviderProfile(
      plainJson,
      await getOrCreatePushPayloadKey(),
      account.id,
      sessionId,
    );
    const stored = await supabaseRestFetch<boolean>("rpc/amsg2_put_provider_profile", {
      method: "POST",
      body: JSON.stringify({
        p_user_id: account.id,
        p_session_id: sessionId,
        p_character_id: characterId,
        p_provider_profile: encryptedProfile,
        p_context_built_at: new Date(builtAt).toISOString(),
      }),
    });
    if (!stored.ok) {
      const status = /AMSG2 is not the active/.test(stored.error) ? 409 : 500;
      return NextResponse.json({ ok: false, error: stored.error }, { status });
    }
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: formatSupabaseRestError(error instanceof Error ? error.message : String(error)) },
      { status: 500 },
    );
  }
}
