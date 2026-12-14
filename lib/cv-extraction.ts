import { getXedrionModelConfigs } from "@/lib/model-provider";
import { generateWithFailover } from "@/lib/model-stream";
import {
  buildCvExtractionRepairPrompt,
  buildCvExtractionSystemPrompt,
  buildCvExtractionUserPrompt,
  parseCvExtractionAnswer,
  type CvExtractionParseResult,
} from "@/lib/cv-extraction-contract";


export type CvExtractionRunResult =
  | {
      ok: true;
      provider: string;
      data: Record<string, unknown>;
      repaired: boolean;
    }
  | {
      ok: false;
      code: "provider_failed" | "extraction_validation_failed" | "not_configured";
      errors: string[];
      truncated: boolean;
      providerAttempts: Array<{ provider: string; status?: number }>;
    };

const EXTRACTION_MAX_TOKENS = 6000;

export async function runCvExtraction(input: {
  cvText: string;
}): Promise<CvExtractionRunResult> {
  const modelConfigs = getXedrionModelConfigs();
  if (!modelConfigs.length) {
    return {
      ok: false,
      code: "not_configured",
      errors: ["no_ai_provider_configured"],
      truncated: false,
      providerAttempts: [],
    };
  }

  const messages = [
    { role: "system", content: buildCvExtractionSystemPrompt() },
    { role: "user", content: buildCvExtractionUserPrompt(input.cvText) },
  ];

  const first = await generateWithFailover(modelConfigs, messages, EXTRACTION_MAX_TOKENS, {
    reasoning: "low",
  });
  if (!first.ok) {
    return {
      ok: false,
      code: "provider_failed",
      errors: first.failures.map((f) => `${f.provider}:${f.status ?? "error"}`),
      truncated: false,
      providerAttempts: first.failures.map(({ provider, status }) => ({ provider, status })),
    };
  }

  const parsed: CvExtractionParseResult = parseCvExtractionAnswer(first.text);
  let repaired = false;

  if (!parsed.ok) {
    // One repair retry: feed back only the validation errors, never new facts.
    repaired = true;
    const repairMessages = [
      ...messages,
      { role: "assistant", content: first.text.slice(0, 20000) },
      { role: "user", content: buildCvExtractionRepairPrompt(parsed.errors) },
    ];
    const second = await generateWithFailover(modelConfigs, repairMessages, EXTRACTION_MAX_TOKENS, {
      reasoning: "low",
    });
    if (!second.ok) {
      return {
        ok: false,
        code: "provider_failed",
        errors: second.failures.map((f) => `${f.provider}:${f.status ?? "error"}`),
        truncated: parsed.truncated,
        providerAttempts: second.failures.map(({ provider, status }) => ({ provider, status })),
      };
    }
    const reparsed = parseCvExtractionAnswer(second.text);
    if (reparsed.ok) {
      return { ok: true, provider: second.provider, data: reparsed.data as Record<string, unknown>, repaired };
    }
    return {
      ok: false,
      code: "extraction_validation_failed",
      errors: reparsed.errors,
      truncated: reparsed.truncated,
      providerAttempts: [{ provider: second.provider }],
    };
  }

  return {
    ok: true,
    provider: first.provider,
    data: parsed.data as Record<string, unknown>,
    repaired,
  };
}
