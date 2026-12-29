/**
 * General-purpose VVIS / PVS structural geometry optimization primitives.
 *
 *  1. `demoteTranslucentWorldBrushesToFuncDetail`:
 *     Identifies interior non-sealing world brushes whose visible faces are 100% translucent
 *     (proven by real VMT content: `$translucent 1` / `$alphatest 1` / `$additive 1` / `Refract`
 *     shader — NEVER filename regex guessing!) and safely demotes them to `func_detail`.
 *  2. `auditAndPruneOversizedVisclusters`:
 *     Detects and optionally strips map-spanning giant `func_viscluster` entities that collapse
 *     PVS culling across an entire level.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { IdAllocator } from "../core/document.mjs";
import { parsePlaneText, solidVertices } from "../core/geometry.mjs";
import { parseVmf } from "../vmf-lossless.mjs";

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return out;
}

const INVISIBLE_TOOL_MATS = new Set([
  "tools/toolsnodraw",
  "tools/toolsskip",
  "tools/toolshint",
  "tools/toolsclip",
  "tools/toolsplayerclip",
  "tools/toolsnpcclip",
  "tools/toolsblocklight",
  "tools/toolsblockbullets",
  "tools/toolsblockbullets_cs",
  "tools/toolsblock_los",
  "tools/toolsinvisible",
  "tools/toolsinvisibleladder",
  "tools/toolstrigger",
]);

function getPair(block, keyLower) {
  for (const c of block.children ?? []) {
    if (c.kind === "pair" && c.key.toLowerCase() === keyLower) return c.value;
  }
  return "";
}

function parseVmtTranslucency(vmtText) {
  const clean = String(vmtText || "").replace(/\/\/[^\r\n]*/g, "");
  const shaderMatch = /^\s*"?([A-Za-z0-9_]+)"?\s*\{/.exec(clean);
  const shader = (shaderMatch?.[1] || "").toLowerCase();
  const isRefract = shader === "refract";
  const hasTranslucent = /"?\$translucent"?\s+"?1"?/i.test(clean);
  const hasAlphatest = /"?\$alphatest"?\s+"?1"?/i.test(clean);
  const hasAdditive = /"?\$additive"?\s+"?1"?/i.test(clean);
  return {
    resolved: true,
    shader,
    isTranslucent: isRefract || hasTranslucent || hasAlphatest || hasAdditive,
  };
}

function buildDiskVmtResolver(assetsDir) {
  const cache = new Map();
  const root = assetsDir ? resolve(assetsDir) : null;
  return (matName) => {
    const norm = String(matName || "").replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
    if (cache.has(norm)) return cache.get(norm);
    if (!root) {
      const res = { resolved: false, isTranslucent: false };
      cache.set(norm, res);
      return res;
    }
    const vmtPath = join(root, "materials", `${norm}.vmt`);
    if (!existsSync(vmtPath)) {
      const res = { resolved: false, isTranslucent: false };
      cache.set(norm, res);
      return res;
    }
    const res = parseVmtTranslucency(readFileSync(vmtPath, "utf8"));
    cache.set(norm, res);
    return res;
  };
}

function computeSolidBounds(solidBlock) {
  const planes = [];
  for (const c of solidBlock.children ?? []) {
    if (c.kind !== "block" || c.name !== "side") continue;
    const planeVal = getPair(c, "plane");
    if (!planeVal) continue;
    try {
      planes.push(parsePlaneText(planeVal));
    } catch {
      return null;
    }
  }
  if (planes.length < 4) return null;
  const verts = solidVertices(planes);
  if (!verts || verts.length < 4) return null;
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const v of verts) {
    const vx = Array.isArray(v) ? v[0] : v.x;
    const vy = Array.isArray(v) ? v[1] : v.y;
    const vz = Array.isArray(v) ? v[2] : v.z;
    if (vx < minX) minX = vx;
    if (vy < minY) minY = vy;
    if (vz < minZ) minZ = vz;
    if (vx > maxX) maxX = vx;
    if (vy > maxY) maxY = vy;
    if (vz > maxZ) maxZ = vz;
  }
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function getWorldBlock(parsed) {
  return parsed.world || (parsed.nodes ?? []).find((n) => n.kind === "block" && n.name === "world") || null;
}

