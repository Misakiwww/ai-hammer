#!/usr/bin/env node
/**
 * CLI runner for Blueprint v3 Lossless BSP LUMP_PAKFILE Optimization (`scripts/optimize-bsp-lossless.mjs`).
 *
 * Usage:
 *   node Source-Editor/ai-hammer/scripts/optimize-bsp-lossless.mjs --map <name> [--dry-run] [--work-root <work-dir>]
 *   node Source-Editor/ai-hammer/scripts/optimize-bsp-lossless.mjs --maps m1,m2,m3 [--deadline-iso 2026-12-30T19:55:00+08:00] [--sync]
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAppId4000StockDedupIndex,
  optimizeMapBspLossless,
} from "../src/porting/bsp-pak-lossless-optimizer.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AI_HAMMER_ROOT = path.resolve(__dirname, "..");
const WORKSPACE_ROOT = path.resolve(AI_HAMMER_ROOT, "..", "..");
const DEFAULT_PORTED_ROOT = path.join(WORKSPACE_ROOT, "Ported-Maps");
const RUNTIME_CORE_PATH = path.join(
  AI_HAMMER_ROOT,
  "runtime",
  "ai_hammer_runtime",
  "lua",
  "autorun",
  "server",
  "ai_hammer_runtime_core.lua",
);
const SAFE_MAP_RE = /^[a-zA-Z0-9_.-]+$/;

export function parseCliArgs(argv) {
  const opts = {
    maps: [],
    portedRoot: DEFAULT_PORTED_ROOT,
    workRoot: process.env.AI_HAMMER_PAK_OPT_WORK_ROOT || path.join(os.tmpdir(), "ai_hammer_pak_opt"),
    dryRun: false,
    sync: false,
    deadlineIso: "",
    minBspSaveMB: 0.25,
    minVramSaveMB: 1.0,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--map") opts.maps.push(String(argv[++i] || "").trim());
    else if (a === "--maps") {
      for (const part of String(argv[++i] || "").split(",")) {
        const t = part.trim();
        if (t) opts.maps.push(t);
      }
    } else if (a === "--ported-root") opts.portedRoot = path.resolve(argv[++i]);
    else if (a === "--work-root") opts.workRoot = path.resolve(argv[++i]);
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--sync") opts.sync = true;
    else if (a === "--deadline-iso") opts.deadlineIso = String(argv[++i] || "").trim();
    else if (a === "--min-bsp-save-mb") opts.minBspSaveMB = Number(argv[++i]);
    else if (a === "--min-vram-save-mb") opts.minVramSaveMB = Number(argv[++i]);
    else throw new Error(`Unknown argument: ${a}`);
  }
  for (const m of opts.maps) {
    if (!SAFE_MAP_RE.test(m) || m.includes("..")) {
      throw new Error(`Invalid map name: '${m}'`);
    }
  }
  if (opts.maps.length === 0) {
    throw new Error("Specify at least one map via --map <name> or --maps <m1,m2,...>");
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv);
  const deadlineMs = opts.deadlineIso ? Date.parse(opts.deadlineIso) : Infinity;
  const stockIndex = buildAppId4000StockDedupIndex();
  const syncScript = path.join(opts.portedRoot, "sync-map-and-runtime.mjs");

  const results = [];
  let haltedByDeadline = false;

  for (const mapName of opts.maps) {
    if (Date.now() >= deadlineMs) {
      haltedByDeadline = true;
      break;
    }
    const mapDir = path.resolve(opts.portedRoot, mapName);
    const rel = path.relative(opts.portedRoot, mapDir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Map path escapes portedRoot: ${mapDir}`);
    }

    const res = optimizeMapBspLossless({
      mapDir,
      mapName,
      runtimeCorePath: RUNTIME_CORE_PATH,
      stockIndex,
      workRoot: opts.workRoot,
      minBspSaveMB: opts.minBspSaveMB,
      minVramSaveMB: opts.minVramSaveMB,
      dryRun: opts.dryRun,
    });

    if (!opts.dryRun && opts.sync && res.status === "OPTIMIZED") {
      if (Date.now() >= deadlineMs) {
        // Still finish 5-way sync for the map we ALREADY updated on disk so all 5 endpoints stay atomic!
      }
      const sr = spawnSync(process.execPath, [syncScript, "--map", mapName, "--changelevel"], {
        encoding: "utf8",
        windowsHide: true,
      });
      res.syncOk = sr.status === 0;
      if (sr.status !== 0) {
        res.syncError = (sr.stderr || sr.stdout || "").trim().slice(-400);
        results.push(res);
        throw new Error(`FIVE_WAY_SYNC_FAILED (${mapName}): ${res.syncError}`);
      }
    }
    results.push(res);
  }

  const totalSavedMB = +results
    .filter((r) => r.status === "OPTIMIZED" || r.status === "DRY_RUN_ELIGIBLE")
    .reduce((acc, r) => acc + (r.savedMB ?? r.estBspSaveMB ?? 0), 0)
    .toFixed(2);
  const totalVramSavedMB = +results
    .filter((r) => r.status === "OPTIMIZED" || r.status === "DRY_RUN_ELIGIBLE")
    .reduce((acc, r) => acc + (r.vramSavedMB ?? 0), 0)
    .toFixed(2);

  console.log(JSON.stringify({
    ok: true,
    dryRun: opts.dryRun,
    haltedByDeadline,
    stockFirstHitCount: stockIndex.firstHitCount,
    stockConflictVetoCount: stockIndex.conflictVetoCount,
    processedCount: results.length,
    optimizedCount: results.filter((r) => r.status === "OPTIMIZED" || r.status === "DRY_RUN_ELIGIBLE").length,
    totalSavedMB,
    totalVramSavedMB,
    results,
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
