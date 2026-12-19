#!/usr/bin/env node
/**
 * W1: Unified static + pak + asset + weapon-placement + visibility audit
 * across all maps in Ported-Maps/.
 *
 * Checks every map against real mounted GMod + CS:S + HL2 VPKs AND the map's
 * own compiled BSP pakfile, plus checks whether missing assets are recoverable
 * from local CS:GO VPKs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAssetSource, resolveSourceAsset, vmtTextureReferences } from "../src/source-asset-resolve.mjs";
import { isVtf75IncompatibleForGmod } from "../src/source-porting-extensions.mjs";
import { discoverSteamLibraries, resolveCsgoLegacyDir, resolveSteamCommonRoot } from "../src/steam-paths.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, "..", "..", "..");
const portedRootArgIdx = process.argv.indexOf("--ported-root");
const PORTED_ROOT = portedRootArgIdx >= 0 && process.argv[portedRootArgIdx + 1]
  ? path.resolve(process.argv[portedRootArgIdx + 1])
  : (process.env.AI_HAMMER_PORTED_ROOT ? path.resolve(process.env.AI_HAMMER_PORTED_ROOT) : path.join(WORKSPACE_ROOT, "Ported-Maps"));

const SKY_SUFFIXES = ["up", "dn", "lf", "rt", "ft", "bk"];
const IGNORE_TOOL_PREFIXES = ["tools/"];

function buildRuntimeSources() {
  const sources = [];
  const addVpk = (id, indexPath) => {
    if (fs.existsSync(indexPath)) {
      const s = createAssetSource({ id, kind: "vpk", indexPath });
      if (s.available) sources.push(s);
    }
  };
  const addLoose = (id, root) => {
    if (fs.existsSync(root)) {
      const s = createAssetSource({ id, kind: "loose", root });
      if (s.available) sources.push(s);
    }
  };

  // GMod (scan discovered Steam libraries in priority order)
  for (const lib of discoverSteamLibraries()) {
    const gmodDir = path.join(lib, "steamapps", "common", "GarrysMod", "garrysmod");
    if (fs.existsSync(gmodDir)) {
      const tag = lib[0].toLowerCase();
      addVpk(`gmod_${tag}_vpk`, path.join(gmodDir, "garrysmod_dir.vpk"));
      addLoose(`gmod_${tag}_loose`, gmodDir);
    }
  }
  const cssRoot = resolveSteamCommonRoot("Counter-Strike Source");
  if (cssRoot) {
    const cstrike = path.join(cssRoot, "Counter-Strike Source", "cstrike");
    addVpk("css_pak", path.join(cstrike, "cstrike_pak_dir.vpk"));
    addLoose("css_loose", cstrike);
  }
  const hl2Root = resolveSteamCommonRoot("Half-Life 2");
  if (hl2Root) {
    const hl2 = path.join(hl2Root, "Half-Life 2", "hl2");
    addVpk("hl2_tex", path.join(hl2, "hl2_textures_dir.vpk"));
    addVpk("hl2_misc", path.join(hl2, "hl2_misc_dir.vpk"));
    addVpk("hl2_snd", path.join(hl2, "hl2_sound_misc_dir.vpk"));
  }
  // Also GMod bundled hl2 VPKs
  const gmodCommon = resolveSteamCommonRoot("GarrysMod");
  if (gmodCommon) {
    const ghl2 = path.join(gmodCommon, "GarrysMod", "sourceengine");
    addVpk("gmod_hl2_tex", path.join(ghl2, "hl2_textures_dir.vpk"));
    addVpk("gmod_hl2_misc", path.join(ghl2, "hl2_misc_dir.vpk"));
  }
  return sources;
}

function buildCsgoSources() {
  const sources = [];
  const csgoDir = resolveCsgoLegacyDir();
  if (csgoDir) {
    const csgo = path.join(csgoDir, "csgo");
    const pak = path.join(csgo, "pak01_dir.vpk");
    if (fs.existsSync(pak)) {
      const s = createAssetSource({ id: "csgo_legacy_pak01", kind: "vpk", indexPath: pak });
      if (s.available) sources.push(s);
    }
    if (fs.existsSync(csgo)) {
      const s = createAssetSource({ id: "csgo_legacy_loose", kind: "loose", root: csgo });
      if (s.available) sources.push(s);
    }
  }
  return sources;
}

function parseVmfQuick(vmfText) {
  const skyMatch = vmfText.match(/"skyname"\s+"([^"]+)"/i);
  const skyname = skyMatch ? skyMatch[1].trim() : "";

  const materials = new Set();
  for (const m of vmfText.matchAll(/"material"\s+"([^"]+)"/gi)) {
    const raw = m[1].trim().replaceAll("\\", "/").toLowerCase();
    if (!raw || IGNORE_TOOL_PREFIXES.some((p) => raw.startsWith(p))) continue;
    materials.add(raw);
  }
  for (const m of vmfText.matchAll(/"texture"\s+"([^"]+)"/gi)) {
    const raw = m[1].trim().replaceAll("\\", "/").toLowerCase();
    if (!raw || raw.startsWith("tools/") || raw.includes(" ") || /^\d+$/.test(raw)) continue;
    materials.add(raw);
  }

  const models = new Set();
  const weaponModels = [];
  const weaponEntities = [];
  const fogControllers = [];

  const blocks = vmfText.split(/\r?\nentity\r?\n\{/);
  for (const b of blocks.slice(1)) {
    const cn = (b.match(/"classname"\s+"([^"]+)"/i) || [])[1] || "";
    const tn = (b.match(/"targetname"\s+"([^"]+)"/i) || [])[1] || "";
    const mdl = (b.match(/"model"\s+"([^"]+)"/i) || [])[1] || "";
    const ang = (b.match(/"angles"\s+"([^"]+)"/i) || [])[1] || "0 0 0";
    const org = (b.match(/"origin"\s+"([^"]+)"/i) || [])[1] || "";

    if (mdl && mdl.toLowerCase().endsWith(".mdl")) {
      models.add(mdl.replaceAll("\\", "/").toLowerCase());
    }
    if (cn.startsWith("weapon_")) {
      weaponEntities.push({ classname: cn, targetname: tn, angles: ang, origin: org });
    } else if (mdl && /models\/weapons\//i.test(mdl.replaceAll("\\", "/"))) {
      weaponModels.push({ classname: cn, targetname: tn, model: mdl.replaceAll("\\", "/"), angles: ang, origin: org });
    }
    if (cn === "env_fog_controller") {
      const fogenable = (b.match(/"fogenable"\s+"([^"]+)"/i) || [])[1] || "0";
      const fogend = Number((b.match(/"fogend"\s+"([^"]+)"/i) || [])[1] || 0);
      const farz = Number((b.match(/"farz"\s+"([^"]+)"/i) || [])[1] || -1);
      fogControllers.push({ targetname: tn, fogenable, fogend, farz });
    }
  }

  return { skyname, materials: [...materials].sort(), models: [...models].sort(), weaponModels, weaponEntities, fogControllers };
}

function inspectMdlStudioQuick(buf) {
  if (!buf || buf.length < 220 || buf.toString("ascii", 0, 4) !== "IDST") return null;
  const version = buf.readInt32LE(4);
  const count = buf.readInt32LE(204);
  const texIdx = buf.readInt32LE(208);
  const cdCount = buf.readInt32LE(212);
  const cdIdx = buf.readInt32LE(216);
  const readStr = (at) => {
    if (at < 0 || at >= buf.length) return "";
    let end = at;
    while (end < buf.length && buf[end] !== 0) end++;
    return buf.toString("latin1", at, end);
  };
  const cdDirs = [];
  if (cdCount > 0 && cdCount <= 32 && cdIdx >= 408 && cdIdx + cdCount * 4 <= buf.length) {
    for (let i = 0; i < cdCount; i++) {
      const s = readStr(buf.readInt32LE(cdIdx + i * 4)).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (s) cdDirs.push(s + "/");
    }
  }
  const texNames = [];
  if (count > 0 && count <= 256 && texIdx >= 408 && texIdx + count * 64 <= buf.length) {
    for (let i = 0; i < count; i++) {
      const base = texIdx + i * 64;
      const name = readStr(base + buf.readInt32LE(base)).replaceAll("\\", "/");
      if (name) texNames.push(name);
    }
  }
  return { version, cdDirs, texNames };
}

function safeResolve(sources, assetPath) {
  const norm = String(assetPath || "").replaceAll("\\", "/").toLowerCase();
  try {
    return resolveSourceAsset(sources, norm);
  } catch (err) {
    // Fallback for space-containing legacy material paths inside bsp-pak
    for (const s of sources) {
      if (s.kind === "bsp-pak" && s.available && s.entries?.has(norm)) {
        return { path: norm, found: true, sourceId: s.id, sourceKind: "bsp-pak", status: "bsp_pak_space_path", content: null };
      }
    }
    return { path: norm, found: false, status: "invalid_path", error: err.message };
  }
}

function auditMap(mapName, runtimeSources, csgoSources) {
  const dir = path.join(PORTED_ROOT, mapName);
  const bspPath = path.join(dir, `${mapName}.bsp`);
  const portedVmfPath = path.join(dir, `${mapName}.vmf`);
  const decompiledVmfPath = path.join(dir, `${mapName}.decompiled.vmf`);
  const receiptPath = path.join(dir, "receipt.json");
  const runtimeLuaPath = path.join(dir, `ai_hammer_map_${mapName}.lua`);

  const hasBsp = fs.existsSync(bspPath);
  const bspSizeMB = hasBsp ? Number((fs.statSync(bspPath).size / 1048576).toFixed(2)) : 0;
  const receipt = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, "utf8")) : null;

  const sources = [];
  let pakEntryCount = 0;
  const pakVtfV75 = [];
  if (hasBsp) {
    const pak = createAssetSource({ id: "bsp_pak", kind: "bsp-pak", file: bspPath });
    if (pak.available) {
      sources.push(pak);
      pakEntryCount = pak.entryCount;
      for (const [k] of pak.entries) {
        if (!k.endsWith(".vtf")) continue;
        const h = safeResolve([pak], k);
        if (h.found && h.content && isVtf75IncompatibleForGmod(h.content)) {
          const maj = h.content.readUInt32LE(4), min = h.content.readUInt32LE(8);
          pakVtfV75.push(`${k} (v${maj}.${min})`);
        }
      }
    }
  }
  sources.push(...runtimeSources);

  const vmfPath = fs.existsSync(portedVmfPath) ? portedVmfPath : decompiledVmfPath;
  const vmfInfo = fs.existsSync(vmfPath) ? parseVmfQuick(fs.readFileSync(vmfPath, "utf8")) : null;
  const decInfo = fs.existsSync(decompiledVmfPath) ? parseVmfQuick(fs.readFileSync(decompiledVmfPath, "utf8")) : null;

  // 1. Skybox 6-face check
  const skybox = { skyname: vmfInfo?.skyname || "", missingFaces: [], missingVtfs: [], recoverableFromCsgo: false };
  if (skybox.skyname) {
    let csgoHits = 0;
    for (const suf of SKY_SUFFIXES) {
      const vmtPath = `materials/skybox/${skybox.skyname.toLowerCase()}${suf}.vmt`;
      const hit = safeResolve(sources, vmtPath);
      if (!hit.found) {
        skybox.missingFaces.push(vmtPath);
        if (csgoSources.length && safeResolve(csgoSources, vmtPath).found) csgoHits++;
      } else {
        for (const tref of vmtTextureReferences(hit.content)) {
          if (!safeResolve(sources, tref.path).found) {
            skybox.missingVtfs.push(tref.path);
          }
        }
      }
    }
    skybox.recoverableFromCsgo = csgoHits > 0;
  }

  // 2. Brush / overlay materials check
  const missingVmts = [];
  const missingVtfs = [];
  const csgoOnlyShaderVmts = [];
  const checkedVtf = new Set();

  const IGNORED_VTF_PROXIES = new Set([
    "materials/animatedtextureframenumvar.vtf",
    "materials/_rt_camera.vtf",
    "materials/_rt_waterreflection.vtf",
    "materials/_rt_waterrefraction.vtf"
  ]);
  for (const mat of vmfInfo?.materials || []) {
    if (mat.endsWith(".spr") || mat.endsWith(".vmt")) continue;
    const vmtPath = `materials/${mat}.vmt`;
    const hit = safeResolve(sources, vmtPath);
    if (!hit.found) {
      const inCsgo = csgoSources.length > 0 && safeResolve(csgoSources, vmtPath).found;
      missingVmts.push({ path: vmtPath, inCsgo });
      continue;
    }
    if (!hit.content) continue;
    const vmtTxt = Buffer.from(hit.content).toString("latin1");
    if (/^\s*"?(lightmapped_4wayblend|character|customcharacter|weapondecals)/im.test(vmtTxt)) {
      csgoOnlyShaderVmts.push(vmtPath);
    }
    for (const tref of vmtTextureReferences(hit.content)) {
      if (IGNORED_VTF_PROXIES.has(tref.path) || checkedVtf.has(tref.path)) continue;
      checkedVtf.add(tref.path);
      if (!safeResolve(sources, tref.path).found) {
        const inCsgo = csgoSources.length > 0 && safeResolve(csgoSources, tref.path).found;
        missingVtfs.push({ path: tref.path, fromVmt: vmtPath, inCsgo });
      }
    }
  }

  // 3. Models check (missing .mdl, v49 CS:GO MDL version, missing model .vmt)
  const missingModels = [];
  const v49Models = [];
  const missingModelMaterials = [];

  for (const mdl of vmfInfo?.models || []) {
    const hit = safeResolve(sources, mdl);
    if (!hit.found) {
      const inCsgo = csgoSources.length > 0 && safeResolve(csgoSources, mdl).found;
      missingModels.push({ path: mdl, inCsgo });
      continue;
    }
    const studio = inspectMdlStudioQuick(hit.content);
    if (studio) {
      if (studio.version >= 49) v49Models.push({ path: mdl, version: studio.version, source: hit.sourceId });
      for (const name of studio.texNames) {
        const candidates = studio.cdDirs.length
          ? studio.cdDirs.map((cd) => `materials/${cd}${name}.vmt`.toLowerCase())
          : [`materials/${name}.vmt`.toLowerCase()];
        const foundAny = candidates.some((c) => safeResolve(sources, c).found);
        if (!foundAny) {
          missingModelMaterials.push({ model: mdl, material: candidates[0] });
        }
      }
    }
  }

  // 4. Weapon placement audit (all 3 categories)
  const decVWeapons = (decInfo?.weaponModels || []).filter((w) => /\/v_[^/]+\.mdl$/i.test(w.model));
  const weaponAudit = {
    displayModelCount: vmfInfo?.weaponModels?.length || 0,
    decompiledViewModelProps: decVWeapons.length,
    weaponEntityCount: vmfInfo?.weaponEntities?.length || 0,
    nonZeroAngleWeaponEntities: (vmfInfo?.weaponEntities || []).filter((w) => w.angles && w.angles !== "0 0 0").length,
    sampleDisplayModels: (vmfInfo?.weaponModels || []).slice(0, 6)
  };

  // 5. Render distance / fog audit
  const shortFog = (vmfInfo?.fogControllers || []).filter(
    (f) => f.fogenable === "1" && ((f.farz > 0 && f.farz < 4000) || (f.fogend > 0 && f.fogend < 3500))
  );

  // 6. Grading
  const blockers = [];
  if (!hasBsp) blockers.push("未编译出 BSP");
  if (skybox.missingFaces.length > 0 || skybox.missingVtfs.length > 0 || skybox.skyname.toLowerCase() === "nukeblank") {
    blockers.push(`天空盒异常(${skybox.skyname})`);
  }
  if (pakVtfV75.length > 0) blockers.push(`VTF7.5不兼容贴图(${pakVtfV75.length})`);
  if (missingVmts.length > 0 || missingVtfs.length > 0) blockers.push(`缺失贴图(VMT:${missingVmts.length},VTF:${missingVtfs.length})`);
  if (csgoOnlyShaderVmts.length > 0) blockers.push(`CSGO不兼容Shader(${csgoOnlyShaderVmts.length})`);
  if (missingModels.length > 0) blockers.push(`缺失模型(${missingModels.length})`);
  if (v49Models.length > 0) blockers.push(`CSGO v49模型(${v49Models.length})`);
  if (missingModelMaterials.length > 0) blockers.push(`模型缺材质(${missingModelMaterials.length})`);
  if (weaponAudit.decompiledViewModelProps > 0) blockers.push(`v_*->w_*展示枪待校正(${weaponAudit.decompiledViewModelProps})`);
  if (shortFog.length > 0) blockers.push(`短视距雾截断(${shortFog.length})`);
  if (!fs.existsSync(runtimeLuaPath)) blockers.push("未接入统一运行时配置Lua");

  let grade = "可行";
  if (!hasBsp) grade = "暂缓(未编译)";
  else if (blockers.length > 0) grade = "需回炉";

  return {
    map: mapName,
    grade,
    hasBsp,
    bspSizeMB,
    pakEntryCount,
    hasRuntimeMapLua: fs.existsSync(runtimeLuaPath),
    receiptOk: receipt?.ok ?? false,
    receiptPlayable: receipt?.playableVerified ?? false,
    skybox,
    materials: {
      total: vmfInfo?.materials?.length || 0,
      missingVmtCount: missingVmts.length,
      missingVtfCount: missingVtfs.length,
      csgoOnlyShaderCount: csgoOnlyShaderVmts.length,
      pakVtfV75Count: pakVtfV75.length,
      pakVtfV75Sample: pakVtfV75.slice(0, 15),
      missingVmtsSample: missingVmts.slice(0, 15),
      missingVtfsSample: missingVtfs.slice(0, 15)
    },
    models: {
      total: vmfInfo?.models?.length || 0,
      missingCount: missingModels.length,
      v49Count: v49Models.length,
      missingModelMaterialCount: missingModelMaterials.length,
      missingModelsSample: missingModels.slice(0, 15),
      v49ModelsSample: v49Models.slice(0, 10),
      missingModelMaterialsSample: missingModelMaterials.slice(0, 15)
    },
    weapons: weaponAudit,
    shortFog,
    blockers
  };
}

function main() {
  const runtimeSources = buildRuntimeSources();
  const csgoSources = buildCsgoSources();
  const maps = fs.readdirSync(PORTED_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const results = maps.map((m) => auditMap(m, runtimeSources, csgoSources));
  const report = {
    schema: "ai-hammer-ported-maps-audit-v1",
    generatedAt: new Date().toISOString(),
    runtimeSources: runtimeSources.map((s) => s.id),
    csgoSources: csgoSources.map((s) => s.id),
    summary: {
      total: results.length,
      pass: results.filter((r) => r.grade === "可行").length,
      rework: results.filter((r) => r.grade === "需回炉").length,
      deferred: results.filter((r) => r.grade.startsWith("暂缓")).length
    },
    maps: results
  };

  const outPath = path.join(PORTED_ROOT, "ported_maps_audit_report.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");

  console.log("AUDIT_REPORT_WRITTEN:", outPath);
  console.log("RUNTIME_SOURCES:", report.runtimeSources.join(", "));
  console.log("CSGO_SOURCES:", report.csgoSources.join(", "));
  for (const r of results) {
    console.log(
      `\n[${r.grade}] ${r.map} (BSP=${r.hasBsp ? r.bspSizeMB + "MB" : "NONE"}, pak=${r.pakEntryCount})`
    );
    console.log(
      `  sky=${r.skybox.skyname} (missFaces=${r.skybox.missingFaces.length}, missVtfs=${r.skybox.missingVtfs.length}, inCsgo=${r.skybox.recoverableFromCsgo})`
    );
    console.log(
      `  mats=${r.materials.total} (missVmt=${r.materials.missingVmtCount}, missVtf=${r.materials.missingVtfCount}, badShader=${r.materials.csgoOnlyShaderCount})`
    );
    console.log(
      `  mdls=${r.models.total} (missMdl=${r.models.missingCount}, v49=${r.models.v49Count}, missMdlMat=${r.models.missingModelMaterialCount})`
    );
    console.log(
      `  weapons: display=${r.weapons.displayModelCount}, decVProps=${r.weapons.decompiledViewModelProps}, entities=${r.weapons.weaponEntityCount} (angled=${r.weapons.nonZeroAngleWeaponEntities})`
    );
    console.log(`  shortFog=${r.shortFog.length}, runtimeLua=${r.hasRuntimeMapLua}`);
    console.log(`  blockers: ${r.blockers.join(" | ") || "NONE"}`);
  }
}

main();
