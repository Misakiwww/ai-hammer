#!/usr/bin/env node
/**
 * Unified GMod map compile, lighting-integrity gate, entity telemetry,
 * dead-file pakfile pruning, and LZMA bspzip -repack -compress runner.
 *
 * Usage:
 *   node scripts/compile-and-pack-gmod.mjs --map-dir <dir> --map <name> [--onlyents] [--no-compress] [--sync-gmod]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  auditUncompressedBspLightingAndEntities,
  collectCleanPackEntries,
  packAndCompressBsp,
  prepareGmodCompileDir,
  writePackListFile,
} from "../src/source-porting-pipeline.mjs";
import { discoverSteamLibraries, resolveGameSubpath } from "../src/steam-paths.mjs";

function parseArgs(argv) {
  const args = { onlyents: false, compress: true, syncGmod: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--map-dir") args.mapDir = argv[++i];
    else if (a === "--map") args.mapName = argv[++i];
    else if (a === "--compile-dir") args.compileDir = argv[++i];
    else if (a === "--gmod-root") args.gmodRoot = argv[++i];
    else if (a === "--css-root") args.cssRoot = argv[++i];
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

  const timings = {};
  const tAll = Date.now();
  if (args.onlyents) {
    const s = runStage(path.join(binDir, "vbsp.exe"), ["-onlyents", "-game", compileDir, workVmf], "vbsp -onlyents");
    timings.vbsp = s.sec;
  } else {
    const s1 = runStage(path.join(binDir, "vbsp.exe"), ["-game", compileDir, workVmf], "vbsp");
    timings.vbsp = s1.sec;
    if (/\*{4}\s*leaked\s*\*{4}/i.test(s1.stdout)) {
      throw new Error(`VBSP reported a leak!\n${s1.stdout.slice(-1500)}`);
    }
    const s2 = runStage(path.join(binDir, "vvis.exe"), ["-game", compileDir, rawBsp], "vvis");
    timings.vvis = s2.sec;
    const s3 = runStage(path.join(binDir, "vrad.exe"), ["-both", "-final", "-extrasky", "16", "-game", compileDir, rawBsp], "vrad");
    timings.vrad = s3.sec;
  }

  // Lighting integrity gate & factual entity telemetry (BEFORE LZMA compression!)
  const audit = auditUncompressedBspLightingAndEntities(fs.readFileSync(rawBsp));
  if (!audit.ok) {
    throw new Error(`LIGHTING_INTEGRITY_GATE FAILED: ${JSON.stringify(audit.lighting)}`);
  }

  // Prune CS:GO dead pakfile assets (.vhv/.dds/.nut/.kv/.nav/.ain) and pack + LZMA compress
  const packScan = collectCleanPackEntries(assetsDir);
  const packListPath = path.join(compileDir, "pack_list_clean.txt");
  writePackListFile(packListPath, packScan.kept);
  const packRes = packAndCompressBsp({
    bspzipExe: path.join(binDir, "bspzip.exe"),
    repackBspzipExe: cssRoot ? path.join(cssRoot, "bin", "bspzip.exe") : null,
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
    prepareActions: prep.actions,
    timings: { ...timings, totalSec: Number(((Date.now() - tAll) / 1000).toFixed(1)) },
    lighting: audit.lighting,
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
