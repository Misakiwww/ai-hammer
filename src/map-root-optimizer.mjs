/**
 * P1 General-Purpose Large-Map Root Optimization Engine (`map-root-optimizer.mjs`).
 *
 * Deterministic, span-preserving VMF surgical transforms built for Garry's Mod
 * (Source 2013 x86-64) multiplayer RP maps. Every transform:
 *   - Operates via surgical span replacements on original VMF text (preserving
 *     untouched blocks, formatting, comments, displacements, and Hammer IDs)
 *   - Never alters the Hammer `id` (`MapCreationID`) or `origin` of doors, spawns,
 *     teleports, or landmarks
 *   - Supports `dryRun: true` and returns exact structured metrics
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { VmfError, parseVmf } from "./vmf-lossless.mjs";

export const MAP_OPTIMIZER_SCHEMA = "source1-map-root-optimizer-v1";

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  let prevStart = Infinity;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new VmfError("OPT_SPAN_OVERLAP", `Overlapping VMF edit spans at ${e.start}..${e.end}`);
    }
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}

function getPairNodes(blockNode) {
  const map = new Map();
  for (const c of blockNode.children) {
    if (c.kind === "pair") {
      const k = c.key.toLowerCase();
      if (!map.has(k)) map.set(k, c);
    }
  }
  return map;
}

function findMaxId(nodes) {
  let maxId = 1000;
  const walk = (list) => {
    for (const n of list) {
      if (n.kind === "pair" && n.key === "id" && /^[0-9]+$/.test(n.value)) {
        const v = Number(n.value);
        if (v > maxId) maxId = v;
      } else if (n.kind === "block" && n.children) {
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return maxId;
}

function parseOrigin(val) {
  if (typeof val !== "string") return null;
  const p = val.trim().split(/\s+/).map(Number);
  return p.length === 3 && p.every(Number.isFinite) ? p : null;
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function setOrInsertPairsInBlock(text, blockNode, kvUpdates, eol) {
  const existing = getPairNodes(blockNode);
  const blockText = text.slice(blockNode.span[0], blockNode.span[1]);
  const base = blockNode.span[0];
  const localEdits = [];
  const toInsert = [];

  for (const [kRaw, newVal] of Object.entries(kvUpdates)) {
    const kLow = kRaw.toLowerCase();
    const node = existing.get(kLow);
    if (node) {
      if (node.value !== String(newVal)) {
        const rawPair = text.slice(node.span[0], node.span[1]);
        const replaced = rawPair.replace(/"([^"]*)"(\s+)"([^"]*)"/, `"$1"$2"${String(newVal)}"`);
        localEdits.push({ start: node.span[0] - base, end: node.span[1] - base, replacement: replaced });
      }
    } else {
      toInsert.push(`\t"${kRaw}" "${String(newVal)}"`);
    }
  }

  let updated = applySpanEdits(blockText, localEdits);
  if (toInsert.length > 0) {
    // Insert right after the first `{` line
    const braceIdx = updated.indexOf("{");
    if (braceIdx >= 0) {
      const insertAt = braceIdx + 1;
      updated = updated.slice(0, insertAt) + eol + toInsert.join(eol) + updated.slice(insertAt);
    }
  }
  return updated;
}

/**
 * 1. Synchronize `env_fog_controller` + `sky_camera` fog & `farz`, and optionally
 *    ensure a `water_lod_control` entity exists with conservative near-true/far-cheap distances.
 */
export function configureFogFarZAndWaterLod(
  vmfBytes,
  {
    fogstart = 1800,
    fogend = 10000,
    farz = 11000,
    fogmaxdensity = 1,
    ensureWaterLodControl = true,
    cheapWaterStart = 2200,
    cheapWaterEnd = 4200,
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const edits = [];
  let fogUpdated = 0, skyUpdated = 0, waterLodUpdated = 0, waterLodInserted = 0;

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    if (cls === "env_fog_controller") {
      const repl = setOrInsertPairsInBlock(text, ent, {
        fogenable: "1",
        fogstart: String(fogstart),
        fogend: String(fogend),
        farz: String(farz),
        fogmaxdensity: String(fogmaxdensity),
      }, eol);
      if (repl !== text.slice(ent.span[0], ent.span[1])) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
        fogUpdated++;
      }
    } else if (cls === "sky_camera") {
      // Scale sky_camera fog distances by 1/scale (typically 16) OR keep synchronized world fog
      // In Source 1, sky_camera uses world-unit fogstart/fogend when fog is matched to env_fog_controller!
      const repl = setOrInsertPairsInBlock(text, ent, {
        fogenable: "1",
        fogstart: String(fogstart),
        fogend: String(fogend),
        fogmaxdensity: String(fogmaxdensity),
      }, eol);
      if (repl !== text.slice(ent.span[0], ent.span[1])) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
        skyUpdated++;
      }
    } else if (cls === "water_lod_control" && ensureWaterLodControl) {
      const repl = setOrInsertPairsInBlock(text, ent, {
        cheapwaterstartdistance: String(cheapWaterStart),
        cheapwaterenddistance: String(cheapWaterEnd),
      }, eol);
      if (repl !== text.slice(ent.span[0], ent.span[1])) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
      }
      waterLodUpdated++;
    }
  }

  let outText = dryRun ? text : applySpanEdits(text, edits);
  if (ensureWaterLodControl && waterLodUpdated === 0) {
    const newId = findMaxId(parsed.nodes) + 10;
    const block = [
      `entity`,
      `{`,
      `\t"id" "${newId}"`,
      `\t"classname" "water_lod_control"`,
      `\t"cheapwaterstartdistance" "${cheapWaterStart}"`,
      `\t"cheapwaterenddistance" "${cheapWaterEnd}"`,
      `\t"origin" "0 0 64"`,
      `}`,
    ].join(eol);
    waterLodInserted = 1;
    if (!dryRun) outText = outText + (outText.endsWith("\n") ? "" : eol) + block + eol;
  }

  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { fogUpdated, skyUpdated, waterLodUpdated, waterLodInserted, fogstart, fogend, farz, cheapWaterStart, cheapWaterEnd },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 2. Safely downgrade purely decorative `prop_dynamic` / `prop_dynamic_override`
 *    (strictly ZERO parentname, ZERO DefaultAnim, ZERO targetname, ZERO connections)
 *    to `prop_static` so they move onto `DrawStaticProps_FastPipeline` and free server edicts.
 */
