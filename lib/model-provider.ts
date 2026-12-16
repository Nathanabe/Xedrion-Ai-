export type XedrionModelProvider = "groq" | "openrouter" | "gemini" | "self_hosted";

export type XedrionModelConfig = {
  provider: XedrionModelProvider;
  endpoint: string;
  apiKey?: string;
  model: string;
  /** True only when this config's model is known to accept image input. */
  vision?: boolean;
};

/**
 * Ordered failover list: Groq remains primary, OpenRouter Qwen free endpoint is the backup.
 * OpenRouter free models have request limits;
 * never enable paid usage without the account owner's choice.
 */
export function getXedrionModelConfigs(): XedrionModelConfig[] {
  const configs: XedrionModelConfig[] = [];
  const groqKey = process.env.GROQ_API_KEY?.trim();
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  let selfHostedBaseUrl = process.env.XEDRION_MODEL_BASE_URL?.trim() || "";
  while (selfHostedBaseUrl.endsWith("/")) selfHostedBaseUrl = selfHostedBaseUrl.slice(0, -1);

  if (groqKey) {
    configs.push({
      provider: "groq",
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      apiKey: groqKey,
      model: process.env.GROQ_MODEL?.trim() || "openai/gpt-oss-120b",
    });
  }

  if (openRouterKey) {
    configs.push({
      provider: "openrouter",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      apiKey: openRouterKey,
      model: process.env.OPENROUTER_BACKUP_MODEL?.trim() || "openrouter/free",
    });
  }

  // Third provider: Gemini Flash-Lite. Free tier is quota-limited.
  if (geminiKey) {
    configs.push({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      apiKey: geminiKey,
      model: process.env.GEMINI_BACKUP_MODEL?.trim() || "gemini-3.1-flash-lite",
      vision: true,
    });
  }

  // Optional own-hosted model remains available after the configured primary/backup.
  if (selfHostedBaseUrl) {
    configs.push({
      provider: "self_hosted",
      endpoint: selfHostedBaseUrl.endsWith("/chat/completions")
        ? selfHostedBaseUrl
        : selfHostedBaseUrl.endsWith("/v1")
          ? selfHostedBaseUrl + "/chat/completions"
          : selfHostedBaseUrl + "/v1/chat/completions",
      apiKey: process.env.XEDRION_MODEL_API_KEY?.trim(),
      model: process.env.XEDRION_MODEL_NAME?.trim() || "Qwen/Qwen3-8B",
      vision: process.env.XEDRION_MODEL_VISION?.trim() === "true",
    });
  }

  return configs;
}

/**
 * Failover list for requests that include images.
 * Gemini is vision-capable by default. Groq and OpenRouter are only included when
 * a vision model is set explicitly (GROQ_VISION_MODEL / OPENROUTER_VISION_MODEL),
 * because their default text models cannot read images.
 * A self-hosted model is only included when XEDRION_MODEL_VISION=true.
 */
export function getXedrionVisionModelConfigs(): XedrionModelConfig[] {
  const configs: XedrionModelConfig[] = [];
  const groqKey = process.env.GROQ_API_KEY?.trim();
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  const groqVisionModel = process.env.GROQ_VISION_MODEL?.trim();
  const openRouterVisionModel = process.env.OPENROUTER_VISION_MODEL?.trim();

  if (groqKey && groqVisionModel) {
    configs.push({
      provider: "groq",
      endpoint: "https://api.groq.com/openai/v1/chat/completions",
      apiKey: groqKey,
      model: groqVisionModel,
      vision: true,
    });
  }

  if (openRouterKey && openRouterVisionModel) {
    configs.push({
      provider: "openrouter",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      apiKey: openRouterKey,
      model: openRouterVisionModel,
      vision: true,
    });
  }

  for (const config of getXedrionModelConfigs()) {
    if (config.vision && !configs.some((existing) => existing.provider === config.provider)) {
      configs.push(config);
    }
  }

  return configs;
}

/** Backwards-compatible single-provider helper for non-failover routes. */
export function getXedrionModelConfig() {
  return getXedrionModelConfigs()[0] ?? null;
}

export function modelRequestHeaders(apiKey?: string) {
  return {
    ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
    "Content-Type": "application/json",
  };
}