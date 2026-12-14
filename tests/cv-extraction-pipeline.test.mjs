import test from "node:test";
import assert from "node:assert/strict";
import { runCvExtraction } from "../lib/cv-extraction.ts";

const originalFetch = globalThis.fetch;
const originalInfo = console.info;
const originalError = console.error;

function sseResponse(events) {
  return new Response(events.join("\n\n") + "\n\n", {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function extraction() {
  return {
    schemaVersion: "hireuo-cv-extraction/v1",
    fullName: "Ada Lovelace",
    headline: null,
    email: null,
    phone: null,
    country: null,
    state: null,
    city: null,
    location: null,
    linkedinUrl: null,
    githubUrl: null,
    portfolioUrl: null,
    websiteUrl: null,
    otherLinks: [],
    summary: "Candidate summary based on the CV.",
    careerObjective: null,
    specializations: [],
    yearsExperience: null,
    workExperience: [],
    education: [],
    skills: [],
    certifications: [],
    projects: [],
    languages: [],
    awards: [],
    activities: [],
  };
}

test("Groq GPT-OSS CV extraction uses strict schema output and validates the canonical result", async () => {
  const previous = {
    groqKey: process.env.GROQ_API_KEY,
    groqModel: process.env.GROQ_MODEL,
    openRouterKey: process.env.OPENROUTER_API_KEY,
    geminiKey: process.env.GEMINI_API_KEY,
    selfHostedUrl: process.env.XEDRION_MODEL_BASE_URL,
  };
  process.env.GROQ_API_KEY = "test-provider-key";
  process.env.GROQ_MODEL = "openai/gpt-oss-120b";
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.XEDRION_MODEL_BASE_URL;

  const logs = [];
  const requests = [];
  console.info = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(extraction()) } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ]);
  };

  try {
    const result = await runCvExtraction({
      cvText: "Synthetic safe test CV; no personal document is used.",
      requestId: "test-request-123",
      documentId: "00000000-0000-4000-8000-000000000001",
    });

    assert.equal(result.ok, true);
    assert.equal(result.provider, "groq");
    assert.equal(result.model, "openai/gpt-oss-120b");
    assert.equal(result.data.fullName, "Ada Lovelace");
    assert.equal(result.diagnostics.schemaValidated, true);
    assert.equal(result.diagnostics.jsonParsed, true);
    assert.equal(result.diagnostics.attempts.length, 1);
    assert.equal(result.diagnostics.attempts[0].phase, "initial");
    assert.equal(result.diagnostics.attempts[0].responseShape.populatedScalarCount, 2);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].max_tokens, 12_000);
    assert.deepEqual(requests[0].response_format, {
      type: "json_schema",
      json_schema: {
        name: "hireuo_cv_extraction_v1",
        strict: true,
        schema: requests[0].response_format.json_schema.schema,
      },
    });
    const schema = requests[0].response_format.json_schema.schema;
    assert.deepEqual(schema.required, Object.keys(schema.properties));
    assert.equal(schema.additionalProperties, false);
    for (const [key, value] of Object.entries(schema.properties)) {
      if (value.type === "array" && value.items.type === "object") {
        assert.deepEqual(value.items.required, Object.keys(value.items.properties), key);
        assert.equal(value.items.additionalProperties, false, key);
      }
    }
    assert.ok(logs.some((line) => line.includes('"stage":"provider_response_received"')));
    assert.ok(logs.every((line) => !line.includes("Synthetic safe test CV")));
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.error = originalError;
    for (const [key, value] of Object.entries({
      GROQ_API_KEY: previous.groqKey,
      GROQ_MODEL: previous.groqModel,
      OPENROUTER_API_KEY: previous.openRouterKey,
      GEMINI_API_KEY: previous.geminiKey,
      XEDRION_MODEL_BASE_URL: previous.selfHostedUrl,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("preserves safe initial and repair diagnostics for an empty extraction", async () => {
  const previous = {
    groqKey: process.env.GROQ_API_KEY,
    groqModel: process.env.GROQ_MODEL,
    openRouterKey: process.env.OPENROUTER_API_KEY,
    geminiKey: process.env.GEMINI_API_KEY,
    selfHostedUrl: process.env.XEDRION_MODEL_BASE_URL,
  };
  process.env.GROQ_API_KEY = "test-provider-key";
  process.env.GROQ_MODEL = "openai/gpt-oss-120b";
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.XEDRION_MODEL_BASE_URL;

  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  const originalError = console.error;
  console.info = () => {};
  console.error = () => {};
  globalThis.fetch = async () => {
    const empty = extraction();
    empty.fullName = null;
    empty.summary = null;
    return sseResponse([
      `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(empty) } }] })}`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}`,
      "data: [DONE]",
    ]);
  };

  try {
    const result = await runCvExtraction({
      cvText: "Synthetic safe test CV; no personal document is used.",
      requestId: "empty-response-test",
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "extraction_validation_failed");
    assert.deepEqual(result.errors, ["empty_extraction"]);
    assert.equal(result.diagnostics.attempts.length, 2);
    assert.deepEqual(result.diagnostics.attempts.map((attempt) => attempt.phase), ["initial", "repair"]);
    assert.ok(result.diagnostics.attempts.every((attempt) =>
      attempt.responseShape?.populatedScalarCount === 0 &&
      Object.values(attempt.responseShape.listCounts).every((count) => count === 0),
    ));
    assert.ok(!JSON.stringify(result.diagnostics).includes("Ada Lovelace"));
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    console.error = originalError;
    for (const [key, value] of Object.entries({
      GROQ_API_KEY: previous.groqKey,
      GROQ_MODEL: previous.groqModel,
      OPENROUTER_API_KEY: previous.openRouterKey,
      GEMINI_API_KEY: previous.geminiKey,
      XEDRION_MODEL_BASE_URL: previous.selfHostedUrl,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
