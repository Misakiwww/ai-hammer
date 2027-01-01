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
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bindInfoOverlaySidesInVmf, decompileBspToVmf } from "../src/source-bsp-decompile.mjs";
import {
  auditAndRecoverMissingMapMaterials,
  auditAndRepairAudioDirectory,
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
import {
  applyFiveTierStaticPropPolicy,
  buildMdlBboxMapFromDirs,
  disableUnreachableDispCollision,
  downgradeSafeDynamicProps,
  nodrawHiddenDetailFaces,
  optimizeDynamicLightsAndSpotlights,
  optimizeUncontrolledSprites,
  sanitizeServerCrashHazards,
  tuneLightmapScales,
} from "../src/map-root-optimizer.mjs";
import { discoverSignVtfCandidates } from "../src/source-map-localization.mjs";
import {
  downscaleDxtVtfByMipStrip,
  recompressUncompressedVtfToDxt,
} from "../src/asset-vmt-vtf-lod.mjs";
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
    fromBsp: null,
    strictGate: true,
    optimizeDetail: true,
    optimizeFps: true,
    tuneLightmap: true,
    optimizeAssets: true,
    maxVtfDim: 1024,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--map-dir") args.mapDir = argv[++i];
    else if (a === "--map") args.mapName = argv[++i];
    else if (a === "--compile-dir") args.compileDir = argv[++i];
    else if (a === "--from-bsp") args.fromBsp = argv[++i];
    else if (a === "--prep-only") args.prepOnly = true;
    else if (a === "--onlyents") args.onlyents = true;
    else if (a === "--no-compress") args.compress = false;
    else if (a === "--sync-gmod") args.syncGmod = true;
    else if (a === "--from-decompiled") args.fromDecompiled = true;
    else if (a === "--strict-gate") args.strictGate = true;
    else if (a === "--no-strict-gate") args.strictGate = false;
    else if (a === "--optimize-detail") args.optimizeDetail = true;
    else if (a === "--no-optimize-detail") args.optimizeDetail = false;
    else if (a === "--optimize-fps") args.optimizeFps = true;
    else if (a === "--no-optimize-fps") args.optimizeFps = false;
    else if (a === "--tune-lightmap") args.tuneLightmap = true;
    else if (a === "--no-tune-lightmap") args.tuneLightmap = false;
    else if (a === "--optimize-assets") args.optimizeAssets = true;
    else if (a === "--no-optimize-assets") args.optimizeAssets = false;
    else if (a === "--max-vtf-dim") args.maxVtfDim = Math.max(256, Number(argv[++i]) || 1024);
  }
  return args;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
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
          const next = text.replace(/^([ \t]*"?\$(?:bumpmap2?|normalmap)"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))[^\r\n]*\r?\n?)/gim, (full, _line, qVal, uVal) => {
            const val = (qVal ?? uVal ?? "").trim();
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

function collectVtfOptimizationExemptions(assetsDir, vmfText) {
  const vmtExactSkip = new Set();
  const signNoDownscale = new Set();
  const matsRoot = path.join(assetsDir, "materials");

  const normalizeVtfKey = (raw) => {
    const clean = String(raw || "")
      .trim()
      .replaceAll("\\", "/")
      .replace(/^\/+/, "")
      .replace(/^materials\//i, "")
      .replace(/\.vtf$/i, "")
      .toLowerCase();
    return clean ? `materials/${clean}.vtf` : null;
  };

  if (fs.existsSync(matsRoot)) {
    const walkVmt = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walkVmt(abs);
        else if (e.name.toLowerCase().endsWith(".vmt")) {
          const text = fs.readFileSync(abs, "utf8").replace(/\/\/[^\r\n]*/g, "");
          const shaderM = text.match(/^\s*"?([a-zA-Z0-9_]+)"?/);
          const shader = (shaderM ? shaderM[1] : "").toLowerCase();
          const isProtectedShader = shader === "unlitgeneric" || shader === "sprite";
          const isDecalOrHud = /["']?\$decal["']?\s+"?1"?/i.test(text) || /["']?\$hud["']?\s+/i.test(text);
          if (isProtectedShader || isDecalOrHud) {
            const baseM = text.match(/["']?\$basetexture["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
            const key = normalizeVtfKey(baseM ? (baseM[1] || baseM[2]) : "");
            if (key) vmtExactSkip.add(key);
          }
          const lwM = text.match(/["']?\$lightwarptexture["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
          if (lwM) {
            const key = normalizeVtfKey(lwM[1] || lwM[2]);
            if (key) vmtExactSkip.add(key);
          }
        }
      }
    };
    walkVmt(matsRoot);
  }

  try {
    const signRes = discoverSignVtfCandidates(assetsDir, { vmfText });
    for (const c of signRes?.candidates || []) {
      if (c?.relPath) signNoDownscale.add(c.relPath.replaceAll("\\", "/").toLowerCase());
    }
  } catch {
    // Non-fatal: continue with VMT & binary header exemptions
  }

  return { vmtExactSkip, signNoDownscale };
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.mapDir || !args.mapName) {
    console.error("Usage: node scripts/port-map-gmod.mjs --map-dir <dir> --map <name> [--from-bsp <path>] [--from-decompiled] [--prep-only] [--onlyents] [--sync-gmod] [--no-compress] [--no-strict-gate] [--no-optimize-detail] [--no-optimize-fps] [--tune-lightmap]");
    process.exit(2);
  }

  const mapDir = path.resolve(args.mapDir);
  const mapName = args.mapName.replace(/\.(bsp|vmf)$/i, "");
  const assetsDir = path.join(mapDir, "assets");
  const decompiledVmf = path.join(mapDir, `${mapName}.decompiled.vmf`);
  const targetVmf = path.join(mapDir, `${mapName}.vmf`);
  fs.mkdirSync(mapDir, { recursive: true });

  const t0 = Date.now();
  let srcVmfPath = args.fromDecompiled && fs.existsSync(decompiledVmf) ? decompiledVmf : targetVmf;
  let decompileReport = null;
  if (args.fromBsp) {
    const bspAbs = path.resolve(args.fromBsp);
    if (!fs.existsSync(bspAbs)) {
      throw new Error(`Source BSP not found: ${bspAbs}`);
    }
    fs.mkdirSync(assetsDir, { recursive: true });
    const dec = decompileBspToVmf(fs.readFileSync(bspAbs), {
      sourceName: path.basename(bspAbs),
      includeDisplacements: true,
      extractPakDir: assetsDir,
    });
    fs.writeFileSync(decompiledVmf, dec.vmf);
    srcVmfPath = decompiledVmf;
    decompileReport = dec.report || null;
  }

  if (!fs.existsSync(srcVmfPath)) {
    throw new Error(`Source VMF not found: ${srcVmfPath}`);
  }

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

  // Stage 2: VMF compatibility migration (TOOLSGRENADECLIP, 66-tick IO, v_*->w_* weapon alignment, keep ported v44-v48 models as prop_static to save edicts, nukeblank->sky_day01_01)
  const mig = migrateVmfCompatibility(vmfText, {
    targetBranch: "gmod-css",
    portedModels: modelPortRes?.portedModels || [],
    promotePortedStaticPropsToDynamic: false,
    contentDirs: fs.existsSync(assetsDir) ? [assetsDir] : [],
  });
  let finalVmfText = mig.vmfText
    || mig.migratedVmf
    || (mig.bytes ? Buffer.from(mig.bytes).toString("utf8") : vmfText);
  const ovBindRes = bindInfoOverlaySidesInVmf(finalVmfText);
  if (ovBindRes.boundOverlays > 0) finalVmfText = ovBindRes.vmfText;

  // Unconditional silent remediation of proven srcds crash & edict-exhaustion hazards
  const crashHealRes = sanitizeServerCrashHazards(finalVmfText);
  if (crashHealRes?.bytes) finalVmfText = Buffer.from(crashHealRes.bytes).toString("utf8");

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
    : { scanned: { totalVtf: 0, alreadyCompatible: 0 }, downgraded: [] };
  let vtfOptRes = { scanned: 0, recompressed: 0, mipStripped: 0, bytesSaved: 0, skippedLutOrUi: 0, signsSameDimOnly: 0 };
  if (args.optimizeAssets && fs.existsSync(path.join(assetsDir, "materials"))) {
    const { vmtExactSkip, signNoDownscale } = collectVtfOptimizationExemptions(assetsDir, finalVmfText);
    const walkVtf = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walkVtf(abs);
        else if (e.name.toLowerCase().endsWith(".vtf")) {
          vtfOptRes.scanned++;
          const relLow = path.relative(assetsDir, abs).replaceAll("\\", "/").toLowerCase();
          const orig = fs.readFileSync(abs);
          let vtfWidth = 0;
          let vtfHeight = 0;
          let vtfDepth = 1;
          if (orig.length >= 64 && orig.toString("ascii", 0, 4) === "VTF\0") {
            const verMin = orig.readUInt32LE(8);
            const hdrSize = orig.readUInt32LE(12);
            vtfWidth = orig.readUInt16LE(16);
            vtfHeight = orig.readUInt16LE(18);
            vtfDepth = (verMin >= 2 && hdrSize >= 65 && orig.length >= 65) ? (orig.readUInt16LE(63) || 1) : 1;
          }
          // 1) Binary 1D/3D LUT (width<=16 || height<=16 || depth>1) or VMT $decal/$HUD/UnlitGeneric/Sprite UI
          if ((vtfWidth > 0 && (vtfWidth <= 16 || vtfHeight <= 16)) || vtfDepth > 1 || vmtExactSkip.has(relLow)) {
            vtfOptRes.skippedLutOrUi++;
            continue;
          }
          // 2) Overlay & sign textures: never downscale (preserves BSP LUMP_TEXDATA alignment), allow same-dim lossless DXT recompress only
          if (signNoDownscale.has(relLow)) {
            vtfOptRes.signsSameDimOnly++;
            const sameDimMax = Math.max(vtfWidth, vtfHeight, args.maxVtfDim);
            const rec = recompressUncompressedVtfToDxt(orig, { maxDim: sameDimMax });
            if (rec?.changed && rec.buffer && rec.buffer.length < orig.length) {
              fs.writeFileSync(abs, rec.buffer);
              vtfOptRes.recompressed++;
              vtfOptRes.bytesSaved += orig.length - rec.buffer.length;
            }
            continue;
          }
          const rec = recompressUncompressedVtfToDxt(orig, { maxDim: args.maxVtfDim });
          if (rec?.changed && rec.buffer && rec.buffer.length < orig.length) {
            fs.writeFileSync(abs, rec.buffer);
            vtfOptRes.recompressed++;
            vtfOptRes.bytesSaved += orig.length - rec.buffer.length;
            continue;
          }
          const mip = downscaleDxtVtfByMipStrip(orig, args.maxVtfDim);
          if (mip?.changed && mip.buffer && mip.buffer.length < orig.length) {
            fs.writeFileSync(abs, mip.buffer);
            vtfOptRes.mipStripped++;
            vtfOptRes.bytesSaved += orig.length - mip.buffer.length;
          }
        }
      }
    };
    walkVtf(path.join(assetsDir, "materials"));
  }
  const audioRes = fs.existsSync(assetsDir)
    ? auditAndRepairAudioDirectory(assetsDir, { dryRun: false })
    : { scanned: 0, issues: [], transcoded: [], failed: [] };

  let detailDemoteRes = null;
  let demotedSolidIds = [];
  if (args.optimizeDetail) {
    const dem = demoteDecorativeWorldSolidsToFuncDetail(finalVmfText, {
      skipNodrawFacing: true,
    });
    if (dem && dem.vmfText && dem.demotedCount > 0) {
      finalVmfText = dem.vmfText;
      demotedSolidIds = dem.demotedSolidIds || [];
    }
    detailDemoteRes = {
      demotedCount: dem?.demotedCount ?? 0,
      remainingWorldSolids: dem?.remainingWorldSolids ?? 0,
    };
  }
  let fpsOptRes = null;
  if (args.optimizeFps || args.tuneLightmap) {
    let illu = null;
    let nodrawRes = null;
    let dynDownRes = null;
    let fiveTierRes = null;
    let spotlightRes = null;
    let dispColRes = null;
    let spriteRes = null;
    if (args.optimizeFps) {
      illu = mergeStaticFuncIllusionaries(finalVmfText, { cellSize: 1024 });
      if (illu?.vmfText) finalVmfText = illu.vmfText;
      nodrawRes = nodrawHiddenDetailFaces(finalVmfText);
      if (nodrawRes?.bytes) finalVmfText = Buffer.from(nodrawRes.bytes).toString("utf8");
      const vmfReferencedMdls = new Set();
      for (const m of finalVmfText.matchAll(/"model"\s+"([^"]+\.mdl)"/gi)) {
        vmfReferencedMdls.add(m[1].trim().replaceAll("\\", "/").toLowerCase());
      }
      const mdlBboxMap = buildMdlBboxMapFromDirs(
        fs.existsSync(assetsDir) ? [assetsDir] : [],
        {
          referencedModels: vmfReferencedMdls,
          resolveAssetHeader: (rel, minBytes) => {
            const h = targetResolver.resolve(rel);
            return h?.found && h.content && h.content.length >= minBytes ? Buffer.from(h.content.subarray(0, minBytes)) : null;
          },
        },
      );
      dynDownRes = downgradeSafeDynamicProps(finalVmfText, {
        staticPropCapableModels: mdlBboxMap,
        contentDirs: fs.existsSync(assetsDir) ? [assetsDir] : [],
      });
      if (dynDownRes?.bytes) finalVmfText = Buffer.from(dynDownRes.bytes).toString("utf8");
      fiveTierRes = applyFiveTierStaticPropPolicy(finalVmfText, mdlBboxMap);
      if (fiveTierRes?.bytes) finalVmfText = Buffer.from(fiveTierRes.bytes).toString("utf8");
      spotlightRes = optimizeDynamicLightsAndSpotlights(finalVmfText);
      if (spotlightRes?.bytes) finalVmfText = Buffer.from(spotlightRes.bytes).toString("utf8");
      dispColRes = disableUnreachableDispCollision(finalVmfText);
      if (dispColRes?.bytes) finalVmfText = Buffer.from(dispColRes.bytes).toString("utf8");
      spriteRes = optimizeUncontrolledSprites(finalVmfText);
      if (spriteRes?.bytes) finalVmfText = Buffer.from(spriteRes.bytes).toString("utf8");
    }
    let lm = null;
    let lmApplied = false;
    if (args.tuneLightmap) {
      lm = tuneLightmapScales(finalVmfText);
      if (lm?.vmfText) {
        finalVmfText = lm.vmfText;
        lmApplied = true;
      } else if (lm?.bytes) {
        finalVmfText = Buffer.from(lm.bytes).toString("utf8");
        lmApplied = true;
      }
    }
    fpsOptRes = {
      crashHazardsHealed: crashHealRes?.stats?.totalRemediations ?? 0,
      mergedIllusionaryGroups: illu?.mergedGroups ?? 0,
      illusionariesRemoved: illu?.entitiesRemoved ?? 0,
      nodrawHiddenFaces: nodrawRes?.stats?.nodrawedFaces ?? nodrawRes?.stats?.facesNodrawn ?? 0,
      dynamicPropsDowngraded: dynDownRes?.stats?.converted ?? 0,
      staticPropsFaded: fiveTierRes?.stats?.fadeAssigned ?? 0,
      staticPropShadowsDisabled: fiveTierRes?.stats?.shadowsDisabled ?? 0,
      spotlightsNoDynAdded: spotlightRes?.stats?.spotlightsNoDynAdded ?? 0,
      displacementsCollisionStripped: dispColRes?.stats?.displacementsCollisionStripped ?? 0,
      spritesOptimized: (spriteRes?.stats?.rendermode9Fixed ?? 0) + (spriteRes?.stats?.dedupedRemoved ?? 0),
      cutoutVmtsUpgraded: cutoutRes?.upgraded ?? 0,
      vtfOptimized: vtfOptRes,
      lightmapOptimized: lmApplied,
      lightmapTunedFaces: lm?.stats?.totalFacesUpdated ?? 0,
    };
  }
  fs.writeFileSync(targetVmf, finalVmfText, "utf8");

  const targetVmfSha256 = sha256Text(finalVmfText);
  const sidecarPath = path.join(mapDir, `demote_sidecar_${mapName}.json`);
  if (demotedSolidIds.length > 0) {
    fs.writeFileSync(sidecarPath, JSON.stringify({
      schema: "ai-hammer-demote-sidecar-v1",
      map: mapName,
      vmfSha256: targetVmfSha256,
      demotedSolidIds,
    }, null, 2), "utf8");
  }

  const vtfScannedTotal = typeof vtfRes.scanned === "number"
    ? vtfRes.scanned
    : (vtfRes.scanned?.totalVtf ?? 0);
  const vtfDowngradedList = vtfRes.files || vtfRes.downgraded || [];

  const ledger = {
    map: mapName,
    generatedAt: new Date().toISOString(),
    sourceVmf: srcVmfPath,
    decompileReport: decompileReport ? { counts: decompileReport.counts } : null,
    vtf75Downgraded: vtfDowngradedList,
    vtf75Summary: { scanned: vtfScannedTotal, downgraded: vtfDowngradedList.length },
    vmtDowngraded: vmtRes,
    audioAudit: {
      scanned: audioRes.scanned ?? 0,
      issuesCount: audioRes.issues?.length ?? 0,
      transcodedCount: audioRes.transcoded?.length ?? 0,
      failed: audioRes.failed ?? [],
    },
    modelPorting: modelPortRes ? {
      totalReferenced: modelPortRes.totalReferenced ?? 0,
      extractedCount: modelPortRes.extractedModels?.length ?? 0,
      downgradedExistingCount: modelPortRes.downgradedExistingModels?.length ?? 0,
      missingCount: modelPortRes.missingModels?.length ?? 0,
    } : null,
    skybox: skyRes,
    materialRecovery: matRecoverRes,
    detailDemote: detailDemoteRes,
    crashHazardsHealed: crashHealRes?.stats ?? null,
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

  // Only block strictGate on audio failures that are actually referenced by the VMF
  const vmfLow = finalVmfText.toLowerCase().replaceAll("\\", "/");
  const referencedAudioFailures = (audioRes.failed || []).filter((f) => {
    const rel = String(f.file || "").toLowerCase().replaceAll("\\", "/");
    const noSoundPrefix = rel.replace(/^sound\//, "");
    return vmfLow.includes(rel) || (noSoundPrefix && vmfLow.includes(noSoundPrefix));
  });

  const gatePassed = gate.ok && referencedAudioFailures.length === 0;
  if (args.strictGate && !gatePassed) {
    console.error(JSON.stringify({ stage: "enforceStrictAssetGate", gate, referencedAudioFailures }, null, 2));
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
      ok: gatePassed,
      incompatibleVtfsCount: gate.incompatibleVtfs?.length ?? 0,
      missingSkyFacesCount: gate.missingSkyFaces?.length ?? 0,
      missingVmtsCount: gate.missingVmts?.length ?? 0,
      missingVtfsCount: gate.missingVtfs?.length ?? 0,
      missingModelsCount: gate.missingModels?.length ?? 0,
      v49ModelsCount: gate.v49Models?.length ?? 0,
      referencedAudioFailuresCount: referencedAudioFailures.length,
    },
    compileReceipt,
  };
  fs.writeFileSync(path.join(mapDir, `one_shot_port_receipt_${mapName}.json`), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
}

main();
