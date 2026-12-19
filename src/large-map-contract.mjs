/**
 * P0 Large-Map Performance Profiler & No-Regression Modification Contract
 * (`large-map-contract.mjs`).
 *
 * Built around the hard rule: "Optimize a real 25+ MiB DarkRP map (e.g.
 * `rp_riverden_v1a`) WITHOUT damaging gameplay, I/O, doors/elevators,
 * displacements, spawns, or engine budgets."
 *
 * Pure read-only analysis & before/after contract verification; never mutates
 * map files on disk.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { VmfError, decodeVmf, digest, parseVmf } from "./vmf-lossless.mjs";

export const LARGE_MAP_PERF_SCHEMA = "source1-large-map-perf-v1";
export const MODIFICATION_CONTRACT_SCHEMA = "source1-modification-contract-v1";

const PROTECTED_GAMEPLAY_CLASSES = Object.freeze([
  "info_player_start",
  "info_player_deathmatch",
  "trigger_teleport",
  "info_teleport_destination",
  "trigger_multiple",
  "func_tracktrain",
  "func_tanktrain",
  "path_track",
  "info_landmark",
  "prop_door_rotating",
  "func_door",
  "func_door_rotating",
  "func_button",
  "info_ladder",
]);

// Entities whose exact Hammer `id` (`MapCreationID` in Garry's Mod / DarkRP) and
// world `origin` MUST remain immutable so existing DarkRP door groups, spawns,
// jails, and teleport rooms stay 100% compatible.
const DARKRP_IDENTITY_CLASSES = new Set([
  "prop_door_rotating",
  "func_door",
  "func_door_rotating",
  "info_player_start",
  "info_player_deathmatch",
  "trigger_teleport",
  "info_teleport_destination",
  "info_landmark",
]);

function parseOriginVec(val) {
  if (typeof val !== "string") return null;
  const parts = val.trim().split(/\s+/).map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function getPairMap(blockNode) {
  const map = new Map();
  for (const child of blockNode.children) {
    if (child.kind === "pair") {
      const k = child.key.toLowerCase();
      if (!map.has(k)) map.set(k, child.value);
    }
  }
  return map;
}

function inspectBspSummary(bspBytes) {
  const b = Buffer.from(bspBytes.buffer, bspBytes.byteOffset, bspBytes.byteLength);
  if (b.length < 1036 || b.toString("ascii", 0, 4) !== "VBSP") {
    throw new VmfError("CONTRACT_BSP", "Expected VBSP v20 byte buffer");
  }
  const lump = (id) => ({
    offset: b.readInt32LE(8 + id * 16),
    length: b.readInt32LE(12 + id * 16),
  });
  const visLump = lump(4);
  const visClusters = visLump.length >= 4 ? b.readInt32LE(visLump.offset) : 0;

  // Static props lump (sprp inside lump 35)
  const gl = lump(35);
  let staticProps = { total: 0, noFade: 0, castsShadows: 0, fadeLe3000: 0, fadeGt3000: 0 };
  if (gl.length >= 4) {
    const glCount = b.readInt32LE(gl.offset);
    for (let i = 0; i < glCount; i++) {
      const o = gl.offset + 4 + i * 16;
      const id = b.readInt32LE(o), fileOfs = b.readInt32LE(o + 8), fileLen = b.readInt32LE(o + 12);
      if (id === 0x73707270 && fileOfs > 0 && fileOfs + fileLen <= b.length) {
        let p = fileOfs;
        const dictCount = b.readInt32LE(p); p += 4 + dictCount * 128;
        const leafCount = b.readInt32LE(p); p += 4 + leafCount * 2;
        const propCount = b.readInt32LE(p); p += 4;
        const stride = propCount > 0 ? Math.floor((fileOfs + fileLen - p) / propCount) : 0;
        staticProps.total = propCount;
        if (stride >= 44) {
          for (let k = 0; k < propCount; k++) {
            const po = p + k * stride;
            const flags = b.readUInt8(po + 31);
            const fadeMax = b.readFloatLE(po + 40);
            if (!(flags & 0x10)) staticProps.castsShadows++;
            if (fadeMax <= 0) staticProps.noFade++;
            else if (fadeMax <= 3000) staticProps.fadeLe3000++;
            else staticProps.fadeGt3000++;
          }
        }
      }
    }
  }

  return {
    bytes: b.length,
    brushes: Math.floor(lump(18).length / 12),
    brushSides: Math.floor(lump(19).length / 8),
    planes: Math.floor(lump(1).length / 20),
    vertexes: Math.floor(lump(3).length / 12),
    faces: Math.floor(lump(7).length / 56),
    texinfos: Math.floor(lump(6).length / 72),
    texdatas: Math.floor(lump(2).length / 32),
    dispinfos: Math.floor(lump(26).length / 176),
    areaportalLumpEntries: Math.floor(lump(20).length / 12),
    visClusters,
    visSizeKB: +(visLump.length / 1024).toFixed(1),
    lightmapLdrMB: +(lump(8).length / 1048576).toFixed(2),
    lightmapHdrMB: +(lump(53).length / 1048576).toFixed(2),
    pakfileMB: +(lump(40).length / 1048576).toFixed(2),
    staticProps,
  };
}

/**
 * Extract a complete, deterministic structural + dependency + displacement +
 * optimization fingerprint from a VMF buffer.
 */
