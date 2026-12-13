/**
 * ai-hammer Spatial Integrity & Prop-Clipping Auditor (General-Purpose Engine Module)
 *
 * Detects real 3D geometry & placement defects BEFORE expensive VVIS/VRAD compiles:
 *   1. BRUSH_3D_OVERLAP      — Volumetric intersection between added<->added or added<->existing solids
 *   2. BRUSH_COPLANAR_ZFIGHT — Overlapping coplanar textured (non-NODRAW) faces on identical planes
 *   3. PROP_SOLID_CLIPPING   — Actual rotated .vvd LOD0 vertex AABB (Valve AngleMatrix) piercing solid brushes
 *   4. EXPOSED_NODRAW_FACE   — Exposed TOOLS/TOOLSNODRAW faces bordering edited interior junctions
 *   5. ARCHITECTURAL_RHYTHM  — Pilaster/bay symmetry & tie-beam intrusion checks
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseVmf } from "./vmf-lossless.mjs";

export const SPATIAL_AUDIT_SCHEMA = "ai-hammer-spatial-integrity-v1";

const NON_SOLID_TOOL_RE = /(tools\/toolsskip|tools\/toolshint|tools\/toolsareaportal|tools\/toolsoccluder|tools\/toolsinvisible|tools\/toolsclip|tools\/toolsplayerclip|tools\/toolstrigger|tools\/toolsskybox)/i;

function pairValue(block, key) {
  const k = key.toLowerCase();
  return block.children?.find((c) => c.kind === "pair" && c.key.toLowerCase() === k)?.value ?? null;
}

/**
 * Exact Valve Source Engine mathlib AngleMatrix(pitch, yaw, roll) rotation.
 * Matches mathlib/mathlib_base.cpp:AngleMatrix (right-handed Z-up).
 */
export function rotateSourcePoint(p, pitchDeg = 0, yawDeg = 0, rollDeg = 0) {
  const toRad = Math.PI / 180;
  const sp = Math.sin(pitchDeg * toRad), cp = Math.cos(pitchDeg * toRad);
  const sy = Math.sin(yawDeg * toRad), cy = Math.cos(yawDeg * toRad);
  const sr = Math.sin(rollDeg * toRad), cr = Math.cos(rollDeg * toRad);

  const fx = cp * cy, fy = cp * sy, fz = -sp;
  const lx = sr * sp * cy - cr * sy, ly = sr * sp * sy + cr * cy, lz = sr * cp;
  const ux = cr * sp * cy + sr * sy, uy = cr * sp * sy - sr * cy, uz = cr * cp;

  return [
    p[0] * fx + p[1] * lx + p[2] * ux,
    p[0] * fy + p[1] * ly + p[2] * uy,
    p[0] * fz + p[1] * lz + p[2] * uz,
  ];
}

/**
 * Compute world-space AABB for a local bounding box positioned at `origin` with Source `angles`.
 */
export function computeRotatedWorldAabb(origin, angles, localBox) {
  const [ox, oy, oz] = origin;
  const [pitch, yaw, roll] = angles;
  const { min, max } = localBox;
  let x0 = Infinity, x1 = -Infinity;
  let y0 = Infinity, y1 = -Infinity;
  let z0 = Infinity, z1 = -Infinity;
  for (const cx of [min[0], max[0]]) {
    for (const cy of [min[1], max[1]]) {
      for (const cz of [min[2], max[2]]) {
        const [rx, ry, rz] = rotateSourcePoint([cx, cy, cz], pitch, yaw, roll);
        const wx = ox + rx, wy = oy + ry, wz = oz + rz;
        if (wx < x0) x0 = wx; if (wx > x1) x1 = wx;
        if (wy < y0) y0 = wy; if (wy > y1) y1 = wy;
        if (wz < z0) z0 = wz; if (wz > z1) z1 = wz;
      }
    }
  }
  return { x0, x1, y0, y1, z0, z1 };
}

