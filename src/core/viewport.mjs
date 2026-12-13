/**
 * AI-Hammer universal viewport kernel (Phase 3, HB-047A, `src/core/viewport.mjs`).
 *
 * Hammer gives a human four 2D orthographic panes and one 3D camera. An AI has
 * neither eyes nor a mouse, so this module gives it the equivalent: an
 * orthographic PNG it can look at while it builds, and a 3D review set it can
 * hand to a multimodal critic. Nothing here knows about a particular map: every
 * number is derived from the `.vmf`/`.bsp` it is given.
 *
 * Two renderers, deliberately different in kind:
 *
 *  - `renderOrtho2D` is **pure Node**. It parses the VMF, projects real brush
 *    convex hulls onto the chosen plane, and writes a genuine PNG through
 *    `node:zlib`. No browser, no GPU, no subprocess: it runs in milliseconds so
 *    an AI can call it after every single edit. This is the "eyes while
 *    modelling" path — dimension checks, door alignment, furniture placement and
 *    the leak line all land on one image.
 *
 *  - `renderView3D` wraps the already-verified 3D kernel
 *    (`src/villa-multiview-render.mjs`: real MDL+VVD+DX90.VTX meshes, metered
 *    lighting, VMT-driven glass, 3000 K lamp emission, `$alphatest` guards) but
 *    drops every villa-specific assumption. Any VMF/BSP, any view list, or an
 *    auto-generated one. `dryRun` writes the scene/page/manifest without ever
 *    starting Chrome, which is what makes it testable inside a sandbox.
 *
 * Why orthographic 2D matters more than it sounds: an orthographic view is
 * *measurable*. A 512-unit room is exactly 512 units wide on the image at a
 * known scale, so "is this door 64 units from the corner" is a question about
 * pixels, not about perception. The returned packet reports that scale, so the
 * caller can convert any pixel back to world units.
 *
 * Honesty boundaries:
 *  - Brushes are drawn as their true convex silhouette (or cross-section when a
 *    slice is requested), not as bounding boxes; a rotated brush therefore reads
 *    as rotated.
 *  - Nothing is hidden: overlapping brushes paint in document order, exactly
 *    like a wireframe-free top view, so a buried brush is still visible. There is
 *    no depth test, because in a plan view "on top" is ambiguous by nature.
 *  - The 3D path inherits the kernel's own boundaries verbatim (see its manifest):
 *    fixed sky gradient, no envmap, no displacement tessellation, no runtime
 *    shadows.
 */
import {existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync} from "node:fs";
import {dirname, isAbsolute, join, relative, resolve} from "node:path";
import {VmfError, decodeVmf} from "../vmf-lossless.mjs";
import {MapDocument} from "./document.mjs";
import {parsePlaneText, solidVertices} from "./geometry.mjs";
import {CANONICAL_MODEL_ORIENTATIONS, DEFAULT_GAME_SOURCES, encodeRgbaPng} from "./assets.mjs";
import {
  VILLA_DEFAULT_HEIGHT, VILLA_DEFAULT_WIDTH, VILLA_MODES, loadVillaModelMesh,
  renderVillaViews
} from "../villa-multiview-render.mjs";
import {readRealMdlBounds, rotateSourcePoint} from "../spatial-integrity-audit.mjs";

export const VIEWPORT_SCHEMA = "ai-hammer-viewport-hb047a-v1";
export const ORTHO_SCHEMA = "ai-hammer-viewport-ortho-hb047a-v1";
export const VIEW3D_SCHEMA = "ai-hammer-viewport-3d-hb047a-v1";
export const TURNTABLE_SCHEMA = "ai-hammer-viewport-turntable-hb047a-v1";

const fail = (code, detail) => {
  throw new VmfError(code, detail);
};

/* ------------------------------------------------------------------ planes */

/**
 * Screen mapping per orthographic plane. `u` runs right, `v` runs up, `depth` is
 * the axis pointing at the viewer (and therefore the axis a slice constrains).
 * Source 1: +X east, +Y north, +Z up.
 */
const PLANES = Object.freeze({
  xy: Object.freeze({u: 0, v: 1, depth: 2, label: "top (X right, Y up)"}),
  xz: Object.freeze({u: 0, v: 2, depth: 1, label: "front (X right, Z up)"}),
  yz: Object.freeze({u: 1, v: 2, depth: 0, label: "side (Y right, Z up)"})
});

const AXIS_NAME = Object.freeze(["X", "Y", "Z"]);

const round2 = (value) => {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
};

/* ------------------------------------------------------------------- canvas */

const COLORS = Object.freeze({
  background: [16, 20, 26, 255],
  gridMinor: [30, 37, 48, 255],
  gridMajor: [48, 58, 72, 255],
  axis: [74, 90, 110, 255],
  worldFill: [58, 71, 87, 255],
  worldEdge: [128, 148, 172, 255],
  detailFill: [74, 63, 94, 255],
  detailEdge: [158, 138, 200, 255],
  brushFill: [47, 74, 66, 255],
  brushEdge: [99, 168, 142, 255],
  entity: [224, 168, 60, 255],
  entityEdge: [246, 198, 90, 255],
  entityArrow: [245, 196, 81, 255],
  propFill: [34, 152, 168, 128],
  propEdge: [76, 224, 240, 255],
  player: [96, 210, 255, 255],
  leak: [255, 59, 48, 255],
  portal: [38, 198, 218, 255],
  text: [226, 233, 242, 255],
  textDim: [140, 154, 170, 255]
});

class Canvas {
  constructor(width, height, fill = COLORS.background) {
    this.width = width;
    this.height = height;
    this.pixels = Buffer.alloc(width * height * 4);
    for (let index = 0; index < width * height; index++) {
      this.pixels[index * 4] = fill[0];
      this.pixels[index * 4 + 1] = fill[1];
      this.pixels[index * 4 + 2] = fill[2];
      this.pixels[index * 4 + 3] = fill[3];
    }
  }

