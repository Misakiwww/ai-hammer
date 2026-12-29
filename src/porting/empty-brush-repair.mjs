/**
 * General-purpose Source 1 VMF empty brush-entity repair & cleanup primitive.
 *
 * - Strips empty `func_areaportalwindow` (always invalid without solids) and empty
 *   unnamed/unreferenced decorative brush entities (`func_breakable`, `func_illusionary`, `func_detail`).
 * - Rebuilds missing convex geometry for named/referenced `func_physbox` / `func_physbox_multiplayer`
 *   using a 14-face chamfered cube in absolute World Space centered at the entity's `origin`,
 *   reusing `src/core/geometry.mjs` (`planeThrough`, `buildSolidFromPlanes`) and `IdAllocator`
 *   for monotonic editor IDs with byte-preserving span edits.
 * - Fail-Closed: refuses to rebuild when `origin` is missing or `(0, 0, 0)` to avoid spawning
 *   phantom geometry at world origin (which can leak or clip).
 */

import { IdAllocator } from "../core/document.mjs";
import { buildSolidFromPlanes, planeThrough } from "../core/geometry.mjs";
import { parseVmf } from "../vmf-lossless.mjs";

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  return out;
}

const STRIPPABLE_ALWAYS_IF_EMPTY = new Set([
  "func_areaportal",
  "func_areaportalwindow",
  "func_occluder",
]);

const STRIPPABLE_UNNAMED_IF_EMPTY = new Set([
  "func_breakable",
  "func_illusionary",
  "func_detail",
]);

const REBUILDABLE_PHYSBOX_CLASSES = new Set([
  "func_physbox",
  "func_physbox_multiplayer",
]);

const BRUSH_ENTITY_CLASSES = new Set([
  ...STRIPPABLE_ALWAYS_IF_EMPTY,
  ...STRIPPABLE_UNNAMED_IF_EMPTY,
  ...REBUILDABLE_PHYSBOX_CLASSES,
  "func_brush",
  "func_door",
  "func_door_rotating",
  "func_movelinear",
  "func_button",
  "func_wall",
  "func_wall_toggle",
  "func_tracktrain",
  "func_rotating",
  "func_platrot",
  "func_clip_vphysics",
  "func_viscluster",
  "trigger_multiple",
  "trigger_once",
  "trigger_hurt",
  "trigger_teleport",
  "trigger_push",
  "trigger_gravity",
]);

function getPair(block, keyLower) {
  for (const c of block.children ?? []) {
    if (c.kind === "pair" && c.key.toLowerCase() === keyLower) return c.value;
  }
  return "";
}

function parseOrigin(raw) {
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split(/\s+/).map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], z: parts[2] };
}

function isZeroOrigin(o) {
  return Math.abs(o.x) < 1e-6 && Math.abs(o.y) < 1e-6 && Math.abs(o.z) < 1e-6;
}

/**
 * Build 14 inward-facing planes (matching `src/core/geometry.mjs` convention: interior is `dot(n, p) >= d`)
 * for a chamfered cube (octahedrally bevelled box, approximating a sphere) in absolute World Space
 * centered at `center` with half-extent `radius`.
 */
function chamferedSpherePlanesWorld(center, radius) {
  const r = Math.max(4, Number(radius) || 16);
  const planes = [];
  const axes = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  for (const [ox, oy, oz] of axes) {
    // Point on face is center + outward * r; inward normal is -outward
    planes.push(planeThrough([center.x + ox * r, center.y + oy * r, center.z + oz * r], [-ox, -oy, -oz]));
  }
  const invSqrt3 = 1 / Math.sqrt(3);
  const bevelDist = r * 1.15;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const ox = sx * invSqrt3;
        const oy = sy * invSqrt3;
        const oz = sz * invSqrt3;
        planes.push(
          planeThrough(
            [center.x + ox * bevelDist, center.y + oy * bevelDist, center.z + oz * bevelDist],
            [-ox, -oy, -oz]
          )
        );
      }
    }
  }
  return planes;
}

function collectReferencedTargetnames(entities) {
  const refs = new Set();
  for (const ent of entities) {
    for (const child of ent.children ?? []) {
      if (child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const sep = conn.value.includes("\x1b") ? "\x1b" : ",";
          const target = (conn.value.split(sep)[0] || "").trim().toLowerCase();
          if (target) refs.add(target);
        }
      } else if (child.kind === "pair") {
        const k = child.key.toLowerCase();
        if (k.startsWith("template") || k === "parentname" || k === "target" || k === "lasertarget") {
          const v = (child.value || "").trim().toLowerCase();
          if (v) refs.add(v);
        }
      }
    }
  }
  return refs;
}