export function extractVmfProfile(vmfBytes) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;

  const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
  let worldSolids = 0, detailSolids = 0, brushEntSolids = 0, dispSolids = 0;
  let worldFaces = 0, worldNodrawFaces = 0;
  let detailFaces = 0, detailNodrawFaces = 0;
  let hintFaces = 0, skipFaces = 0;
  const lightmapScaleHist = {};
  const dispHashes = [];

  function scanSolid(solidNode, ownerCls) {
    let faces = 0, nodraw = 0, hasDisp = false;
    for (const child of solidNode.children) {
      if (child.kind !== "block" || child.name !== "side") continue;
      faces++;
      let mat = "", lms = "16";
      for (const sc of child.children) {
        if (sc.kind === "pair") {
          const k = sc.key.toLowerCase();
          if (k === "material") mat = sc.value.toLowerCase();
          else if (k === "lightmapscale") lms = sc.value;
        } else if (sc.kind === "block" && sc.name === "dispinfo") {
          hasDisp = true;
          // Canonicalize whitespace inside dispinfo so formatting tweaks don't false-positive,
          // while ANY change to power/startposition/normals/distances/alphas changes the hash!
          const dispText = text.slice(sc.span[0], sc.span[1]).replace(/\s+/g, " ").trim();
          dispHashes.push(sha256Text(dispText));
        }
      }
      if (mat.includes("toolsnodraw")) nodraw++;
      if (mat.includes("toolshint")) hintFaces++;
      if (mat.includes("toolsskip")) skipFaces++;
      lightmapScaleHist[lms] = (lightmapScaleHist[lms] || 0) + 1;
    }
    if (hasDisp) dispSolids++;
    if (ownerCls === "world") {
      worldSolids++;
      worldFaces += faces;
      worldNodrawFaces += nodraw;
    } else if (ownerCls === "func_detail") {
      detailSolids++;
      detailFaces += faces;
      detailNodrawFaces += nodraw;
    } else {
      brushEntSolids++;
    }
  }

  if (worldNode) {
    for (const child of worldNode.children) {
      if (child.kind === "block" && child.name === "solid") scanSolid(child, "world");
    }
  }

  const classCounts = {};
  const protectedGameplayCounts = Object.fromEntries(PROTECTED_GAMEPLAY_CLASSES.map((c) => [c, 0]));
  const ioOutputs = []; // sorted canonical strings: "id|cls|output|value"
  const targetnames = new Set();
  const referencedTargets = new Set();
  const parentedEntities = new Map(); // id -> { cls, parentname, targetname, model }
  const protectedDynamicOrSprite = new Map(); // id -> { cls, reasons, model }
  const darkrpIdentityLock = new Map(); // id -> { cls, origin: [x,y,z]|null }
  const fogs = [];

  const propStatic = { total: 0, noFade: 0, castsShadows: 0, fadeLe3000: 0, fadeGt3000: 0 };
  const propDynamic = { total: 0, hasParent: 0, hasAnim: 0, hasNameOrIO: 0, safeStaticCandidates: 0 };
  const envSprite = { total: 0, hasParent: 0, hasNameOrIO: 0, uncontrolled: 0 };

  for (const ent of parsed.entities) {
    const pairs = getPairMap(ent);
    const id = pairs.get("id") ?? "";
    const cls = (pairs.get("classname") ?? "").toLowerCase();
    const tn = (pairs.get("targetname") ?? "").trim();
    const pn = (pairs.get("parentname") ?? "").trim();
    const model = (pairs.get("model") ?? "").trim().toLowerCase();
    const defaultAnim = (pairs.get("defaultanim") ?? "").trim();

    classCounts[cls] = (classCounts[cls] || 0) + 1;
    if (Object.hasOwn(protectedGameplayCounts, cls)) protectedGameplayCounts[cls]++;
    if (id && DARKRP_IDENTITY_CLASSES.has(cls)) {
      darkrpIdentityLock.set(id, { cls, origin: parseOriginVec(pairs.get("origin") ?? null) });
    }
    if (tn) targetnames.add(tn.toLowerCase());
    if (pn) {
      referencedTargets.add(pn.toLowerCase());
      parentedEntities.set(id, { cls, parentname: pn, targetname: tn || null, model: model || null });
    }

    let hasIO = false;
    for (const child of ent.children) {
      if (child.kind === "block" && child.name === "solid") {
        scanSolid(child, cls);
      } else if (child.kind === "block" && child.name === "connections") {
        hasIO = true;
        for (const outPair of child.children) {
          if (outPair.kind !== "pair") continue;
          const val = outPair.value;
          ioOutputs.push(`${id}|${cls}|${outPair.key.toLowerCase()}|${val}`);
          const target = val.split(/[,\x1b]/)[0].trim().toLowerCase();
          if (target && !target.startsWith("!")) referencedTargets.add(target);
        }
      }
    }

    if (cls === "env_fog_controller") {
      fogs.push({
        fogenable: pairs.get("fogenable") ?? null,
        fogstart: pairs.get("fogstart") ?? null,
        fogend: pairs.get("fogend") ?? null,
        farz: pairs.get("farz") ?? null,
      });
    } else if (cls === "prop_static") {
      propStatic.total++;
      const fadeMax = Number(pairs.get("fademaxdist") ?? "0");
      const noShadow = pairs.get("disableshadows") === "1";
      if (!noShadow) propStatic.castsShadows++;
      if (!Number.isFinite(fadeMax) || fadeMax <= 0) propStatic.noFade++;
      else if (fadeMax <= 3000) propStatic.fadeLe3000++;
      else propStatic.fadeGt3000++;
    } else if (cls === "prop_dynamic" || cls === "prop_dynamic_override") {
      propDynamic.total++;
      const reasons = [];
      if (pn) { propDynamic.hasParent++; reasons.push("parentname"); }
      if (defaultAnim) { propDynamic.hasAnim++; reasons.push("DefaultAnim"); }
      if (tn || hasIO) { propDynamic.hasNameOrIO++; reasons.push(hasIO ? "connections" : "targetname"); }
      if (reasons.length > 0) {
        protectedDynamicOrSprite.set(id, { cls, reasons, model });
      } else {
        propDynamic.safeStaticCandidates++;
      }
    } else if (cls === "env_sprite" || cls === "env_sprite_oriented") {
      envSprite.total++;
      const reasons = [];
      if (pn) { envSprite.hasParent++; reasons.push("parentname"); }
      if (tn || hasIO) { envSprite.hasNameOrIO++; reasons.push(hasIO ? "connections" : "targetname"); }
      if (reasons.length > 0) protectedDynamicOrSprite.set(id, { cls, reasons, model });
      else envSprite.uncontrolled++;
    }
  }

  dispHashes.sort();
  ioOutputs.sort();

  const totalSolids = worldSolids + detailSolids + brushEntSolids;
  // In Source VBSP, displacement solids compile into LUMP_DISPINFO and do NOT consume LUMP_BRUSHES.
  const vbspBrushEstimate = Math.max(0, totalSolids - dispSolids);
  // Runtime edict estimate: exclude compile-only entities (prop_static, func_detail, func_occluder, light, light_spot, light_environment, info_overlay, infodecal, func_viscluster, env_cubemap)
  const compileOnly = new Set(["prop_static", "func_detail", "func_occluder", "light", "light_spot", "light_environment", "info_overlay", "infodecal", "func_viscluster", "env_cubemap"]);
  let runtimeEdictEstimate = 0;
  for (const [c, cnt] of Object.entries(classCounts)) {
    if (!compileOnly.has(c)) runtimeEdictEstimate += cnt;
  }

  return {
    sha256: digest(buf),
    bytes: buf.length,
    solids: {
      total: totalSolids,
      displacementSolids: dispSolids,
      vbspBrushEstimate,
      world: worldSolids,
      func_detail: detailSolids,
      brushEntities: brushEntSolids,
      detailRatioPct: +((detailSolids / Math.max(1, worldSolids + detailSolids)) * 100).toFixed(1),
    },
    faces: {
      worldFaces,
      worldNodrawPct: +((worldNodrawFaces / Math.max(1, worldFaces)) * 100).toFixed(1),
      detailFaces,
      detailNodrawPct: +((detailNodrawFaces / Math.max(1, detailFaces)) * 100).toFixed(1),
      hintFaces,
      skipFaces,
      lightmapScaleTop: Object.entries(lightmapScaleHist).sort((a, b) => b[1] - a[1]).slice(0, 8),
    },
    displacements: {
      count: dispHashes.length,
      fingerprint: sha256Text(dispHashes.join("\n")),
    },
    entities: {
      total: parsed.entities.length,
      runtimeEdictEstimate,
      ioOutputCount: ioOutputs.length,
      ioFingerprint: sha256Text(ioOutputs.join("\n")),
      doors: (classCounts.prop_door_rotating || 0) + (classCounts.func_door || 0) + (classCounts.func_door_rotating || 0),
      areaportals: (classCounts.func_areaportal || 0) + (classCounts.func_areaportalwindow || 0),
      areaportalWindows: classCounts.func_areaportalwindow || 0,
      occluders: classCounts.func_occluder || 0,
      visclusters: classCounts.func_viscluster || 0,
      protectedGameplayCounts,
    },
    propStatic,
    propDynamic,
    envSprite,
    fogs,
    _internal: {
      ioOutputs: new Set(ioOutputs),
      targetnames,
      referencedTargets,
      parentedEntities,
      protectedDynamicOrSprite,
      darkrpIdentityLock,
    },
  };
}