  blend(x, y, color) {
    const ix = Math.round(x), iy = Math.round(y);
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height) return;
    const at = (iy * this.width + ix) * 4;
    const alpha = color[3] / 255;
    if (alpha >= 1) {
      this.pixels[at] = color[0];
      this.pixels[at + 1] = color[1];
      this.pixels[at + 2] = color[2];
      this.pixels[at + 3] = 255;
      return;
    }
    this.pixels[at] = Math.round(this.pixels[at] * (1 - alpha) + color[0] * alpha);
    this.pixels[at + 1] = Math.round(this.pixels[at + 1] * (1 - alpha) + color[1] * alpha);
    this.pixels[at + 2] = Math.round(this.pixels[at + 2] * (1 - alpha) + color[2] * alpha);
    this.pixels[at + 3] = 255;
  }

  fillRect(x, y, w, h, color) {
    const x0 = Math.max(0, Math.round(x)), y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.width, Math.round(x + w)), y1 = Math.min(this.height, Math.round(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) this.blend(px, py, color);
    }
  }

  line(x0, y0, x1, y1, color, thickness = 1) {
    const dx = x1 - x0, dy = y1 - y0;
    const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy))));
    const half = (thickness - 1) / 2;
    for (let step = 0; step <= steps; step++) {
      const t = step / steps;
      const x = x0 + dx * t, y = y0 + dy * t;
      if (thickness <= 1) {
        this.blend(x, y, color);
        continue;
      }
      for (let oy = -half; oy <= half; oy++) {
        for (let ox = -half; ox <= half; ox++) this.blend(x + ox, y + oy, color);
      }
    }
  }

  /** Fill a convex polygon given in screen space, by scanline. */
  fillPolygon(points, color) {
    if (points.length < 3) return;
    let minY = Infinity, maxY = -Infinity;
    for (const [, y] of points) {
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(this.height - 1, Math.ceil(maxY));
    for (let y = y0; y <= y1; y++) {
      const crossings = [];
      for (let index = 0; index < points.length; index++) {
        const [ax, ay] = points[index];
        const [bx, by] = points[(index + 1) % points.length];
        if ((ay <= y && by > y) || (by <= y && ay > y)) {
          crossings.push(ax + (y - ay) / (by - ay) * (bx - ax));
        }
      }
      if (crossings.length < 2) continue;
      crossings.sort((left, right) => left - right);
      for (let index = 0; index + 1 < crossings.length; index += 2) {
        const xStart = Math.max(0, Math.round(crossings[index]));
        const xEnd = Math.min(this.width - 1, Math.round(crossings[index + 1]));
        for (let x = xStart; x <= xEnd; x++) this.blend(x, y, color);
      }
    }
  }

  strokePolygon(points, color) {
    for (let index = 0; index < points.length; index++) {
      const [ax, ay] = points[index];
      const [bx, by] = points[(index + 1) % points.length];
      this.line(ax, ay, bx, by, color);
    }
  }

  /** Pixels that differ from `reference`: a measured "something was drawn" count. */
  countDiffering(reference) {
    let count = 0;
    for (let index = 0; index < this.width * this.height; index++) {
      const at = index * 4;
      if (this.pixels[at] !== reference[0] || this.pixels[at + 1] !== reference[1] ||
          this.pixels[at + 2] !== reference[2]) count++;
    }
    return count;
  }
}

/* --------------------------------------------------------------------- font */

/** Compact 5x7 bitmap font: digits, sign, and the capitals used by labels. */
const FONT_5X7 = Object.freeze({
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11111", "00010", "00100", "00010", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"]
});

const TEXT_SCALE = 2;
const CHAR_WIDTH = 5 * TEXT_SCALE + TEXT_SCALE;
const CHAR_HEIGHT = 7 * TEXT_SCALE;

function drawText(canvas, text, x, y, color, scale = TEXT_SCALE) {
  let cursor = x;
  for (const character of String(text).toUpperCase()) {
    const glyph = FONT_5X7[character];
    if (!glyph) {
      cursor += 5 * scale + scale;
      continue;
    }
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 5; column++) {
        if (glyph[row][column] !== "1") continue;
        canvas.fillRect(cursor + column * scale, y + row * scale, scale, scale, color);
      }
    }
    cursor += 5 * scale + scale;
  }
}

/* ------------------------------------------------------------ file helpers */

function readBoundedText(source, {label = "VMF", maxBytes = 128 * 1024 * 1024} = {}) {
  if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
    if (source.length > maxBytes) fail("VIEWPORT_INPUT_BUDGET", label + " exceeds the byte budget");
    return decodeVmf(Buffer.from(source));
  }
  if (typeof source === "string") {
    if (Buffer.byteLength(source, "utf8") > maxBytes) {
      fail("VIEWPORT_INPUT_BUDGET", label + " exceeds the byte budget");
    }
    return source;
  }
  fail("VIEWPORT_INPUT", label + " must be a Buffer or a string");
}

function readOptionalPointFile(path, {label, maxBytes = 128 * 1024 * 1024} = {}) {
  if (path === null || path === undefined) return null;
  if (typeof path !== "string" || path.length < 3 || path.length > 512) {
    fail("VIEWPORT_POINTFILE_PATH", label + " must be a file path");
  }
  const absolute = resolve(path);
  if (!existsSync(absolute)) fail("VIEWPORT_POINTFILE_MISSING", label + " does not exist: " + absolute);
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("VIEWPORT_POINTFILE_PATH", label + " must be a regular file");
  }
  if (stat.size < 1 || stat.size > maxBytes) {
    fail("VIEWPORT_POINTFILE_BUDGET", label + " size is implausible");
  }
  return {path: absolute, text: readFileSync(absolute, "utf8")};
}

/* ------------------------------------------------------- point/portal files */

const numberTriples = (text) => {
  const numbers = [];
  const matches = text.match(/-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g);
  if (!matches) return [];
  for (const raw of matches) {
    const value = Number(raw);
    if (!Number.isFinite(value)) return [];
    numbers.push(value);
  }
  const points = [];
  for (let index = 0; index + 2 < numbers.length; index += 3) {
    points.push([numbers[index], numbers[index + 1], numbers[index + 2]]);
  }
  return points;
};

/**
 * Parse a VBSP `.lin` leak trace. The file is a chain of world points; some
 * builds prefix the first point with `L`. Either way the polyline is the leak
 * path, so it is read as "all points in order", not by any header count.
 */
export function parseLeakLine(text) {
  if (typeof text !== "string") fail("VIEWPORT_POINTFILE_FORMAT", "leak file must be text");
  if (text.length > 4 * 1024 * 1024) fail("VIEWPORT_POINTFILE_BUDGET", "leak file is too large");
  const points = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^L\b/i.test(line)) {
      const after = numberTriples(line.replace(/^L\b/i, ""));
      if (after.length === 1) points.push(after[0]);
      continue;
    }
    const triples = numberTriples(line);
    if (triples.length === 1) {
      points.push(triples[0]);
    } else if (triples.length > 1) {
      // A bare count followed by coordinates is common; keep only real points and
      // let the caller's `leakPointCount` sanity check catch a non-file.
      for (const point of triples) points.push(point);
    }
  }
  if (points.length > 100000) fail("VIEWPORT_POINTFILE_BUDGET", "leak trace has too many points");
  const segments = [];
  for (let index = 0; index + 1 < points.length; index++) {
    segments.push([points[index], points[index + 1]]);
  }
  return {points, segments};
}

/**
 * Parse a VRAD/VVIS `.prt` portal list. The format is `PRT[1]`, a leaf count, a
 * portal count, then one line per portal: `n leafA leafB (x y z ) ...`. Portals
 * are drawn as the polygon a leaf-to-leaf opening occupies, which is exactly
 * what tells an AI whether a room is being sealed by a stray brush.
 */
