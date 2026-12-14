import { getXedrionModelConfigs } from "@/lib/model-provider";
import {
  generateWithFailover,
  safeProviderMessage,
  type ProviderAttemptDiagnostic,
} from "@/lib/model-stream";
import {
  buildCvExtractionRepairPrompt,
  buildCvExtractionSystemPrompt,
  buildCvExtractionUserPrompt,
  CV_EXTRACTION_SCHEMA_VERSION,
  parseCvExtractionAnswer,
  type CvExtractionParseResult,
} from "@/lib/cv-extraction-contract";

type CvExtractionDiagnostics = {
  requestId: string;
  documentId: string | null;
  provider?: string;
  model?: string;
  providerHttpStatus?: number;
  providerErrorCode?: string;
  stage: string;
  elapsedMs: number;
  responseReceived: boolean;
  responseTruncated: boolean;
  jsonParsed: boolean | null;
  schemaValidated: boolean;
  validationErrors: string[];
  attempts: CvExtractionAttempt[];
};

type CvExtractionAttempt = {
  phase: "initial" | "repair";
  provider: string;
  model: string;
  outcome: "response_received" | "provider_error";
  status?: number;
  errorCode?: string;
  kind?: string;
  elapsedMs: number;
  responseLength?: number;
  responseTruncated?: boolean;
  parseStage?: string;
  jsonParsed?: boolean;
  schemaValidated?: boolean;
  validationErrors?: string[];
  responseShape?: {
    populatedScalarCount: number;
    listCounts: Record<string, number>;
  } | null;
};

type CvProviderAttempt = ProviderAttemptDiagnostic;

export type CvExtractionRunResult =
  | {
      ok: true;
      provider: string;
      model: string;
      data: Record<string, unknown>;
      repaired: boolean;
      diagnostics: CvExtractionDiagnostics;
    }
  | {
      ok: false;
      code: "provider_failed" | "extraction_validation_failed" | "not_configured";
      errors: string[];
      truncated: boolean;
      providerAttempts: CvProviderAttempt[];
      diagnostics: CvExtractionDiagnostics;
    };

const EXTRACTION_MAX_TOKENS = 12_000;
const EXTRACTION_DEADLINE_MS = 100_000;

function providerAttemptDiagnostics(
  attempts: CvProviderAttempt[],
): CvProviderAttempt[] {
  return attempts.map((attempt) => ({
    ...attempt,
    errorMessage: safeProviderMessage(attempt.errorMessage),
  }));
}

function reportStage(
  diagnostic: CvExtractionDiagnostics,
  event: string,
) {
  console.info("cv_extraction_stage", JSON.stringify({
    event,
    schemaVersion: CV_EXTRACTION_SCHEMA_VERSION,
    ...diagnostic,
  }));
}

function providerFailureErrors(attempts: CvProviderAttempt[]) {
  return attempts.map(({ provider, model, status, errorCode, kind }) =>
    [provider, model, status ?? "no_http_status", errorCode ?? kind].join(":"),
  );
}

function parseDiagnostic(
  parsed: CvExtractionParseResult,
  initialTruncation: boolean,
): Pick<CvExtractionDiagnostics, "stage" | "responseTruncated" | "jsonParsed" | "schemaValidated" | "validationErrors"> {
  return {
    stage: parsed.stage,
    responseTruncated: initialTruncation || parsed.truncated,
    jsonParsed: parsed.jsonParsed,
    schemaValidated: parsed.schemaValidated,
    validationErrors: parsed.errors,
  };
}

function extractionResponseShape(parsed: CvExtractionParseResult) {
  const data = parsed.data;
  if (!data) return null;
  const scalarKeys = [
    "fullName",
    "headline",
    "email",
    "phone",
    "location",
    "summary",
    "careerObjective",
  ];
  const listKeys = [
    "workExperience",
    "education",
    "skills",
    "certifications",
    "projects",
    "languages",
    "awards",
    "activities",
  ];
  return {
    populatedScalarCount: scalarKeys.filter((key) => Boolean(data[key])).length,
    listCounts: Object.fromEntries(listKeys.map((key) => [
      key,
      Array.isArray(data[key]) ? (data[key] as unknown[]).length : 0,
    ])),
  };
}