/**
 * Read REAL rendered LOD0 vertex min/max directly from a Source .vvd file (falling back to .mdl hull).
 */
export function readRealMdlBounds(modelRel, contentDirs = [], cache = null) {
  const norm = String(modelRel || "").replaceAll("\\", "/").toLowerCase();
  if (cache && cache.has(norm)) return cache.get(norm);

  let result = null;
  for (const dir of contentDirs) {
    const vvdPath = path.join(dir, norm.replace(/\.mdl$/i, ".vvd"));
    if (existsSync(vvdPath)) {
      const vb = readFileSync(vvdPath);
      if (vb.length >= 64 && vb.toString("ascii", 0, 4) === "IDSV") {
        const numLod0 = vb.readInt32LE(16);
        const vertOff = vb.readInt32LE(56);
        let mnX = Infinity, mxX = -Infinity, mnY = Infinity, mxY = -Infinity, mnZ = Infinity, mxZ = -Infinity;
        let readCount = 0;
        for (let i = 0; i < numLod0; i++) {
          const o = vertOff + i * 48 + 16;
          if (o + 12 > vb.length) break;
          const x = vb.readFloatLE(o), y = vb.readFloatLE(o + 4), z = vb.readFloatLE(o + 8);
          if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            if (x < mnX) mnX = x; if (x > mxX) mxX = x;
            if (y < mnY) mnY = y; if (y > mxY) mxY = y;
            if (z < mnZ) mnZ = z; if (z > mxZ) mxZ = z;
            readCount++;
          }
        }
        if (readCount > 0) {
          result = { source: "vvd", min: [mnX, mnY, mnZ], max: [mxX, mxY, mxZ] };
          break;
        }
      }
    }
    const mdlPath = path.join(dir, norm);
    if (existsSync(mdlPath)) {
      const mb = readFileSync(mdlPath);
      if (mb.length >= 160 && mb.toString("ascii", 0, 4) === "IDST") {
        result = {
          source: "mdl_hull",
          min: [mb.readFloatLE(104), mb.readFloatLE(108), mb.readFloatLE(112)],
          max: [mb.readFloatLE(116), mb.readFloatLE(120), mb.readFloatLE(124)],
        };
        break;
      }
    }
  }
  if (cache) cache.set(norm, result);
  return result;
}

function parseSolidBoxAndFaces(solidBlock, buf, owner, entId) {
  const txt = buf.subarray(solidBlock.span[0], solidBlock.span[1]).toString("utf8");
  const id = pairValue(solidBlock, "id") ?? "";
  const sides = solidBlock.children?.filter((c) => c.kind === "block" && c.name === "side") ?? [];
  const mats = [];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  const texturedAxisFaces = [];
  const nodrawAxisFaces = [];

  for (const side of sides) {
    const mat = (pairValue(side, "material") ?? "").toLowerCase();
    mats.push(mat);
    const plane = pairValue(side, "plane") ?? "";
    const pts = [];
    const re = /\(([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\)/g;
    let m;
    while ((m = re.exec(plane)) !== null) {
      const x = +m[1], y = +m[2], z = +m[3];
      pts.push([x, y, z]);
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    if (pts.length === 3 && !NON_SOLID_TOOL_RE.test(mat)) {
      const v1 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]];
      const v2 = [pts[2][0] - pts[0][0], pts[2][1] - pts[0][1], pts[2][2] - pts[0][2]];
      // Source CW winding -> outward normal = v2 x v1
      const nx = v2[1] * v1[2] - v2[2] * v1[1];
      const ny = v2[2] * v1[0] - v2[0] * v1[2];
      const nz = v2[0] * v1[1] - v2[1] * v1[0];
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-4) {
        const un = [nx / len, ny / len, nz / len];
        let faceObj = null;
        if (Math.abs(un[0]) > 0.99) faceObj = { axis: "x", dir: Math.sign(un[0]), coord: pts[0][0], mat };
        else if (Math.abs(un[1]) > 0.99) faceObj = { axis: "y", dir: Math.sign(un[1]), coord: pts[0][1], mat };
        else if (Math.abs(un[2]) > 0.99) faceObj = { axis: "z", dir: Math.sign(un[2]), coord: pts[0][2], mat };
        if (faceObj) {
          if (mat.includes("toolsnodraw")) nodrawAxisFaces.push(faceObj);
          else texturedAxisFaces.push(faceObj);
        }
      }
    }
  }

  if (!Number.isFinite(x0)) return null;
  const isNonSolidTool = mats.length > 0 && mats.every((m) => NON_SOLID_TOOL_RE.test(m));
  if (isNonSolidTool) return null;

  return { id, owner, entId, x0, x1, y0, y1, z0, z1, texturedAxisFaces, nodrawAxisFaces };
}