export function parsePortalFile(text) {
  if (typeof text !== "string") fail("VIEWPORT_PORTALFILE_FORMAT", "portal file must be text");
  if (text.length > 64 * 1024 * 1024) fail("VIEWPORT_PORTALFILE_BUDGET", "portal file is too large");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length < 3 || !/^PRT/i.test(lines[0])) {
    fail("VIEWPORT_PORTALFILE_FORMAT", "not a Source portal file (expected a PRT header)");
  }
  const leafCount = Number(lines[1]);
  const portalCount = Number(lines[2]);
  if (!Number.isInteger(leafCount) || leafCount < 0 || leafCount > 1 << 20) {
    fail("VIEWPORT_PORTALFILE_FORMAT", "portal file leaf count is not a sane integer");
  }
  if (!Number.isInteger(portalCount) || portalCount < 0 || portalCount > 1 << 20) {
    fail("VIEWPORT_PORTALFILE_FORMAT", "portal file portal count is not a sane integer");
  }
  const portals = [];
  for (let index = 3; index < lines.length && portals.length < portalCount; index++) {
    const tokens = lines[index].split(/\s+/);
    const pointCount = Number(tokens[0]);
    if (!Number.isInteger(pointCount) || pointCount < 3) {
      fail("VIEWPORT_PORTALFILE_FORMAT", "portal " + portals.length + " has an invalid point count");
    }
    const leafA = Number(tokens[1]), leafB = Number(tokens[2]);
    const rest = tokens.slice(3).join(" ");
    const points = (() => {
      const found = [];
      const re = /\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)/g;
      let match;
      while ((match = re.exec(rest))) {
        found.push([Number(match[1]), Number(match[2]), Number(match[3])]);
      }
      return found;
    })();
    if (points.length < 3) {
      fail("VIEWPORT_PORTALFILE_FORMAT", "portal " + portals.length + " carries fewer than 3 vertices");
    }
    portals.push({index: portals.length, leafA, leafB, points});
  }
  return {leafCount, portalCount: portals.length, portals};
}

/* ---------------------------------------------------------------- angles */

/**
 * Source entity forward vector from `angles` (pitch yaw roll in degrees).
 * Yaw 0 looks along +X and grows counter-clockwise seen from above, matching
 * `assets.mjs#computeSemanticYaw`; pitch is positive downward.
 */
export function entityForward(angles, {roll = 0} = {}) {
  const [pitch = 0, yaw = 0] = Array.isArray(angles) ? angles : [];
  const rad = (value) => (Number.isFinite(value) ? value : 0) * Math.PI / 180;
  const p = rad(pitch), y = rad(yaw), r = rad(Array.isArray(angles) ? (angles[2] ?? roll) : 0);
  const cp = Math.cos(p), sp = Math.sin(p), cy = Math.cos(y), sy = Math.sin(y);
  const cr = Math.cos(r), sr = Math.sin(r);
  // Source: forward = (cp*cy, cp*sy, -sp), right = (-sr*sp*cy + cr*sy, -sr*sp*sy - cr*cy, -sr*cp).
  return [
    cp * cy,
    cp * sy,
    -sp
  ].map((value) => (Number.isFinite(value) ? value : 0));
}

const parseAngleTriple = (raw) => {
  if (raw === null || raw === undefined) return null;
  const parts = String(raw).trim().split(/\s+/).map(Number);
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return null;
  return parts;
};

const parseOriginTriple = (raw) => {
  if (raw === null || raw === undefined) return null;
  const parts = String(raw).trim().split(/\s+/).map(Number);
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return null;
  return parts;
};

/* ------------------------------------------------------------- geometry read */

/**
 * Read one VMF into the flat inventory the 2D renderer needs: every brush with
 * its exact convex vertices, its ownership class, and every point entity.
 * Analysis only — the document is never modified.
 */
export function readMapInventory(vmfSource) {
  const text = readBoundedText(vmfSource, {label: "VMF"});
  const document = MapDocument.fromVmfText(text);
  const info = document.info();
  const brushes = [];
  for (const summary of document.listSolids()) {
    const solid = document.getSolid(summary.solidId);
    const planes = [];
    for (const side of solid.sides) {
      try {
        planes.push(parsePlaneText(side.plane));
      } catch {
        planes.push(null);
      }
    }
    const valid = planes.filter(Boolean);
    const vertices = valid.length >= 4 ? solidVertices(valid) : [];
    const owner = summary.parent === "world"
      ? "world"
      : solid.classname === "func_detail" ? "func_detail" : "entity_brush";
    brushes.push({
      solidId: summary.solidId,
      owner,
      classname: solid.classname ?? null,
      materials: solid.materials,
      bounds: solid.bounds,
      vertices,
      planes: valid,
      displaced: Boolean(solid.displaced)
    });
  }
  const entities = [];
  for (const summary of document.listEntities()) {
    const entity = document.getEntity(summary.entityId);
    entities.push({
      entityId: summary.entityId,
      classname: summary.classname ?? null,
      targetname: summary.targetname ?? null,
      origin: parseOriginTriple(entity.origin),
      angles: parseAngleTriple(entity.angles),
      model: entity.model,
      solidCount: summary.solidCount
    });
  }
  const bounds = info.bounds
    ? {min: [...info.bounds.min], max: [...info.bounds.max]}
    : null;
  return {
    schema: VIEWPORT_SCHEMA,
    docId: info.docId,
    skyname: info.skyname ?? null,
    gridSize: info.gridSize ?? 16,
    bounds,
    brushes,
    entities,
    counts: {
      brushes: brushes.length,
      worldBrushes: brushes.filter((brush) => brush.owner === "world").length,
      detailBrushes: brushes.filter((brush) => brush.owner === "func_detail").length,
      entityBrushes: brushes.filter((brush) => brush.owner === "entity_brush").length,
      entities: entities.length
    }
  };
}

/* ---------------------------------------------------------------- convex hull */

/** Andrew monotone chain over screen-space points. */
function convexHull(points) {
  if (points.length < 3) return points.slice();
  const sorted = [...points].sort((left, right) => (left[0] - right[0]) || (left[1] - right[1]));
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) {
      lower.pop();
    }
    lower.push(point);
  }
  const upper = [];
  for (let index = sorted.length - 1; index >= 0; index--) {
    const point = sorted[index];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) {
      upper.pop();
    }
    upper.push(point);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

/**
 * Keep the part of a convex brush inside a thin slab on the depth axis.
 * Source's interior convention is `dot(n, p) >= d`, so the low face needs
 * `+axis, d = at - half` (keep p >= at-half) and the high face needs
 * `-axis, d = -(at + half)` (keep p <= at+half).
 */
function sliceVertices(brush, depthAxis, sliceAt, {thickness = 1} = {}) {
  const half = thickness / 2;
  const normalLow = [0, 0, 0], normalHigh = [0, 0, 0];
  normalLow[depthAxis] = 1;
  normalHigh[depthAxis] = -1;
  const planes = [
    ...brush.planes,
    {normal: normalLow, d: sliceAt - half},
    {normal: normalHigh, d: -(sliceAt + half)}
  ];
  return solidVertices(planes);
}

/* --------------------------------------------------------------- ortho 2D */

const DEFAULT_ORTHO_SIZE = 1024;

/**
 * Render one orthographic pane of a VMF as a real PNG, entirely in Node.
 *
 * `sliceZ` is the coordinate on the plane's *depth* axis (Z for `xy`, Y for
 * `xz`, X for `yz`); pass `null` to draw every brush's full silhouette.
 */
