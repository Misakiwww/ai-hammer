#!/usr/bin/env node
/**
 * Generic Source 1 VMF & Asset Static Integrity Triage Radar.
 * Zero gamemode or workspace-layout hardcoding; operates on any `--vmf <path>` (and optional `--assets <dir>`).
 *
 * Reports:
 *  - Empty brush entities (dry-run triage via `repairEmptyBrushEntities`)
 *  - Oversized `func_viscluster` entities (dry-run triage via `auditAndPruneOversizedVisclusters`)
 *  - `logic_auto` startup outputs targeting doors / buttons / core mechanisms (for human review)
 *  - Artifact runtime & VScript audit (`discoverArtifactsAndAnchors`)
 *  - Embedded audio / StudioMDL integrity (`auditAndRepairAudioDirectory`, `auditSoundscapesParticlesAndModels`) when `--assets` is given
 */

import fs from "node:fs";
import path from "node:path";
import { parseVmf } from "../src/vmf-lossless.mjs";
import { discoverArtifactsAndAnchors } from "../src/source-artifact-runtime.mjs";
import { auditAndRepairAudioDirectory, auditSoundscapesParticlesAndModels } from "../src/source-porting-extensions.mjs";
import { repairEmptyBrushEntities } from "../src/porting/empty-brush-repair.mjs";
import { auditAndPruneOversizedVisclusters } from "../src/porting/vvis-geometry-optimizer.mjs";

const AUTO_DOOR_OR_MECH_CLASSES = new Set([
  "func_door",
  "func_door_rotating",
  "func_movelinear",
  "func_button",
  "func_rot_button",
  "func_breakable",
  "trigger_hurt",
  "trigger_teleport",
]);

function parseArgs(argv) {
  const args = { vmf: null, assets: null, json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vmf" && argv[i + 1]) args.vmf = argv[++i];
    else if (a === "--assets" && argv[i + 1]) args.assets = argv[++i];
    else if (a === "--json") args.json = true;
    else if (!a.startsWith("--") && !args.vmf) args.vmf = a;
  }
  return args;
}

export function auditLogicAutoStartupTriggers(vmfInput) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const byName = new Map();
  const logicAutos = [];

  for (const ent of parsed.entities) {
    let id = "";
    let classname = "";
    let targetname = "";
    const connections = [];
    for (const c of ent.children ?? []) {
      if (c.kind === "pair") {
        const k = c.key.toLowerCase();
        if (k === "id") id = c.value;
        else if (k === "classname") classname = c.value.trim().toLowerCase();
        else if (k === "targetname") targetname = c.value.trim();
      } else if (c.kind === "block" && c.name === "connections") {
        for (const conn of c.children ?? []) {
          if (conn.kind !== "pair") continue;
          const sep = conn.value.includes("\x1b") ? "\x1b" : ",";
          const parts = conn.value.split(sep);
          connections.push({
            output: conn.key,
            target: (parts[0] || "").trim(),
            input: (parts[1] || "").trim(),
            param: (parts[2] || "").trim(),
            delay: Number(parts[3] || 0) || 0,
          });
        }
      }
    }
    if (targetname) {
      const key = targetname.toLowerCase();
      if (!byName.has(key)) byName.set(key, []);
      byName.get(key).push({ id, classname, targetname });
    }
    if (classname === "logic_auto") {
      logicAutos.push({ id, targetname, connections });
    }
  }

  const startupMechanismTriggers = [];
  for (const la of logicAutos) {
    for (const c of la.connections) {
      const targets = byName.get(c.target.toLowerCase()) ?? [];
      const matched = targets.filter((t) => AUTO_DOOR_OR_MECH_CLASSES.has(t.classname));
      if (matched.length > 0) {
        startupMechanismTriggers.push({
          logicAutoId: la.id,
          output: c.output,
          target: c.target,
          targetClasses: [...new Set(matched.map((t) => t.classname))],
          input: c.input,
          param: c.param,
          delay: c.delay,
        });
      }
    }
  }
  return { logicAutoCount: logicAutos.length, startupMechanismTriggers };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.vmf) {
    console.error("Usage: node scripts/triage-map-integrity.mjs --vmf <map.vmf> [--assets <assetsDir>] [--json]");
    process.exit(1);
  }
  const vmfPath = path.resolve(args.vmf);
  if (!fs.existsSync(vmfPath)) {
    console.error(`VMF not found: ${vmfPath}`);
    process.exit(1);
  }
  const vmfBuf = fs.readFileSync(vmfPath);
  const vmfText = vmfBuf.toString("utf8");
  const assetsDir = args.assets ? path.resolve(args.assets) : null;

  const emptyBrushAudit = repairEmptyBrushEntities(vmfText, { dryRun: true });
  const visclusterAudit = auditAndPruneOversizedVisclusters(vmfText, { dryRun: true });
  const logicAutoAudit = auditLogicAutoStartupTriggers(vmfBuf);
  const runtimeAudit = discoverArtifactsAndAnchors(vmfBuf, { vscriptDir: assetsDir });

  const report = {
    schema: "source1-map-integrity-triage-v1",
    vmfPath,
    emptyBrushAudit: {
      strippableCount: emptyBrushAudit.strippedIds.length,
      rebuildableCount: emptyBrushAudit.rebuiltIds.length,
      remainingEmptyCount: emptyBrushAudit.remainingEmptyIds.length,
      skippedOriginIds: emptyBrushAudit.skippedOriginIds,
    },
    visclusterAudit: {
      totalVisclusters: visclusterAudit.totalVisclusters,
      oversized: visclusterAudit.oversized,
    },
    logicAutoAudit,
    runtimeSummary: runtimeAudit.summary,
    unresolvedVscriptFunctions: runtimeAudit.unresolvedVscriptFunctions,
  };

  if (assetsDir && fs.existsSync(assetsDir)) {
    report.audioAudit = auditAndRepairAudioDirectory(assetsDir, { dryRun: true });
    report.assetIntegrity = auditSoundscapesParticlesAndModels(assetsDir);
  }

  console.log(JSON.stringify(report, null, 2));
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
if (isDirectRun) {
  main();
}