function computeWorldBounds(parsed) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let count = 0;
  const world = getWorldBlock(parsed);
  const worldSolids = (world?.children ?? []).filter((c) => c.kind === "block" && c.name === "solid");
  for (const s of worldSolids) {
    const b = computeSolidBounds(s);
    if (!b) continue;
    count++;
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    minZ = Math.min(minZ, b.min[2]);
    maxX = Math.max(maxX, b.max[0]);
    maxY = Math.max(maxY, b.max[1]);
    maxZ = Math.max(maxZ, b.max[2]);
  }
  if (count === 0) return null;
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function touchesOuterHull(solidBounds, worldBounds, margin = 32) {
  if (!solidBounds || !worldBounds) return true; // Fail-Closed: treat as sealing if bounds unknown
  return (
    solidBounds.min[0] <= worldBounds.min[0] + margin ||
    solidBounds.max[0] >= worldBounds.max[0] - margin ||
    solidBounds.min[1] <= worldBounds.min[1] + margin ||
    solidBounds.max[1] >= worldBounds.max[1] - margin ||
    solidBounds.min[2] <= worldBounds.min[2] + margin ||
    solidBounds.max[2] >= worldBounds.max[2] - margin
  );
}

/**
 * Demote interior non-sealing translucent world brushes (proven via real VMT content, never
 * filename regex) to `func_detail` so they do not shatter VVIS visleaves.
 */
export function demoteTranslucentWorldBrushesToFuncDetail(
  vmfInput,
  { assetsDir = null, resolveMaterialFlags = null, hullMargin = 32, dryRun = false } = {}
) {
  const buf = vmfInput instanceof Uint8Array ? Buffer.from(vmfInput) : Buffer.from(String(vmfInput), "utf8");
  const text = buf.toString("utf8");
  const parsed = parseVmf(buf);
  const idAlloc = new IdAllocator();
  idAlloc.seedFromParsed(parsed);
  const resolver = typeof resolveMaterialFlags === "function" ? resolveMaterialFlags : buildDiskVmtResolver(assetsDir);
  const worldBounds = computeWorldBounds(parsed);

  const demotedSolidIds = [];
  const skippedSealingIds = [];
  const skippedUnresolvedIds = [];
  const toMove = [];

  const world = getWorldBlock(parsed);
  for (const child of world?.children ?? []) {
    if (child.kind !== "block" || child.name !== "solid") continue;
    const solidId = String(getPair(child, "id"));

    // Never demote displacement solids
    const hasDisp = (child.children ?? []).some(
      (s) => s.kind === "block" && s.name === "side" && (s.children ?? []).some((sc) => sc.kind === "block" && sc.name === "dispinfo")
    );
    if (hasDisp) continue;

    const visibleMats = [];
    let hasSky = false;
    for (const s of child.children ?? []) {
      if (s.kind !== "block" || s.name !== "side") continue;
      const mat = getPair(s, "material").replaceAll("\\", "/").toLowerCase();
      if (!mat) continue;
      if (mat.includes("toolsskybox")) {
        hasSky = true;
        break;
      }
      if (INVISIBLE_TOOL_MATS.has(mat)) continue;
      visibleMats.push(mat);
    }
    if (hasSky || visibleMats.length === 0) continue;

    let allTranslucent = true;
    let hadUnresolved = false;
    for (const mat of visibleMats) {
      const flags = resolver(mat);
      if (!flags || !flags.resolved) {
        hadUnresolved = true;
        allTranslucent = false;
        break;
      }
      if (!flags.isTranslucent) {
        allTranslucent = false;
        break;
      }
    }
    if (hadUnresolved) {
      skippedUnresolvedIds.push(solidId);
      continue;
    }
    if (!allTranslucent) continue;

    const sBounds = computeSolidBounds(child);
    if (touchesOuterHull(sBounds, worldBounds, hullMargin)) {
      skippedSealingIds.push(solidId);
      continue;
    }

    demotedSolidIds.push(solidId);
    toMove.push(child);
  }

  let outText = text;
  if (!dryRun && toMove.length > 0) {
    const edits = [];
    const movedSnippets = [];
    for (const solid of toMove) {
      if (!solid.span) continue;
      movedSnippets.push(text.slice(solid.span[0], solid.span[1]));
      edits.push({ start: solid.span[0], end: solid.span[1], replacement: "" });
    }
    const entityId = idAlloc.allocate("entity");
    const funcDetailBlock =
      `\nentity\n{\n\t"id" "${entityId}"\n\t"classname" "func_detail"\n` +
      movedSnippets.join("\n") +
      "\n}\n";
    outText = applySpanEdits(text, edits) + funcDetailBlock;
  }

  return {
    vmfText: outText,
    demotedSolidIds,
    skippedSealingIds,
    skippedUnresolvedIds,
    dryRun,
  };
}