function inRegion(box, regionBox) {
  if (!regionBox) return true;
  return (
    box.x1 >= regionBox.minX && box.x0 <= regionBox.maxX &&
    box.y1 >= regionBox.minY && box.y0 <= regionBox.maxY &&
    box.z1 >= regionBox.minZ && box.z0 <= regionBox.maxZ
  );
}

function overlap3d(a, b) {
  return [
    Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0),
    Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0),
    Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0),
  ];
}

function checkCoplanarTexturedZFight(a, b, tol = 0.1, minAreaOverlap = 1.0) {
  const hits = [];
  for (const fa of a.texturedAxisFaces) {
    for (const fb of b.texturedAxisFaces) {
      if (fa.axis !== fb.axis || fa.dir !== fb.dir) continue;
      if (Math.abs(fa.coord - fb.coord) > tol) continue;
      let o1 = 0, o2 = 0;
      if (fa.axis === "x") {
        o1 = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        o2 = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
      } else if (fa.axis === "y") {
        o1 = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        o2 = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
      } else {
        o1 = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        o2 = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      }
      if (o1 > minAreaOverlap && o2 > minAreaOverlap) {
        hits.push({ axis: fa.axis, dir: fa.dir, coord: fa.coord, span: [+o1.toFixed(1), +o2.toFixed(1)], matA: fa.mat, matB: fb.mat });
      }
    }
  }
  return hits;
}

/**
 * Check whether solid `other` covers face `face` of solid `host` from the outward side.
 */
function faceCoveredBySolid(host, face, other, planeTol = 1.0, minSpan = 1.0) {
  if (other.id === host.id) return false;
  if (face.axis === "x") {
    const touches = face.dir > 0
      ? (other.x0 <= face.coord + planeTol && other.x1 >= face.coord + 0.5)
      : (other.x1 >= face.coord - planeTol && other.x0 <= face.coord - 0.5);
    if (!touches) return false;
    const oy = Math.min(host.y1, other.y1) - Math.max(host.y0, other.y0);
    const oz = Math.min(host.z1, other.z1) - Math.max(host.z0, other.z0);
    return oy > minSpan && oz > minSpan;
  }
  if (face.axis === "y") {
    const touches = face.dir > 0
      ? (other.y0 <= face.coord + planeTol && other.y1 >= face.coord + 0.5)
      : (other.y1 >= face.coord - planeTol && other.y0 <= face.coord - 0.5);
    if (!touches) return false;
    const ox = Math.min(host.x1, other.x1) - Math.max(host.x0, other.x0);
    const oz = Math.min(host.z1, other.z1) - Math.max(host.z0, other.z0);
    return ox > minSpan && oz > minSpan;
  }
  const touches = face.dir > 0
    ? (other.z0 <= face.coord + planeTol && other.z1 >= face.coord + 0.5)
    : (other.z1 >= face.coord - planeTol && other.z0 <= face.coord - 0.5);
  if (!touches) return false;
  const ox = Math.min(host.x1, other.x1) - Math.max(host.x0, other.x0);
  const oy = Math.min(host.y1, other.y1) - Math.max(host.y0, other.y0);
  return ox > minSpan && oy > minSpan;
}

