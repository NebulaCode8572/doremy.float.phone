import type { ApiConfig, PresetConfig } from "@/lib/settings-types";

/**
 * Sync only the currently-bound provider credential + generation parameters.
 * Prompt content belongs to Fire Pack and is intentionally excluded here.
 */
export async function syncAmsg2ProviderProfile(input: {
  sessionId: string;
  characterId: string;
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  builtAt: number;
}): Promise<boolean> {
  const preset = input.preset;
  const response = await fetch("/api/amsg2/provider-profile", {
    method: "PUT",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: input.sessionId,
      characterId: input.characterId,
      builtAt: input.builtAt,
      apiConfig: input.apiConfig,
      preset: preset ? {
        temperature: preset.temperature,
        top_p: preset.top_p,
        top_k: preset.top_k,
        frequency_penalty: preset.frequency_penalty,
        presence_penalty: preset.presence_penalty,
        repetition_penalty: preset.repetition_penalty,
        openai_max_tokens: preset.openai_max_tokens,
        top_a: preset.top_a,
        min_p: preset.min_p,
        enabled_generation_parameters: preset.enabled_generation_parameters,
      } : {},
    }),
    cache: "no-store",
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(result.error || `AMSG2 provider profile sync failed (${response.status})`);
  }
  return true;
}
