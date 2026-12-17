import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateLocalizedSign,
  evaluateOfflineViewport,
  classifyScriptAndMechanismRisk,
} from "../src/optional/decision-quality-gate.mjs";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("optional decision-quality-gate degrades cleanly when DECISION_API_KEY is absent", async () => {
  const prev1 = process.env.DECISION_API_KEY;
  const prev2 = process.env.OPENAI_API_KEY;
  try {
    delete process.env.DECISION_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const r1 = await evaluateLocalizedSign({ originalText: "Death Crate", localizedText: "抽签大逃杀" });
    const r2 = await evaluateOfflineViewport({ imageBase64: TINY_PNG_B64 });
    const r3 = await classifyScriptAndMechanismRisk({ scriptName: "test.nut", sourceText: "function f(){}" });
    assert.equal(r1.skipped, true);
    assert.equal(r1.gate, "SKIPPED");
    assert.equal(r2.skipped, true);
    assert.equal(r3.skipped, true);
  } finally {
    if (prev1 !== undefined) process.env.DECISION_API_KEY = prev1;
    if (prev2 !== undefined) process.env.OPENAI_API_KEY = prev2;
  }
});

test("evaluateLocalizedSign, evaluateOfflineViewport, and classifyScriptAndMechanismRisk call /v1/decisions with multimodal input", async () => {
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(body.model, "gemini-decision-1");
    if (body.questions.natural_chinese) {
      return {
        ok: true,
        json: async () => ({
          answers: {
            natural_chinese: { type: "noul", noul: 0.93, confidence: 0.93 },
            readable_no_clip: { type: "noul", noul: 0.91, confidence: 0.91 },
            style_fit: { type: "score", score: 1.9, confidence: 0.9 },
          },
          usage: { total_output_tokens: 0 },
        }),
      };
    }
    if (body.questions.has_missing_texture) {
      return {
        ok: true,
        json: async () => ({
          answers: {
            has_missing_texture: { type: "noul", noul: 0.88, confidence: 0.88 },
            flavor_preserved: { type: "choice", choice: "missing_texture", confidence: 0.98 },
          },
          usage: { total_output_tokens: 0 },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        answers: {
          porting_route: { type: "choice", choice: "needs_manual_port", confidence: 0.94 },
          risk_score: { type: "score", score: 2.0, confidence: 0.92 },
        },
        usage: { total_output_tokens: 0 },
      }),
    };
  };

  const sign = await evaluateLocalizedSign({
    imageBase64: TINY_PNG_B64,
    originalText: "Artifact Room",
    localizedText: "神器库",
    apiBase: "https://example.invalid/v1",
    apiKey: "test-ephemeral-key",
    fetchImpl: mockFetch,
  });
  assert.equal(sign.gate, "PASS");

  const vp = await evaluateOfflineViewport({
    imageBase64: TINY_PNG_B64,
    sceneContext: "courtyard",
    apiBase: "https://example.invalid/v1",
    apiKey: "test-ephemeral-key",
    fetchImpl: mockFetch,
  });
  assert.equal(vp.gate, "FAIL");

  const risk = await classifyScriptAndMechanismRisk({
    scriptName: "mcdz_items.nut",
    sourceText: 'Entities.CreateByClassname("env_explosion")',
    apiBase: "https://example.invalid/v1",
    apiKey: "test-ephemeral-key",
    fetchImpl: mockFetch,
  });
  assert.equal(risk.route, "needs_manual_port");
});
