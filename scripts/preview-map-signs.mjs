#!/usr/bin/env node
/**
 * W5: Pre-pack Jailbreak sign & entity text localization preview generator.
 * NEVER modifies or packs the BSP — produces a side-by-side preview manifest
 * and Markdown review sheet for human approval first.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverSignVtfCandidates, extractVmfEntityTexts } from "../src/source-map-localization.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "..", "..", "..");
const GLOSSARY_PATH = path.resolve(__dirname, "..", "data", "jailbreak-localization-glossary.json");

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--map" && argv[i + 1]) args.map = argv[++i];
    else if (argv[i] === "--map-dir" && argv[i + 1]) args.mapDir = argv[++i];
  }
  return args;
}

function lookupTerm(raw, glossary) {
  const lower = String(raw || "").trim().toLowerCase();
  if (glossary.terms[lower]) return glossary.terms[lower];
  const keys = Object.keys(glossary.terms).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (k.length >= 3 && lower.includes(k)) return glossary.terms[k];
  }
  return String(raw || "").trim();
}

function suggestTranslation(rawText, glossary) {
  const trimmed = String(rawText || "").trim();
  const lower = trimmed.toLowerCase();
  if (glossary.terms[lower]) {
    return { suggested: glossary.terms[lower], matchedTerm: lower, needsHumanPolish: false };
  }
  // 1. Pattern rules (countdowns, bomb timers, minigame announcements)
  for (const pat of glossary.patterns || []) {
    const re = new RegExp(pat.regex, "i");
    const m = trimmed.match(re);
    if (m) {
      let out = pat.replace.replace(/\$(\d+)/g, (_, idx) => m[Number(idx)] ?? "");
      out = out.replace(/\{term:([^}]+)\}/g, (_, inner) => lookupTerm(inner, glossary));
      return { suggested: out.trim(), matchedTerm: `pattern:${pat.regex}`, needsHumanPolish: false };
    }
  }
  // 2. Longest phrase match
  const keys = Object.keys(glossary.terms).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (k.length >= 3 && lower.includes(k)) {
      return { suggested: `${glossary.terms[k]}（原文：${trimmed}）`, matchedTerm: k, needsHumanPolish: true };
    }
  }
  return { suggested: `（待人工确认：${trimmed}）`, matchedTerm: null, needsHumanPolish: true };
}

function main() {
  const { map, mapDir: mapDirArg } = parseArgs(process.argv);
  if (!map) {
    console.error("Usage: node preview-map-signs.mjs --map <mapName> [--map-dir <dir>]");
    process.exit(1);
  }
  const glossary = JSON.parse(fs.readFileSync(GLOSSARY_PATH, "utf8"));
  const mapDir = mapDirArg
    ? path.resolve(mapDirArg)
    : path.join(process.env.AI_HAMMER_PORTED_ROOT || path.join(WORKSPACE_ROOT, "Ported-Maps"), map);
  const vmfPath = fs.existsSync(path.join(mapDir, `${map}.vmf`))
    ? path.join(mapDir, `${map}.vmf`)
    : path.join(mapDir, `${map}.decompiled.vmf`);
  const assetsDir = path.join(mapDir, "assets");
  const outDir = path.join(mapDir, "sign_preview");
  fs.mkdirSync(outDir, { recursive: true });

  const extractedRes = fs.existsSync(vmfPath)
    ? extractVmfEntityTexts(fs.readFileSync(vmfPath, "utf8"))
    : { entries: [] };
  const entityTexts = Array.isArray(extractedRes) ? extractedRes : (extractedRes.entries || []);
  const signRes = fs.existsSync(assetsDir) ? discoverSignVtfCandidates(assetsDir) : { candidates: [] };
  const signVtfs = Array.isArray(signRes) ? signRes : (signRes.candidates || []);

  const textItems = entityTexts.map((item, idx) => {
    const orig = item.originalText || item.text || item.value || "";
    const sug = suggestTranslation(orig, glossary);
    return {
      id: `TXT_${idx + 1}`,
      entityId: item.entityId || item.id || "",
      classname: item.classname || "",
      key: item.output || item.key || "message",
      original: orig,
      suggested: sug.suggested,
      matchedTerm: sug.matchedTerm,
      needsHumanPolish: sug.needsHumanPolish,
      approval: "PENDING_HUMAN_APPROVAL",
    };
  });

  const vtfItems = signVtfs.map((v, idx) => {
    const rel = typeof v === "string" ? v : v.relPath || v.path || String(v);
    const base = path.basename(rel, ".vtf").replace(/[_-]+/g, " ");
    const sug = suggestTranslation(base, glossary);
    return {
      id: `SIGN_${idx + 1}`,
      vtfPath: rel,
      inferredLabel: base,
      suggested: sug.suggested,
      matchedTerm: sug.matchedTerm,
      needsHumanPolish: sug.needsHumanPolish,
      approval: "PENDING_HUMAN_APPROVAL",
    };
  });

  const manifest = {
    schema: "ai-hammer-sign-preview-v1",
    map,
    generatedAt: new Date().toISOString(),
    glossaryPath: GLOSSARY_PATH,
    bspModified: false,
    approvalStatus: "PENDING_HUMAN_APPROVAL",
    counts: { entityTexts: textItems.length, signVtfs: vtfItems.length },
    entityTexts: textItems,
    signVtfs: vtfItems,
  };

  const manifestPath = path.join(outDir, "sign_review_manifest.json");
  const mdPath = path.join(outDir, "sign_review.md");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  const lines = [
    `# ${map} 标牌与文本汉化打包前预审表`,
    "",
    `- 状态：**待人工审核（未修改 BSP）**`,
    `- 词库基准：\`Source-Editor/ai-hammer/data/jailbreak-localization-glossary.json\``,
    `- 实体文本数：${textItems.length} ｜ 标牌贴图候选数：${vtfItems.length}`,
    "",
    "## 一、地图实体文本（game_text / point_worldtext 等）",
    "",
    "| 编号 | 实体类 | 原文 | 拟用越狱中文 | 状态 |",
    "|---|---|---|---|---|",
    ...(textItems.length
      ? textItems.map((t) => `| ${t.id} | \`${t.classname}\` | ${t.original.replace(/\|/g, "\\|")} | ${t.suggested.replace(/\|/g, "\\|")} | 待确认 |`)
      : ["| - | - | （无英文实体文本） | - | - |"]),
    "",
    "## 二、标牌贴图候选（VTF）",
    "",
    "| 编号 | VTF 路径 | 推测原标牌 | 拟用越狱中文 | 状态 |",
    "|---|---|---|---|---|",
    ...(vtfItems.length
      ? vtfItems.map((v) => `| ${v.id} | \`${v.vtfPath}\` | ${v.inferredLabel} | ${v.suggested.replace(/\|/g, "\\|")} | 待确认 |`)
      : ["| - | - | （未发现标牌 VTF 候选） | - | - |"]),
    "",
  ];
  fs.writeFileSync(mdPath, lines.join("\n"), "utf8");
  console.log("SIGN_PREVIEW_WRITTEN:", manifestPath);
  console.log("SIGN_REVIEW_MD:", mdPath);
  console.log("COUNTS:", manifest.counts);
}

main();
