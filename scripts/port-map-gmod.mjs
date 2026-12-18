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
  buildCachedVpkResolver,
  demoteDecorativeWorldSolidsToFuncDetail,
  downgradeAdvancedCsgoVmt,
  downgradeVtf75Directory,
  ensureSkyboxAssets,
  enforceStrictAssetGate,
  discoverLocalSteamVpks,
  mergeStaticFuncIllusionaries,
  recoverAndPortCsgoModels,
  upgradeCutoutVmtsToAlphaTest,
} from "../src/source-porting-extensions.mjs";
import { migrateVmfCompatibility } from "../src/source-compat-migrator.mjs";
import { tuneLightmapScales } from "../src/map-root-optimizer.mjs";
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
    optimizeFps: false,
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
    else if (a === "--optimize-fps") {
      args.optimizeFps = true;
      args.optimizeDetail = true;
    }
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
        out.push({ path: rel, content: fs.readFileSync(abs).subarray(0, 64) });
      }
    }
  }
  walk(assetsDir);
  return out;
}

function downgradeAllVmtsInDir(assetsDir, availableResolver = null) {
  const matsRoot = path.join(assetsDir, "materials");
  if (!fs.existsSync(matsRoot)) return { scanned: 0, changed: 0, strippedMissingBumps: 0 };
  let scanned = 0;
  let changed = 0;
  let strippedMissingBumps = 0;
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.name.toLowerCase().endsWith(".vmt")) {
        scanned++;
        let text = fs.readFileSync(abs, "utf8");
        const dg = downgradeAdvancedCsgoVmt(text);
        let didChange = dg.changed;
        if (didChange) text = dg.vmtText;
        if (availableResolver) {
          const next = text.replace(/^([ \t]*"?\$(?:bumpmap2?|normalmap)"?\s+"?([^"\s}]+)"?[^\r\n]*\r?\n?)/gim, (full, _line, val) => {
            const norm = val.replaceAll("\\", "/").replace(/^\/+/, "").replace(/^materials\//i, "").replace(/\.vtf$/i, "").toLowerCase();
            const rel = `materials/${norm}.vtf`;
            if (!fs.existsSync(path.join(assetsDir, rel)) && !availableResolver.has(rel)) {
              strippedMissingBumps++;
              didChange = true;
              return "";
            }
            return full;
          });
          text = next;
        }
        if (didChange) {
          fs.writeFileSync(abs, text, "utf8");
          changed++;
        }
      }
    }
  }
  walk(matsRoot);
  return { scanned, changed, strippedMissingBumps };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.mapDir || !args.mapName) {
    console.error("Usage: node scripts/port-map-gmod.mjs --map-dir <dir> --map <name> [--from-decompiled] [--prep-only] [--onlyents] [--sync-gmod] [--no-compress] [--strict-gate] [--optimize-detail] [--optimize-fps]");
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

  // Stage 1: Asset prep (CS:GO models v49->v48, semantic HD skybox, missing materials, VMT/VTF 7.5->7.4)
  let modelPortRes = null;
  try {
    modelPortRes = recoverAndPortCsgoModels({
      vmfText,
      assetDir: assetsDir,
      dryRun: false,
    });
  } catch (err) {
    modelPortRes = { skipped: true, reason: err.message, portedModels: [] };
  }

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

  // Stage 2: VMF compatibility migration (TOOLSGRENADECLIP, 66-tick IO, v_*->w_* weapon alignment, prop_static->prop_dynamic, nukeblank->sky_day01_01)
  const mig = migrateVmfCompatibility(vmfText, {
    targetBranch: "gmod-css",
    portedModels: modelPortRes?.portedModels || [],
    contentDirs: fs.existsSync(assetsDir) ? [assetsDir] : [],
  });
  let finalVmfText = mig.vmfText
    || mig.migratedVmf
    || (mig.bytes ? Buffer.from(mig.bytes).toString("utf8") : vmfText);

  // Ensure skybox assets match the migrated skyname (avoids generating orphaned nukeblank*.vmt files)
  const skyRes = ensureSkyboxAssets({
    vmfText: finalVmfText,
    assetDir: assetsDir,
    dryRun: false,
  });

  const allVpks = discoverLocalSteamVpks();
  const tgtVpks = allVpks.filter((p) => /garrysmod|half-life 2|counter-strike source/i.test(p));
  const targetResolver = buildCachedVpkResolver(tgtVpks);

  const vmtRes = fs.existsSync(assetsDir) ? downgradeAllVmtsInDir(assetsDir, targetResolver) : { scanned: 0, changed: 0, strippedMissingBumps: 0 };
  const cutoutRes = args.optimizeFps && fs.existsSync(assetsDir)
    ? upgradeCutoutVmtsToAlphaTest(assetsDir, { dryRun: false })
    : null;
  const vtfRes = fs.existsSync(assetsDir)
    ? downgradeVtf75Directory(assetsDir, { dryRun: false })
    : { scanned: 0, downgraded: [], files: [] };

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
  let fpsOptRes = null;
  if (args.optimizeFps) {
    const illu = mergeStaticFuncIllusionaries(finalVmfText, { cellSize: 1024 });
    if (illu?.vmfText) finalVmfText = illu.vmfText;
    const lm = tuneLightmapScales(finalVmfText);
    let lmApplied = false;
    if (lm?.vmfText) {
      finalVmfText = lm.vmfText;
      lmApplied = true;
    } else if (lm?.bytes) {
      finalVmfText = Buffer.from(lm.bytes).toString("utf8");
      lmApplied = true;
    }
    fpsOptRes = {
      mergedIllusionaryGroups: illu?.mergedGroups ?? 0,
      illusionariesRemoved: illu?.entitiesRemoved ?? 0,
      cutoutVmtsUpgraded: cutoutRes?.upgraded ?? 0,
      lightmapOptimized: lmApplied,
      lightmapTunedFaces: lm?.tunedFaces ?? lm?.adjustedCount ?? 0,
    };
  }
  fs.writeFileSync(targetVmf, finalVmfText, "utf8");

  const ledger = {
    map: mapName,
    generatedAt: new Date().toISOString(),
    sourceVmf: srcVmfPath,
    vtf75Downgraded: vtfRes.files || vtfRes.downgraded || [],
    vtf75Summary: { scanned: vtfRes.scanned ?? 0, downgraded: (vtfRes.downgraded || vtfRes.files || []).length },
    vmtDowngraded: vmtRes,
    modelPorting: modelPortRes ? {
      totalReferenced: modelPortRes.totalReferenced ?? 0,
      extractedCount: modelPortRes.extractedModels?.length ?? 0,
      downgradedExistingCount: modelPortRes.downgradedExistingModels?.length ?? 0,
      missingCount: modelPortRes.missingModels?.length ?? 0,
    } : null,
    skybox: skyRes,
    materialRecovery: matRecoverRes,
    detailDemote: detailDemoteRes,
    fpsOpt: fpsOptRes,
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
    const clean = String(rel || "").replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
    const abs = path.join(assetsDir, clean);
    if (fs.existsSync(abs)) {
      return { found: true, content: fs.readFileSync(abs) };
    }
    return targetResolver.resolve(clean);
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
