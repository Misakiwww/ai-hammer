/**
 * General-Purpose VMF Building Prefab Extraction, Clustering, Entity Template &
 * Atomic Zero-Conflict Placement Engine (`vmf-prefab-engine.mjs`).
 *
 * Implements First-Principles Axioms 1 & 2:
 *   - Exact 3D rigid-body transformation (arbitrary yaw + translation) for brush
 *     planes, UV uaxis/vaxis vectors AND texture offsets (zero UV drift), entity
 *     origins, angles, and movedir vectors.
 *   - Valve dual-namespace monotonic ID allocation (object IDs & side IDs) that
 *     never mutates a single byte of existing host solids/entities.
 *   - Complete IO closure analysis: strips broken external IO on extract and
 *     isolates internal targetname/parentname/linked_door/connections via unique
 *     instance prefixes on placement.
 *   - Integrated `auditSpatialIntegrity` (overlaps, Z-fighting, rotated `.vvd`
 *     prop clipping, exposed `NODRAW` faces) on both extract and placement.
 */
import { parseVmf } from "./vmf-lossless.mjs";
import { auditSpatialIntegrity } from "./spatial-integrity-audit.mjs";

export const PREFAB_SCHEMA = "source1-vmf-prefab-v1";

const GLOBAL_ONLY_CLASSNAMES = new Set([
  "sky_camera",
  "light_environment",
  "env_fog_controller",
  "shadow_control",
  "color_correction",
  "env_tonemap_controller",
  "water_lod_control",
  "env_sun",
  "env_wind",
]);

const SPECIAL_IO_TARGETS = new Set([
  "!activator",
  "!caller",
  "!self",
  "!player",
  "!pvsplayer",
  "player",
  "worldspawn",
]);

const CATEGORY_HINTS = [
  ["police", /(police|pd_|jail|prison|cell|sheriff|precinct|interrog)/i],
  ["bank", /(bank|vault|safe|teller|atm|reserve)/i],
  ["hospital", /(hospital|clinic|medic|ems|pharmacy|ward|ambulance)/i],
  ["civic", /(cityhall|mayor|court|courthouse|nexus|gov|townhall|library|school|firestation|fire_dept)/i],
  ["garage", /(garage|car_dealer|dealership|mechanic|auto_shop|gas_station|fuel|parking)/i],
  ["shop", /(shop|store|market|mall|cafe|coffee|diner|restaurant|bar|club|casino|cinema|hotel|motel|gunshop|hardware|bakery|pizza)/i],
  ["apartment", /(apart|apt_|condo|flat|tower|dorm|hotel|tenement|loft)/i],
  ["warehouse", /(warehouse|factory|industrial|depot|hangar|storage|dock|plant)/i],
  ["house", /(house|home|villa|cabin|cottage|suburb|mansion|bungalow|ranch)/i],
];

function pairValue(block, key) {
  const k = key.toLowerCase();
  for (const c of block.children ?? []) {
    if (c.kind === "pair" && c.key.toLowerCase() === k) return c.value;
  }
  return null;
}

function parseVec3(str) {
  if (!str) return null;
  const parts = str.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return [parts[0], parts[1], parts[2]];
}

function fmtNum(n) {
  const r = Math.abs(n) < 1e-6 ? 0 : Math.round(n * 1000) / 1000;
  return Number.isInteger(r) ? String(r) : String(r);
}

