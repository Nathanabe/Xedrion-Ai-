import { modelRequestHeaders, type XedrionModelConfig } from "@/lib/model-provider";
import { CV_EXTRACTION_JSON_SCHEMA } from "@/lib/cv-extraction-contract";

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ChatMessage = { role: string; content: string | ChatContentPart[] };

export type ProviderFailureKind =
  | "authentication"
  | "invalid_request"
  | "unsupported_capability"
  | "rate_limit"
  | "quota_or_billing"
  | "timeout"
  | "server_error"
  | "empty_response"
  | "incomplete_stream"
  | "provider_error";

export type ProviderAttemptDiagnostic = {
  provider: string;
  model: string;
  status?: number;
  errorCode?: string;
  errorType?: string;
  kind: ProviderFailureKind;
  errorMessage: string;
  elapsedMs: number;
};

export type ProviderFailure = {
  provider: string;
  model: string;
  status?: number;
  errorCode?: string;
  errorType?: string;
  kind: ProviderFailureKind;
  errorMessage: string;
  elapsedMs: number;
};export type GenerationResult =
  | { ok: true; text: string; provider: string; model: string; firstTokenMs: number | null; fallbackUsed: boolean; truncated: boolean }
  | { ok: false; failures: ProviderFailure[]; rateLimited: boolean };

/** True when any message carries an image part. */
export function hasImageContent(messages: ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image_url"),
  );
}

class ProviderHttpError extends Error {
  constructor(
    public status: number,
    public retryAfterSeconds: number | null,
    message: string,
    public errorCode?: string,
    public errorType?: string,
  ) {
    super(message);
  }
}

export function safeProviderMessage(message: string) {
  return message
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[URL]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "[redacted]")
    .replace(/\bxca_(?:live|test)_[A-Za-z0-9._-]+/gi, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted-email]")
    .replace(/(?<!\w)\+?\d[\d\s().-]{5,}\d(?!\w)/g, "[redacted-number]")
    .replace(/\b(prompt|input|messages|content|cvText)\b\s*[:=]\s*[\s\S]*/i, "$1=[redacted]")
    .slice(0, 240);
}

function getProviderErrorDetails(body: string) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { message: body.slice(0, 500) || "Provider rejected the request." };
  }
  if (!parsed || typeof parsed !== "object") {
    return { message: "Provider rejected the request." };
  }
  const root = parsed as Record<string, unknown>;
  const error = root.error && typeof root.error === "object"
    ? root.error as Record<string, unknown>
    : root;
  const code = typeof error.code === "string" ? error.code : undefined;
  const type = typeof error.type === "string" ? error.type : undefined;
  const message = typeof error.message === "string"
    ? error.message
    : typeof root.message === "string"
      ? root.message
      : "Provider rejected the request.";
  return { code, type, message };
}

function classifyProviderFailure(
  status: number | undefined,
  errorCode: string | undefined,
  errorType: string | undefined,
  message: string,
): ProviderFailureKind {
  const marker = `${errorCode ?? ""} ${errorType ?? ""} ${message}`.toLowerCase();
  if (/insufficient_quota|billing|payment_required|quota_exceeded/.test(marker)) {
    return "quota_or_billing";
  }
  if (status === 401 || status === 403) return "authentication";
  if (/unsupported|not_supported|response_format|json_schema|capability/.test(marker)) {
    return "unsupported_capability";
  }
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 404 || status === 422) return "invalid_request";
  if (status !== undefined && status >= 500) return "server_error";
  if (/timeout|timed out|aborterror|first_token_timeout|stream_timeout/i.test(marker)) {
    return "timeout";
  }
  if (/empty response|no response body/i.test(marker)) return "empty_response";
  if (/before \[done\]|incomplete stream/i.test(marker)) return "incomplete_stream";
  return "provider_error";
}

function getGroqCvResponseFormat(config: XedrionModelConfig) {
  if (config.provider !== "groq") return undefined;
  if (/^openai\/gpt-oss-(?:20b|120b)$/i.test(config.model)) {
    return {
      type: "json_schema",
      json_schema: {
        name: "hireuo_cv_extraction_v1",
        strict: true,
        schema: CV_EXTRACTION_JSON_SCHEMA,
      },
    };
  }
  return { type: "json_object" };
}

