#!/usr/bin/env node
/**
 * Unified one-shot CS:GO -> GMod map porting CLI (W2-W6 primitives wired end-to-end).
 *
 * Stages:
 *   1. Asset prep: downgrade VTF 7.5 -> 7.4, ensure semantic HD skybox, recover missing
 *      materials/models from local CS:GO legacy / CS:S VPKs.
 *   2. VMF compat migration: TOOLSGRENADECLIP split, 66-tick sub-tick IO widening,
 *      v_* -> w_* weapon bbox alignment, CS:GO model prop_static -> prop_dynamic,
 *      3D skydome cleanup, and transparent downgrade ledger emission.
 *   3. Shared runtime map config generation (`ai_hammer_map_<map>.lua`).
 *   4. Strict asset gate (`enforceStrictAssetGate`) before compile.
 *   5. Full default-range compile, VRAD -both lighting gate, dead-pak pruning,
 *      LZMA compression, and dual SteamLibrary sync via `compile-and-pack-gmod.mjs`.
 *
 * Usage:
 *   node scripts/port-map-gmod.mjs --map-dir <dir> --map <name> [--prep-only] [--onlyents] [--sync-gmod] [--no-compress]
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  auditAndRecoverMissingMapMaterials,
  demoteDecorativeWorldSolidsToFuncDetail,
  downgradeVtf75Directory,
  ensureSkyboxAssets,
  enforceStrictAssetGate,
} from "../src/source-porting-extensions.mjs";
import { migrateVmfCompatibility } from "../src/source-compat-migrator.mjs";
import {
  discoverArtifactsAndAnchors,
  generateRuntimeMapConfigLua,
} from "../src/source-artifact-runtime.mjs";
import { discoverSteamLibraries } from "../src/steam-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    prepOnly: false,
    onlyents: false,
    compress: true,
    syncGmod: false,
    fromDecompiled: false,
    strictGate: false,
    optimizeDetail: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--map-dir") args.mapDir = argv[++i];
    else if (a === "--map") args.mapName = argv[++i];
    else if (a === "--compile-dir") args.compileDir = argv[++i];
    else if (a === "--prep-only") args.prepOnly = true;
    else if (a === "--onlyents") args.onlyents = true;
    else if (a === "--no-compress") args.compress = false;
    else if (a === "--sync-gmod") args.syncGmod = true;
    else if (a === "--from-decompiled") args.fromDecompiled = true;
    else if (a === "--strict-gate") args.strictGate = true;
    else if (a === "--optimize-detail") args.optimizeDetail = true;
  }
  return args;
}

function collectVtfBuffers(assetsDir) {
  const out = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.toLowerCase().endsWith(".vtf")) {
        const rel = path.relative(assetsDir, abs).replaceAll("\\", "/");
        out.push({ path: rel, buffer: fs.readFileSync(abs).subarray(0, 64) });
      }
    }
  }
  walk(assetsDir);
  return out;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.mapDir || !args.mapName) {
    console.error("Usage: node scripts/port-map-gmod.mjs --map-dir <dir> --map <name> [--from-decompiled] [--prep-only] [--onlyents] [--sync-gmod] [--no-compress] [--strict-gate]");
    process.exit(2);
  }

  const mapDir = path.resolve(args.mapDir);
  const mapName = args.mapName.replace(/\.(bsp|vmf)$/i, "");
  const assetsDir = path.join(mapDir, "assets");
  const decompiledVmf = path.join(mapDir, `${mapName}.decompiled.vmf`);
  const targetVmf = path.join(mapDir, `${mapName}.vmf`);
  const srcVmfPath = args.fromDecompiled && fs.existsSync(decompiledVmf) ? decompiledVmf : targetVmf;

  if (!fs.existsSync(srcVmfPath)) {
    throw new Error(`Source VMF not found: ${srcVmfPath}`);
  }

  const t0 = Date.now();
  let vmfText = fs.readFileSync(srcVmfPath, "utf8");

  // Stage 1: Asset prep (VTF 7.5 -> 7.4, semantic HD skybox, missing materials)
  const vtfRes = fs.existsSync(assetsDir)
    ? downgradeVtf75Directory(assetsDir, { dryRun: false })
    : { scanned: 0, downgraded: 0, files: [] };

  const skyRes = ensureSkyboxAssets({
    vmfText,
    assetDir: assetsDir,
    dryRun: false,
  });

  let matRecoverRes = null;
  try {
    matRecoverRes = auditAndRecoverMissingMapMaterials({
      vmfText,
      assetDir: assetsDir,
      dryRun: false,
    });
  } catch (err) {
    matRecoverRes = { skipped: true, reason: err.message };
  }

  // Stage 2: VMF compatibility migration (TOOLSGRENADECLIP, 66-tick IO, v_*->w_* weapon alignment, etc.)
  const mig = migrateVmfCompatibility(vmfText, {
    targetBranch: "gmod-css",
    contentDirs: fs.existsSync(assetsDir) ? [assetsDir] : [],
  });
  let finalVmfText = mig.vmfText
    || mig.migratedVmf
    || (mig.bytes ? Buffer.from(mig.bytes).toString("utf8") : vmfText);

  let detailDemoteRes = null;
  if (args.optimizeDetail) {
    const dem = demoteDecorativeWorldSolidsToFuncDetail(finalVmfText, {
      skipNodrawFacing: true,
    });
    if (dem && dem.vmfText && dem.demotedCount > 0) {
      finalVmfText = dem.vmfText;
    }
    detailDemoteRes = {
      demotedCount: dem?.demotedCount ?? 0,
      keptCount: dem?.keptCount ?? 0,
    };
  }
  fs.writeFileSync(targetVmf, finalVmfText, "utf8");

  const ledger = {
    map: mapName,
    generatedAt: new Date().toISOString(),
    sourceVmf: srcVmfPath,
    vtf75Downgraded: vtfRes.files || vtfRes.downgradedFiles || [],
    vtf75Summary: { scanned: vtfRes.scanned ?? 0, downgraded: vtfRes.downgraded ?? 0 },
    skybox: skyRes,
    materialRecovery: matRecoverRes,
    migrationStats: mig.stats || mig.summary || null,
    downgradeLedger: mig.downgradeLedger || mig.changes || [],
  };
  const ledgerPath = path.join(mapDir, `downgrade_ledger_${mapName}.json`);
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2), "utf8");

  // Stage 3: Shared runtime map config (`ai_hammer_map_<map>.lua`)
  let runtimeConfigRes = null;
  try {
    const artAudit = discoverArtifactsAndAnchors(finalVmfText, {
      vscriptDir: fs.existsSync(assetsDir) ? assetsDir : null,
    });
    const luaGen = generateRuntimeMapConfigLua(artAudit, { mapName });
    const luaOut = path.join(mapDir, `ai_hammer_map_${mapName}.lua`);
    fs.writeFileSync(luaOut, luaGen.luaText || luaGen.lua || "", "utf8");
    const syncedRuntime = [];
    if (args.syncGmod) {
      const runtimeDirs = new Set(
        discoverSteamLibraries().map((lib) =>
          path.join(lib, "steamapps", "common", "GarrysMod", "garrysmod", "addons", "ai_hammer_runtime", "lua", "autorun", "server"),
        ),
      );
      if (process.env.GMOD_ROOT) {
        runtimeDirs.add(path.join(process.env.GMOD_ROOT, "garrysmod", "addons", "ai_hammer_runtime", "lua", "autorun", "server"));
      }
      for (const root of runtimeDirs) {
        if (fs.existsSync(root)) {
          const dst = path.join(root, `ai_hammer_map_${mapName}.lua`);
          fs.copyFileSync(luaOut, dst);
          syncedRuntime.push(dst);
        }
      }
    }
    runtimeConfigRes = {
      ok: true,
      luaOut,
      syncedRuntime,
      summary: artAudit.summary || null,
    };
  } catch (err) {
    runtimeConfigRes = { ok: false, error: err.message };
  }

  // Stage 4: Strict asset gate (VTF 7.5 residual check + asset existence)
  const vtfBuffers = fs.existsSync(assetsDir) ? collectVtfBuffers(assetsDir) : [];
  const resolveAsset = (rel) => {
    const clean = String(rel || "").replaceAll("\\", "/").replace(/^\/+/, "");
    return fs.existsSync(path.join(assetsDir, clean));
  };
  const gate = enforceStrictAssetGate({
    vmfText: finalVmfText,
    resolveAsset,
    vtfBuffers,
    downgradeLedger: ledger.downgradeLedger,
  });

  if (args.strictGate && !gate.ok) {
    console.error(JSON.stringify({ stage: "enforceStrictAssetGate", gate }, null, 2));
    process.exit(1);
  }

  // Stage 5: Full compile, lighting gate, dead-pak pruning, LZMA compress, dual SteamLibrary sync
  let compileReceipt = null;
  if (!args.prepOnly) {
    const compileScript = path.join(__dirname, "compile-and-pack-gmod.mjs");
    const cArgs = [compileScript, "--map-dir", mapDir, "--map", mapName];
    if (args.compileDir) cArgs.push("--compile-dir", args.compileDir);
    if (args.onlyents) cArgs.push("--onlyents");
    if (!args.compress) cArgs.push("--no-compress");
    if (args.syncGmod) cArgs.push("--sync-gmod");

    const r = spawnSync(process.execPath, cArgs, { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) {
      throw new Error(`compile-and-pack-gmod.mjs failed (exit=${r.status}):\n${r.stderr || r.stdout}`);
    }
    try {
      compileReceipt = JSON.parse(r.stdout);
    } catch {
      compileReceipt = { rawStdout: (r.stdout || "").slice(-800) };
    }
  }

  const summary = {
    schema: "ai-hammer-one-shot-port-v1",
    map: mapName,
    elapsedSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
    prepOnly: args.prepOnly,
    vtf75: ledger.vtf75Summary,
    skybox: skyRes,
    ledgerPath,
    runtimeConfig: runtimeConfigRes,
    assetGate: {
      ok: gate.ok,
      vtf75Count: gate.vtf75Files?.length ?? gate.vtf75?.length ?? 0,
      missingMaterialsCount: gate.missingMaterials?.length ?? 0,
      missingModelsCount: gate.missingModels?.length ?? 0,
    },
    compileReceipt,
  };
  fs.writeFileSync(path.join(mapDir, `one_shot_port_receipt_${mapName}.json`), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
}

main();
