import test from "node:test";
import assert from "node:assert/strict";
import {
  CV_EXTRACTION_SCHEMA_VERSION,
  buildCvExtractionRepairPrompt,
  extractJsonObjectText,
  isEmptyCvExtraction,
  parseCvExtractionAnswer,
  validateAndNormalizeCvExtraction,
} from "../lib/cv-extraction-contract.ts";

test("contract version is the agreed hireuo-cv-extraction/v1", () => {
  assert.equal(CV_EXTRACTION_SCHEMA_VERSION, "hireuo-cv-extraction/v1");
});

test("parses a complete extraction with multiple jobs/education/certs/projects", () => {
  const result = parseCvExtractionAnswer(
    JSON.stringify({
      schemaVersion: "hireuo-cv-extraction/v1",
      fullName: "Ada Lovelace",
      email: "ada@example.com",
      phone: null,
      workExperience: [
        { company: "Acme", title: "Senior Engineer", startDate: "2021-01", endDate: null, isCurrent: true, technologies: ["Node.js"] },
        { company: "Beta", title: "Engineer", startDate: "2018", endDate: "2020-12", isCurrent: false },
        { title: "Missing company dropped" },
      ],
      education: [
        { institution: "University of Lagos", degree: "BSc", startDate: "2014", endDate: "2018" },
        { institution: "MIT", degree: "MSc", startDate: "2019", endDate: "2021" },
      ],
      skills: [{ name: "Node.js", category: "Technical", proficiency: null }],
      certifications: [{ name: "AWS SA", issuer: "Amazon", issueDate: "2022-05" }],
      projects: [{ name: "Payments API" }],
      yearsExperience: 7,
    }),
  );
  assert.equal(result.ok, true);
  const data = result.data;
  assert.equal(data.schemaVersion, "hireuo-cv-extraction/v1");
  assert.equal(data.workExperience.length, 2);
  assert.equal(data.education.length, 2);
  assert.equal(data.certifications.length, 1);
  assert.equal(data.projects.length, 1);
  assert.equal(data.yearsExperience, 7);
});

test("fresh graduate with no employment is a valid extraction", () => {
  const result = parseCvExtractionAnswer(
    JSON.stringify({
      fullName: "New Graduate",
      email: null,
      phone: null,
      workExperience: [],
      education: [{ institution: "State University", degree: "BSc" }],
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.data.workExperience.length, 0);
});

test("normalizes benign type variance", () => {
  const result = parseCvExtractionAnswer(
    JSON.stringify({
      fullName: "Grace Hopper",
      yearsExperience: "9 years",
      workExperience: [
        {
          company: "Navy",
          startDate: 2014,
          endDate: "Present",
          isCurrent: "yes",
          technologies: "COBOL, Compilers",
        },
      ],
      skills: ["COBOL"],
      languages: ["English"],
      unknownExtra: "ignored",
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.data.yearsExperience, 9);
  assert.equal(result.data.workExperience[0].isCurrent, true);
  assert.deepEqual(result.data.workExperience[0].technologies, ["COBOL", "Compilers"]);
  assert.equal(result.data.skills[0].name, "COBOL");
  assert.equal(result.data.languages[0].name, "English");
  assert.equal("unknownExtra" in result.data, false);
});

test("accepts Markdown-wrapped JSON and prose around the object", () => {
  const fenced = parseCvExtractionAnswer(
    "Here is the extraction:\n```json\n" +
      JSON.stringify({ schemaVersion: "hireuo-cv-extraction/v1", fullName: "Alan Turing", summary: "Mathematician." }) +
      "\n```",
  );
  assert.equal(fenced.ok, true);
  assert.equal(fenced.data.fullName, "Alan Turing");

  const prose = parseCvExtractionAnswer(
    'Result: {"fullName":"Ada","summary":"Engineer."} done',
  );
  assert.equal(prose.ok, true);
  assert.equal(prose.data.fullName, "Ada");
});

test("detects truncated JSON instead of guessing", () => {
  const result = parseCvExtractionAnswer('{"fullName":"Ada","workExperience":[{"company":"Ac');
  assert.equal(result.ok, false);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.errors, ["truncated_json"]);
});

test("rejects malformed JSON, non-objects and unsupported versions", () => {
  assert.equal(parseCvExtractionAnswer("{broken").ok, false);
  assert.equal(parseCvExtractionAnswer("no json here").ok, false);
  const wrongVersion = parseCvExtractionAnswer(
    JSON.stringify({ schemaVersion: "hireuo-cv-extraction/v99", fullName: "Future" }),
  );
  assert.equal(wrongVersion.ok, false);
  assert.match(wrongVersion.errors[0], /unsupported_schema_version/);
  assert.equal(validateAndNormalizeCvExtraction([1, 2]).ok, false);
  assert.equal(validateAndNormalizeCvExtraction("x").ok, false);
});

test("empty extraction is reported for repair, all-null is detectable", () => {
  const result = parseCvExtractionAnswer(JSON.stringify({ workExperience: [], skills: [] }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ["empty_extraction"]);
  assert.equal(isEmptyCvExtraction({ fullName: null, workExperience: [] }), true);
  assert.equal(isEmptyCvExtraction({ fullName: "Ada", workExperience: [] }), false);
});

test("extractJsonObjectText skips prose braces and keeps braces inside strings", () => {
  const found = extractJsonObjectText('Note {see below} {"fullName":"Ada","summary":"has } brace"} end');
  assert.equal(found.truncated, false);
  assert.ok(found.text.includes('"Ada"'));
  const truncated = extractJsonObjectText('{"fullName":"Ada"');
  assert.equal(truncated.text, null);
  assert.equal(truncated.truncated, true);
});

test("repair prompt carries only validation errors", () => {
  const prompt = buildCvExtractionRepairPrompt(["truncated_json"]);
  assert.match(prompt, /truncated_json/);
  assert.match(prompt, /ONLY the JSON object/);
});