// Best-effort memory of providers that just failed.
// This lives per Worker instance.
const cooldownUntil = new Map<string, number>();
const DEFAULT_COOLDOWN_MS = 60_000;

function orderByHealth(configs: XedrionModelConfig[]): XedrionModelConfig[] {
  const now = Date.now();
  const healthy = configs.filter((c) => (cooldownUntil.get(c.provider) || 0) <= now);
  const cooling = configs.filter((c) => (cooldownUntil.get(c.provider) || 0) > now);
  return [...healthy, ...cooling];
}

function visibleText(raw: string) {
  // Some models emit hidden reasoning in <think> tags; never show it.
  return raw.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*$/, "");
}

async function streamOne(
  config: XedrionModelConfig,
  messages: ChatMessage[],
  maxTokens: number,
  options: {
    firstTokenMs: number;
    totalMs: number;
    deadlineAt?: number;
    reasoning?: "low" | "medium";
    onDelta?: (text: string) => void;
    structuredOutput?: "cv_extraction";
  },
): Promise<{ text: string; firstTokenMs: number | null; truncated: boolean }> {
  const startedAt = Date.now();
  const controller = new AbortController();

  const firstTokenWaitMs = options.deadlineAt
    ? Math.max(1, Math.min(options.firstTokenMs, options.deadlineAt - Date.now()))
    : options.firstTokenMs;
  let timer = setTimeout(
    () => controller.abort(new Error("first_token_timeout")),
    firstTokenWaitMs,
  );

  try {
    const body: Record<string, unknown> = {
      model: config.model,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages,
      stream: true,
    };

    if (options.structuredOutput === "cv_extraction") {
      const responseFormat = getGroqCvResponseFormat(config);
      if (responseFormat) body.response_format = responseFormat;
    }

    // Lower hidden "thinking" time on Groq's gpt-oss models.
    if (options.reasoning && config.provider === "groq" && /gpt-oss/i.test(config.model)) {
      body.reasoning_effort = options.reasoning;
    }

    const response = await fetch(config.endpoint, {
      method: "POST",
      headers: modelRequestHeaders(config.apiKey),
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = (await response.text().catch(() => "")).slice(0, 500);
      const retryAfter = Number(response.headers.get("retry-after"));
      const errorDetails = getProviderErrorDetails(errorText);

      throw new ProviderHttpError(
        response.status,
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
        errorDetails.message,
        errorDetails.code,
        errorDetails.type,
      );
    }

    if (!response.body) {
      throw new Error("No response body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let buffer = "";
    let raw = "";
    let emitted = 0;
    let firstTokenMs: number | null = null;
    let finished = false;
    let finishReason: string | null = null;

    // Process one SSE data line. Returns true only when [DONE] is received.
    const processLine = (rawLine: string): boolean => {
      const line = rawLine.trim();

      if (!line.startsWith("data:")) {
        return false;
      }

      const data = line.slice(5).trim();

      if (data === "[DONE]") {
        return true;
      }

      let json: {
        choices?: Array<{ delta?: { content?: unknown }; finish_reason?: unknown }>;
        error?: string | { code?: unknown; type?: unknown; message?: unknown };
      };

      try {
        json = JSON.parse(data);
      } catch {
        return false;
      }

      if (json.error) {
        const providerError = typeof json.error === "string" ? json.error : json.error.message;
        throw new Error(typeof providerError === "string" ? providerError : "Provider error");
      }

      const choice = json.choices?.[0];
      if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
      const delta = choice?.delta?.content;

      if (typeof delta !== "string" || !delta) {
        return false;
      }

      raw += delta;

      const visible = visibleText(raw);

      if (visible.length > emitted) {
        if (firstTokenMs === null) {
          firstTokenMs = Date.now() - startedAt;

          clearTimeout(timer);
          const remainingMs = options.deadlineAt
            ? Math.max(1, options.deadlineAt - Date.now())
            : options.totalMs;
          timer = setTimeout(
            () => controller.abort(new Error("stream_timeout")),
            Math.min(options.totalMs, remainingMs),
          );
        }

        emitted = visible.length;
      }

      return false;
    };

    try {
      while (!finished) {
        const { done, value } = await reader.read();

        if (done) {
          // Flush any remaining decoder bytes and process a final line
          // that may not end with a newline.
          buffer += decoder.decode();

          if (buffer.trim()) {
            finished = processLine(buffer);
          }

          break;
        }

        buffer += decoder.decode(value, { stream: true });

        let newline: number;

        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);

          if (processLine(line)) {
            finished = true;
            break;
          }
        }
      }

      // Reaching EOF is not enough. The provider must explicitly
      // confirm completion with the [DONE] event.
      if (!finished) {
        throw new Error("Provider stream ended before [DONE]");
      }

      const text = visibleText(raw);

      if (!text.trim()) {
        throw new Error("Empty response");
      }

      // Only expose text after the provider has completed successfully.
      // A failed provider's partial answer is therefore never emitted.
      options.onDelta?.(text);

      return { text, firstTokenMs, truncated: finishReason === "length" };
    } finally {
      reader.releaseLock();
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tries providers in health order. Each provider gets a short window to
 * produce its first visible word (8s for primary, 15s for backups,
 * 25s for the last provider) before the next provider is tried.
 */
export async function generateWithFailover(
  configs: XedrionModelConfig[],
  messages: ChatMessage[],
  maxTokens: number,
  options: {
    reasoning?: "low" | "medium";
    onDelta?: (text: string) => void;
    structuredOutput?: "cv_extraction";
    firstTokenMs?: number;
    totalMs?: number;
    deadlineAt?: number;
    requestId?: string;
    documentId?: string;
  } = {},
): Promise<GenerationResult> {
  const ordered = orderByHealth(configs);
  const failures: ProviderFailure[] = [];

  for (let index = 0; index < ordered.length; index++) {
    const config = ordered[index];
    const remainingMs = options.deadlineAt
      ? options.deadlineAt - Date.now()
      : Number.POSITIVE_INFINITY;
    if (remainingMs <= 0) break;
    const isLast = index === ordered.length - 1;

    const firstTokenMs = options.firstTokenMs
      ?? Math.min(isLast ? 25_000 : index === 0 ? 8_000 : 15_000, remainingMs);
    const startedAt = Date.now();

    try {
      const result = await streamOne(config, messages, maxTokens, {
        firstTokenMs,
        totalMs: options.totalMs ?? 90_000,
        deadlineAt: options.deadlineAt,
        reasoning: options.reasoning,
        onDelta: options.onDelta,
        structuredOutput: options.structuredOutput,
      });

      cooldownUntil.delete(config.provider);

      return {
        ok: true,
        text: result.text,
        provider: config.provider,
        model: config.model,
        firstTokenMs: result.firstTokenMs,
        fallbackUsed: config.provider !== configs[0]?.provider,
        truncated: result.truncated,
      };
    } catch (error) {
      const status = error instanceof ProviderHttpError ? error.status : undefined;
      const message = error instanceof Error ? error.message : "Request failed";
      const failure: ProviderFailure = {
        provider: config.provider,
        model: config.model,
        status,
        ...(error instanceof ProviderHttpError && error.errorCode ? { errorCode: error.errorCode } : {}),
        ...(error instanceof ProviderHttpError && error.errorType ? { errorType: error.errorType } : {}),
        kind: classifyProviderFailure(
          status,
          error instanceof ProviderHttpError ? error.errorCode : undefined,
          error instanceof ProviderHttpError ? error.errorType : undefined,
          message,
        ),
        errorMessage: message,
        elapsedMs: Date.now() - startedAt,
      };
      failures.push(failure);

      const retryMs =
        error instanceof ProviderHttpError && error.retryAfterSeconds
          ? Math.min(error.retryAfterSeconds * 1000, 120_000)
          : DEFAULT_COOLDOWN_MS;

      cooldownUntil.set(config.provider, Date.now() + retryMs);

      console.error(
        "Xedrion provider failed; trying next provider",
        JSON.stringify({
          stage: "provider_request",
          requestId: options.requestId,
          documentId: options.documentId,
          schemaVersion: options.structuredOutput === "cv_extraction"
            ? "hireuo-cv-extraction/v1"
            : undefined,
          provider: config.provider,
          model: config.model,
          status,
          errorCode: failure.errorCode,
          errorType: failure.errorType,
          failureKind: failure.kind,
          errorMessage: safeProviderMessage(message),
          elapsedMs: failure.elapsedMs,
        }),
      );
    }
  }

  return {
    ok: false,
    failures,
    rateLimited: failures.some((f) => f.status === 429),
  };
}