import { NextRequest, NextResponse } from "next/server";
import { POST as searchPost } from "@/app/api/search/route";
import {
  CV_EXTRACTION_SCHEMA_VERSION,
  SUPPORTED_CV_EXTRACTION_SCHEMA_VERSIONS,
} from "@/lib/cv-extraction-contract";
import { runCvExtraction } from "@/lib/cv-extraction";
import { safeProviderMessage } from "@/lib/model-stream";
import { randomUUID } from "node:crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  const expectedKey = process.env.XEDRION_COMPANY_API_KEY;
  if (!expectedKey) {
    return NextResponse.json(
      { error: "Company API is not configured. Set XEDRION_COMPANY_API_KEY in the Xedrion AI deployment." },
      { status: 503 },
    );
  }

  const suppliedKey = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    || request.headers.get("x-api-key");
  if (!suppliedKey || suppliedKey.length !== expectedKey.length) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  let matches = 0;
  for (let i = 0; i < expectedKey.length; i++) matches |= suppliedKey.charCodeAt(i) ^ expectedKey.charCodeAt(i);
  if (matches !== 0) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }
  if (!payload || typeof payload !== "object") {
    return NextResponse.json({ error: "Request body must be an object." }, { status: 400 });
  }
  const body = payload as Record<string, unknown>;
  const requestedId = request.headers.get("x-request-id")
    || (typeof body.requestId === "string" ? body.requestId : "");
  const requestId = /^[A-Za-z0-9._:-]{1,100}$/.test(requestedId)
    ? requestedId
    : randomUUID();
  const documentId = request.headers.get("x-document-id");
  const safeDocumentId = documentId && /^[0-9a-f-]{36}$/i.test(documentId)
    ? documentId
    : null;

  // Dedicated structured CV extraction task (HIREUO contract v1).
  // Bypasses general chat/search: no web search, no answer cache, strict
  // JSON generation with internal validation before responding.
  if (body.task === "cv_extraction") {
    const requestedVersion =
      typeof body.schemaVersion === "string" ? body.schemaVersion : null;
    if (requestedVersion && !(SUPPORTED_CV_EXTRACTION_SCHEMA_VERSIONS as readonly string[]).includes(requestedVersion)) {
      return NextResponse.json(
        {
          error: "Unsupported CV extraction schema version.",
          code: "unsupported_schema_version",
          supportedSchemaVersions: [...SUPPORTED_CV_EXTRACTION_SCHEMA_VERSIONS],
          ...(requestId ? { requestId } : {}),
        },
        { status: 400 },
      );
    }
    const cvText = typeof body.cvText === "string" ? body.cvText.trim() : "";
    if (!cvText) {
      return NextResponse.json(
        { error: "cvText is required for cv_extraction.", code: "empty_cv_text" },
        { status: 400 },
      );
    }
    if (cvText.length > 30000) {
      return NextResponse.json(
        { error: "cvText exceeds the 30,000 character limit.", code: "cv_text_too_long" },
        { status: 400 },
      );
    }

    let result: Awaited<ReturnType<typeof runCvExtraction>>;
    try {
      result = await runCvExtraction({ cvText, requestId, documentId: safeDocumentId ?? undefined });
    } catch (error) {
      console.error("cv_extraction_failed", JSON.stringify({
        requestId,
        documentId: safeDocumentId,
        schemaVersion: CV_EXTRACTION_SCHEMA_VERSION,
        stage: "unexpected_internal_error",
        elapsedMs: null,
        responseReceived: false,
        responseTruncated: false,
        jsonParsed: null,
        schemaValidated: false,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorMessage: safeProviderMessage(error instanceof Error ? error.message : String(error)),
      }));
      return NextResponse.json(
        {
          error: "Xedrion AI could not complete CV extraction.",
          code: "internal_extraction_error",
          ...(requestId ? { requestId } : {}),
        },
        { status: 500 },
      );
    }
    if (!result.ok) {
      const status = result.code === "not_configured" ? 503 : 502;
      console.error(
        "cv_extraction_failed",
        JSON.stringify({
          code: result.code,
          ...result.diagnostics,
          errors: result.errors,
          truncated: result.truncated,
          providerAttempts: result.providerAttempts,
          requestId,
          documentId: safeDocumentId,
        }),
      );
      return NextResponse.json(
        {
          error:
            result.code === "not_configured"
              ? "No Xedrion AI provider is configured."
              : "Xedrion AI could not produce a valid CV extraction. Please retry.",
          code: result.code,
          errors: result.errors,
          truncated: result.truncated,
          providerAttempts: result.providerAttempts,
          diagnostics: {
            stage: result.diagnostics.stage,
            provider: result.diagnostics.provider,
            model: result.diagnostics.model,
            providerHttpStatus: result.diagnostics.providerHttpStatus,
            providerErrorCode: result.diagnostics.providerErrorCode,
            responseReceived: result.diagnostics.responseReceived,
            responseTruncated: result.diagnostics.responseTruncated,
            jsonParsed: result.diagnostics.jsonParsed,
            schemaValidated: result.diagnostics.schemaValidated,
            validationErrors: result.diagnostics.validationErrors,
            attempts: result.diagnostics.attempts,
            elapsedMs: result.diagnostics.elapsedMs,
          },
          ...(requestId ? { requestId } : {}),
        },
        { status },
      );
    }

    return NextResponse.json({
      answer: JSON.stringify(result.data),
      schemaVersion: CV_EXTRACTION_SCHEMA_VERSION,
      provider: result.provider,
      model: result.model,
      validated: true,
      repaired: result.repaired,
      cached: false,
      diagnostics: result.diagnostics,
      ...(requestId ? { requestId } : {}),
    });
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return NextResponse.json({ error: "A non-empty query is required." }, { status: 400 });
  if (query.length > 18000) return NextResponse.json({ error: "Query exceeds the 18,000 character limit." }, { status: 400 });

  const internalRequest = new Request(new URL("/api/search", request.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      query,
      responseMode: ["normal", "report", "code"].includes(String(body.responseMode)) ? String(body.responseMode) : "normal",
      conversation: Array.isArray(body.conversation) ? body.conversation : [],
    }),
  });
  const response = await searchPost(internalRequest as NextRequest);
  const responseBody = await response.json().catch(() => ({ error: "Xedrion AI could not process this request." }));
  return NextResponse.json(responseBody, { status: response.status });
}