function yawCosSin(yawDeg) {
  const norm = ((yawDeg % 360) + 360) % 360;
  if (norm === 0) return [1, 0];
  if (norm === 90) return [0, 1];
  if (norm === 180) return [-1, 0];
  if (norm === 270) return [0, -1];
  const rad = (norm * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

function transformPoint(pt, cos, sin, t) {
  return [
    pt[0] * cos - pt[1] * sin + t[0],
    pt[0] * sin + pt[1] * cos + t[1],
    pt[2] + t[2],
  ];
}

function rotateVec(v, cos, sin) {
  return [
    v[0] * cos - v[1] * sin,
    v[0] * sin + v[1] * cos,
    v[2],
  ];
}

function parseSolidInfo(solidNode, rawText) {
  const id = pairValue(solidNode, "id") ?? "";
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  let hasDisp = false;
  let toolOnly = true;
  const materials = new Set();

  for (const ch of solidNode.children ?? []) {
    if (ch.kind !== "block" || ch.name !== "side") continue;
    if ((ch.children ?? []).some((c) => c.kind === "block" && c.name === "dispinfo")) {
      hasDisp = true;
    }
    const mat = (pairValue(ch, "material") ?? "").trim();
    if (mat) {
      const up = mat.toUpperCase();
      if (!up.startsWith("TOOLS/")) {
        toolOnly = false;
        materials.add(mat.replaceAll("\\", "/").toLowerCase());
      }
    }
    const plane = pairValue(ch, "plane");
    if (!plane) continue;
    for (const m of plane.matchAll(/\(\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s*\)/g)) {
      const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
  }
  if (!Number.isFinite(x0)) return null;
  const text = rawText.slice(solidNode.span[0], solidNode.span[1]);
  return {
    id,
    box: { minX: x0, maxX: x1, minY: y0, maxY: y1, minZ: z0, maxZ: z1 },
    hasDisp,
    toolOnly,
    materials: [...materials],
    text,
    node: solidNode,
  };
}

function parseEntityInfo(entNode, rawText) {
  const id = pairValue(entNode, "id") ?? "";
  const classname = (pairValue(entNode, "classname") ?? "").toLowerCase();
  const origin = parseVec3(pairValue(entNode, "origin"));
  const targetname = pairValue(entNode, "targetname") ?? "";
  const model = (pairValue(entNode, "model") ?? "").replaceAll("\\", "/").toLowerCase();
  const solids = [];
  let x0 = Infinity, y0 = Infinity, z0 = Infinity;
  let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;

  for (const ch of entNode.children ?? []) {
    if (ch.kind === "block" && ch.name === "solid") {
      const si = parseSolidInfo(ch, rawText);
      if (si) {
        solids.push(si);
        if (si.box.minX < x0) x0 = si.box.minX;
        if (si.box.maxX > x1) x1 = si.box.maxX;
        if (si.box.minY < y0) y0 = si.box.minY;
        if (si.box.maxY > y1) y1 = si.box.maxY;
        if (si.box.minZ < z0) z0 = si.box.minZ;
        if (si.box.maxZ > z1) z1 = si.box.maxZ;
      }
    }
  }
  if (!Number.isFinite(x0) && origin) {
    x0 = x1 = origin[0];
    y0 = y1 = origin[1];
    z0 = z1 = origin[2];
  }
  const box = Number.isFinite(x0) ? { minX: x0, maxX: x1, minY: y0, maxY: y1, minZ: z0, maxZ: z1 } : null;
  const text = rawText.slice(entNode.span[0], entNode.span[1]);
  return { id, classname, origin, targetname, model, solids, box, text, node: entNode };
}

function boxContainsCenter(outer, inner, margin = 0) {
  const cx = (inner.minX + inner.maxX) * 0.5;
  const cy = (inner.minY + inner.maxY) * 0.5;
  const cz = (inner.minZ + inner.maxZ) * 0.5;
  return (
    cx >= outer.minX - margin && cx <= outer.maxX + margin &&
    cy >= outer.minY - margin && cy <= outer.maxY + margin &&
    cz >= outer.minZ - margin && cz <= outer.maxZ + margin
  );
}

function boxesTouch(a, b, gap = 24) {
  return (
    a.minX <= b.maxX + gap && a.maxX >= b.minX - gap &&
    a.minY <= b.maxY + gap && a.maxY >= b.minY - gap &&
    a.minZ <= b.maxZ + gap && a.maxZ >= b.minZ - gap
  );
}

function inferCategory(materials, entityHints, size) {
  const hay = `${materials.join(" ")} ${entityHints.join(" ")}`;
  for (const [cat, pat] of CATEGORY_HINTS) {
    if (pat.test(hay)) return cat;
  }
  const [w, d, h] = size;
  if (h >= 420 && Math.max(w, d) >= 384) return "apartment";
  if (Math.max(w, d) >= 640 && h >= 220) return "warehouse";
  if (Math.max(w, d) <= 448 && h <= 300) return "house";
  return "building";
}

/**
 * Cluster distinct architectural buildings/structures in an arbitrary Source VMF
 * using spatial grid union-find while filtering out roads, terrain slabs, skyboxes,
 * and displacements.
 */
export function clusterMapBuildings(vmfInput, {
  maxRoadSpan = 2200,
  minBuildingHeight = 96,
  minSlabThickness = 40,
  touchGap = 16,
  minSolidsPerCluster = 6,
  minFootprint = 160,
  maxFootprint = 3200,
  maxClusters = 40,
} = {}) {
  const buf = Buffer.isBuffer(vmfInput) ? vmfInput : Buffer.from(vmfInput, "utf8");
  const doc = parseVmf(buf);
  const world = doc.nodes.find((n) => n.kind === "block" && n.name === "world");

  const archItems = [];
  for (const s of world?.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
    const si = parseSolidInfo(s, doc.text);
    if (!si || si.hasDisp || si.toolOnly) continue;
    const dx = si.box.maxX - si.box.minX;
    const dy = si.box.maxY - si.box.minY;
    const dz = si.box.maxZ - si.box.minZ;
    // Skip huge road/ground plates and giant skybox shells
    if (dx > maxRoadSpan || dy > maxRoadSpan) continue;
    if (dz < minSlabThickness && Math.max(dx, dy) > 512) continue;
    archItems.push({ kind: "world_solid", box: si.box, materials: si.materials, weight: 1 });
  }

  const allEntities = [];
  for (const e of doc.entities) {
    const ei = parseEntityInfo(e, doc.text);
    allEntities.push(ei);
    if (ei.solids.length > 0 && (ei.classname === "func_detail" || ei.classname.startsWith("func_door") || ei.classname === "func_breakable_surf")) {
      if (!ei.box) continue;
      const dx = ei.box.maxX - ei.box.minX;
      const dy = ei.box.maxY - ei.box.minY;
      const dz = ei.box.maxZ - ei.box.minZ;
      if (dx > maxRoadSpan || dy > maxRoadSpan) continue;
      if (dz < minSlabThickness && Math.max(dx, dy) > 512) continue;
      const mats = ei.solids.flatMap((s) => s.materials);
      archItems.push({ kind: ei.classname, box: ei.box, materials: mats, weight: ei.solids.length });
    }
  }

  // Spatial grid broadphase + Union-Find
  const n = archItems.length;
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const unite = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const cellSize = 256;
  const grid = new Map();
  for (let i = 0; i < n; i++) {
    const b = archItems[i].box;
    const gx0 = Math.floor((b.minX - touchGap) / cellSize);
    const gx1 = Math.floor((b.maxX + touchGap) / cellSize);
    const gy0 = Math.floor((b.minY - touchGap) / cellSize);
    const gy1 = Math.floor((b.maxY + touchGap) / cellSize);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const key = `${gx},${gy}`;
        let list = grid.get(key);
        if (!list) { list = []; grid.set(key, list); }
        // Only link against existing items in same cell that actually touch in 3D
        for (const j of list) {
          if (boxesTouch(b, archItems[j].box, touchGap)) unite(i, j);
        }
        list.push(i);
      }
    }
  }

  // Group components
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    let g = groups.get(r);
    if (!g) {
      g = {
        minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity,
        solidCount: 0, matCounts: new Map(),
      };
      groups.set(r, g);
    }
    const item = archItems[i];
    const b = item.box;
    if (b.minX < g.minX) g.minX = b.minX;
    if (b.maxX > g.maxX) g.maxX = b.maxX;
    if (b.minY < g.minY) g.minY = b.minY;
    if (b.maxY > g.maxY) g.maxY = b.maxY;
    if (b.minZ < g.minZ) g.minZ = b.minZ;
    if (b.maxZ > g.maxZ) g.maxZ = b.maxZ;
    g.solidCount += item.weight;
    for (const m of item.materials) g.matCounts.set(m, (g.matCounts.get(m) ?? 0) + 1);
  }

  const candidates = [];
  for (const g of groups.values()) {
    const w = g.maxX - g.minX;
    const d = g.maxY - g.minY;
    const h = g.maxZ - g.minZ;
    if (g.solidCount < minSolidsPerCluster) continue;
    if (h < minBuildingHeight || Math.max(w, d) < minFootprint) continue;
    if (w > maxFootprint || d > maxFootprint) continue;

    const box = {
      minX: Math.floor(g.minX), maxX: Math.ceil(g.maxX),
      minY: Math.floor(g.minY), maxY: Math.ceil(g.maxY),
      minZ: Math.floor(g.minZ), maxZ: Math.ceil(g.maxZ),
    };
    let entityCount = 0, doorCount = 0, propCount = 0;
    const entityHints = [];
    for (const e of allEntities) {
      if (!e.box || GLOBAL_ONLY_CLASSNAMES.has(e.classname)) continue;
      if (boxContainsCenter(box, e.box, 16)) {
        entityCount++;
        if (e.classname.includes("door")) doorCount++;
        if (e.classname.startsWith("prop_")) propCount++;
        if (e.targetname) entityHints.push(e.targetname);
        if (e.model) entityHints.push(e.model);
      }
    }
    const topMaterials = [...g.matCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([m]) => m);
    const size = [+w.toFixed(1), +d.toFixed(1), +h.toFixed(1)];
    const suggestedCategory = inferCategory(topMaterials, entityHints, size);
    const score = g.solidCount + doorCount * 15 + propCount * 2;
    candidates.push({
      box,
      size,
      solidCount: g.solidCount,
      entityCount,
      doorCount,
      propCount,
      suggestedCategory,
      topMaterials,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, maxClusters).map((c, idx) => ({
    clusterId: `cluster_${String(idx + 1).padStart(2, "0")}`,
    ...c,
  }));
}

/**
 * Transform a raw VMF solid block text by yaw rotation + translation, keeping
 * plane vertices AND texture uaxis/vaxis vectors + offsets mathematically exact.
 * Optionally re-allocates solid & side IDs via `idAlloc`.
 */
function transformSolidText(solidText, { cos, sin, translate, idAlloc = null }) {
  let out = solidText;
  if (idAlloc) {
    // First "id" inside solid { ... } belongs to solid; subsequent "id" inside side { ... } belong to sides
    let seenSolidId = false;
    out = out.replace(/("id"\s+")(\d+)(")/gi, (_m, pre, _old, post) => {
      if (!seenSolidId) {
        seenSolidId = true;
        return `${pre}${idAlloc.nextObjectId()}${post}`;
      }
      return `${pre}${idAlloc.nextSideId()}${post}`;
    });
  }

  // Transform plane "(x y z) (x y z) (x y z)"
  out = out.replace(/"plane"\s+"([^"]+)"/gi, (_m, val) => {
    const replaced = val.replace(/\(\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s*\)/g, (_pm, sx, sy, sz) => {
      const p = transformPoint([Number(sx), Number(sy), Number(sz)], cos, sin, translate);
      return `(${fmtNum(p[0])} ${fmtNum(p[1])} ${fmtNum(p[2])})`;
    });
    return `"plane" "${replaced}"`;
  });

  // Transform uaxis & vaxis: "[ax ay az off] scale" -> A' = R*A, off' = off - (T . A') / scale
  out = out.replace(/"(uaxis|vaxis)"\s+"\[\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s*\]\s*([-\d.eE+]+)"/gi,
    (_m, axisKey, sx, sy, sz, soff, sscale) => {
      const a = rotateVec([Number(sx), Number(sy), Number(sz)], cos, sin);
      const scale = Number(sscale) || 0.25;
      const oldOff = Number(soff) || 0;
      const shift = (translate[0] * a[0] + translate[1] * a[1] + translate[2] * a[2]) / scale;
      const newOff = oldOff - shift;
      return `"${axisKey}" "[${fmtNum(a[0])} ${fmtNum(a[1])} ${fmtNum(a[2])} ${fmtNum(newOff)}] ${fmtNum(scale)}"`;
    });

  return out;
}