export function renderOrtho2D({
  vmfBytesOrText, plane = "xy", sliceZ = null, width = DEFAULT_ORTHO_SIZE,
  height = DEFAULT_ORTHO_SIZE, showGrid = true, showEntities = true,
  showPropBounds = true, contentDirs = [], customModelBounds = null,
  pointfile = null, portalfile = null, outPath = null, margin = 56,
  label = null
} = {}) {
  if (!Object.hasOwn(PLANES, plane)) {
    fail("VIEWPORT_PLANE", 'plane must be one of "xy", "xz", "yz"');
  }
  if (!Number.isInteger(width) || width < 128 || width > 4096 ||
      !Number.isInteger(height) || height < 128 || height > 4096) {
    fail("VIEWPORT_RESOLUTION", "width and height must be integers within 128..4096");
  }
  if (!Number.isInteger(margin) || margin < 8 || margin > 256) {
    fail("VIEWPORT_MARGIN", "margin must be an integer within 8..256");
  }
  if (sliceZ !== null && (!Number.isFinite(sliceZ) || Math.abs(sliceZ) > 65536)) {
    fail("VIEWPORT_SLICE", "sliceZ must be a finite world coordinate");
  }
  if (typeof outPath !== "string" || outPath.length < 5 || outPath.length > 512) {
    fail("VIEWPORT_OUTPUT_PATH", "outPath is required for renderOrtho2D");
  }
  const mapping = PLANES[plane];
  const inventory = readMapInventory(vmfBytesOrText);
  const leak = pointfile === null ? null : parseLeakLine(
    readOptionalPointFile(pointfile, {label: "leak pointfile"}).text);
  const portals = portalfile === null ? null : parsePortalFile(
    readOptionalPointFile(portalfile, {label: "portal file"}).text);

  /* Working geometry: each brush reduced to the vertices actually drawn. */
  const drawn = [];
  for (const brush of inventory.brushes) {
    const source = sliceZ === null
      ? brush.vertices
      : sliceVertices(brush, mapping.depth, sliceZ);
    if (source.length < 3) continue;
    drawn.push({brush, vertices: source});
  }
  if (drawn.length === 0) {
    fail("VIEWPORT_EMPTY",
      sliceZ === null ? "the VMF carries no drawable brush" :
        "no brush intersects the requested slice");
  }

  /* World extent, from the geometry actually drawn plus point entities. */
  let minU = Infinity, minV = Infinity, maxU = -Infinity, maxV = -Infinity;
  const stretch = (point) => {
    minU = Math.min(minU, point[mapping.u]); maxU = Math.max(maxU, point[mapping.u]);
    minV = Math.min(minV, point[mapping.v]); maxV = Math.max(maxV, point[mapping.v]);
  };
  for (const entry of drawn) for (const vertex of entry.vertices) stretch(vertex);
  if (showEntities) {
    for (const entity of inventory.entities) if (entity.origin) stretch(entity.origin);
  }
  if (!Number.isFinite(minU) || !Number.isFinite(minV)) {
    fail("VIEWPORT_EXTENT", "no finite world extent could be measured");
  }
  if (maxU - minU < 1) { minU -= 0.5; maxU += 0.5; }
  if (maxV - minV < 1) { minV -= 0.5; maxV += 0.5; }

  const usableWidth = width - 2 * margin;
  const usableHeight = height - 2 * margin;
  const scale = Math.min(usableWidth / (maxU - minU), usableHeight / (maxV - minV));
  const offsetU = margin + (usableWidth - (maxU - minU) * scale) / 2;
  const offsetV = margin + (usableHeight - (maxV - minV) * scale) / 2;

  /* World -> screen. Screen y grows downward, so v is mirrored. */
  const toScreen = (point) => [
    offsetU + (point[mapping.u] - minU) * scale,
    height - (offsetV + (point[mapping.v] - minV) * scale)
  ];

  const canvas = new Canvas(width, height);

  /* Grid: a world-aligned power-of-two step chosen from the visible extent. */
  const grid = buildGridStep(maxU - minU, maxV - minV);
  const stats = {
    worldBrushes: 0, detailBrushes: 0, entityBrushes: 0, entities: 0,
    entityArrows: 0, leakSegments: 0, portals: 0, gridStep: grid.step,
    gridLines: 0, drawnPixels: 0, labelsDrawn: 0
  };

  if (showGrid) stats.gridLines = drawGrid(canvas, {
    mapping, minU, minV, maxU, maxV, scale, offsetU, offsetV, width, height, grid
  });

  /* Brushes, world first then details then entity-owned, so detail stays legible.
   * Two passes: every fill, then every outline. Drawing fill+stroke per brush
   * would let a later brush's fill bury an earlier brush's edge — on a real map a
   * floor slab then hides every wall standing on it. Outlines last keeps every
   * brush boundary visible even where silhouettes overlap. */
  const order = {world: 0, func_detail: 1, entity_brush: 2};
  drawn.sort((left, right) => (order[left.brush.owner] - order[right.brush.owner]));
  const shapes = drawn.map((entry) => {
    const owner = entry.brush.owner;
    return {
      owner,
      ring: convexHull(entry.vertices.map(toScreen)),
      fill: owner === "world" ? COLORS.worldFill
        : owner === "func_detail" ? COLORS.detailFill : COLORS.brushFill,
      edge: owner === "world" ? COLORS.worldEdge
        : owner === "func_detail" ? COLORS.detailEdge : COLORS.brushEdge
    };
  });
  for (const shape of shapes) canvas.fillPolygon(shape.ring, shape.fill);
  for (const shape of shapes) {
    canvas.strokePolygon(shape.ring, shape.edge);
    if (shape.owner === "world") stats.worldBrushes++;
    else if (shape.owner === "func_detail") stats.detailBrushes++;
    else stats.entityBrushes++;
  }

  /* Entities: a marker plus a projected facing arrow, so a flipped prop is visible. */
  if (showEntities) {
    const propBoundsCache = new Map();
    const hasPropSources = showPropBounds && ((Array.isArray(contentDirs) && contentDirs.length > 0) || (customModelBounds instanceof Map && customModelBounds.size > 0));
    stats.propBoundsDrawn = 0;

    for (const entity of inventory.entities) {
      if (!entity.origin) continue;
      stats.entities++;

      // Single-Source-of-Truth Prop Projection: draw real rotated .vvd 8-corner silhouette
      // alongside brushes whenever asset directories or explicit model bounds are supplied!
      let drewPropHull = false;
      if (hasPropSources && entity.model && /^prop_/i.test(entity.classname ?? "")) {
        const normMdl = String(entity.model).replaceAll("\\", "/").toLowerCase();
        const localBox = (customModelBounds instanceof Map ? customModelBounds.get(normMdl) : null)
          ?? readRealMdlBounds(normMdl, contentDirs, propBoundsCache);
        if (localBox) {
          const ang = entity.angles ?? [0, 0, 0];
          const worldCorners = [];
          let dMin = Infinity, dMax = -Infinity;
          for (const cx of [localBox.min[0], localBox.max[0]]) {
            for (const cy of [localBox.min[1], localBox.max[1]]) {
              for (const cz of [localBox.min[2], localBox.max[2]]) {
                const r = rotateSourcePoint([cx, cy, cz], ang[0], ang[1], ang[2]);
                const wp = [entity.origin[0] + r[0], entity.origin[1] + r[1], entity.origin[2] + r[2]];
                if (wp[mapping.depth] < dMin) dMin = wp[mapping.depth];
                if (wp[mapping.depth] > dMax) dMax = wp[mapping.depth];
                worldCorners.push(wp);
              }
            }
          }
          if (sliceZ === null || (dMax >= sliceZ - 0.5 && dMin <= sliceZ + 0.5)) {
            const hull = convexHull(worldCorners.map(toScreen));
            if (hull.length >= 3) {
              canvas.fillPolygon(hull, COLORS.propFill);
              canvas.strokePolygon(hull, COLORS.propEdge);
              stats.propBoundsDrawn++;
              drewPropHull = true;
            }
          }
        }
      }

      if (drewPropHull) continue;

      const [x, y] = toScreen(entity.origin);
      const isPlayer = entity.classname === "info_player_start" ||
        entity.classname === "info_player_terrorist" ||
        entity.classname === "info_player_counterterrorist";
      const isDirectional = isPlayer || entity.classname === "light_environment" ||
        /^prop_/i.test(entity.classname ?? "");
      const color = isPlayer ? COLORS.player : COLORS.entityEdge;
      canvas.fillRect(x - 3, y - 3, 6, 6, color);
      if (isPlayer) {
        canvas.line(x - 5, y, x + 5, y, COLORS.entity, 1);
        canvas.line(x, y - 5, x, y + 5, COLORS.entity, 1);
      }
      if (!isDirectional || !entity.angles) continue;
      const forward = entityForward(entity.angles);
      const u = forward[mapping.u], v = forward[mapping.v];
      if (Math.hypot(u, v) < 1e-3) continue; // edge-on to this pane: no honest arrow
      const length = isPlayer ? 14 : 10;
      const magnitude = Math.hypot(u, v);
      canvas.line(x, y, x + u / magnitude * length, y - v / magnitude * length,
        COLORS.entityArrow, 1);
      stats.entityArrows++;
    }
  }

  /* Leak trace and portals, drawn last so they are never buried. */
  if (leak) {
    stats.leakSegments = leak.segments.length;
    for (const [from, to] of leak.segments) {
      const [ax, ay] = toScreen(from);
      const [bx, by] = toScreen(to);
      canvas.line(ax, ay, bx, by, COLORS.leak, 2);
    }
    if (leak.points.length === 1) {
      const [ax, ay] = toScreen(leak.points[0]);
      canvas.fillRect(ax - 4, ay - 4, 9, 9, COLORS.leak);
    }
  }
  if (portals) {
    stats.portals = portals.portals.length;
    for (const portal of portals.portals) {
      const ring = convexHull(portal.points.map(toScreen));
      if (ring.length >= 3) canvas.strokePolygon(ring, COLORS.portal);
    }
  }

  /* Header: what pane this is, at what scale, so the numbers are self-describing. */
  const header = (label ?? "ORTHO") + " " + plane.toUpperCase() + " 1PX=" +
    round2(1 / scale) + "U";
  drawText(canvas, header, 12, 10, COLORS.text);
  const sub = sliceZ === null
    ? "FULL SILHOUETTE  BRUSHES " + (stats.worldBrushes + stats.detailBrushes + stats.entityBrushes)
    : AXIS_NAME[mapping.depth] + "=" + round2(sliceZ) + " SLICE";
  drawText(canvas, sub, 12, 10 + CHAR_HEIGHT + 4, COLORS.textDim, 1);
  stats.labelsDrawn = 2;
  /* Measured, not assumed: how many pixels the pane actually marked. */
  stats.drawnPixels = canvas.countDiffering(COLORS.background);

  const absolute = resolve(outPath);
  mkdirSync(dirname(absolute), {recursive: true});
  const png = encodeRgbaPng(canvas.pixels, width, height);
  writeFileSync(absolute, png);

  return {
    ok: true,
    schema: ORTHO_SCHEMA,
    outPath: absolute,
    plane,
    planeLabel: mapping.label,
    sliceZ: sliceZ === null ? null : round2(sliceZ),
    sliceAxis: sliceZ === null ? null : AXIS_NAME[mapping.depth],
    width,
    height,
    worldBounds: {
      min: [round2(minU), round2(minV)],
      max: [round2(maxU), round2(maxV)],
      axes: [AXIS_NAME[mapping.u], AXIS_NAME[mapping.v]]
    },
    scale: {
      pixelsPerUnit: round2(scale * 10000) / 10000,
      unitsPerPixel: round2(1 / scale),
      marginPx: margin
    },
    pngBytes: png.length,
    stats
  };
}