/**
 * First-class Large-Map Performance & Headroom Profiler (`inspect.perf`).
 */
export function inspectLargeMapPerf({ vmfBytes = null, vmfPath = null, bspBytes = null, bspPath = null } = {}) {
  const vBuf = vmfBytes ?? (vmfPath && existsSync(vmfPath) ? readFileSync(vmfPath) : null);
  const bBuf = bspBytes ?? (bspPath && existsSync(bspPath) ? readFileSync(bspPath) : null);
  if (!vBuf && !bBuf) throw new VmfError("PERF_INPUT", "At least one of vmfBytes/vmfPath or bspBytes/bspPath is required");

  const vmfProfile = vBuf ? extractVmfProfile(vBuf) : null;
  const bspSummary = bBuf ? inspectBspSummary(bBuf) : null;

  const findings = [];
  if (vmfProfile) {
    if (vmfProfile.entities.doors >= 40 && vmfProfile.entities.areaportals < vmfProfile.entities.doors * 0.15) {
      findings.push({
        severity: "high", code: "LOW_AREAPORTAL_COVERAGE",
        detail: `${vmfProfile.entities.doors} doors vs only ${vmfProfile.entities.areaportals} areaportals (${vmfProfile.entities.occluders} occluders)`,
      });
    }
    if (vmfProfile.propStatic.noFade > 200) {
      findings.push({
        severity: "high", code: "STATIC_PROPS_UNFADED",
        detail: `${vmfProfile.propStatic.noFade}/${vmfProfile.propStatic.total} static props have no fade distance (${vmfProfile.propStatic.castsShadows} cast shadows)`,
      });
    }
    if (vmfProfile.propDynamic.safeStaticCandidates > 20) {
      findings.push({
        severity: "medium", code: "DYNAMIC_PROPS_DOWNGRADEABLE",
        detail: `${vmfProfile.propDynamic.safeStaticCandidates}/${vmfProfile.propDynamic.total} prop_dynamic have no parent/anim/IO and can safely become prop_static (${vmfProfile.propDynamic.hasParent} parented + ${vmfProfile.propDynamic.hasAnim} animated protected)`,
      });
    }
    if (vmfProfile.solids.vbspBrushEstimate > 7000) {
      findings.push({
        severity: "warning", code: "BRUSH_HEADROOM_TIGHT",
        detail: `${vmfProfile.solids.vbspBrushEstimate}/8192 VBSP brushes (${8192 - vmfProfile.solids.vbspBrushEstimate} headroom before vanilla VBSP cap; ${vmfProfile.solids.displacementSolids} displacement solids excluded)`,
      });
    }
    if (vmfProfile.fogs.some((f) => f.farz === "-1")) {
      findings.push({
        severity: "medium", code: "FOG_FARZ_DISABLED",
        detail: `env_fog_controller has farz=-1 (no far-plane culling)`,
      });
    }
  }

  const cleanVmf = vmfProfile ? { ...vmfProfile } : null;
  if (cleanVmf) delete cleanVmf._internal;

  return {
    schema: LARGE_MAP_PERF_SCHEMA,
    vmf: cleanVmf,
    bsp: bspSummary,
    findings,
  };
}