/**
 * Audit and optionally prune map-spanning oversized `func_viscluster` entities
 * that merge too many visleaves and collapse PVS culling.
 */
export function auditAndPruneOversizedVisclusters(
  vmfInput,
  { maxVolumeRatio = 0.5, maxAxisSpanRatio = 0.75, dryRun = false } = {}
) {
  const buf = vmfInput instanceof Uint8Array ? Buffer.from(vmfInput) : Buffer.from(String(vmfInput), "utf8");
  const text = buf.toString("utf8");
  const parsed = parseVmf(buf);
  const worldBounds = computeWorldBounds(parsed);

  const oversized = [];
  const prunedIds = [];
  const edits = [];

  if (!worldBounds) {
    return { vmfText: text, totalVisclusters: 0, oversized, prunedIds, dryRun };
  }

  const worldSpan = [
    Math.max(1, worldBounds.max[0] - worldBounds.min[0]),
    Math.max(1, worldBounds.max[1] - worldBounds.min[1]),
    Math.max(1, worldBounds.max[2] - worldBounds.min[2]),
  ];
  const worldVol = worldSpan[0] * worldSpan[1] * worldSpan[2];

  let totalVisclusters = 0;
  for (const ent of parsed.entities) {
    const cls = getPair(ent, "classname").trim().toLowerCase();
    if (cls !== "func_viscluster") continue;
    totalVisclusters++;
    const entId = String(getPair(ent, "id"));
    const solids = (ent.children ?? []).filter((c) => c.kind === "block" && c.name === "solid");
    if (solids.length === 0) continue;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let valid = false;
    for (const s of solids) {
      const b = computeSolidBounds(s);
      if (!b) continue;
      valid = true;
      minX = Math.min(minX, b.min[0]);
      minY = Math.min(minY, b.min[1]);
      minZ = Math.min(minZ, b.min[2]);
      maxX = Math.max(maxX, b.max[0]);
      maxY = Math.max(maxY, b.max[1]);
      maxZ = Math.max(maxZ, b.max[2]);
    }
    if (!valid) continue;

    const span = [Math.max(0, maxX - minX), Math.max(0, maxY - minY), Math.max(0, maxZ - minZ)];
    const volumeRatio = (span[0] * span[1] * span[2]) / worldVol;
    const xRatio = span[0] / worldSpan[0];
    const yRatio = span[1] / worldSpan[1];
    const zRatio = span[2] / worldSpan[2];
    const isOversized = volumeRatio >= maxVolumeRatio || (xRatio >= maxAxisSpanRatio && yRatio >= maxAxisSpanRatio);

    if (isOversized) {
      oversized.push({
        entityId: entId,
        volumeRatio: Number(volumeRatio.toFixed(3)),
        axisSpanRatios: [Number(xRatio.toFixed(3)), Number(yRatio.toFixed(3)), Number(zRatio.toFixed(3))],
      });
      if (!dryRun && ent.span) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
        prunedIds.push(entId);
      }
    }
  }

  const outText = dryRun || edits.length === 0 ? text : applySpanEdits(text, edits);
  return {
    vmfText: outText,
    totalVisclusters,
    oversized,
    prunedIds,
    dryRun,
  };
}