function checkBinaryStaticPropFlag(mdlRel, contentDirs, cache) {
  if (cache.has(mdlRel)) return cache.get(mdlRel);
  let verdict = null;
  for (const dir of contentDirs) {
    const full = path.join(dir, mdlRel);
    if (!existsSync(full)) continue;
    const buf = readFileSync(full);
    if (buf.length >= 160 && buf.toString("ascii", 0, 4) === "IDST") {
      verdict = (buf.readUInt32LE(152) & 0x10) !== 0;
      break;
    }
  }
  cache.set(mdlRel, verdict);
  return verdict;
}

export function downgradeSafeDynamicProps(vmfBytes, { excludeIds = [], staticPropCapableModels = null, contentDirs = [], dryRun = false } = {}) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const skip = new Set(excludeIds.map(String));
  const binaryCache = new Map();
  const hasContentDirs = Array.isArray(contentDirs) && contentDirs.length > 0;
  const edits = [];
  let converted = 0, protectedSkipped = 0, nonStaticModelSkipped = 0;

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    if (cls !== "prop_dynamic" && cls !== "prop_dynamic_override") continue;
    const id = pm.get("id")?.value ?? "";
    const tn = (pm.get("targetname")?.value ?? "").trim();
    const pn = (pm.get("parentname")?.value ?? "").trim();
    const anim = (pm.get("defaultanim")?.value ?? "").trim();
    const rc = (pm.get("rendercolor")?.value ?? "").trim();
    const hasCustomTint = Boolean(rc) && rc !== "255 255 255";
    const hasConn = ent.children.some((c) => c.kind === "block" && c.name === "connections");
    if (skip.has(id) || tn || pn || anim || hasCustomTint || hasConn) {
      protectedSkipped++;
      continue;
    }
    // Only convert if it has a valid .mdl model AND (when capability map or contentDirs supplied) has STUDIOHDR_FLAGS_STATIC_PROP!
    const mdl = (pm.get("model")?.value ?? "").trim().toLowerCase().replaceAll("\\", "/");
    if (!mdl.endsWith(".mdl")) {
      protectedSkipped++;
      continue;
    }
    if (staticPropCapableModels) {
      const cap = staticPropCapableModels instanceof Set
        ? staticPropCapableModels.has(mdl)
        : Boolean(staticPropCapableModels.get?.(mdl)?.isStaticProp);
      if (!cap) {
        nonStaticModelSkipped++;
        continue;
      }
    } else if (hasContentDirs) {
      const binaryFlag = checkBinaryStaticPropFlag(mdl, contentDirs, binaryCache);
      if (binaryFlag !== true) {
        nonStaticModelSkipped++;
        continue;
      }
    }
    const repl = setOrInsertPairsInBlock(text, ent, { classname: "prop_static" }, eol);
    edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
    converted++;
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { converted, protectedSkipped, nonStaticModelSkipped },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 3. Optimize uncontrolled `env_sprite` entities:
 *    - Convert ALL uncontrolled `rendermode 9` (World Space Glow: per-frame CPU UTIL_TraceLine!) -> `rendermode 3` (Glow)
 *    - Deduplicate spatially redundant uncontrolled micro/clustered sprites within `dedupeRadius`
 *    - Never touches sprites with `targetname`, `parentname`, or `connections`
 */