/**
 * 4-Gate No-Regression Modification Contract (`inspect.contract`).
 *
 * Verifies that an optimized VMF (`afterBytes`) preserves 100% of gameplay,
 * I/O connections, parented/animated dynamic props, displacements, and engine
 * budget ceilings compared to `beforeBytes`.
 */
export function verifyModificationContract(
  beforeBytes,
  afterBytes,
  {
    profile = "stock",
    maxBrushes = undefined,
    maxDisplacements = 2048,
    allowBrushGrowth = 512,
    allowEdictGrowth = 0,
    allowDisplacementEdits = false,
    enforceDarkRpIdentity = true,
    originTolerance = 0.5,
    allowedRemovedIo = [],
    allowedRemovedEntityIds = [],
  } = {},
) {
  const effectiveMaxBrushes = maxBrushes ?? (profile === "gmod" || profile === "gmod-x64" ? 16384 : 8192);
  const before = extractVmfProfile(beforeBytes);
  const after = extractVmfProfile(afterBytes);
  const violations = [];
  const gates = [];

  const allowIo = new Set(allowedRemovedIo);
  const allowIds = new Set(allowedRemovedEntityIds.map(String));

  // Gate 1: I/O & Dependency Lock (connections + targetnames + parented/animated prop_dynamic & env_sprite)
  const ioViolations = [];
  for (const io of before._internal.ioOutputs) {
    if (!after._internal.ioOutputs.has(io) && !allowIo.has(io)) {
      ioViolations.push({ code: "IO_OUTPUT_LOST", detail: io });
    }
  }
  for (const ref of before._internal.referencedTargets) {
    if (before._internal.targetnames.has(ref) && !after._internal.targetnames.has(ref)) {
      ioViolations.push({ code: "TARGETNAME_BROKEN", detail: `Referenced targetname "${ref}" disappeared` });
    }
  }
  // Check every protected prop_dynamic / env_sprite (parented, animated, named, or I/O-connected)
  const afterEntitiesById = new Map();
  const afterParsed = parseVmf(afterBytes instanceof Uint8Array ? afterBytes : Buffer.from(String(afterBytes), "utf8"));
  for (const ent of afterParsed.entities) {
    const pm = getPairMap(ent);
    afterEntitiesById.set(pm.get("id") ?? "", (pm.get("classname") ?? "").toLowerCase());
  }
  for (const [id, info] of before._internal.protectedDynamicOrSprite.entries()) {
    if (allowIds.has(id)) continue;
    const afterCls = afterEntitiesById.get(id);
    if (!afterCls) {
      ioViolations.push({
        code: "PROTECTED_ENTITY_DELETED",
        detail: `Entity id=${id} (${info.cls}, protected by ${info.reasons.join("+")}, model=${info.model}) was deleted`,
      });
    } else if (afterCls !== info.cls) {
      ioViolations.push({
        code: "PROTECTED_ENTITY_DOWNGRADED",
        detail: `Entity id=${id} (${info.cls} -> ${afterCls}) was protected by ${info.reasons.join("+")} (model=${info.model})`,
      });
    }
  }
  gates.push({ id: "IO_AND_DEPENDENCY_GATE", ok: ioViolations.length === 0, violationCount: ioViolations.length });
  violations.push(...ioViolations.slice(0, 50));

  // Gate 2: Displacement Fidelity
  const dispOk = allowDisplacementEdits || (
    before.displacements.count === after.displacements.count &&
    before.displacements.fingerprint === after.displacements.fingerprint
  );
  if (!dispOk) {
    violations.push({
      code: "DISPLACEMENT_DRIFT",
      detail: `Displacements changed (${before.displacements.count} -> ${after.displacements.count}, hash mismatch)`,
    });
  }
  gates.push({ id: "DISPLACEMENT_FIDELITY_GATE", ok: dispOk, violationCount: dispOk ? 0 : 1 });

  // Gate 3: Engine Budget Redlines
  const budgetViolations = [];
  if (after.solids.vbspBrushEstimate > effectiveMaxBrushes) {
    budgetViolations.push({
      code: "BRUSH_LIMIT_EXCEEDED",
      detail: `${after.solids.vbspBrushEstimate} > ${effectiveMaxBrushes} (total VMF solids=${after.solids.total}, displacementSolids=${after.solids.displacementSolids})`,
    });
  }
  const brushGrowth = after.solids.vbspBrushEstimate - before.solids.vbspBrushEstimate;
  if (brushGrowth > allowBrushGrowth) {
    budgetViolations.push({
      code: "BRUSH_GROWTH_EXCEEDED",
      detail: `Net VBSP brush growth +${brushGrowth} exceeds budget +${allowBrushGrowth}`,
    });
  }
  if (after.displacements.count > maxDisplacements) {
    budgetViolations.push({ code: "DISP_LIMIT_EXCEEDED", detail: `${after.displacements.count} > ${maxDisplacements}` });
  }
  if (after.entities.runtimeEdictEstimate - before.entities.runtimeEdictEstimate > allowEdictGrowth) {
    budgetViolations.push({
      code: "EDICT_BUDGET_REGRESSION",
      detail: `Estimated runtime edicts grew by +${after.entities.runtimeEdictEstimate - before.entities.runtimeEdictEstimate} (allowed +${allowEdictGrowth})`,
    });
  }
  gates.push({ id: "ENGINE_BUDGET_REDLINE_GATE", ok: budgetViolations.length === 0, violationCount: budgetViolations.length });
  violations.push(...budgetViolations);

  // Gate 4: Protected Gameplay Entities
  const gameplayViolations = [];
  for (const cls of PROTECTED_GAMEPLAY_CLASSES) {
    const bCnt = before.entities.protectedGameplayCounts[cls] || 0;
    const aCnt = after.entities.protectedGameplayCounts[cls] || 0;
    if (aCnt < bCnt) {
      gameplayViolations.push({
        code: "GAMEPLAY_ENTITY_LOST",
        detail: `${cls} decreased from ${bCnt} to ${aCnt}`,
      });
    }
  }
  gates.push({ id: "GAMEPLAY_ENTITIES_GATE", ok: gameplayViolations.length === 0, violationCount: gameplayViolations.length });
  violations.push(...gameplayViolations);

  // Gate 5: DarkRP Entity Identity Lock (MapCreationID + exact origin for doors, spawns, teleports, landmarks)
  const identityViolations = [];
  if (enforceDarkRpIdentity) {
    for (const [id, bInfo] of before._internal.darkrpIdentityLock.entries()) {
      if (allowIds.has(id)) continue;
      const aInfo = after._internal.darkrpIdentityLock.get(id);
      if (!aInfo) {
        identityViolations.push({
          code: "DARKRP_MAPCREATIONID_LOST",
          detail: `${bInfo.cls} id=${id} (MapCreationID) disappeared or was renumbered`,
        });
      } else if (aInfo.cls !== bInfo.cls) {
        identityViolations.push({
          code: "DARKRP_ENTITY_CLASS_CHANGED",
          detail: `id=${id} changed classname ${bInfo.cls} -> ${aInfo.cls}`,
        });
      } else if (bInfo.origin && aInfo.origin) {
        const dist = Math.hypot(
          aInfo.origin[0] - bInfo.origin[0],
          aInfo.origin[1] - bInfo.origin[1],
          aInfo.origin[2] - bInfo.origin[2],
        );
        if (dist > originTolerance) {
          identityViolations.push({
            code: "DARKRP_ENTITY_ORIGIN_DRIFT",
            detail: `${bInfo.cls} id=${id} moved by ${dist.toFixed(2)}u (> ${originTolerance}u)`,
          });
        }
      }
    }
  }
  gates.push({ id: "DARKRP_ENTITY_IDENTITY_GATE", ok: identityViolations.length === 0, violationCount: identityViolations.length });
  violations.push(...identityViolations.slice(0, 50));

  const ok = gates.every((g) => g.ok);
  const clean = (p) => { const c = { ...p }; delete c._internal; return c; };

  return {
    schema: MODIFICATION_CONTRACT_SCHEMA,
    ok,
    verdict: ok ? "PASS" : "BLOCKED",
    gates,
    violationCount: violations.length,
    violations,
    deltas: {
      bytes: after.bytes - before.bytes,
      solids: after.solids.total - before.solids.total,
      vbspBrushEstimate: after.solids.vbspBrushEstimate - before.solids.vbspBrushEstimate,
      worldSolids: after.solids.world - before.solids.world,
      funcDetailSolids: after.solids.func_detail - before.solids.func_detail,
      runtimeEdictEstimate: after.entities.runtimeEdictEstimate - before.entities.runtimeEdictEstimate,
      areaportals: after.entities.areaportals - before.entities.areaportals,
      occluders: after.entities.occluders - before.entities.occluders,
      unfadeStaticProps: after.propStatic.noFade - before.propStatic.noFade,
      shadowStaticProps: after.propStatic.castsShadows - before.propStatic.castsShadows,
    },
    beforeSummary: clean(before),
    afterSummary: clean(after),
  };
}