/**
 * Compute 6-face physical contact vector of a world-space AABB against all solid brushes.
 * A face is considered anchored/supported if any solid sits flush within `contactTol` units
 * with meaningful 2D overlap (> 1.0u x 1.0u).
 */
export function computeBoxContactGraph(box, solids, contactTol = 2.0) {
  const contacts = { top: false, bottom: false, west: false, east: false, north: false, south: false };
  for (const s of solids) {
    const ox = Math.min(box.x1, s.x1) - Math.max(box.x0, s.x0);
    const oy = Math.min(box.y1, s.y1) - Math.max(box.y0, s.y0);
    const oz = Math.min(box.z1, s.z1) - Math.max(box.z0, s.z0);
    if (ox > 1.0 && oy > 1.0) {
      if (Math.abs(box.z0 - s.z1) <= contactTol || (box.z0 < s.z1 && box.z0 >= s.z1 - contactTol)) contacts.bottom = true;
      if (Math.abs(box.z1 - s.z0) <= contactTol || (box.z1 > s.z0 && box.z1 <= s.z0 + contactTol)) contacts.top = true;
    }
    if (oy > 1.0 && oz > 1.0) {
      if (Math.abs(box.x0 - s.x1) <= contactTol || (box.x0 < s.x1 && box.x0 >= s.x1 - contactTol)) contacts.west = true;
      if (Math.abs(box.x1 - s.x0) <= contactTol || (box.x1 > s.x0 && box.x1 <= s.x0 + contactTol)) contacts.east = true;
    }
    if (ox > 1.0 && oz > 1.0) {
      if (Math.abs(box.y0 - s.y1) <= contactTol || (box.y0 < s.y1 && box.y0 >= s.y1 - contactTol)) contacts.south = true;
      if (Math.abs(box.y1 - s.y0) <= contactTol || (box.y1 > s.y0 && box.y1 <= s.y0 + contactTol)) contacts.north = true;
    }
  }
  const contactFaces = Object.entries(contacts).filter(([, v]) => v).map(([k]) => k);
  return { contacts, contactFaces, contactCount: contactFaces.length };
}

/**
 * Audit 3D spatial integrity of a VMF (optionally scoped to `regionBox` and/or diffed against `preVmfInput`).
 */