/**
 * Transform a raw VMF entity block text (point or brush entity), rotating/translating
 * origin, angles, movedir, nested solids, rewriting IDs, and optionally filtering or
 * prefixing IO targetnames.
 */
function transformEntityText(entText, {
  cos,
  sin,
  yawDeg,
  translate,
  idAlloc = null,
  prefix = "",
  internalTargets = null,
  stripExternalIo = false,
  strippedIoLog = null,
}) {
  // Split out nested solid { ... } blocks so we transform them cleanly without mangling entity keys
  const solidBlocks = [];
  let skeleton = "";
  let i = 0;
  while (i < entText.length) {
    const m = entText.slice(i).match(/\bsolid\s*\{/);
    if (!m) {
      skeleton += entText.slice(i);
      break;
    }
    const startIdx = i + m.index;
    skeleton += entText.slice(i, startIdx);
    let depth = 0;
    let j = startIdx + m[0].length - 1;
    for (; j < entText.length; j++) {
      if (entText[j] === "{") depth++;
      else if (entText[j] === "}") {
        depth--;
        if (depth === 0) { j++; break; }
      }
    }
    const rawSolid = entText.slice(startIdx, j);
    const transformed = transformSolidText(rawSolid, { cos, sin, translate, idAlloc });
    const token = `__AIH_SOLID_${solidBlocks.length}__`;
    solidBlocks.push(transformed);
    skeleton += token;
    i = j;
  }

  // Reallocate entity top-level ID
  if (idAlloc) {
    let seenEntId = false;
    skeleton = skeleton.replace(/("id"\s+")(\d+)(")/gi, (_m, pre, _old, post) => {
      if (!seenEntId) {
        seenEntId = true;
        return `${pre}${idAlloc.nextObjectId()}${post}`;
      }
      return `${pre}${_old}${post}`;
    });
  }

  // Transform origin
  skeleton = skeleton.replace(/("origin"\s+")([^"]+)(")/gi, (_m, pre, val, post) => {
    const pt = parseVec3(val);
    if (!pt) return _m;
    const np = transformPoint(pt, cos, sin, translate);
    return `${pre}${fmtNum(np[0])} ${fmtNum(np[1])} ${fmtNum(np[2])}${post}`;
  });

  // Transform angles & movedir (yaw adjustment)
  if (yawDeg !== 0) {
    skeleton = skeleton.replace(/("(angles|movedir)"\s+")([^"]+)(")/gi, (_m, pre, _k, val, post) => {
      const ang = parseVec3(val);
      if (!ang) return _m;
      const ny = ((ang[1] + yawDeg) % 360 + 360) % 360;
      return `${pre}${fmtNum(ang[0])} ${fmtNum(ny)} ${fmtNum(ang[2])}${post}`;
    });
  }

  // Prefix entity target reference keys
  if (prefix) {
    skeleton = skeleton.replace(/("(targetname|parentname|linked_door|target|master|lightingorigin)"\s+")([^"]+)(")/gi,
      (_m, pre, _k, val, post) => {
        const trimmed = val.trim();
        if (!trimmed || SPECIAL_IO_TARGETS.has(trimmed.toLowerCase())) return _m;
        if (internalTargets && !internalTargets.has(trimmed.toLowerCase())) return _m;
        return `${pre}${prefix}${trimmed}${post}`;
      });
  }

  // Process connections { ... } block (strip broken external IO and/or prefix internal targets)
  if (stripExternalIo || prefix) {
    skeleton = skeleton.replace(/(connections\s*\{)([\s\S]*?)(\})/gi, (_m, head, body, tail) => {
      const keptLines = [];
      for (const line of body.split(/\r?\n/)) {
        const pm = line.match(/^(\s*"[^"]+"\s+")([^"]+)(".*)$/);
        if (!pm) {
          if (line.trim()) keptLines.push(line);
          continue;
        }
        const sep = pm[2].includes("\x1b") ? "\x1b" : ",";
        const parts = pm[2].split(sep);
        const tgt = (parts[0] ?? "").trim();
        const tgtLow = tgt.toLowerCase();
        const isSpecial = SPECIAL_IO_TARGETS.has(tgtLow);
        const isInternal = internalTargets ? internalTargets.has(tgtLow) : true;
        if (stripExternalIo && tgt && !isSpecial && !isInternal) {
          if (strippedIoLog) strippedIoLog.push({ target: tgt, raw: pm[2] });
          continue;
        }
        if (prefix && tgt && !isSpecial && isInternal) {
          parts[0] = `${prefix}${tgt}`;
        }
        keptLines.push(`${pm[1]}${parts.join(sep)}${pm[3]}`);
      }
      return keptLines.length ? `${head}\r\n${keptLines.join("\r\n")}\r\n\t${tail}` : "";
    });
  }

  // Re-insert transformed solid blocks
  let finalOut = skeleton;
  for (let k = 0; k < solidBlocks.length; k++) {
    finalOut = finalOut.replace(`__AIH_SOLID_${k}__`, solidBlocks[k]);
  }
  return finalOut;
}