function serializeBuiltSolid(built, idAlloc) {
  const solidId = idAlloc.allocate("solid");
  const lines = ["\tsolid", "\t{", `\t\t"id" "${solidId}"`];
  for (const s of built.sides) {
    const sideId = idAlloc.allocate("side");
    lines.push(
      "\t\tside",
      "\t\t{",
      `\t\t\t"id" "${sideId}"`,
      `\t\t\t"plane" "${s.plane}"`,
      `\t\t\t"material" "${s.material}"`,
      `\t\t\t"uaxis" "${s.uaxis}"`,
      `\t\t\t"vaxis" "${s.vaxis}"`,
      `\t\t\t"rotation" "0"`,
      `\t\t\t"lightmapscale" "16"`,
      `\t\t\t"smoothing_groups" "0"`,
      "\t\t}"
    );
  }
  lines.push("\t}");
  return lines.join("\n") + "\n";
}

/**
 * Audit and repair empty brush entities in a VMF.
 *
 * @param {string|Uint8Array} vmfInput
 * @param {object} [options]
 * @param {number} [options.defaultRadius=16] - Half-extent for rebuilt chamfered-sphere physbox solids
 * @param {string} [options.rebuildMaterial="DEV/DEV_MEASUREGENERIC01B"] - Visible non-nodraw material for rebuilt solids
 * @param {boolean} [options.dryRun=false]
 */
export function repairEmptyBrushEntities(
  vmfInput,
  { defaultRadius = 16, rebuildMaterial = "DEV/DEV_MEASUREGENERIC01B", dryRun = false } = {}
) {
  const buf = vmfInput instanceof Uint8Array ? Buffer.from(vmfInput) : Buffer.from(String(vmfInput), "utf8");
  const text = buf.toString("utf8");
  const safeMat =
    typeof rebuildMaterial === "string" && rebuildMaterial.trim() && !/toolsnodraw/i.test(rebuildMaterial)
      ? rebuildMaterial.trim()
      : "DEV/DEV_MEASUREGENERIC01B";

  const parsed = parseVmf(buf);
  const idAlloc = new IdAllocator();
  idAlloc.seedFromParsed(parsed);
  const referencedNames = collectReferencedTargetnames(parsed.entities);

  const strippedIds = [];
  const rebuiltIds = [];
  const remainingEmptyIds = [];
  const skippedOriginIds = [];
  const edits = [];

  for (const ent of parsed.entities) {
    const cls = getPair(ent, "classname").trim().toLowerCase();
    if (!BRUSH_ENTITY_CLASSES.has(cls)) continue;
    const solids = (ent.children ?? []).filter((c) => c.kind === "block" && c.name === "solid");
    if (solids.length > 0) continue;

    const entId = String(getPair(ent, "id"));
    const targetname = getPair(ent, "targetname").trim();
    const isReferenced = targetname ? referencedNames.has(targetname.toLowerCase()) : false;
    const hasConnections = (ent.children ?? []).some(
      (c) => c.kind === "block" && c.name === "connections" && (c.children?.length ?? 0) > 0
    );

    if (STRIPPABLE_ALWAYS_IF_EMPTY.has(cls)) {
      strippedIds.push(entId);
      if (!dryRun && ent.span) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
      }
      continue;
    }

    if (STRIPPABLE_UNNAMED_IF_EMPTY.has(cls) && !targetname && !hasConnections) {
      strippedIds.push(entId);
      if (!dryRun && ent.span) {
        edits.push({ start: ent.span[0], end: ent.span[1], replacement: "" });
      }
      continue;
    }

    if (REBUILDABLE_PHYSBOX_CLASSES.has(cls) && (targetname || isReferenced)) {
      const origin = parseOrigin(getPair(ent, "origin"));
      if (!origin || isZeroOrigin(origin)) {
        skippedOriginIds.push(entId);
        remainingEmptyIds.push(entId);
        continue;
      }
      if (!dryRun && ent.span) {
        const planes = chamferedSpherePlanesWorld(origin, defaultRadius);
        const built = buildSolidFromPlanes(planes, { material: safeMat });
        const solidBlockText = serializeBuiltSolid(built, idAlloc);
        const closeIdx = text.lastIndexOf("}", ent.span[1] - 1);
        if (closeIdx > ent.span[0]) {
          edits.push({ start: closeIdx, end: closeIdx, replacement: solidBlockText });
        }
      }
      rebuiltIds.push(entId);
      continue;
    }

    remainingEmptyIds.push(entId);
  }

  const outText = dryRun || edits.length === 0 ? text : applySpanEdits(text, edits);
  return {
    vmfText: outText,
    strippedIds,
    rebuiltIds,
    remainingEmptyIds,
    skippedOriginIds,
    dryRun,
  };
}
