/**
 * Optional Multimodal Quality Gate Module for `ai-hammer` (`src/optional/decision-quality-gate.mjs`).
 *
 * Strictly optional & zero coupling to core offline VMF/BSP compilation:
 *   - If `DECISION_API_KEY` (or `OPENAI_API_KEY`) is not set, every gate degrades cleanly
 *     with `{ skipped: true, gate: "SKIPPED" }` and never blocks offline porting or tests.
 *   - Uses Google's `gemini-decision-1` (`/v1/decisions`, 0 output tokens, native multimodal)
 *     for three porting-stage quality gates:
 *     1. `evaluateLocalizedSign`: Chinese sign naturalness (anti-translationese), map-style fit, readability.
 *     2. `evaluateOfflineViewport`: Offline viewport/material render check (missing textures, flavor, orientation).
 *     3. `classifyScriptAndMechanismRisk`: Complex `.nut` VScript & anonymous minigame risk routing.
 */

import fs from "node:fs";

export const DEFAULT_DECISION_API_BASE = "";
export const DEFAULT_DECISION_MODEL = "gemini-decision-1";

function resolveGateConfig(overrides = {}) {
  const apiBase = String(
    overrides.apiBase || process.env.DECISION_API_BASE || DEFAULT_DECISION_API_BASE,
  ).replace(/\/+$/, "");
  const apiKey = String(
    overrides.apiKey ?? process.env.DECISION_API_KEY ?? process.env.OPENAI_API_KEY ?? "",
  ).trim();
  const model = String(
    overrides.model || process.env.DECISION_MODEL || DEFAULT_DECISION_MODEL,
  ).trim();
  return { apiBase, apiKey, model };
}

function threeTier(conf, hasHardFail, high = 0.85, low = 0.50) {
  if (hasHardFail) return "FAIL";
  if (!Number.isFinite(conf) || conf < low) return "FAIL";
  return conf >= high ? "PASS" : "REVIEW";
}