function collectDependenciesFromBlocks(worldSolids, entities) {
  const materials = new Set();
  const models = new Set();
  const sounds = new Set();
  for (const s of worldSolids) {
    for (const m of s.materials) materials.add(m);
  }
  for (const e of entities) {
    for (const s of e.solids) {
      for (const m of s.materials) materials.add(m);
    }
    if (e.model && e.model.endsWith(".mdl")) models.add(e.model);
    if (e.model && /\.(vmt|spr)$/i.test(e.model)) {
      materials.add(e.model.replace(/^materials\//i, "").replace(/\.vmt$/i, ""));
    }
    for (const matKey of ["material", "texture", "overlaymaterial"]) {
      const mv = pairValue(e.node, matKey);
      if (mv && !/^tools\//i.test(mv)) {
        materials.add(mv.replaceAll("\\", "/").toLowerCase().replace(/^materials\//i, "").replace(/\.vmt$/i, ""));
      }
    }
    for (const key of ["message", "noise1", "noise2", "startsound", "stopsound", "sound"]) {
      const sv = pairValue(e.node, key);
      if (sv && /\.(wav|mp3)$/i.test(sv)) sounds.add(sv.replaceAll("\\", "/").toLowerCase());
    }
  }
  return {
    materials: [...materials].sort(),
    models: [...models].sort(),
    sounds: [...sounds].sort(),
  };
}

/**
 * Extract a standalone, normalized, self-contained VMF prefab + `.prefab.json`
 * manifest from any Source VMF inside the given 3D `box`.
 */
export function extractVmfPrefab(vmfInput, {
  box,
  id = "prefab_01",
  name = "Extracted Building",
  category = "building",
  granularity = "building",
  sourceMap = "unknown",
  entranceSide = "south",
  normalizeOrigin = "bottom-center",
  rotateYawDeg = 0,
  stripExternalIo = true,
  padEntityMargin = 16,
  contentDirs = [],
  customModelBounds = null,
} = {}) {
  if (!box) throw new Error("extractVmfPrefab requires box {minX,maxX,minY,maxY,minZ,maxZ}");
  const buf = Buffer.isBuffer(vmfInput) ? vmfInput : Buffer.from(vmfInput, "utf8");
  const doc = parseVmf(buf);
  const world = doc.nodes.find((n) => n.kind === "block" && n.name === "world");

  const pickedWorldSolids = [];
  for (const s of world?.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
    const si = parseSolidInfo(s, doc.text);
    if (!si) continue;
    if (boxContainsCenter(box, si.box, 0)) pickedWorldSolids.push(si);
  }

  const pickedEntities = [];
  for (const e of doc.entities) {
    const ei = parseEntityInfo(e, doc.text);
    if (!ei.box || GLOBAL_ONLY_CLASSNAMES.has(ei.classname)) continue;
    if (boxContainsCenter(box, ei.box, padEntityMargin)) pickedEntities.push(ei);
  }

  // Compute exact tight bounds of extracted geometry
  let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
  const expand = (b) => {
    if (b.minX < bx0) bx0 = b.minX; if (b.maxX > bx1) bx1 = b.maxX;
    if (b.minY < by0) by0 = b.minY; if (b.maxY > by1) by1 = b.maxY;
    if (b.minZ < bz0) bz0 = b.minZ; if (b.maxZ > bz1) bz1 = b.maxZ;
  };
  for (const s of pickedWorldSolids) expand(s.box);
  for (const e of pickedEntities) expand(e.box);
  if (!Number.isFinite(bx0)) {
    bx0 = box.minX; bx1 = box.maxX; by0 = box.minY; by1 = box.maxY; bz0 = box.minZ; bz1 = box.maxZ;
  }

  const anchor = normalizeOrigin === "bottom-min"
    ? [bx0, by0, bz0]
    : [Math.round((bx0 + bx1) * 0.5), Math.round((by0 + by1) * 0.5), bz0];

  const [cos, sin] = yawCosSin(rotateYawDeg);
  // First shift by -anchor, then rotate by yaw -> combined affine: R*(p - anchor) = R*p + (-R*anchor)
  const rotAnchor = rotateVec(anchor, cos, sin);
  const translate = [-rotAnchor[0], -rotAnchor[1], -rotAnchor[2]];

  // Collect internal targetnames for IO closure
  const internalTargets = new Set();
  for (const e of pickedEntities) {
    if (e.targetname.trim()) internalTargets.add(e.targetname.trim().toLowerCase());
  }

  // Fresh deterministic IDs starting from 1 inside prefab
  let objCounter = 1;
  let sideCounter = 0;
  const idAlloc = {
    nextObjectId: () => ++objCounter,
    nextSideId: () => ++sideCounter,
  };

  const transformedSolids = pickedWorldSolids.map((s) =>
    transformSolidText(s.text, { cos, sin, translate, idAlloc })
  );

  const strippedExternalIo = [];
  const transformedEntities = pickedEntities.map((e) =>
    transformEntityText(e.text, {
      cos,
      sin,
      yawDeg: rotateYawDeg,
      translate,
      idAlloc,
      internalTargets,
      stripExternalIo,
      strippedIoLog: strippedExternalIo,
    })
  );

  const vmfText = [
    "versioninfo",
    "{",
    '\t"editorversion" "400"',
    '\t"editorbuild" "8869"',
    '\t"mapversion" "1"',
    '\t"formatversion" "100"',
    '\t"prefab" "1"',
    "}",
    "world",
    "{",
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    ...transformedSolids,
    "}",
    ...transformedEntities,
    "",
  ].join("\r\n");

  // Compute local rotated bounds
  const corners = [
    [bx0, by0, bz0], [bx1, by0, bz0], [bx0, by1, bz0], [bx1, by1, bz0],
    [bx0, by0, bz1], [bx1, by0, bz1], [bx0, by1, bz1], [bx1, by1, bz1],
  ].map((p) => transformPoint(p, cos, sin, translate));
  const localBox = {
    minX: +Math.min(...corners.map((c) => c[0])).toFixed(1),
    maxX: +Math.max(...corners.map((c) => c[0])).toFixed(1),
    minY: +Math.min(...corners.map((c) => c[1])).toFixed(1),
    maxY: +Math.max(...corners.map((c) => c[1])).toFixed(1),
    minZ: +Math.min(...corners.map((c) => c[2])).toFixed(1),
    maxZ: +Math.max(...corners.map((c) => c[2])).toFixed(1),
  };
  const size = [
    +(localBox.maxX - localBox.minX).toFixed(1),
    +(localBox.maxY - localBox.minY).toFixed(1),
    +(localBox.maxZ - localBox.minZ).toFixed(1),
  ];

  const dependencies = collectDependenciesFromBlocks(pickedWorldSolids, pickedEntities);
  const spatialAudit = auditSpatialIntegrity(vmfText, {
    preVmfInput: null,
    contentDirs,
    customModelBounds,
  });

  const budgets = {
    worldSolids: pickedWorldSolids.length,
    totalSolids: pickedWorldSolids.length + pickedEntities.reduce((a, e) => a + e.solids.length, 0),
    brushEntities: pickedEntities.filter((e) => e.solids.length > 0).length,
    pointEntities: pickedEntities.filter((e) => e.solids.length === 0).length,
    props: pickedEntities.filter((e) => e.classname.startsWith("prop_")).length,
    doors: pickedEntities.filter((e) => e.classname.includes("door")).length,
    lights: pickedEntities.filter((e) => e.classname.startsWith("light")).length,
    areaportals: pickedEntities.filter((e) => e.classname === "func_areaportal").length,
  };

  const manifest = {
    schema: PREFAB_SCHEMA,
    id,
    name,
    category,
    granularity,
    sourceMap,
    sourceBox: box,
    localBox,
    size,
    entranceSide,
    budgets,
    dependencies,
    internalTargetnames: [...internalTargets].sort(),
    strippedExternalIo,
    spatialAudit: {
      ok: spatialAudit.ok,
      verdict: spatialAudit.verdict,
      summary: spatialAudit.summary,
    },
  };

  return { vmfText, manifest };
}

/**
 * Find maximum existing object ID (world/solid/entity) and side ID in a host VMF
 * so placed prefabs NEVER collide with existing DarkRP/map IDs.
 */
function findHostMaxIds(doc) {
  let maxObj = 1;
  let maxSide = 1;
  const visit = (node) => {
    if (node.kind !== "block") return;
    const idVal = Number(pairValue(node, "id"));
    if (Number.isFinite(idVal)) {
      if (node.name === "side") {
        if (idVal > maxSide) maxSide = idVal;
      } else if (node.name === "world" || node.name === "solid" || node.name === "entity") {
        if (idVal > maxObj) maxObj = idVal;
      }
    }
    for (const ch of node.children ?? []) visit(ch);
  };
  for (const n of doc.nodes) visit(n);
  return { maxObj, maxSide };
}

/**
 * Atomically place a VMF prefab into a host VMF at `origin` with `yawDeg` rotation,
 * fresh monotonic dual-namespace IDs, `$prefix_` IO isolation, lossless host preservation,
 * and automatic `auditSpatialIntegrity` collision/Z-fight checking against host geometry.
 */
export function placeVmfPrefab(hostVmfInput, prefabVmfInput, {
  origin = [0, 0, 0],
  yawDeg = 0,
  prefix = "inst_1_",
  runSpatialAudit = true,
  contentDirs = [],
  customModelBounds = null,
} = {}) {
  const hostBuf = Buffer.isBuffer(hostVmfInput) ? hostVmfInput : Buffer.from(hostVmfInput, "utf8");
  const prefBuf = Buffer.isBuffer(prefabVmfInput) ? prefabVmfInput : Buffer.from(prefabVmfInput, "utf8");
  const hostDoc = parseVmf(hostBuf);
  const prefDoc = parseVmf(prefBuf);

  const hostWorld = hostDoc.nodes.find((n) => n.kind === "block" && n.name === "world");
  if (!hostWorld) throw new Error("placeVmfPrefab: host VMF has no world block");

  const { maxObj, maxSide } = findHostMaxIds(hostDoc);
  let objCur = maxObj;
  let sideCur = maxSide;
  const idAlloc = {
    nextObjectId: () => ++objCur,
    nextSideId: () => ++sideCur,
  };

  const [cos, sin] = yawCosSin(yawDeg);
  const translate = [Number(origin[0]) || 0, Number(origin[1]) || 0, Number(origin[2]) || 0];

  const prefWorld = prefDoc.nodes.find((n) => n.kind === "block" && n.name === "world");
  const prefSolids = (prefWorld?.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? [])
    .map((s) => parseSolidInfo(s, prefDoc.text))
    .filter(Boolean);
  const prefEntities = prefDoc.entities.map((e) => parseEntityInfo(e, prefDoc.text));

  const internalTargets = new Set();
  for (const e of prefEntities) {
    if (e.targetname.trim()) internalTargets.add(e.targetname.trim().toLowerCase());
  }

  const transformedSolids = prefSolids.map((s) =>
    transformSolidText(s.text, { cos, sin, translate, idAlloc })
  );
  const transformedEntities = prefEntities.map((e) =>
    transformEntityText(e.text, {
      cos,
      sin,
      yawDeg,
      translate,
      idAlloc,
      prefix,
      internalTargets,
      stripExternalIo: false,
    })
  );

  // Compute placed world bounding box
  let px0 = Infinity, px1 = -Infinity, py0 = Infinity, py1 = -Infinity, pz0 = Infinity, pz1 = -Infinity;
  const addBox = (b) => {
    for (const cx of [b.minX, b.maxX]) {
      for (const cy of [b.minY, b.maxY]) {
        for (const cz of [b.minZ, b.maxZ]) {
          const tp = transformPoint([cx, cy, cz], cos, sin, translate);
          if (tp[0] < px0) px0 = tp[0]; if (tp[0] > px1) px1 = tp[0];
          if (tp[1] < py0) py0 = tp[1]; if (tp[1] > py1) py1 = tp[1];
          if (tp[2] < pz0) pz0 = tp[2]; if (tp[2] > pz1) pz1 = tp[2];
        }
      }
    }
  };
  for (const s of prefSolids) addBox(s.box);
  for (const e of prefEntities) if (e.box) addBox(e.box);
  const placedBox = Number.isFinite(px0)
    ? { minX: +px0.toFixed(1), maxX: +px1.toFixed(1), minY: +py0.toFixed(1), maxY: +py1.toFixed(1), minZ: +pz0.toFixed(1), maxZ: +pz1.toFixed(1) }
    : null;

  // Insert solids right before host world's closing brace (byte-lossless for existing host content!)
  const hostText = hostDoc.text;
  const worldCloseIdx = hostWorld.span[1] - 1;
  const solidsChunk = transformedSolids.length ? `\r\n${transformedSolids.join("\r\n")}\r\n` : "";
  const entsChunk = transformedEntities.length ? `\r\n${transformedEntities.join("\r\n")}\r\n` : "";
  const vmfText =
    hostText.slice(0, worldCloseIdx) +
    solidsChunk +
    hostText.slice(worldCloseIdx) +
    entsChunk;

  let spatialAudit = null;
  let hostCollisionAudit = null;
  if (runSpatialAudit && placedBox) {
    const regionBox = {
      minX: placedBox.minX - 64, maxX: placedBox.maxX + 64,
      minY: placedBox.minY - 64, maxY: placedBox.maxY + 64,
      minZ: placedBox.minZ - 64, maxZ: placedBox.maxZ + 64,
    };
    spatialAudit = auditSpatialIntegrity(vmfText, {
      preVmfInput: hostBuf,
      regionBox,
      contentDirs,
      customModelBounds,
    });
    // Separate newly introduced prefab-vs-host collisions from inherited legacy
    // overlaps internal to commercial decompiled prefabs (never hiding either!)
    const isCrossBoundary = (v) => Boolean(v.a?.isNew) !== Boolean(v.b?.isNew);
    const hostBrushOverlaps = spatialAudit.brushOverlaps.filter(isCrossBoundary);
    const hostCoplanarZFights = spatialAudit.coplanarZFights.filter(isCrossBoundary);
    const hostPropClips = spatialAudit.propClips.filter((v) => v.solid && v.solid.isNew === false);
    const hostTotal = hostBrushOverlaps.length + hostCoplanarZFights.length + hostPropClips.length;
    hostCollisionAudit = {
      ok: hostTotal === 0,
      verdict: hostTotal === 0 ? "PASS" : "FAIL",
      hostBrushOverlaps: hostBrushOverlaps.length,
      hostCoplanarZFights: hostCoplanarZFights.length,
      hostPropClips: hostPropClips.length,
      hostTotalViolations: hostTotal,
      inheritedInternalViolations: Math.max(0, spatialAudit.summary.totalViolations - hostTotal),
    };
  }

  return {
    vmfText,
    stats: {
      solidsAdded: transformedSolids.length,
      entitiesAdded: transformedEntities.length,
      objectIdRange: [maxObj + 1, objCur],
      sideIdRange: [maxSide + 1, sideCur],
      prefix,
      placedBox,
    },
    spatialAudit,
    hostCollisionAudit,
  };
}

/**
 * Emit a Valve Hammer native `func_instance` entity block referencing a prefab VMF.
 */
export function exportFuncInstanceSnippet(prefabRelativePath, {
  origin = [0, 0, 0],
  angles = [0, 0, 0],
  fixupName = "inst_1",
  id = 900001,
} = {}) {
  return [
    "entity",
    "{",
    `\t"id" "${id}"`,
    '\t"classname" "func_instance"',
    `\t"angles" "${fmtNum(angles[0])} ${fmtNum(angles[1])} ${fmtNum(angles[2])}"`,
    `\t"file" "${String(prefabRelativePath).replaceAll("\\", "/")}"`,
    `\t"fixup_style" "0"`,
    `\t"targetname" "${fixupName}"`,
    `\t"origin" "${fmtNum(origin[0])} ${fmtNum(origin[1])} ${fmtNum(origin[2])}"`,
    "}",
  ].join("\r\n");
}

/**
 * Automatically extract 4 classes of reusable functional Source entity templates
 * normalized to local origin (0, 0, 0) from any VMF.
 */
export function extractEntityTemplates(vmfInput, {
  sourceMap = "unknown",
  maxPerKind = 6,
} = {}) {
  const buf = Buffer.isBuffer(vmfInput) ? vmfInput : Buffer.from(vmfInput, "utf8");
  const doc = parseVmf(buf);
  const ents = doc.entities.map((e) => parseEntityInfo(e, doc.text));

  const byTarget = new Map();
  for (const e of ents) {
    if (e.targetname) {
      const k = e.targetname.toLowerCase();
      if (!byTarget.has(k)) byTarget.set(k, []);
      byTarget.get(k).push(e);
    }
  }

  const wrapTemplate = (kind, id, label, pickedEnts, anchorPt) => {
    let oc = 1, sc = 0;
    const idAlloc = { nextObjectId: () => ++oc, nextSideId: () => ++sc };
    const translate = [-anchorPt[0], -anchorPt[1], -anchorPt[2]];
    const internalTargets = new Set(pickedEnts.map((e) => e.targetname.toLowerCase()).filter(Boolean));
    const blocks = pickedEnts.map((e) =>
      transformEntityText(e.text, {
        cos: 1, sin: 0, yawDeg: 0, translate, idAlloc, internalTargets, stripExternalIo: false,
      })
    );
    const deps = collectDependenciesFromBlocks([], pickedEnts);
    const vmfText = [
      'versioninfo { "editorversion" "400" "formatversion" "100" "prefab" "1" }',
      'world { "id" "1" "classname" "worldspawn" }',
      ...blocks,
      "",
    ].join("\r\n");
    return {
      id,
      kind,
      label,
      sourceMap,
      entityCount: pickedEnts.length,
      classnames: [...new Set(pickedEnts.map((e) => e.classname))],
      dependencies: deps,
      vmfText,
    };
  };

  const templates = [];

  // 1. Door + AreaPortal pairs
  let dpCount = 0;
  for (const ap of ents) {
    if (dpCount >= maxPerKind) break;
    if (ap.classname !== "func_areaportal") continue;
    const linked = (pairValue(ap.node, "target") ?? "").toLowerCase();
    if (!linked || !byTarget.has(linked)) continue;
    const doors = byTarget.get(linked);
    const anchor = doors[0].origin ?? (ap.box ? [ap.box.minX, ap.box.minY, ap.box.minZ] : [0, 0, 0]);
    dpCount++;
    templates.push(wrapTemplate(
      "door_areaportal_pair",
      `${sourceMap}_door_ap_${dpCount}`,
      `Door + AreaPortal (${linked})`,
      [ap, ...doors],
      anchor
    ));
  }

  // 2. Streetlight / Lighting Rigs (lamp prop + nearby light/light_spot/env_sprite)
  let slCount = 0;
  const usedLights = new Set();
  for (const p of ents) {
    if (slCount >= maxPerKind) break;
    if (!p.classname.startsWith("prop_") || !p.origin) continue;
    if (!/(light|lamp|lantern|streetlight)/i.test(p.model)) continue;
    const nearby = ents.filter((o) =>
      o.origin &&
      !usedLights.has(o.id) &&
      (o.classname === "light" || o.classname === "light_spot" || o.classname === "env_sprite") &&
      Math.hypot(o.origin[0] - p.origin[0], o.origin[1] - p.origin[1], o.origin[2] - p.origin[2]) <= 180
    );
    if (nearby.length === 0) continue;
    for (const o of nearby) usedLights.add(o.id);
    slCount++;
    templates.push(wrapTemplate(
      "streetlight_rig",
      `${sourceMap}_light_rig_${slCount}`,
      `Lighting Rig (${p.model.split("/").pop()})`,
      [p, ...nearby],
      p.origin
    ));
  }

  // 3. Movers / Elevators / Button-controlled logic
  let mvCount = 0;
  for (const m of ents) {
    if (mvCount >= maxPerKind) break;
    if (m.classname !== "func_movelinear" && m.classname !== "func_tracktrain") continue;
    if (!m.targetname) continue;
    const tLow = m.targetname.toLowerCase();
    const controllers = ents.filter((o) => o.id !== m.id && o.text.toLowerCase().includes(tLow));
    const anchor = m.origin ?? (m.box ? [m.box.minX, m.box.minY, m.box.minZ] : [0, 0, 0]);
    mvCount++;
    templates.push(wrapTemplate(
      "elevator_or_mover",
      `${sourceMap}_mover_${mvCount}`,
      `Mover Assembly (${m.targetname})`,
      [m, ...controllers.slice(0, 8)],
      anchor
    ));
  }

  // 4. Atmosphere / Sky / Fog Kit (1 per map)
  const atmoClasses = new Set([
    "light_environment", "env_fog_controller", "sky_camera",
    "env_tonemap_controller", "shadow_control", "water_lod_control",
  ]);
  const atmoEnts = ents.filter((e) => atmoClasses.has(e.classname));
  if (atmoEnts.length > 0) {
    const anchor = atmoEnts[0].origin ?? [0, 0, 0];
    templates.push(wrapTemplate(
      "atmosphere_kit",
      `${sourceMap}_atmosphere_kit`,
      `Atmosphere & Lighting Kit (${sourceMap})`,
      atmoEnts,
      anchor
    ));
  }

  return templates;
}