export function optimizeUncontrolledSprites(
  vmfBytes,
  {
    fixRendermode9 = true,
    dedupeRadius = 110,
    dropSmallIndoorScaleLe = 0,
    removeNearIndoorLightRadius = 0,
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const edits = [];

  // Optional indoor self-illuminated ceiling/wall light props index (never matches outdoor street lamps!)
  const indoorLightProps = [];
  if (removeNearIndoorLightRadius > 0) {
    const indoorLightRe = /(light_inset|domelight|ceiling_light|ceilinglight|light_shop|lightsconce|wall_light|tunnel_light)/i;
    for (const ent of parsed.entities) {
      const pm = getPairNodes(ent);
      if ((pm.get("classname")?.value ?? "").toLowerCase() !== "prop_static") continue;
      const mdl = (pm.get("model")?.value ?? "").toLowerCase();
      if (!indoorLightRe.test(mdl)) continue;
      const ori = parseOrigin(pm.get("origin")?.value ?? "");
      if (ori) indoorLightProps.push(ori);
    }
  }

  let totalSprites = 0, protectedSprites = 0, rendermode9Fixed = 0, dedupedRemoved = 0, smallRemoved = 0, nearIndoorLightRemoved = 0;
  const keptCells = new Map(); // cellKey -> Array<[x,y,z]>
  const cellSize = Math.max(32, dedupeRadius);

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    if (cls !== "env_sprite" && cls !== "env_sprite_oriented") continue;
    totalSprites++;
    const tn = (pm.get("targetname")?.value ?? "").trim();
    const pn = (pm.get("parentname")?.value ?? "").trim();
    const hasConn = ent.children.some((c) => c.kind === "block" && c.name === "connections");
    if (tn || pn || hasConn) {
      protectedSprites++;
      continue;
    }

    const ori = parseOrigin(pm.get("origin")?.value ?? "");
    const scale = Number(pm.get("scale")?.value ?? "0.25");
    if (dropSmallIndoorScaleLe > 0 && Number.isFinite(scale) && scale <= dropSmallIndoorScaleLe) {
      edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
      smallRemoved++;
      continue;
    }

    if (removeNearIndoorLightRadius > 0 && ori) {
      let nearLight = false;
      for (const lp of indoorLightProps) {
        if (Math.hypot(ori[0] - lp[0], ori[1] - lp[1], ori[2] - lp[2]) <= removeNearIndoorLightRadius) {
          nearLight = true;
          break;
        }
      }
      if (nearLight) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
        nearIndoorLightRemoved++;
        continue;
      }
    }

    if (dedupeRadius > 0 && ori) {
      const gx = Math.floor(ori[0] / cellSize);
      const gy = Math.floor(ori[1] / cellSize);
      const gz = Math.floor(ori[2] / cellSize);
      let tooClose = false;
      for (let dx = -1; dx <= 1 && !tooClose; dx++) {
        for (let dy = -1; dy <= 1 && !tooClose; dy++) {
          for (let dz = -1; dz <= 1 && !tooClose; dz++) {
            const list = keptCells.get(`${gx + dx},${gy + dy},${gz + dz}`);
            if (!list) continue;
            for (const p of list) {
              if (Math.hypot(p[0] - ori[0], p[1] - ori[1], p[2] - ori[2]) < dedupeRadius) {
                tooClose = true;
                break;
              }
            }
          }
        }
      }
      if (tooClose) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
        dedupedRemoved++;
        continue;
      }
      const key = `${gx},${gy},${gz}`;
      if (!keptCells.has(key)) keptCells.set(key, []);
      keptCells.get(key).push(ori);
    }

    if (fixRendermode9 && (pm.get("rendermode")?.value ?? "") === "9") {
      const repl = setOrInsertPairsInBlock(text, ent, { rendermode: "3" }, eol);
      edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
      rendermode9Fixed++;
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: {
      totalSprites,
      protectedSprites,
      rendermode9Fixed,
      dedupedRemoved,
      smallRemoved,
      nearIndoorLightRemoved,
      remainingSprites: totalSprites - dedupedRemoved - smallRemoved - nearIndoorLightRemoved,
    },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 4. Apply 5-Tier `.mdl` BBox-driven Static Prop Fade, Shadow & Unreachable-Physics Policy.
 *    `mdlBboxMap`: Map<lowercaseModelPath, { diag: number, dx, dy, dz }>
 */
export function applyFiveTierStaticPropPolicy(
  vmfBytes,
  mdlBboxMap,
  {
    tiers = {
      T1: { maxDiag: 40, fadeMin: 750, fadeMax: 1150, disableShadows: true },
      T2: { maxDiag: 110, fadeMin: 1300, fadeMax: 2000, disableShadows: true },
      T3: { maxDiag: 260, fadeMin: 2200, fadeMax: 3400, disableShadows: false },
      T4: { maxDiag: 600, fadeMin: 4000, fadeMax: 5800, disableShadows: false },
      T5: { maxDiag: Infinity, fadeMin: null, fadeMax: null, disableShadows: false }, // Mega landmarks untouched!
    },
    skyboxZThreshold = -3000,
    ceilingLightPatterns = ["light_inset", "domelight", "ceiling_light", "ceilinglight", "lightsconce", "wall_light", "light_shop", "tunnel_light", "chandelier"],
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const edits = [];

  const stats = {
    totalStaticProps: 0,
    modifiedProps: 0,
    fadeAssigned: 0,
    shadowsDisabled: 0,
    skyboxPhysicsStripped: 0,
    ceilingLightPhysicsStripped: 0,
    byTier: { T1: 0, T2: 0, T3: 0, T4: 0, T5: 0, unknown: 0 },
  };

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    if (cls !== "prop_static") continue;
    stats.totalStaticProps++;

    const mdl = (pm.get("model")?.value ?? "").toLowerCase().replaceAll("\\", "/");
    const ori = parseOrigin(pm.get("origin")?.value ?? "");
    const in3DSkybox = ori && ori[2] < skyboxZThreshold;
    const isCeilingLight = ceilingLightPatterns.some((pat) => mdl.includes(pat));

    const info = mdlBboxMap instanceof Map ? mdlBboxMap.get(mdl) : mdlBboxMap?.[mdl];
    let tierKey = "unknown";
    let cfg = null;
    if (info && Number.isFinite(info.diag) && info.diag > 1) {
      if (info.diag < tiers.T1.maxDiag) { tierKey = "T1"; cfg = tiers.T1; }
      else if (info.diag < tiers.T2.maxDiag) { tierKey = "T2"; cfg = tiers.T2; }
      else if (info.diag < tiers.T3.maxDiag) { tierKey = "T3"; cfg = tiers.T3; }
      else if (info.diag < tiers.T4.maxDiag) { tierKey = "T4"; cfg = tiers.T4; }
      else { tierKey = "T5"; cfg = tiers.T5; }
    }
    stats.byTier[tierKey]++;

    const updates = {};
    // Strip VPhysics collision on 3D skybox props & ceiling lights (zero gameplay impact!)
    if (in3DSkybox && (pm.get("solid")?.value ?? "6") !== "0") {
      updates.solid = "0";
      stats.skyboxPhysicsStripped++;
    } else if (isCeilingLight && (pm.get("solid")?.value ?? "6") !== "0") {
      updates.solid = "0";
      stats.ceilingLightPhysicsStripped++;
    }

    if (!in3DSkybox && cfg) {
      // Only assign fade if currently unfaded (fademaxdist <= 0) OR looser than tier max
      const curMax = Number(pm.get("fademaxdist")?.value ?? "0");
      if (cfg.fadeMax != null && (!Number.isFinite(curMax) || curMax <= 0)) {
        updates.fademindist = String(cfg.fadeMin);
        updates.fademaxdist = String(cfg.fadeMax);
        stats.fadeAssigned++;
      }
      if ((cfg.disableShadows || isCeilingLight) && (pm.get("disableshadows")?.value ?? "0") !== "1") {
        updates.disableshadows = "1";
        stats.shadowsDisabled++;
      }
    }

    if (Object.keys(updates).length > 0) {
      const repl = setOrInsertPairsInBlock(text, ent, updates, eol);
      edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
      stats.modifiedProps++;
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats,
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 5. Tune `lightmapscale` on outdoor large surfaces & displacements (keeping indoor walls at 16).
 */
export function tuneLightmapScales(
  vmfBytes,
  {
    dispScale = 32,
    outdoorScale = 32,
    largeOutdoorScale = 48,
    largeFaceAreaThreshold = 65536,     // 256x256 u^2 -> scale 32
    hugeFaceAreaThreshold = 262144,     // 512x512 u^2 -> scale 48
    outdoorMaterialTokens = [
      "road", "asphalt", "roof", "grass", "rock", "cliff", "dirt", "snow",
      "mud", "sand", "gravel", "sidewalk", "blend_", "nature/", "concrete/concretefloor",
      "buildings/skyscraper", "building_gen", "building_template",
    ],
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const edits = [];
  let dispUpdated = 0, outdoorUpdated = 0, largeAreaUpdated = 0;

  function estimateSolidFaceArea(solidNode) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const c of solidNode.children) {
      if (c.kind !== "block" || c.name !== "side") continue;
      for (const sc of c.children) {
        if (sc.kind === "pair" && sc.key.toLowerCase() === "plane") {
          const n = sc.value.match(/-?\d+(?:\.\d+)?/g);
          if (n && n.length >= 9) {
            for (let i = 0; i < 9; i += 3) {
              const x = +n[i], y = +n[i + 1], z = +n[i + 2];
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
              if (z < z0) z0 = z; if (z > z1) z1 = z;
            }
          }
        }
      }
    }
    if (!Number.isFinite(x0)) return null;
    return [x1 - x0, y1 - y0, z1 - z0];
  }

  function scanSolid(solidNode) {
    const dims = estimateSolidFaceArea(solidNode);
    for (const side of solidNode.children) {
      if (side.kind !== "block" || side.name !== "side") continue;
      let mat = "", lmsNode = null, hasDisp = false, planeVal = null;
      for (const sc of side.children) {
        if (sc.kind === "block" && sc.name === "dispinfo") hasDisp = true;
        else if (sc.kind === "pair") {
          const k = sc.key.toLowerCase();
          if (k === "material") mat = sc.value.toLowerCase();
          else if (k === "lightmapscale") lmsNode = sc;
          else if (k === "plane") planeVal = sc.value;
        }
      }
      if (!lmsNode || mat.includes("tools/")) continue;
      const cur = Number(lmsNode.value);
      if (!Number.isFinite(cur) || cur >= 32) continue;

      let faceArea = 0;
      if (dims && planeVal) {
        const n = planeVal.match(/-?\d+(?:\.\d+)?/g);
        if (n && n.length >= 9) {
          const p = n.slice(0, 9).map(Number);
          const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2];
          const vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
          const nx = Math.abs(uy * vz - uz * vy), ny = Math.abs(uz * vx - ux * vz), nz = Math.abs(ux * vy - uy * vx);
          if (nz >= nx && nz >= ny) faceArea = dims[0] * dims[1];
          else if (nx >= ny && nx >= nz) faceArea = dims[1] * dims[2];
          else faceArea = dims[0] * dims[2];
        }
      }

      let target = null;
      if (hasDisp && dispScale > cur) {
        target = dispScale;
        dispUpdated++;
      } else if (outdoorMaterialTokens.some((tok) => mat.includes(tok))) {
        target = (mat.includes("rock") || mat.includes("cliff") || mat.includes("roof") || faceArea >= hugeFaceAreaThreshold)
          ? largeOutdoorScale
          : outdoorScale;
        if (target > cur) outdoorUpdated++;
        else target = null;
      } else if (faceArea >= hugeFaceAreaThreshold && largeOutdoorScale > cur) {
        target = largeOutdoorScale;
        largeAreaUpdated++;
      } else if (faceArea >= largeFaceAreaThreshold && outdoorScale > cur) {
        target = outdoorScale;
        largeAreaUpdated++;
      }

      if (target != null) {
        const raw = text.slice(lmsNode.span[0], lmsNode.span[1]);
        const repl = raw.replace(/"([^"]*)"(\s+)"([^"]*)"/, `"$1"$2"${target}"`);
        edits.push({ start: lmsNode.span[0], end: lmsNode.span[1], replacement: repl });
      }
    }
  }

  const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
  if (worldNode) {
    for (const c of worldNode.children) if (c.kind === "block" && c.name === "solid") scanSolid(c);
  }
  for (const ent of parsed.entities) {
    for (const c of ent.children) if (c.kind === "block" && c.name === "solid") scanSolid(c);
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { dispUpdated, outdoorUpdated, largeAreaUpdated, totalFacesUpdated: dispUpdated + outdoorUpdated + largeAreaUpdated },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 6. Disable physics/hull/ray collision (`flags = 14`) on unreachable mountain/3D-skybox displacements.
 */
export function disableUnreachableDispCollision(
  vmfBytes,
  {
    skyboxZThreshold = -3000,
    minUnreachableCliffZ = 1400,
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const edits = [];
  let updated = 0;

  const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
  if (worldNode) {
    for (const solid of worldNode.children) {
      if (solid.kind !== "block" || solid.name !== "solid") continue;
      for (const side of solid.children) {
        if (side.kind !== "block" || side.name !== "side") continue;
        const disp = side.children.find((c) => c.kind === "block" && c.name === "dispinfo");
        if (!disp) continue;
        const startPosNode = disp.children.find((c) => c.kind === "pair" && c.key.toLowerCase() === "startposition");
        if (!startPosNode) continue;
        const nums = startPosNode.value.match(/-?\d+(?:\.\d+)?/g);
        if (!nums || nums.length < 3) continue;
        const z = Number(nums[2]);
        if (z < skyboxZThreshold || z >= minUnreachableCliffZ) {
          const flagsNode = disp.children.find((c) => c.kind === "pair" && c.key.toLowerCase() === "flags");
          const curFlags = flagsNode ? Number(flagsNode.value) || 0 : 0;
          const nextFlags = curFlags | 14; // 2=NoPhysics, 4=NoHull, 8=NoRay
          if (nextFlags !== curFlags) {
            const repl = setOrInsertPairsInBlock(text, disp, { flags: String(nextFlags) }, eol);
            edits.push({ start: disp.span[0], end: disp.span[1], replacement: repl });
            updated++;
          }
        }
      }
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { displacementsCollisionStripped: updated },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 7. Geometrically conservative hidden-face `TOOLS/TOOLSNODRAW` pass for `func_detail` solids:
 *    Checks each axis-aligned `func_detail` face against axis-aligned opaque `world` structural
 *    solids; if the detail face lies flush on an opaque world solid's boundary (facing INTO the
 *    world solid!) and its 2D footprint is strictly contained within that world solid's AABB,
 *    the face is mathematically guaranteed invisible and switched to `TOOLS/TOOLSNODRAW`.
 */
export function nodrawHiddenDetailFaces(vmfBytes, { epsilon = 0.75, dryRun = false } = {}) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const edits = [];

  function parseSolidBox(solidNode) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let hasDisp = false, hasTranslucent = false, sides = [];
    for (const c of solidNode.children) {
      if (c.kind !== "block" || c.name !== "side") continue;
      let mat = "", matNode = null, plane = null;
      for (const sc of c.children) {
        if (sc.kind === "block" && sc.name === "dispinfo") hasDisp = true;
        else if (sc.kind === "pair") {
          const k = sc.key.toLowerCase();
          if (k === "material") { mat = sc.value.toLowerCase(); matNode = sc; }
          else if (k === "plane") plane = sc.value;
        }
      }
      if (mat.includes("glass") || mat.includes("water") || mat.includes("trigger") || mat.includes("clip") || mat.includes("skybox") || mat.includes("hint") || mat.includes("skip")) {
        hasTranslucent = true;
      }
      if (plane) {
        const n = plane.match(/-?\d+(?:\.\d+)?/g);
        if (n && n.length >= 9) {
          const p = n.slice(0, 9).map(Number);
          for (let i = 0; i < 9; i += 3) {
            if (p[i] < x0) x0 = p[i]; if (p[i] > x1) x1 = p[i];
            if (p[i + 1] < y0) y0 = p[i + 1]; if (p[i + 1] > y1) y1 = p[i + 1];
            if (p[i + 2] < z0) z0 = p[i + 2]; if (p[i + 2] > z1) z1 = p[i + 2];
          }
          // Outward normal in Valve VMF CW-from-outside convention: (p3-p1) x (p2-p1)
          const ux = p[3] - p[0], uy = p[4] - p[1], uz = p[5] - p[2];
          const vx = p[6] - p[0], vy = p[7] - p[1], vz = p[8] - p[2];
          const nx = vy * uz - vz * uy, ny = vz * ux - vx * uz, nz = vx * uy - vy * ux;
          const len = Math.hypot(nx, ny, nz);
          if (len > 1e-3) {
            sides.push({ mat, matNode, p0: [p[0], p[1], p[2]], normal: [nx / len, ny / len, nz / len] });
          }
        }
      }
    }
    if (!Number.isFinite(x0)) return null;
    return { min: [x0, y0, z0], max: [x1, y1, z1], hasDisp, hasTranslucent, sides };
  }

  // Index opaque axis-aligned structural world boxes into a coarse 512u XY grid
  const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
  const grid = new Map();
  const cell = 512;
  const worldBoxes = [];
  if (worldNode) {
    for (const s of worldNode.children) {
      if (s.kind !== "block" || s.name !== "solid") continue;
      const b = parseSolidBox(s);
      if (!b || b.hasDisp || b.hasTranslucent || b.sides.length !== 6) continue;
      // Ensure strictly axis-aligned box
      const axial = b.sides.every((sd) => Math.max(Math.abs(sd.normal[0]), Math.abs(sd.normal[1]), Math.abs(sd.normal[2])) > 0.999);
      if (!axial) continue;
      const idx = worldBoxes.length;
      worldBoxes.push(b);
      const gx0 = Math.floor(b.min[0] / cell), gx1 = Math.floor(b.max[0] / cell);
      const gy0 = Math.floor(b.min[1] / cell), gy1 = Math.floor(b.max[1] / cell);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const k = `${gx},${gy}`;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(idx);
        }
      }
    }
  }

  let checkedDetailFaces = 0, nodrawedFaces = 0;
  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    if ((pm.get("classname")?.value ?? "").toLowerCase() !== "func_detail") continue;
    for (const s of ent.children) {
      if (s.kind !== "block" || s.name !== "solid") continue;
      const b = parseSolidBox(s);
      if (!b || b.hasDisp || b.hasTranslucent) continue;

      const candIdx = new Set();
      const gx0 = Math.floor(b.min[0] / cell), gx1 = Math.floor(b.max[0] / cell);
      const gy0 = Math.floor(b.min[1] / cell), gy1 = Math.floor(b.max[1] / cell);
      for (let gx = gx0; gx <= gx1; gx++) {
        for (let gy = gy0; gy <= gy1; gy++) {
          const list = grid.get(`${gx},${gy}`);
          if (list) for (const idx of list) candIdx.add(idx);
        }
      }
      if (candIdx.size === 0) continue;

      for (const sd of b.sides) {
        if (!sd.matNode || sd.mat.includes("tools/")) continue;
        // Identify primary axis (0=X, 1=Y, 2=Z)
        const absN = sd.normal.map(Math.abs);
        const ax = absN[0] > 0.999 ? 0 : absN[1] > 0.999 ? 1 : absN[2] > 0.999 ? 2 : -1;
        if (ax < 0) continue;
        checkedDetailFaces++;
        const sign = sd.normal[ax] > 0 ? 1 : -1;
        const planeCoord = sd.p0[ax];
        const o1 = (ax + 1) % 3, o2 = (ax + 2) % 3;

        let occluded = false;
        for (const wi of candIdx) {
          const wb = worldBoxes[wi];
          // Detail face facing +ax is occluded by world box whose min[ax] <= planeCoord <= max[ax] AND extends into +ax side
          const depthOk = sign > 0
            ? (planeCoord >= wb.min[ax] - epsilon && planeCoord < wb.max[ax] - epsilon)
            : (planeCoord <= wb.max[ax] + epsilon && planeCoord > wb.min[ax] + epsilon);
          if (!depthOk) continue;
          // Detail face 2D footprint must be strictly inside world box's 2D footprint!
          if (b.min[o1] >= wb.min[o1] - epsilon && b.max[o1] <= wb.max[o1] + epsilon &&
              b.min[o2] >= wb.min[o2] - epsilon && b.max[o2] <= wb.max[o2] + epsilon) {
            occluded = true;
            break;
          }
        }
        if (occluded) {
          const raw = text.slice(sd.matNode.span[0], sd.matNode.span[1]);
          const repl = raw.replace(/"([^"]*)"(\s+)"([^"]*)"/, `"$1"$2"TOOLS/TOOLSNODRAW"`);
          edits.push({ start: sd.matNode.span[0], end: sd.matNode.span[1], replacement: repl });
          nodrawedFaces++;
        }
      }
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { indexedOpaqueWorldBoxes: worldBoxes.length, checkedDetailFaces, nodrawedFaces },
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 8. Inject verified `func_areaportal`, `func_occluder`, or `TOOLS/TOOLSHINT` brush blocks
 *    with fresh monotonic IDs above the map's current max ID.
 */
export function injectOptimizationBrushes(vmfBytes, specs = [], { dryRun = false } = {}) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  let nextId = findMaxId(parsed.nodes) + 100;
  const alloc = () => String(nextId++);

  const makeBoxSolid = (min, max, mats) => {
    const [x0, y0, z0] = min.map(Math.round);
    const [x1, y1, z1] = max.map(Math.round);
    const faces = [
      { plane: `(${x0} ${y1} ${z1}) (${x1} ${y1} ${z1}) (${x1} ${y0} ${z1})`, u: "[1 0 0 0] 0.25", v: "[0 -1 0 0] 0.25", mat: mats.top ?? mats.all },
      { plane: `(${x0} ${y0} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y1} ${z0})`, u: "[1 0 0 0] 0.25", v: "[0 -1 0 0] 0.25", mat: mats.bottom ?? mats.all },
      { plane: `(${x0} ${y1} ${z1}) (${x0} ${y0} ${z1}) (${x0} ${y0} ${z0})`, u: "[0 1 0 0] 0.25", v: "[0 0 -1 0] 0.25", mat: mats.west ?? mats.all },
      { plane: `(${x1} ${y1} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y0} ${z1})`, u: "[0 1 0 0] 0.25", v: "[0 0 -1 0] 0.25", mat: mats.east ?? mats.all },
      { plane: `(${x1} ${y1} ${z1}) (${x0} ${y1} ${z1}) (${x0} ${y1} ${z0})`, u: "[1 0 0 0] 0.25", v: "[0 0 -1 0] 0.25", mat: mats.north ?? mats.all },
      { plane: `(${x1} ${y0} ${z0}) (${x0} ${y0} ${z0}) (${x0} ${y0} ${z1})`, u: "[1 0 0 0] 0.25", v: "[0 0 -1 0] 0.25", mat: mats.south ?? mats.all },
    ];
    const solidId = alloc();
    const sides = faces.map((f) => [
      `\t\tside`,
      `\t\t{`,
      `\t\t\t"id" "${alloc()}"`,
      `\t\t\t"plane" "${f.plane}"`,
      `\t\t\t"material" "${f.mat}"`,
      `\t\t\t"uaxis" "${f.u}"`,
      `\t\t\t"vaxis" "${f.v}"`,
      `\t\t\t"rotation" "0"`,
      `\t\t\t"lightmapscale" "16"`,
      `\t\t\t"smoothing_groups" "0"`,
      `\t\t}`,
    ].join(eol)).join(eol);
    return `\tsolid${eol}\t{${eol}\t\t"id" "${solidId}"${eol}${sides}${eol}\t}`;
  };

  const worldInserts = [];
  const entityInserts = [];
  const counts = { areaportals: 0, occluders: 0, hints: 0, nodrawSeals: 0 };

  for (const sp of specs) {
    if (sp.kind === "areaportal") {
      const solid = makeBoxSolid(sp.min, sp.max, { all: "TOOLS/TOOLSAREAPORTAL" });
      const kvs = [
        `\t"id" "${alloc()}"`,
        `\t"classname" "func_areaportal"`,
        `\t"StartOpen" "${sp.startOpen ?? "0"}"`,
      ];
      if (sp.linkedDoorName) kvs.push(`\t"target" "${sp.linkedDoorName}"`);
      entityInserts.push(`entity${eol}{${eol}${kvs.join(eol)}${eol}${solid}${eol}}`);
      counts.areaportals++;
    } else if (sp.kind === "occluder") {
      const solid = makeBoxSolid(sp.min, sp.max, sp.faces ?? { all: "TOOLS/TOOLSOCCLUDER" });
      const kvs = [
        `\t"id" "${alloc()}"`,
        `\t"classname" "func_occluder"`,
        `\t"StartActive" "1"`,
      ];
      entityInserts.push(`entity${eol}{${eol}${kvs.join(eol)}${eol}${solid}${eol}}`);
      counts.occluders++;
    } else if (sp.kind === "hint") {
      const mats = { all: "TOOLS/TOOLSSKIP", ...(sp.hintFace ? { [sp.hintFace]: "TOOLS/TOOLSHINT" } : { top: "TOOLS/TOOLSHINT" }) };
      worldInserts.push(makeBoxSolid(sp.min, sp.max, mats));
      counts.hints++;
    } else if (sp.kind === "nodraw_seal") {
      worldInserts.push(makeBoxSolid(sp.min, sp.max, { all: sp.material ?? "TOOLS/TOOLSNODRAW" }));
      counts.nodrawSeals++;
    }
  }

  let outText = text;
  if (!dryRun) {
    if (worldInserts.length > 0) {
      const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
      if (!worldNode) throw new VmfError("OPT_NO_WORLD", "VMF has no world block");
      const closeBraceIdx = worldNode.span[1] - 1;
      outText = outText.slice(0, closeBraceIdx) + worldInserts.join(eol) + eol + outText.slice(closeBraceIdx);
    }
    if (entityInserts.length > 0) {
      outText = outText + (outText.endsWith("\n") ? "" : eol) + entityInserts.join(eol) + eol;
    }
  }

  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: counts,
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * 9. Build a `Map<lowercaseModelPath, { diag, isStaticProp }>` from extracted `contentDirs`
 *    (`models/<subdir>/<name>.mdl` 160-byte `IDST` binary header) so `applyFiveTierStaticPropPolicy`
 *    runs deterministically during one-shot map porting without needing a GMA container.
 */
function parseMdlHeader160ToBboxEntry(buf) {
  if (!buf || buf.length < 160 || buf.toString("ascii", 0, 4) !== "IDST") return null;
  const hmin = [buf.readFloatLE(104), buf.readFloatLE(108), buf.readFloatLE(112)];
  const hmax = [buf.readFloatLE(116), buf.readFloatLE(120), buf.readFloatLE(124)];
  const vmin = [buf.readFloatLE(128), buf.readFloatLE(132), buf.readFloatLE(136)];
  const vmax = [buf.readFloatLE(140), buf.readFloatLE(144), buf.readFloatLE(148)];
  const hDiagRaw = Math.hypot(hmax[0] - hmin[0], hmax[1] - hmin[1], hmax[2] - hmin[2]);
  const vDiagRaw = Math.hypot(vmax[0] - vmin[0], vmax[1] - vmin[1], vmax[2] - vmin[2]);
  const safeH = Number.isFinite(hDiagRaw) ? hDiagRaw : 0;
  const safeV = Number.isFinite(vDiagRaw) ? vDiagRaw : 0;
  const rawDiag = Math.max(safeH, safeV);
  const isStaticProp = (buf.readUInt32LE(152) & 0x10) !== 0;
  return {
    diag: rawDiag > 1 ? +rawDiag.toFixed(1) : null,
    isStaticProp,
  };
}

export function buildMdlBboxMapFromDirs(contentDirs = [], { referencedModels = null, resolveAssetHeader = null } = {}) {
  const map = new Map();
  for (const root of contentDirs) {
    const modelsRoot = path.join(root, "models");
    if (!existsSync(modelsRoot)) continue;
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.toLowerCase().endsWith(".mdl")) {
          const rel = path.relative(root, full).replaceAll("\\", "/").toLowerCase();
          if (map.has(rel)) continue;
          try {
            const parsed = parseMdlHeader160ToBboxEntry(readFileSync(full));
            if (parsed) map.set(rel, parsed);
          } catch {
            // Skip unreadable model file
          }
        }
      }
    };
    walk(modelsRoot);
  }
  if (referencedModels && typeof resolveAssetHeader === "function") {
    for (const rawMdl of referencedModels) {
      const rel = String(rawMdl || "").trim().replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
      if (!rel.endsWith(".mdl") || map.has(rel)) continue;
      try {
        const hdrBuf = resolveAssetHeader(rel, 160);
        const parsed = parseMdlHeader160ToBboxEntry(hdrBuf);
        if (parsed) map.set(rel, parsed);
      } catch {
        // Skip unresolved model
      }
    }
  }
  return map;
}

/**
 * 10. Quietly set `No Dynamic Light` (spawnflag bit 2) on `point_spotlight` entities.
 *     Preserves 100% of volumetric beam, halo sprite, rotation, and TurnOn/TurnOff I/O
 *     while eliminating expensive per-frame `dlight_t` lightmap rebuilds in 24-player combat.
 */
export function optimizeDynamicLightsAndSpotlights(
  vmfBytes,
  { disableSpotlightDynamicLight = true, dryRun = false } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);
  const edits = [];
  let totalSpotlights = 0, spotlightsNoDynAdded = 0, lightDynamicsFound = 0;

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    if (cls === "light_dynamic") {
      lightDynamicsFound++;
      continue;
    }
    if (cls !== "point_spotlight" || !disableSpotlightDynamicLight) continue;
    totalSpotlights++;
    const curFlags = Number(pm.get("spawnflags")?.value ?? "0");
    if (!Number.isFinite(curFlags)) continue;
    if ((curFlags & 2) === 0) {
      const repl = setOrInsertPairsInBlock(text, ent, { spawnflags: String(curFlags | 2) }, eol);
      edits.push({ start: ent.span[0], end: ent.span[1], replacement: repl });
      spotlightsNoDynAdded++;
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: { totalSpotlights, spotlightsNoDynAdded, lightDynamicsFound },
    bytes: Buffer.from(outText, "utf8"),
  };
}

const DANGEROUS_SERVER_CMD_RE = /(?:^|;|\s)(phys_pushscale|sv_airaccelerate|sv_accelerate|sv_gravity|sv_friction|sv_maxvelocity|sv_cheats|mp_friendlyfire|mp_teammates_are_enemies|mp_roundtime|mp_timelimit|mp_freezetime|host_timescale|phys_timescale|quit|exit|_restart|changelevel|map|rcon_password|sv_allowupload)\b/i;

/**
 * 11. Silently remediate proven Source 1 / GMod `srcds` crash & edict-exhaustion hazards
 *     without false-positive blocking gates:
 *     - Strip dangerous physics/server cvar hijacks (`phys_pushscale 750`, `sv_airaccelerate 10000`, etc.)
 *       sent to `point_servercommand` / `point_clientcommand` while preserving harmless `say` broadcasts.
 *     - Add `>= 0.05s` unwind delay when a child entity fires `Kill` / `KillHierarchy` at its own
 *       parent/ancestor on `delay == 0` (prevents C++ `Break()` / `Touch()` VPhysics UAF crash).
 *     - Upgrade `!self,Kill` -> `!self,KillHierarchy` (min delay `0.02s`) on `point_template`
 *       parent entities that own child template entities (prevents 2048 edict leaks in loops).
 *     - Throttle explicit `0 <= wait < 1` spam on `func_button` entities that trigger `ForceSpawn`
 *       or `game_player_equip` (never touches `wait = -1` single-use stay-pressed buttons).
 */
export function sanitizeServerCrashHazards(
  vmfBytes,
  {
    minAncestorKillDelay = 0.05,
    minSpawnerButtonWait = 2,
    dryRun = false,
  } = {},
) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const eol = detectEol(text);

  const serverCmdNames = new Set();
  const equipOrMakerNames = new Set();
  const parentByTarget = new Map();
  const childrenByParent = new Map();
  const templateMembers = new Set();

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    const tn = (pm.get("targetname")?.value ?? "").trim();
    const tnLow = tn.toLowerCase();
    const pnLow = (pm.get("parentname")?.value ?? "").trim().toLowerCase();

    if (tnLow) {
      if (cls === "point_servercommand" || cls === "point_clientcommand") serverCmdNames.add(tnLow);
      if (cls === "game_player_equip" || cls === "env_entity_maker" || cls === "point_template" || cls.startsWith("weapon_") || cls.startsWith("item_")) {
        equipOrMakerNames.add(tnLow);
      }
      if (pnLow) {
        parentByTarget.set(tnLow, pnLow);
        if (!childrenByParent.has(pnLow)) childrenByParent.set(pnLow, new Set());
        childrenByParent.get(pnLow).add(tnLow);
      }
    }
    if (cls === "point_template") {
      for (let i = 1; i <= 16; i++) {
        const key = `template${String(i).padStart(2, "0")}`;
        const val = (pm.get(key)?.value ?? "").trim().toLowerCase();
        if (val) templateMembers.add(val);
      }
    }
  }

  const isAncestorOf = (childName, candidateAncestor, entParentLow) => {
    if (!candidateAncestor) return false;
    const cand = candidateAncestor.toLowerCase();
    const seen = new Set();
    let cur = entParentLow || (childName ? parentByTarget.get(childName.toLowerCase()) : null);
    while (cur && !seen.has(cur)) {
      if (cur === cand) return true;
      seen.add(cur);
      cur = parentByTarget.get(cur);
    }
    return false;
  };

  const edits = [];
  let dangerousServerCmdsStripped = 0;
  let sameFrameAncestorKillsDelayed = 0;
  let templateParentKillsUpgraded = 0;
  let spawnerButtonsThrottled = 0;

  for (const ent of parsed.entities) {
    const pm = getPairNodes(ent);
    const cls = (pm.get("classname")?.value ?? "").toLowerCase();
    const tnLow = (pm.get("targetname")?.value ?? "").trim().toLowerCase();
    const pnLow = (pm.get("parentname")?.value ?? "").trim().toLowerCase();
    const isTemplateParentWithChildren = Boolean(
      tnLow && templateMembers.has(tnLow) && childrenByParent.get(tnLow)?.size > 0,
    );

    let triggersSpawner = false;
    const connEdits = [];

    for (const child of ent.children) {
      if (child.kind !== "block" || child.name !== "connections") continue;
      for (const conn of child.children) {
        if (conn.kind !== "pair" || !conn.valueSpan) continue;
        const sep = conn.value.includes("\x1b") ? "\x1b" : ",";
        const parts = conn.value.split(sep);
        if (parts.length < 4) continue;
        const target = (parts[0] ?? "").trim();
        const targetLow = target.toLowerCase();
        const input = (parts[1] ?? "").trim();
        const inputLow = input.toLowerCase();
        const param = (parts[2] ?? "").trim();
        const delayNum = Number((parts[3] ?? "0").trim());

        if (equipOrMakerNames.has(targetLow) || inputLow === "forcespawn") {
          triggersSpawner = true;
        }

        // 1) Strip dangerous server/physics cvar commands
        if (inputLow === "command" && (serverCmdNames.has(targetLow) || targetLow === "!self") && DANGEROUS_SERVER_CMD_RE.test(param)) {
          let lineStart = conn.span[0];
          while (lineStart > child.span[0] && (text[lineStart - 1] === "\t" || text[lineStart - 1] === " ")) lineStart--;
          let lineEnd = conn.span[1];
          if (text[lineEnd] === "\r") lineEnd++;
          if (text[lineEnd] === "\n") lineEnd++;
          connEdits.push({ start: lineStart, end: lineEnd, replacement: "" });
          dangerousServerCmdsStripped++;
          continue;
        }

        // 2) Child killing its own parent/ancestor on same frame (delay < 0.05) -> bump delay
        if ((inputLow === "kill" || inputLow === "killhierarchy") && pnLow && isAncestorOf(tnLow, targetLow, pnLow)) {
          if (!Number.isFinite(delayNum) || delayNum < minAncestorKillDelay) {
            const nextParts = [...parts];
            nextParts[3] = String(minAncestorKillDelay);
            connEdits.push({
              start: conn.valueSpan[0],
              end: conn.valueSpan[1],
              replacement: `"${nextParts.join(sep)}"`,
            });
            sameFrameAncestorKillsDelayed++;
            continue;
          }
        }

        // 3) Template parent firing !self,Kill while owning child entities -> upgrade to KillHierarchy
        if (isTemplateParentWithChildren && inputLow === "kill" && (targetLow === "!self" || targetLow === tnLow)) {
          const nextParts = [...parts];
          nextParts[1] = "KillHierarchy";
          if (!Number.isFinite(delayNum) || delayNum < 0.02) nextParts[3] = "0.02";
          connEdits.push({
            start: conn.valueSpan[0],
            end: conn.valueSpan[1],
            replacement: `"${nextParts.join(sep)}"`,
          });
          templateParentKillsUpgraded++;
        }
      }
    }

    // 4) Spawner func_button with explicit 0 <= wait < 1 -> throttle to minSpawnerButtonWait
    if (cls === "func_button" && triggersSpawner) {
      const waitNode = pm.get("wait");
      if (waitNode && waitNode.valueSpan) {
        const w = Number(waitNode.value.trim());
        if (Number.isFinite(w) && w >= 0 && w < 1) {
          connEdits.push({
            start: waitNode.valueSpan[0],
            end: waitNode.valueSpan[1],
            replacement: `"${minSpawnerButtonWait}"`,
          });
          spawnerButtonsThrottled++;
        }
      }
    }

    if (connEdits.length > 0) {
      edits.push(...connEdits);
    }
  }

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: MAP_OPTIMIZER_SCHEMA,
    dryRun,
    stats: {
      dangerousServerCmdsStripped,
      sameFrameAncestorKillsDelayed,
      templateParentKillsUpgraded,
      spawnerButtonsThrottled,
      totalRemediations:
        dangerousServerCmdsStripped
        + sameFrameAncestorKillsDelayed
        + templateParentKillsUpgraded
        + spawnerButtonsThrottled,
    },
    bytes: Buffer.from(outText, "utf8"),
  };
}