export async function runCvExtraction(input: {
  cvText: string;
  requestId?: string;
  documentId?: string;
}): Promise<CvExtractionRunResult> {
  const startedAt = Date.now();
  const requestId = input.requestId || crypto.randomUUID();
  const documentId = input.documentId || null;
  let diagnostics: CvExtractionDiagnostics = {
    requestId,
    documentId,
    stage: "provider_selection",
    elapsedMs: 0,
    responseReceived: false,
    responseTruncated: false,
    jsonParsed: null,
    schemaValidated: false,
    validationErrors: [],
    attempts: [],
  };
  const modelConfigs = getXedrionModelConfigs();
  reportStage({
    ...diagnostics,
    stage: "request_received",
  }, "start");
  if (!modelConfigs.length) {
    diagnostics = { ...diagnostics, stage: "provider_selection", elapsedMs: Date.now() - startedAt };
    reportStage(diagnostics, "failed");
    return {
      ok: false,
      code: "not_configured",
      errors: ["no_ai_provider_configured"],
      truncated: false,
      providerAttempts: [],
      diagnostics,
    };
  }

  const messages = [
    { role: "system", content: buildCvExtractionSystemPrompt() },
    { role: "user", content: buildCvExtractionUserPrompt(input.cvText) },
  ];
  const deadlineAt = startedAt + EXTRACTION_DEADLINE_MS;
  diagnostics = {
    ...diagnostics,
    stage: "provider_generation",
    elapsedMs: Date.now() - startedAt,
  };
  reportStage(diagnostics, "started");
  const first = await generateWithFailover(
    modelConfigs,
    messages,
    EXTRACTION_MAX_TOKENS,
    {
      reasoning: "low",
      structuredOutput: "cv_extraction",
      firstTokenMs: 25_000,
      totalMs: 80_000,
      deadlineAt,
      requestId,
      documentId: documentId ?? undefined,
    },
  );
  if (!first.ok) {
    const attempts = providerAttemptDiagnostics(first.failures);
    diagnostics = {
      ...diagnostics,
      stage: "provider_generation",
      elapsedMs: Date.now() - startedAt,
      providerHttpStatus: [...first.failures].reverse().find((item) => item.status)?.status,
      providerErrorCode: [...first.failures].reverse().find((item) => item.errorCode)?.errorCode,
      validationErrors: providerFailureErrors(attempts),
      attempts: attempts.map((attempt) => ({
        phase: "initial",
        provider: attempt.provider,
        model: attempt.model,
        outcome: "provider_error",
        status: attempt.status,
        errorCode: attempt.errorCode,
        kind: attempt.kind,
        elapsedMs: attempt.elapsedMs,
      })),
    };
    reportStage(diagnostics, "failed");
    return {
      ok: false,
      code: "provider_failed",
      errors: providerFailureErrors(attempts),
      truncated: false,
      providerAttempts: attempts,
      diagnostics,
    };
  }

  diagnostics = {
    ...diagnostics,
    stage: "provider_response_received",
    provider: first.provider,
    model: first.model,
    elapsedMs: Date.now() - startedAt,
    responseReceived: true,
    responseTruncated: first.truncated,
  };
  reportStage(diagnostics, "complete");
  const parsed = parseCvExtractionAnswer(first.text);
  const firstAttempt: CvExtractionAttempt = {
    phase: "initial",
    provider: first.provider,
    model: first.model,
    outcome: "response_received",
    elapsedMs: Date.now() - startedAt,
    responseLength: first.text.length,
    responseTruncated: first.truncated,
    parseStage: parsed.stage,
    jsonParsed: parsed.jsonParsed,
    schemaValidated: parsed.schemaValidated,
    validationErrors: parsed.errors,
    responseShape: extractionResponseShape(parsed),
  };
  diagnostics = {
    ...diagnostics,
    ...parseDiagnostic(parsed, first.truncated),
    elapsedMs: Date.now() - startedAt,
    attempts: [firstAttempt],
  };
  reportStage(diagnostics, parsed.ok ? "validated" : "validation_failed");
  if (parsed.ok) {
    return {
      ok: true,
      provider: first.provider,
      model: first.model,
      data: parsed.data as Record<string, unknown>,
      repaired: false,
      diagnostics,
    };
  }

  const repairMessages = [
    ...messages,
    { role: "assistant", content: first.text.slice(0, 20000) },
    { role: "user", content: buildCvExtractionRepairPrompt(parsed.errors) },
  ];
  diagnostics = {
    ...diagnostics,
    stage: "repair_generation",
    elapsedMs: Date.now() - startedAt,
  };
  reportStage(diagnostics, "started");
  const second = await generateWithFailover(
    modelConfigs,
    repairMessages,
    EXTRACTION_MAX_TOKENS,
    {
      reasoning: "low",
      structuredOutput: "cv_extraction",
      firstTokenMs: 25_000,
      totalMs: 80_000,
      deadlineAt,
      requestId,
      documentId: documentId ?? undefined,
    },
  );
  if (!second.ok) {
    const attempts = providerAttemptDiagnostics(second.failures);
    diagnostics = {
      ...diagnostics,
      stage: "repair_generation",
      elapsedMs: Date.now() - startedAt,
      providerHttpStatus: [...second.failures].reverse().find((item) => item.status)?.status,
      providerErrorCode: [...second.failures].reverse().find((item) => item.errorCode)?.errorCode,
      responseTruncated: parsed.truncated,
      jsonParsed: parsed.jsonParsed,
      schemaValidated: parsed.schemaValidated,
      validationErrors: providerFailureErrors(attempts),
      attempts: [
        firstAttempt,
        ...attempts.map((attempt) => ({
          phase: "repair" as const,
          provider: attempt.provider,
          model: attempt.model,
          outcome: "provider_error" as const,
          status: attempt.status,
          errorCode: attempt.errorCode,
          kind: attempt.kind,
          elapsedMs: attempt.elapsedMs,
        })),
      ],
    };
    reportStage(diagnostics, "failed");
    return {
      ok: false,
      code: "provider_failed",
      errors: providerFailureErrors(attempts),
      truncated: parsed.truncated,
      providerAttempts: attempts,
      diagnostics,
    };
  }

  const reparsed = parseCvExtractionAnswer(second.text);
  const repairAttempt: CvExtractionAttempt = {
    phase: "repair",
    provider: second.provider,
    model: second.model,
    outcome: "response_received",
    elapsedMs: Date.now() - startedAt,
    responseLength: second.text.length,
    responseTruncated: second.truncated,
    parseStage: reparsed.stage,
    jsonParsed: reparsed.jsonParsed,
    schemaValidated: reparsed.schemaValidated,
    validationErrors: reparsed.errors,
    responseShape: extractionResponseShape(reparsed),
  };
  diagnostics = {
    ...diagnostics,
    provider: second.provider,
    model: second.model,
    elapsedMs: Date.now() - startedAt,
    responseReceived: true,
    ...parseDiagnostic(reparsed, second.truncated),
    attempts: [firstAttempt, repairAttempt],
  };
  reportStage(diagnostics, reparsed.ok ? "repaired_and_validated" : "repair_validation_failed");
  if (reparsed.ok) {
    return {
      ok: true,
      provider: second.provider,
      model: second.model,
      data: reparsed.data as Record<string, unknown>,
      repaired: true,
      diagnostics,
    };
  }
  return {
    ok: false,
    code: "extraction_validation_failed",
    errors: reparsed.errors,
    truncated: second.truncated || reparsed.truncated,
    providerAttempts: [{
      provider: second.provider,
      model: second.model,
      kind: "provider_error",
      errorMessage: "Provider returned content that did not satisfy the extraction contract.",
      elapsedMs: Date.now() - startedAt,
    }],
    diagnostics,
  };
}