/** Pick a world-aligned grid step that yields a readable number of lines. */
function buildGridStep(spanU, spanV) {
  const span = Math.max(spanU, spanV);
  const target = 14;
  let step = 1;
  for (const candidate of [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192]) {
    step = candidate;
    if (span / candidate <= target) break;
  }
  let major = step * 8;
  for (const candidate of [8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384]) {
    if (candidate >= step * 4) { major = candidate; break; }
  }
  return {step, major};
}

function drawGrid(canvas, {
  mapping, minU, minV, maxU, maxV, scale, offsetU, offsetV, width, height, grid
}) {
  const uAxis = AXIS_NAME[mapping.u], vAxis = AXIS_NAME[mapping.v];
  let lines = 0;
  const startU = Math.floor(minU / grid.step) * grid.step;
  const startV = Math.floor(minV / grid.step) * grid.step;
  const labelEvery = grid.major;
  for (let worldU = startU; worldU <= maxU + grid.step; worldU += grid.step) {
    const x = offsetU + (worldU - minU) * scale;
    if (x < 0 || x > width) continue;
    const isMajor = Math.abs(worldU % labelEvery) < 1e-6;
    canvas.line(x, 0, x, height, isMajor ? COLORS.gridMajor : COLORS.gridMinor, 1);
    lines++;
    if (isMajor && x > 4 && x < width - 60) {
      drawText(canvas, String(Math.round(worldU)), x + 2, height - CHAR_HEIGHT - 3,
        COLORS.textDim, 1);
    }
  }
  for (let worldV = startV; worldV <= maxV + grid.step; worldV += grid.step) {
    const y = height - (offsetV + (worldV - minV) * scale);
    if (y < 0 || y > height) continue;
    const isMajor = Math.abs(worldV % labelEvery) < 1e-6;
    canvas.line(0, y, width, y, isMajor ? COLORS.gridMajor : COLORS.gridMinor, 1);
    lines++;
    if (isMajor && y > 24 && y < height - 4) {
      drawText(canvas, String(Math.round(worldV)), 4, y + 2, COLORS.textDim, 1);
    }
  }
  /* World origin crosshair, so the reader can orient absolutely. */
  const originX = offsetU + (0 - minU) * scale;
  const originY = height - (offsetV + (0 - minV) * scale);
  if (originX >= 0 && originX <= width) canvas.line(originX, 0, originX, height, COLORS.axis, 1);
  if (originY >= 0 && originY <= height) canvas.line(0, originY, width, originY, COLORS.axis, 1);
  return lines;
}

/* --------------------------------------------------------- auto 3D views */

const DEFAULT_VIEW_FOV = 62;

/**
 * Generate a complete, finite review camera set for *any* map from its own
 * bounds: four elevated elevations around the box, one high three-quarter, and
 * four eye-level interior passes on the plan quarters. Deterministic: the same
 * VMF always yields the same cameras, so two reviews are comparable.
 *
 * These are establishing shots, not composed architectural photography — with
 * no floor-material or prop-role targeting there is nothing to compose around.
 * Pass explicit `views` to `renderView3D` when a specific subject matters.
 */
