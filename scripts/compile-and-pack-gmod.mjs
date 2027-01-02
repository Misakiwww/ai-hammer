#!/usr/bin/env node
/**
 * Unified GMod map compile, lighting-integrity gate, entity telemetry,
 * dead-file pakfile pruning, and LZMA bspzip -repack -compress runner.
 *
 * Usage:
 *   node scripts/compile-and-pack-gmod.mjs --map-dir <dir> --map <name> [--onlyents] [--no-compress] [--sync-gmod]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  DEFAULT_COMPILER_CPU_CAP_RATIO,
  appendCompilerThreadArgs,
  auditUncompressedBspLightingAndEntities,
  collectCleanPackEntries,
  packAndCompressBsp,
  prepareGmodCompileDir,
  resolveCompilerThreadLimit,
  validateDemoteSidecarForVmf,
  writePackListFile,
} from "../src/source-porting-pipeline.mjs";
import {
  convertWorldClipSolidsToNodraw,
  findSolidIdsNearPointfile,
  promoteFuncDetailSolidsToWorld,
} from "../src/source-porting-extensions.mjs";
import { discoverSteamLibraries, resolveGameSubpath } from "../src/steam-paths.mjs";

const MAX_LEAK_HEAL_ITERS = 8;

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function parseArgs(argv) {
  const args = {
    onlyents: false,
    compress: true,
    syncGmod: false,
    cpuCap: DEFAULT_COMPILER_CPU_CAP_RATIO,
    threads: null,
    lowPriority: true,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--map-dir") args.mapDir = argv[++i];
    else if (a === "--map") args.mapName = argv[++i];
    else if (a === "--compile-dir") args.compileDir = argv[++i];
    else if (a === "--gmod-root") args.gmodRoot = argv[++i];
    else if (a === "--css-root") args.cssRoot = argv[++i];
    else if (a === "--threads") args.threads = Number(argv[++i]);
    else if (a === "--cpu-cap") args.cpuCap = Number(argv[++i]);
    else if (a === "--no-low-priority") args.lowPriority = false;
    else if (a === "--onlyents") args.onlyents = true;
    else if (a === "--no-compress") args.compress = false;
    else if (a === "--sync-gmod") args.syncGmod = true;
  }
  return args;
}

function runStage(exe, stageArgs, label) {
  const t0 = Date.now();
  const r = spawnSync(exe, stageArgs, { encoding: "utf8", windowsHide: true });
  const sec = Number(((Date.now() - t0) / 1000).toFixed(1));
  if (r.status !== 0) {
    throw new Error(`${label} failed (exit=${r.status}, ${sec}s):\n${r.stderr || r.stdout}`);
  }
  return { label, sec, stdout: r.stdout || "" };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.mapDir || !args.mapName) {
    console.error("Usage: compile-and-pack-gmod.mjs --map-dir <dir> --map <name> [--onlyents] [--no-compress] [--sync-gmod]");
    process.exit(2);
  }
  const mapDir = path.resolve(args.mapDir);
  const assetsDir = path.join(mapDir, "assets");
  const compileDir = path.resolve(args.compileDir || path.join(mapDir, "_compile_gmod"));
  const gmodRoot = args.gmodRoot || process.env.GMOD_ROOT || resolveGameSubpath("GarrysMod");
  const detectedCss = resolveGameSubpath("Counter-Strike Source");
  const cssRoot = args.cssRoot || process.env.CSS_ROOT || (fs.existsSync(detectedCss) ? detectedCss : null);
  const binDir = path.join(gmodRoot, "bin");

  const srcVmf = path.join(mapDir, `${args.mapName}.vmf`);
  const workVmf = path.join(compileDir, `${args.mapName}.vmf`);
  const rawBsp = path.join(compileDir, `${args.mapName}.bsp`);
  const packedBsp = path.join(compileDir, `${args.mapName}_packed.bsp`);
  const finalBsp = path.join(mapDir, `${args.mapName}.bsp`);

  const prep = prepareGmodCompileDir({ compileDir, assetsDir, gmodRoot, cssRoot });
  fs.copyFileSync(srcVmf, workVmf);

  const threadLimit = resolveCompilerThreadLimit({
    cpuCapRatio: args.cpuCap,
    explicitThreads: args.threads,
  });
  const compilerThreads = { ...threadLimit, lowPriority: args.lowPriority };

  const timings = {};
  const leakSelfHeal = {
    iterations: 0,
    sidecarStatus: "absent",
    promotedFuncDetailSolidIds: [],
    convertedWorldClipSolidIds: [],
    steps: [],
  };
  const tAll = Date.now();
  if (args.onlyents) {
    if (!fs.existsSync(rawBsp)) {
      throw new Error(`ONLYENTS_RAW_BSP_MISSING: Cannot run vbsp -onlyents without uncompressed raw BSP at ${rawBsp}. Run a full compile first.`);
    }
    const s = runStage(path.join(binDir, "vbsp.exe"), ["-onlyents", "-game", compileDir, workVmf], "vbsp -onlyents");
    timings.vbsp = s.sec;
  } else {
    // Load demote sidecar once at entry and verify vmfSha256 (Fail-Closed on stale sidecar)
    const sidecarPath = path.join(mapDir, `demote_sidecar_${args.mapName}.json`);
    let sidecarActive = false;
    let remainingDemotedIds = [];
    if (fs.existsSync(sidecarPath)) {
      try {
        const sc = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
        const validated = validateDemoteSidecarForVmf(sc, fs.readFileSync(srcVmf, "utf8"), args.mapName);
        sidecarActive = validated.active;
        remainingDemotedIds = validated.solidIds;
        leakSelfHeal.sidecarStatus = validated.status;
      } catch {
        leakSelfHeal.sidecarStatus = "parse_error_ignored";
      }
    }

    let vbspSecTotal = 0;
    let lastVbspStdout = "";
    let sealed = false;
    for (let iter = 0; iter <= MAX_LEAK_HEAL_ITERS; iter++) {
      const s1 = runStage(path.join(binDir, "vbsp.exe"), ["-game", compileDir, workVmf], iter === 0 ? "vbsp" : `vbsp (heal #${iter})`);
      vbspSecTotal += s1.sec;
      lastVbspStdout = s1.stdout;
      if (!/\*{4}\s*leaked\s*\*{4}/i.test(s1.stdout)) {
        sealed = true;
        break;
      }
      if (iter === MAX_LEAK_HEAL_ITERS) {
        break;
      }
      const linPath = path.join(compileDir, `${args.mapName}.lin`);
      if (!fs.existsSync(linPath)) {
        throw new Error(`VBSP reported a leak but pointfile ${linPath} was not generated!\n${s1.stdout.slice(-1500)}`);
      }
      const linText = fs.readFileSync(linPath, "utf8");
      const curVmfText = fs.readFileSync(workVmf, "utf8");
      let nextVmfText = null;
      let stepRecord = null;

      // Branch (a): in-place promote demoted func_detail solids touching the leak polyline back to world
      if (sidecarActive && remainingDemotedIds.length > 0) {
        const nearDemoted = findSolidIdsNearPointfile(curVmfText, linText, {
          candidateSolidIds: remainingDemotedIds,
          radius: 24,
        });
        if (nearDemoted.length > 0) {
          const prom = promoteFuncDetailSolidsToWorld(curVmfText, nearDemoted);
          if (prom.promotedIds.length > 0) {
            nextVmfText = prom.vmfText;
            const promSet = new Set(prom.promotedIds);
            remainingDemotedIds = remainingDemotedIds.filter((id) => !promSet.has(id));
            leakSelfHeal.promotedFuncDetailSolidIds.push(...prom.promotedIds);
            stepRecord = { iter: iter + 1, action: "promote_func_detail_to_world", solidIds: prom.promotedIds };
          }
        }
      }

      // Branch (b): in-place convert world-owned pure TOOLS/*CLIP* solids touching the leak polyline to TOOLS/TOOLSNODRAW
      if (!nextVmfText) {
        const nearAny = findSolidIdsNearPointfile(curVmfText, linText, { radius: 24 });
        if (nearAny.length > 0) {
          const conv = convertWorldClipSolidsToNodraw(curVmfText, nearAny);
          if (conv.convertedIds.length > 0) {
            nextVmfText = conv.vmfText;
            leakSelfHeal.convertedWorldClipSolidIds.push(...conv.convertedIds);
            stepRecord = { iter: iter + 1, action: "convert_world_clip_to_nodraw", solidIds: conv.convertedIds };
          }
        }
      }

      if (!nextVmfText || !stepRecord) {
        throw new Error(`VBSP reported a leak and bounded in-place self-heal found no eligible candidate (steps=${JSON.stringify(leakSelfHeal.steps)}):\n${s1.stdout.slice(-1500)}`);
      }

      fs.writeFileSync(workVmf, nextVmfText, "utf8");
      fs.writeFileSync(srcVmf, nextVmfText, "utf8");
      if (sidecarActive) {
        fs.writeFileSync(sidecarPath, JSON.stringify({
          schema: "ai-hammer-demote-sidecar-v1",
          map: args.mapName,
          vmfSha256: sha256Text(nextVmfText),
          demotedSolidIds: remainingDemotedIds,
        }, null, 2), "utf8");
      }
      leakSelfHeal.iterations++;
      leakSelfHeal.steps.push(stepRecord);
    }
    timings.vbsp = Number(vbspSecTotal.toFixed(1));
    if (!sealed) {
      throw new Error(`VBSP still leaked after ${MAX_LEAK_HEAL_ITERS} bounded self-heal iterations (steps=${JSON.stringify(leakSelfHeal.steps)}):\n${lastVbspStdout.slice(-1500)}`);
    }
    const vvisArgs = appendCompilerThreadArgs(["-game", compileDir, rawBsp], threadLimit, { lowPriority: args.lowPriority });
    const s2 = runStage(path.join(binDir, "vvis.exe"), vvisArgs, "vvis");
    timings.vvis = s2.sec;
    const vradArgs = appendCompilerThreadArgs(["-both", "-final", "-extrasky", "16", "-game", compileDir, rawBsp], threadLimit, { lowPriority: args.lowPriority });
    const s3 = runStage(path.join(binDir, "vrad.exe"), vradArgs, "vrad");
    timings.vrad = s3.sec;
  }

  // Lighting integrity gate & factual entity telemetry (BEFORE LZMA compression!)
  const rawBspBuf = fs.readFileSync(rawBsp);
  const audit = auditUncompressedBspLightingAndEntities(rawBspBuf);
  if (!audit.ok) {
    throw new Error(`LIGHTING_INTEGRITY_GATE FAILED: ${JSON.stringify(audit.lighting)}`);
  }

  // Lightmap bloat self-check (advisory telemetry, never blocks compile)
  const ldrBytes = audit.lighting.ldrBytes ?? Math.round((audit.lighting.ldrMB || 0) * 1048576);
  const hdrBytes = audit.lighting.hdrBytes ?? Math.round((audit.lighting.hdrMB || 0) * 1048576);
  const bytesPerLitFace = Math.round((ldrBytes + hdrBytes) / Math.max(1, audit.lighting.litFaces));
  const totalLightmapMB = Number(((audit.lighting.ldrMB || 0) + (audit.lighting.hdrMB || 0)).toFixed(2));
  const highDensityWarning = totalLightmapMB > 16 && bytesPerLitFace > 850;
  const lightingTelemetry = {
    ...audit.lighting,
    ldrBytes,
    hdrBytes,
    bytesPerLitFace,
    highDensityWarning,
    ...(highDensityWarning ? {
      suggestedTuning: {
        largeFaceAreaThreshold: 16384,
        targetLightmapScale: 32,
        advice: "High lightmap byte density detected (>16 MB total & >850 B/litFace); consider tuning lightmapscale to 32 on non-focal faces with area >= 16384 u^2.",
      },
    } : {}),
  };

  // 0-Token Static Health Gate: catch invisible info_overlay (Lump 45 == 0) & empty brush entities (missing solid)
  const vmfForCheck = fs.readFileSync(srcVmf, "utf8");
  const vmfOverlayCount = (vmfForCheck.match(/"classname"\s+"info_overlay"/gi) || []).length;
  const bspOverlayLumpBytes = rawBspBuf.readInt32LE(8 + 45 * 16 + 4);
  const emptyBrushEntities = [];
  const criticalBrushClasses = new Set([
    "func_physbox", "func_physbox_multiplayer", "trigger_hurt", "trigger_teleport", "func_door", "func_door_rotating",
  ]);
  for (const block of vmfForCheck.split(/(?=\bentity\r?\n\{)/).slice(1)) {
    const cm = block.match(/"classname"\s+"([^"]+)"/i);
    if (!cm) continue;
    const cls = cm[1].toLowerCase();
    if (!criticalBrushClasses.has(cls)) continue;
    if (!/\bsolid\r?\n\t*\{/.test(block)) {
      const tn = (block.match(/"targetname"\s+"([^"]+)"/i) || [])[1] || "(unnamed)";
      emptyBrushEntities.push({ classname: cls, targetname: tn });
    }
  }
  const staticHealth = {
    vmfOverlayCount,
    bspOverlayLumpBytes,
    overlayIntegrityOk: vmfOverlayCount < 5 || bspOverlayLumpBytes > 0,
    emptyBrushEntityCount: emptyBrushEntities.length,
    emptyBrushEntities: emptyBrushEntities.slice(0, 20),
  };
  if (!staticHealth.overlayIntegrityOk) {
    throw new Error(`OVERLAY_LUMP_EMPTY_GATE_FAILED: VMF declares ${vmfOverlayCount} info_overlay entities but compiled BSP Lump 45 is 0 bytes (missing "sides" bindings).`);
  }

  // Prune CS:GO dead pakfile assets (.vhv/.dds/.nut/.kv/.nav/.ain) and pack + LZMA compress
  const packScan = collectCleanPackEntries(assetsDir);
  const packListPath = path.join(compileDir, "pack_list_clean.txt");
  writePackListFile(packListPath, packScan.kept);
  const win64Bspzip = path.join(binDir, "win64", "bspzip.exe");
  const primaryBspzip = fs.existsSync(win64Bspzip) ? win64Bspzip : path.join(binDir, "bspzip.exe");
  const cssX64Bspzip = cssRoot ? path.join(cssRoot, "bin", "x64", "bspzip.exe") : null;
  const css32Bspzip = cssRoot ? path.join(cssRoot, "bin", "bspzip.exe") : null;
  const packRes = packAndCompressBsp({
    bspzipExe: primaryBspzip,
    repackBspzipExe: (cssX64Bspzip && fs.existsSync(cssX64Bspzip))
      ? cssX64Bspzip
      : (fs.existsSync(win64Bspzip) ? win64Bspzip : css32Bspzip),
    repackCandidates: [cssX64Bspzip, css32Bspzip, win64Bspzip, path.join(binDir, "bspzip.exe")],
    rawBspPath: rawBsp,
    packListPath,
    outputBspPath: packedBsp,
    compress: args.compress,
  });

  fs.copyFileSync(packedBsp, finalBsp);
  const synced = [];
  if (args.syncGmod) {
    const mapDirs = new Set([
      path.join(gmodRoot, "garrysmod", "maps"),
      ...discoverSteamLibraries().map((lib) => path.join(lib, "steamapps", "common", "GarrysMod", "garrysmod", "maps")),
    ]);
    for (const root of mapDirs) {
      if (fs.existsSync(root)) {
        const dst = path.join(root, `${args.mapName}.bsp`);
        fs.copyFileSync(packedBsp, dst);
        synced.push(dst);
      }
    }
  }

  const receipt = {
    schema: "ai-hammer-gmod-compile-pack-v1",
    map: args.mapName,
    onlyents: args.onlyents,
    compilerThreads,
    prepareActions: prep.actions,
    leakSelfHeal,
    timings: { ...timings, totalSec: Number(((Date.now() - tAll) / 1000).toFixed(1)) },
    lighting: lightingTelemetry,
    staticHealth,
    entities: audit.entities,
    packing: {
      keptFiles: packScan.kept.length,
      keptMB: packScan.keptMB,
      prunedFiles: packScan.pruned.length,
      prunedMB: packScan.prunedMB,
      ...packRes,
    },
    finalBsp,
    synced,
  };
  fs.writeFileSync(path.join(mapDir, `compile_pack_receipt_${args.mapName}.json`), JSON.stringify(receipt, null, 2), "utf8");
  console.log(JSON.stringify(receipt, null, 2));
}

main();