async function postDecision({ input, questions, apiBase, apiKey, model, fetchImpl = fetch, timeoutMs = 30000 }) {
  const res = await fetchImpl(`${apiBase}/decisions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, input, questions }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = (await res.text().catch(() => "")).slice(0, 240);
    throw new Error(`Decision API HTTP ${res.status}: ${txt}`);
  }
  return res.json();
}

/**
 * 1. Evaluate localized Chinese map sign image + text for naturalness & map-style fit.
 */
export async function evaluateLocalizedSign({
  imagePath = null,
  imageBase64 = null,
  mimeType = "image/png",
  originalText = "",
  localizedText = "",
  mapTheme = "generic",
  highThreshold = 0.85,
  lowThreshold = 0.50,
  apiBase,
  apiKey,
  model,
  fetchImpl = fetch,
} = {}) {
  const cfg = resolveGateConfig({ apiBase, apiKey, model });
  if (!cfg.apiBase || !cfg.apiKey) {
    return { skipped: true, ok: true, gate: "SKIPPED", reason: !cfg.apiBase ? "DECISION_API_BASE not set" : "DECISION_API_KEY not set" };
  }
  const b64 = imageBase64 || (imagePath ? fs.readFileSync(imagePath).toString("base64") : "");
  const input = [
    {
      type: "text",
      text: `Map theme: ${mapTheme}\nOriginal sign text: ${originalText}\nLocalized Chinese text: ${localizedText}`,
    },
  ];
  if (b64) {
    input.push({ type: "image", data: b64, mime_type: mimeType });
  }
  const data = await postDecision({
    ...cfg,
    input,
    questions: {
      natural_chinese: {
        type: "noul",
        instructions: `Does the localized Chinese text read naturally like native Chinese ${mapTheme && mapTheme !== "generic" ? `${mapTheme} ` : ""}game map signage without stiff translationese?`,
      },
      readable_no_clip: {
        type: "noul",
        instructions: "Is the sign text clearly legible without text clipping, overlap, or visual clash with the map style?",
      },
      style_fit: {
        type: "score",
        instructions: "Rate how well the font, color palette, and wording match the map design.",
        criteria: ["1 - Clashing or stiff translationese", "2 - Acceptable", "3 - Native authentic map feel"],
      },
    },
    fetchImpl,
  });
  const ans = data.answers || {};
  const minConf = Math.min(ans.natural_chinese?.noul ?? 0, ans.readable_no_clip?.noul ?? 0);
  const gate = threeTier(minConf, minConf < lowThreshold, highThreshold, lowThreshold);
  return { skipped: false, ok: gate === "PASS", gate, needs_human_review: gate === "REVIEW", answers: ans, usage: data.usage || null };
}

/**
 * 2. Offline viewport / material render visual check before compiling & uploading.
 */
export async function evaluateOfflineViewport({
  imagePath = null,
  imageBase64 = null,
  mimeType = "image/png",
  sceneContext = "",
  highThreshold = 0.85,
  lowThreshold = 0.50,
  apiBase,
  apiKey,
  model,
  fetchImpl = fetch,
} = {}) {
  const cfg = resolveGateConfig({ apiBase, apiKey, model });
  if (!cfg.apiBase || !cfg.apiKey) {
    return { skipped: true, ok: true, gate: "SKIPPED", reason: !cfg.apiBase ? "DECISION_API_BASE not set" : "DECISION_API_KEY not set" };
  }
  const b64 = imageBase64 || (imagePath ? fs.readFileSync(imagePath).toString("base64") : "");
  if (!b64) {
    return { skipped: false, ok: false, gate: "FAIL", reason: "No image supplied" };
  }
  const data = await postDecision({
    ...cfg,
    input: [
      { type: "text", text: `Offline Source 1 map viewport preview. Context: ${sceneContext}` },
      { type: "image", data: b64, mime_type: mimeType },
    ],
    questions: {
      has_missing_texture: { type: "noul", instructions: "Are any purple-and-black checkerboard missing textures visible?" },
      flavor_preserved: {
        type: "choice",
        instructions: "Assess material & skybox visual fidelity.",
        criteria: {
          clean: "Materials, skybox, and prop alignment look clean and authentic.",
          missing_texture: "Missing purple-black checkerboard textures are visible.",
          style_mismatch: "Skybox, lighting, or prop orientation looks clearly broken or mismatched.",
        },
      },
    },
    fetchImpl,
  });
  const ans = data.answers || {};
  const choice = ans.flavor_preserved?.choice || "clean";
  const hasHardFail = (ans.has_missing_texture?.noul ?? 0) >= 0.5 || choice !== "clean";
  const gate = threeTier(ans.flavor_preserved?.confidence ?? 0, hasHardFail, highThreshold, lowThreshold);
  return { skipped: false, ok: gate === "PASS", gate, needs_human_review: gate === "REVIEW", answers: ans, usage: data.usage || null };
}

/**
 * 3. Classify complex VScript (.nut) or anonymous minigame topology risk for porting triage.
 */
export async function classifyScriptAndMechanismRisk({
  scriptName = "",
  sourceText = "",
  mechanismSummary = "",
  apiBase,
  apiKey,
  model,
  fetchImpl = fetch,
} = {}) {
  const cfg = resolveGateConfig({ apiBase, apiKey, model });
  if (!cfg.apiBase || !cfg.apiKey) {
    return { skipped: true, ok: true, gate: "SKIPPED", reason: !cfg.apiBase ? "DECISION_API_BASE not set" : "DECISION_API_KEY not set" };
  }
  const data = await postDecision({
    ...cfg,
    input: [
      { type: "text", text: `Script: ${scriptName}\nMechanism summary: ${mechanismSummary}\nSource:\n${String(sourceText).slice(0, 6000)}` },
    ],
    questions: {
      porting_route: {
        type: "choice",
        instructions: "Classify the porting complexity of this CS:GO map VScript or minigame.",
        criteria: {
          auto_primitive: "Simple stat/chat/EntFire logic safe for automatic runtime data-table porting.",
          needs_manual_port: "Complex loops, dynamic entity creation, custom state machines, or physics requiring dedicated Lua porting.",
          unused_dead_code: "Unreferenced helper or no-op script that can be ignored safely.",
        },
      },
      risk_score: {
        type: "score",
        instructions: "Rate runtime breakage risk in Garry's Mod.",
        criteria: ["1 - Low risk", "2 - Medium risk, verify in dual-client E2E", "3 - High risk, manual review required"],
      },
    },
    fetchImpl,
  });
  const ans = data.answers || {};
  return {
    skipped: false,
    ok: true,
    route: ans.porting_route?.choice || "needs_manual_port",
    confidence: ans.porting_route?.confidence ?? 0,
    answers: ans,
    usage: data.usage || null,
  };
}