export function autoGenerateViews(vmfBytesOrText, {fovDeg = DEFAULT_VIEW_FOV} = {}) {
  const inventory = readMapInventory(vmfBytesOrText);
  const nonSkyBrushes = inventory.brushes.filter((brush) => {
    const mats = Array.isArray(brush.materials) ? brush.materials : [];
    return mats.length === 0 || mats.some((m) => !String(m).toUpperCase().includes("TOOLSSKYBOX"));
  });
  let bounds = inventory.bounds;
  if (nonSkyBrushes.length > 0) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const brush of nonSkyBrushes) {
      for (const v of brush.vertices) {
        if (v[0] < minX) minX = v[0]; if (v[0] > maxX) maxX = v[0];
        if (v[1] < minY) minY = v[1]; if (v[1] > maxY) maxY = v[1];
        if (v[2] < minZ) minZ = v[2]; if (v[2] > maxZ) maxZ = v[2];
      }
    }
    if (Number.isFinite(minX) && maxX > minX && maxY > minY && maxZ > minZ) {
      bounds = {min: [minX, minY, minZ], max: [maxX, maxY, maxZ]};
    }
  }
  if (!bounds) fail("VIEWPORT_BOUNDS", "the VMF has no measurable world bounds");
  const min = bounds.min, max = bounds.max;
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (!(size[0] > 0) || !(size[1] > 0) || !(size[2] > 0)) {
    fail("VIEWPORT_BOUNDS", "the world bounds are degenerate and cannot frame a camera");
  }
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const horizontalSpan = Math.hypot(size[0], size[1]);
  const standoff = Math.max(128, horizontalSpan * 0.30);
  const spawn = inventory.entities.find((e) => e.classname === "info_player_start" && e.origin);
  const floorZ = spawn ? Math.max(min[2], spawn.origin[2] - 8) : Math.max(min[2], 0);
  const highZ = floorZ + Math.max(size[2] * 0.75, 160);
  const midZ = floorZ + Math.min(size[2] * 0.45, 96);
  const lowZ = floorZ + Math.min(size[2] * 0.25, 48);
  const eyeHeight = spawn ? spawn.origin[2] + 56 : floorZ + Math.min(size[2] * 0.45, 64);
  const targetZ = eyeHeight - 6;

  const views = [
    {id: "exterior-north", label: "Exterior North", kind: "exterior", fovDeg,
      eye: [center[0], max[1] + standoff, highZ], target: [center[0], center[1], midZ]},
    {id: "exterior-south", label: "Exterior South", kind: "exterior", fovDeg,
      eye: [center[0], min[1] - standoff, highZ], target: [center[0], center[1], midZ]},
    {id: "exterior-east", label: "Exterior East", kind: "exterior", fovDeg,
      eye: [max[0] + standoff, center[1], highZ], target: [center[0], center[1], midZ]},
    {id: "exterior-west", label: "Exterior West", kind: "exterior", fovDeg,
      eye: [min[0] - standoff, center[1], highZ], target: [center[0], center[1], midZ]},
    {id: "aerial-three-quarter", label: "Aerial Three-Quarter", kind: "exterior", fovDeg,
      eye: [center[0] + standoff * 0.72, min[1] - standoff * 0.72, min[2] + size[2] * 1.1],
      target: [center[0], center[1], lowZ]}
  ];
  /* Interior passes: stand in each plan quarter and look across the centre. */
  const insets = [
    {id: "interior-southwest", label: "Interior Southwest", from: [min[0], min[1]], toward: [max[0], max[1]]},
    {id: "interior-southeast", label: "Interior Southeast", from: [max[0], min[1]], toward: [min[0], max[1]]},
    {id: "interior-northeast", label: "Interior Northeast", from: [max[0], max[1]], toward: [min[0], min[1]]},
    {id: "interior-northwest", label: "Interior Northwest", from: [min[0], max[1]], toward: [max[0], min[1]]}
  ];
  for (const room of insets) {
    const from = [
      room.from[0] + (center[0] - room.from[0]) * 0.55,
      room.from[1] + (center[1] - room.from[1]) * 0.55
    ];
    const toward = [
      room.from[0] + (center[0] - room.from[0]) * 1.35,
      room.from[1] + (center[1] - room.from[1]) * 1.35
    ];
    views.push({
      id: room.id, label: room.label, kind: "interior", fovDeg,
      eye: [from[0], from[1], eyeHeight],
      target: [toward[0], toward[1], targetZ]
    });
  }
  for (const view of views) {
    for (const key of ["eye", "target"]) {
      if (view[key].some((value) => !Number.isFinite(value))) {
        fail("VIEWPORT_VIEW", `auto-generated view ${view.id} produced a non-finite ${key}`);
      }
    }
  }
  return {
    schema: VIEWPORT_SCHEMA,
    generator: "bounds-relative",
    source: "autoGenerateViews",
    bounds,
    count: views.length,
    views
  };
}

/* --------------------------------------------------------------- 3D render */

/**
 * Render (or dry-run) a 3D review set for any VMF/BSP pair using the verified
 * kernel. Every villa-specific assumption is gone: the map comes from the two
 * paths, the cameras from `views` or from `autoGenerateViews`.
 */