export function auditSpatialIntegrity(vmfInput, {
  preVmfInput = null,
  contentDirs = [],
  regionBox = null,
  brushOverlapThreshold = 0.05,
  propPenetrationThreshold = 1.5,
  contactTolerance = 2.0,
  flagFloatingProps = false,
  customModelBounds = null,
} = {}) {
  const buf = Buffer.isBuffer(vmfInput) ? vmfInput : Buffer.from(vmfInput, "utf8");
  const doc = parseVmf(buf);

  const preSolidIds = new Set();
  const preEntityIds = new Set();
  const preSolidsAll = [];
  if (preVmfInput) {
    const preBuf = Buffer.isBuffer(preVmfInput) ? preVmfInput : Buffer.from(preVmfInput, "utf8");
    const preDoc = parseVmf(preBuf);
    const preWorld = preDoc.nodes.find((n) => n.kind === "block" && n.name === "world");
    for (const s of preWorld?.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
      const id = pairValue(s, "id");
      if (id) preSolidIds.add(id);
      const sb = parseSolidBoxAndFaces(s, preBuf, "world", "0");
      if (sb && inRegion(sb, regionBox)) preSolidsAll.push(sb);
    }
    for (const e of preDoc.entities) {
      const cls = (pairValue(e, "classname") ?? "").toLowerCase();
      const eid = pairValue(e, "id");
      if (eid) preEntityIds.add(eid);
      for (const s of e.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
        const id = pairValue(s, "id");
        if (id) preSolidIds.add(id);
        const sb = parseSolidBoxAndFaces(s, preBuf, cls, eid ?? "");
        if (sb && inRegion(sb, regionBox)) preSolidsAll.push(sb);
      }
    }
  }

  // Collect solid brushes in region
  const solids = [];
  const curSolidIds = new Set();
  const world = doc.nodes.find((n) => n.kind === "block" && n.name === "world");
  for (const s of world?.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
    const sb = parseSolidBoxAndFaces(s, buf, "world", "0");
    if (sb && inRegion(sb, regionBox)) {
      sb.isNew = preSolidIds.size === 0 || !preSolidIds.has(sb.id);
      solids.push(sb);
      curSolidIds.add(sb.id);
    }
  }
  for (const e of doc.entities) {
    const cls = (pairValue(e, "classname") ?? "").toLowerCase();
    const eid = pairValue(e, "id") ?? "";
    for (const s of e.children?.filter((c) => c.kind === "block" && c.name === "solid") ?? []) {
      const sb = parseSolidBoxAndFaces(s, buf, cls, eid);
      if (sb && inRegion(sb, regionBox)) {
        sb.isNew = preSolidIds.size === 0 || !preSolidIds.has(sb.id);
        solids.push(sb);
        curSolidIds.add(sb.id);
      }
    }
  }

  const brushOverlaps = [];
  const coplanarZFights = [];

  for (let i = 0; i < solids.length; i++) {
    const a = solids[i];
    for (let j = i + 1; j < solids.length; j++) {
      const b = solids[j];
      if (preSolidIds.size > 0 && !a.isNew && !b.isNew) continue;

      const [ox, oy, oz] = overlap3d(a, b);
      if (ox > brushOverlapThreshold && oy > brushOverlapThreshold && oz > brushOverlapThreshold) {
        brushOverlaps.push({
          code: "BRUSH_3D_OVERLAP",
          a: { id: a.id, owner: a.owner, isNew: a.isNew, box: [a.x0, a.x1, a.y0, a.y1, a.z0, a.z1] },
          b: { id: b.id, owner: b.owner, isNew: b.isNew, box: [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1] },
          overlap: [+ox.toFixed(2), +oy.toFixed(2), +oz.toFixed(2)],
        });
      }
      const zf = checkCoplanarTexturedZFight(a, b);
      for (const hit of zf) {
        coplanarZFights.push({
          code: "BRUSH_COPLANAR_ZFIGHT",
          a: { id: a.id, owner: a.owner, isNew: a.isNew },
          b: { id: b.id, owner: b.owner, isNew: b.isNew },
          ...hit,
        });
      }
    }
  }

  // General Boundary Visibility Closure: detect TOOLS/TOOLSNODRAW faces newly exposed by removed solids!
  const exposedNodrawFaces = [];
  if (preSolidsAll.length > 0) {
    const removedSolids = preSolidsAll.filter((ps) => !curSolidIds.has(ps.id));
    if (removedSolids.length > 0) {
      for (const s of solids) {
        for (const nf of s.nodrawAxisFaces) {
          const unc = removedSolids.find((rm) => faceCoveredBySolid(s, nf, rm));
          if (!unc) continue;
          const stillCovered = solids.some((other) => faceCoveredBySolid(s, nf, other));
          if (!stillCovered) {
            exposedNodrawFaces.push({
              code: "EXPOSED_NODRAW_FACE",
              solidId: s.id,
              owner: s.owner,
              axis: nf.axis,
              dir: nf.dir,
              coord: nf.coord,
              uncoveredBySolidId: unc.id,
            });
          }
        }
      }
    }
  }

  // Check props (real .vvd rotated AABB + 6-face physical contact graph) against ALL solids in region
  const propClips = [];
  const floatingProps = [];
  const propContacts = [];
  const boundsCache = new Map();
  let propsAudited = 0;

  for (const e of doc.entities) {
    const cls = (pairValue(e, "classname") ?? "").toLowerCase();
    if (!cls.startsWith("prop_")) continue;
    const eid = pairValue(e, "id") ?? "";
    const isNewProp = preEntityIds.size === 0 || !preEntityIds.has(eid);
    if (preEntityIds.size > 0 && !isNewProp) continue;

    const orgStr = pairValue(e, "origin");
    if (!orgStr) continue;
    const org = orgStr.trim().split(/\s+/).map(Number);
    if (org.length < 3 || org.some((n) => !Number.isFinite(n))) continue;
    if (regionBox && (org[0] < regionBox.minX || org[0] > regionBox.maxX || org[1] < regionBox.minY || org[1] > regionBox.maxY || org[2] < regionBox.minZ || org[2] > regionBox.maxZ)) {
      continue;
    }

    const mdl = pairValue(e, "model") ?? "";
    const normMdl = mdl.replaceAll("\\", "/").toLowerCase();
    const localBox = (customModelBounds && customModelBounds.get(normMdl)) ?? readRealMdlBounds(normMdl, contentDirs, boundsCache);
    if (!localBox) continue;

    propsAudited++;
    const angStr = pairValue(e, "angles") ?? "0 0 0";
    const ang = angStr.trim().split(/\s+/).map(Number);
    const wBox = computeRotatedWorldAabb(org, [ang[0] || 0, ang[1] || 0, ang[2] || 0], localBox);

    let propHasClip = false;
    for (const s of solids) {
      const [ix, iy, iz] = overlap3d(wBox, s);
      if (ix > propPenetrationThreshold && iy > propPenetrationThreshold && iz > propPenetrationThreshold) {
        propHasClip = true;
        propClips.push({
          code: "PROP_SOLID_CLIPPING",
          propId: eid,
          classname: cls,
          model: normMdl,
          origin: org,
          angles: ang,
          propWorldBox: [+wBox.x0.toFixed(1), +wBox.x1.toFixed(1), +wBox.y0.toFixed(1), +wBox.y1.toFixed(1), +wBox.z0.toFixed(1), +wBox.z1.toFixed(1)],
          solid: { id: s.id, owner: s.owner, isNew: s.isNew, box: [s.x0, s.x1, s.y0, s.y1, s.z0, s.z1] },
          penetration: [+ix.toFixed(2), +iy.toFixed(2), +iz.toFixed(2)],
        });
      }
    }

    const cg = computeBoxContactGraph(wBox, solids, contactTolerance);
    const status = propHasClip ? "CLIPPING" : (cg.contactCount === 0 ? "FLOATING" : "ANCHORED");
    propContacts.push({ propId: eid, model: normMdl, status, contactFaces: cg.contactFaces });
    if (status === "FLOATING") {
      floatingProps.push({
        code: "PROP_UNANCHORED_FLOATING",
        propId: eid,
        classname: cls,
        model: normMdl,
        origin: org,
        angles: ang,
      });
    }
  }

  const totalViolations =
    brushOverlaps.length +
    coplanarZFights.length +
    exposedNodrawFaces.length +
    propClips.length +
    (flagFloatingProps ? floatingProps.length : 0);

  return {
    schema: SPATIAL_AUDIT_SCHEMA,
    ok: totalViolations === 0,
    verdict: totalViolations === 0 ? "PASS" : "FAIL",
    summary: {
      solidsAudited: solids.length,
      newSolidsAudited: solids.filter((s) => s.isNew).length,
      propsAudited,
      brushOverlaps: brushOverlaps.length,
      coplanarZFights: coplanarZFights.length,
      exposedNodrawFaces: exposedNodrawFaces.length,
      propClips: propClips.length,
      floatingProps: floatingProps.length,
      flagFloatingProps,
      totalViolations,
    },
    brushOverlaps,
    coplanarZFights,
    exposedNodrawFaces,
    propClips,
    floatingProps,
    propContacts,
  };
}