export async function renderView3D({
  root = null, bspPath, vmfPath, vpkIndexes = null, views = null, outDir = null,
  width = VILLA_DEFAULT_WIDTH, height = VILLA_DEFAULT_HEIGHT, mode = "textured",
  labels = false, hud = true, dryRun = false, round = 0
} = {}) {
  if (typeof bspPath !== "string" || bspPath.length < 5) {
    fail("VIEWPORT_BSP_PATH", "bspPath is required for renderView3D");
  }
  if (typeof vmfPath !== "string" || vmfPath.length < 5) {
    fail("VIEWPORT_VMF_PATH", "vmfPath is required for renderView3D");
  }
  const workspace = resolve(root ?? process.cwd());
  const absoluteBsp = isAbsolute(bspPath) ? bspPath : join(workspace, bspPath);
  const absoluteVmf = isAbsolute(vmfPath) ? vmfPath : join(workspace, vmfPath);
  if (!existsSync(absoluteBsp)) fail("VIEWPORT_BSP_PATH", "BSP does not exist: " + absoluteBsp);
  if (!existsSync(absoluteVmf)) fail("VIEWPORT_VMF_PATH", "VMF does not exist: " + absoluteVmf);
  if (!VILLA_MODES.includes(mode)) {
    fail("VIEWPORT_MODE", "mode must be one of " + VILLA_MODES.join(", "));
  }
  const effectiveVpkIndexes = (vpkIndexes === null || vpkIndexes === undefined)
    ? DEFAULT_GAME_SOURCES.map((source) => source.index).filter((p) => typeof p === "string" && existsSync(p))
    : vpkIndexes;
  if (!Array.isArray(effectiveVpkIndexes)) fail("VIEWPORT_VPK_INDEXES", "vpkIndexes must be an array");
  for (const candidate of effectiveVpkIndexes) {
    if (typeof candidate !== "string" || !candidate.toLowerCase().endsWith("_dir.vpk")) {
      fail("VIEWPORT_VPK_INDEXES", "each vpkIndexes entry must be a *_dir.vpk path");
    }
    if (!existsSync(candidate)) {
      fail("VIEWPORT_VPK_INDEXES", "VPK index does not exist: " + candidate);
    }
  }

  const resolvedViews = (() => {
    if (views === null || views === undefined) {
      const generated = autoGenerateViews(readFileSync(absoluteVmf));
      return generated.views;
    }
    if (!Array.isArray(views) || views.length < 1 || views.length > 32) {
      fail("VIEWPORT_VIEWS", "views must be null or an array of 1..32 cameras");
    }
    const ids = new Set();
    for (const view of views) {
      if (!view || typeof view !== "object") fail("VIEWPORT_VIEWS", "each view must be an object");
      if (typeof view.id !== "string" || !/^[a-z0-9-]{2,40}$/.test(view.id)) {
        fail("VIEWPORT_VIEW_ID", "each view needs a lowercase id of 2..40 characters");
      }
      if (ids.has(view.id)) fail("VIEWPORT_VIEW_DUPLICATE", "duplicate view id " + view.id);
      ids.add(view.id);
      if (!Array.isArray(view.eye) || view.eye.length !== 3 ||
          view.eye.some((value) => !Number.isFinite(Number(value)))) {
        fail("VIEWPORT_VIEW_EYE", "view " + view.id + " needs three finite eye coordinates");
      }
      if (!Array.isArray(view.target) || view.target.length !== 3 ||
          view.target.some((value) => !Number.isFinite(Number(value)))) {
        fail("VIEWPORT_VIEW_TARGET", "view " + view.id + " needs three finite target coordinates");
      }
    }
    return views;
  })();

  const destination = resolve(outDir ?? join(workspace, "artifacts", "viewport", "review"));
  if (!isAbsolute(outDir ?? "") && outDir !== null &&
      relative(workspace, destination).startsWith("..")) {
    fail("VIEWPORT_OUTPUT_PATH", "outDir must stay inside the workspace");
  }

  const result = await renderVillaViews({
    root: workspace,
    bspPath: absoluteBsp,
    vmfPath: absoluteVmf,
    vpkIndexPath: effectiveVpkIndexes.map((candidate) => resolve(candidate)),
    round: Number.isInteger(round) ? round : 0,
    outDir: destination,
    views: resolvedViews,
    width, height, mode, labels, hud, dryRun
  });

  const scene = result.scene;
  return {
    ok: true,
    schema: VIEW3D_SCHEMA,
    dryRun: Boolean(result.dryRun),
    outDir: result.outDir,
    artifacts: {
      scene: result.scenePath,
      page: result.pagePath,
      manifest: result.manifestPath
    },
    resolution: {width, height},
    mode,
    labels,
    viewCount: scene.views.length,
    views: scene.views.map((view) => ({
      id: view.id, label: view.label, kind: view.kind,
      eye: view.eye, target: view.target, fovDeg: view.fovDeg,
      anchorSource: view.anchorSource ?? null
    })),
    world: {
      bounds: scene.world.bounds,
      faces: scene.world.faceCount,
      sky: scene.world.sky ?? null
    },
    stats: {
      faces: scene.stats.faces,
      props: scene.stats.props,
      materials: scene.stats.materials,
      modelMeshes: scene.stats.modelMeshes,
      modelTriangles: scene.stats.modelTriangles,
      propsWithMesh: scene.stats.propsWithMesh,
      propsHullFallback: scene.stats.propsHullFallback
    },
    capturedPngs: (result.views ?? []).map((row) => ({
      id: row.id, file: row.png.file, bytes: row.png.bytes, coverage: row.stats.coverage
    }))
  };
}

/* ------------------------------------------------------- prop turntable */

const AXIS_OF = Object.freeze({
  "+x": 0, "-x": 0, "+y": 1, "-y": 1
});
const SIGN_OF = Object.freeze({"+x": 1, "-x": -1, "+y": 1, "-y": -1});

/**
 * Four labelled orthographic plates of one model (front / right / back / left)
 * computed from its canonical front axis, so an AI can confirm at a glance which
 * way a prop faces before it places it. Pure Node rasteriser over the real
 * VVD/VTX triangles — the same bytes the engine draws.
 */
export function renderSinglePropTurntable({
  modelPath, vpkIndexes = null, outPath, tileSize = 256, frontAxis = null,
  projectDir = null
} = {}) {
  if (typeof modelPath !== "string" || modelPath.length < 6) {
    fail("VIEWPORT_MODEL_PATH", "modelPath is required for a prop turntable");
  }
  if (!Number.isInteger(tileSize) || tileSize < 96 || tileSize > 512) {
    fail("VIEWPORT_TILETABLE_SIZE", "tileSize must be an integer within 96..512");
  }
  if (typeof outPath !== "string" || outPath.length < 5) {
    fail("VIEWPORT_OUTPUT_PATH", "outPath is required for a prop turntable");
  }
  const normalizedModel = String(modelPath).toLowerCase().replaceAll("\\", "/");
  const resolvedFrontAxis = frontAxis ?? CANONICAL_MODEL_ORIENTATIONS[normalizedModel]?.frontAxis ?? "+x";
  if (!Object.hasOwn(AXIS_OF, resolvedFrontAxis)) {
    fail("VIEWPORT_FRONT_AXIS", 'frontAxis must be "+x", "-x", "+y" or "-y"');
  }
  const effectiveVpkIndexes = (vpkIndexes === null || vpkIndexes === undefined)
    ? DEFAULT_GAME_SOURCES.map((source) => source.index).filter((p) => typeof p === "string" && existsSync(p))
    : vpkIndexes;
  if (!Array.isArray(effectiveVpkIndexes)) fail("VIEWPORT_VPK_INDEXES", "vpkIndexes must be an array");
  // The turntable reuses the assets kernel's verified axis table when available so
  // the printed label matches the placement math, not a second opinion.
  if (projectDir !== null) {
    fail("VIEWPORT_FRONT_AXIS",
      "projectDir is not supported here; resolve the axis with assets.mjs first");
  }

  const mesh = loadVillaModelMesh(normalizedModel,
    {vpkIndexes: effectiveVpkIndexes.map((candidate) => resolve(candidate))});
  if (!mesh.ok) {
    fail("VIEWPORT_MODEL_MESH", "cannot decode " + modelPath + ": " + mesh.code + " " +
      (mesh.detail ?? ""));
  }

  const axis = AXIS_OF[resolvedFrontAxis];
  const sign = SIGN_OF[resolvedFrontAxis];
  const other = axis === 0 ? 1 : 0;
  const up = 2;
  const vertices = mesh.vertices;
  const triangles = mesh.triangles;

  /* Each plate is a camera orbit around the model, always looking at it.
   * Plate 0 is FRONT: the camera sits on the model's own front axis, so the
   * screen shows the face a player would see. Turning by 90 degrees walks the
   * camera to the model's right, back and left in that order.
   *
   * With `a` = the along-front axis and `b` = the lateral axis, a camera at
   * orbit step t looks from direction
   *     d = cos(t*90) * A + sin(t*90) * B
   * so depth (toward the camera) is dot(p, d) and screen-right is
   *     r = cos(t*90) * B - sin(t*90) * A
   * which is what puts the object's front face — not its side — on plate 0. */
  const plateBasis = (turn) => {
    const angle = turn * Math.PI / 2;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    return (point) => {
      const along = point[axis] * sign;
      const lateral = point[other];
      return {
        right: lateral * cos - along * sin,
        depth: along * cos + lateral * sin,
        z: point[up]
      };
    };
  };

  const plates = [];
  const tilePad = 12;
  for (let turn = 0; turn < 4; turn++) {
    const project = plateBasis(turn);
    const projected = vertices.map(project);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const point of projected) {
      minX = Math.min(minX, point.right); maxX = Math.max(maxX, point.right);
      minZ = Math.min(minZ, point.z); maxZ = Math.max(maxZ, point.z);
    }
    const spanX = Math.max(maxX - minX, 1), spanZ = Math.max(maxZ - minZ, 1);
    const usable = tileSize - 2 * tilePad;
    const scale = Math.min(usable / spanX, usable / spanZ);
    const cx = tileSize / 2, cz = tileSize / 2;
    const toTile = (right, z) => [
      cx + (right - (minX + maxX) / 2) * scale,
      cz - (z - (minZ + maxZ) / 2) * scale
    ];
    const canvas = new Canvas(tileSize, tileSize, [12, 15, 20, 255]);
    /* Painter's algorithm over the rotated triangles: farthest first. Flat
     * shading from the rotated normal so the silhouette reads as a solid. */
    const faces = triangles.map((triangle) => {
      const [a, b, c] = triangle.map((index) => project(vertices[index]));
      const ux = b.right - a.right, uy = b.z - a.z, uz = b.depth - a.depth;
      const vx = c.right - a.right, vy = c.z - a.z, vz = c.depth - a.depth;
      // Normal in (right, up, toward-viewer) space.
      const normal = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      const length = Math.hypot(normal[0], normal[1], normal[2]) || 1;
      // Light from above and slightly from the camera side.
      const lighting = Math.max(0.24,
        0.5 + 0.42 * (normal[1] / length) + 0.22 * (normal[2] / length));
      return {
        screen: [
          toTile(a.right, a.z), toTile(b.right, b.z), toTile(c.right, c.z)
        ],
        depth: (a.depth + b.depth + c.depth) / 3,
        lighting
      };
    });
    faces.sort((left, right) => left.depth - right.depth);
    for (const face of faces) {
      const shade = Math.round(132 * face.lighting + 22);
      canvas.fillPolygon(face.screen, [
        Math.min(255, Math.round(shade * 0.98)),
        Math.min(255, Math.round(shade * 1.0)),
        Math.min(255, Math.round(shade * 1.06)),
        255
      ]);
    }
    canvas.strokePolygon([
      [2, 2], [tileSize - 3, 2], [tileSize - 3, tileSize - 3], [2, tileSize - 3]
    ], [46, 54, 66, 255]);
    const names = ["FRONT", "RIGHT", "BACK", "LEFT"];
    drawText(canvas, names[turn], 8, tileSize - CHAR_HEIGHT - 6, COLORS.text, 1);
    plates.push({name: names[turn], turn, canvas});
  }

  const gap = 8;
  const width = tileSize * 4 + gap * 5;
  const headerHeight = CHAR_HEIGHT * 2 + 10;
  const height = tileSize + gap * 2 + headerHeight;
  const sheet = new Canvas(width, height, [8, 10, 14, 255]);
  drawText(sheet, "PROP " + String(modelPath).split("/").pop().toUpperCase(),
    10, 6, COLORS.text, 1);
  drawText(sheet, "FRONT AXIS " + resolvedFrontAxis.toUpperCase() + "  V" +
    mesh.mdlVersion + "  TRI " + mesh.triangleCount, 10, 6 + CHAR_HEIGHT + 2,
    COLORS.textDim, 1);
  plates.forEach((plate, index) => {
    const left = gap + index * (tileSize + gap);
    const top = headerHeight + gap;
    for (let y = 0; y < tileSize; y++) {
      plate.canvas.pixels.copy(sheet.pixels,
        ((top + y) * width + left) * 4, y * tileSize * 4, (y + 1) * tileSize * 4);
    }
  });

  const absolute = resolve(outPath);
  mkdirSync(dirname(absolute), {recursive: true});
  const png = encodeRgbaPng(sheet.pixels, width, height);
  writeFileSync(absolute, png);
  return {
    ok: true,
    schema: TURNTABLE_SCHEMA,
    outPath: absolute,
    modelPath: mesh.modelPath,
    frontAxis: resolvedFrontAxis,
    width, height, tileSize,
    plates: plates.map((plate) => plate.name),
    triangleCount: mesh.triangleCount,
    vertexCount: mesh.vertexCount,
    modelSpaceBounds: mesh.modelSpaceBounds,
    pngBytes: png.length
  };
}

/* ------------------------------------------------------------- description */

export function describeViewportModule() {
  return {
    schema: VIEWPORT_SCHEMA,
    module: "src/core/viewport.mjs",
    capabilities: [
      "renderOrtho2D (pure-Node xy/xz/yz orthographic PNG: grid, world/detail brushes, entity facing arrows, .lin leak, .prt portals)",
      "renderView3D (any VMF/BSP through the verified 3D kernel; dryRun writes scene/page/manifest without a browser)",
      "autoGenerateViews (bounds-relative 9-camera review set for any map)",
      "renderSinglePropTurntable (four labelled orthographic plates from the canonical front axis)"
    ],
    planes: Object.fromEntries(Object.entries(PLANES).map(([key, value]) => [key, {
      u: AXIS_NAME[value.u], v: AXIS_NAME[value.v], depth: AXIS_NAME[value.depth],
      label: value.label
    }])),
    orthoDefaults: {width: DEFAULT_ORTHO_SIZE, height: DEFAULT_ORTHO_SIZE, margin: 56},
    view3dDefaults: {
      width: VILLA_DEFAULT_WIDTH, height: VILLA_DEFAULT_HEIGHT,
      mode: "textured", labels: false, dryRun: false
    },
    kernels: {
      ortho: "pure Node: solidVertices convex hull + node:zlib PNG",
      view3d: "src/villa-multiview-render.mjs (real MDL/VVD/VTX meshes, metered light, VMT glass)",
      png: "src/core/assets.mjs#encodeRgbaPng (shared encoder, same bytes on every run)"
    },
    boundaries: [
      "orthographic views have no depth test: a brush buried inside another still paints",
      "the 2D pane draws brush silhouettes and cross-sections, not surface materials",
      "3D inherits the kernel's boundaries verbatim (fixed sky, no envmap, no displacement tessellation, no runtime shadows)"
    ]
  };
}

export default {
  VIEWPORT_SCHEMA,
  ORTHO_SCHEMA,
  VIEW3D_SCHEMA,
  TURNTABLE_SCHEMA,
  autoGenerateViews,
  describeViewportModule,
  entityForward,
  parseLeakLine,
  parsePortalFile,
  readMapInventory,
  renderOrtho2D,
  renderSinglePropTurntable,
  renderView3D
};
