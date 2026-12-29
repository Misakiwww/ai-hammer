/**
 * Universal Source 1 Map Dual-Layer Localization Primitives (`source-map-localization.mjs`).
 *
 * Implements zero-hardcoding localization support across two complementary layers:
 *   Layer 1 (VMF Entity Text):
 *     - `extractVmfEntityTexts(vmfInput)`: losslessly extracts `game_text` / `env_message`
 *       messages and `Command` -> `say` / `say_team` IO broadcast payloads with exact byte spans.
 *     - `applyVmfEntityTranslations(vmfInput, translations)`: applies translations via
 *       reverse-order span edits without reflowing the VMF or corrupting IO delimiters.
 *   Layer 2 (VTF Sign / Rule Textures):
 *     - `discoverSignVtfCandidates(assetDir)`: scans `materials/**\/*.vtf` for sign, rule,
 *       board, panel, and minigame-label textures and reads their binary VTF headers.
 *     - `buildVtf74FromRgba(rgbaBuf, width, height, opts)`: encodes RGBA8888 pixel buffers
 *       into valid VTF v7.4 with a full mipmap chain (ready for DXT1/DXT5 recompression).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { VmfError, parseVmf } from "./vmf-lossless.mjs";
export { decodeVtfTopMip } from "./core/assets.mjs";

export const MAP_LOCALIZATION_SCHEMA = "source1-map-localization-v1";

const SIGN_PATH_RE = /(?:^|\/|_|-)(?:signs?|schilder)(?:\/|_|-|\.)|(?:^|\/)(?:rules?|info|boards?|panels?|labels?|banners?|posters?|screens?|menus?|text|titles?|hints?|instructions?)(?:\/|_|-|\.)/i;
const SIGN_NAME_RE = /(?:sign|schild|rule|info|board|panel|label|banner|poster|winner|loser|looser|start|stop|level|game|deathrun|soccer|race|climb|disco|roulette|volleyball|basketball|toss|contest)/i;
const NON_ALBEDO_VTF_RE = /(?:^|[_/-])(?:n|normal|norm|bump|ssbump|spec|specular|mask|envmask|rough|roughness|ao|metal|metallic|exponent|phong|lightwarp|tint)\.vtf$/i;

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  let prevStart = Infinity;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new VmfError("LOCALIZATION_SPAN_OVERLAP", `Overlapping VMF edit spans at ${e.start}..${e.end}`);
    }
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}

function escapeVmfValue(val) {
  return String(val ?? "").replace(/[\r\n"]/g, " ").trim();
}

/**
 * Extract all user-facing entity texts (`game_text`, `env_message`, and `Command` `say`/`say_team` IO)
 * from a VMF with exact value spans for lossless in-place localization.
 */
export function extractVmfEntityTexts(vmfInput) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const entries = [];

  for (const ent of parsed.entities) {
    const pairs = new Map();
    for (const c of ent.children ?? []) {
      if (c.kind === "pair" && !pairs.has(c.key.toLowerCase())) {
        pairs.set(c.key.toLowerCase(), c);
      }
    }
    const id = pairs.get("id")?.value ?? "";
    const classname = (pairs.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pairs.get("targetname")?.value ?? "").trim();

    if (
      classname === "game_text"
      || classname === "env_message"
      || classname === "point_worldtext"
      || classname === "env_hudhint"
    ) {
      const msgPair = pairs.get("message");
      if (msgPair && msgPair.value.trim() && msgPair.valueSpan) {
        entries.push({
          entityId: id,
          classname,
          targetname,
          kind: "entity_message",
          key: msgPair.key,
          originalText: msgPair.value,
          valueSpan: msgPair.valueSpan,
          nonAsciiRisk: classname === "point_worldtext",
        });
      }
    }

    for (const child of ent.children ?? []) {
      if (child.kind !== "block" || child.name !== "connections") continue;
      for (const conn of child.children ?? []) {
        if (conn.kind !== "pair" || !conn.valueSpan) continue;
        const sep = conn.value.includes("\x1b") ? "\x1b" : ",";
        const parts = conn.value.split(sep);
        const input = (parts[1] ?? "").trim().toLowerCase();
        const param = (parts[2] ?? "").trim();
        if (input === "command" && /^(say|say_team)\s+(.+)$/i.test(param)) {
          const m = /^(say|say_team)\s+(.+)$/i.exec(param);
          entries.push({
            entityId: id,
            classname,
            targetname,
            kind: "io_say",
            output: conn.key,
            sep,
            parts,
            sayPrefix: m[1],
            originalText: m[2].trim(),
            valueSpan: conn.valueSpan,
          });
        }
      }
    }
  }

  const uniqueTexts = [...new Set(entries.map((e) => e.originalText))];
  return {
    schema: MAP_LOCALIZATION_SCHEMA,
    count: entries.length,
    uniqueCount: uniqueTexts.length,
    uniqueTexts,
    entries,
  };
}

/**
 * Apply translations to VMF entity texts losslessly via span replacement.
 * `translations` may be a plain `{ [originalText]: translatedText }` map or a `(text, entry) => translated` function.
 *
 * When `skipPointWorldtextNonAscii` is `true`, non-ASCII translations targeting `point_worldtext`
 * are skipped (stock GMod's `point_worldtext` renderer has limited UTF-8 glyph coverage) and
 * reported transparently in `skippedPointWorldtextNonAscii` + `warnings`.
 */
export function applyVmfEntityTranslations(
  vmfInput,
  translations,
  { skipPointWorldtextNonAscii = false } = {}
) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const text = buf.toString("utf8");
  const extracted = extractVmfEntityTexts(buf);
  const lookup = typeof translations === "function"
    ? translations
    : (orig) => (translations && Object.hasOwn(translations, orig) ? translations[orig] : null);

  const edits = [];
  const warnings = [];
  let replacedCount = 0;
  let skippedCount = 0;
  let skippedPointWorldtextNonAscii = 0;

  for (const entry of extracted.entries) {
    const nextText = lookup(entry.originalText, entry);
    if (!nextText || typeof nextText !== "string" || nextText === entry.originalText) {
      skippedCount++;
      continue;
    }
    const hasNonAscii = /[^\x00-\x7f]/.test(nextText);
    if (entry.classname === "point_worldtext" && hasNonAscii) {
      if (skipPointWorldtextNonAscii) {
        skippedCount++;
        skippedPointWorldtextNonAscii++;
        warnings.push({
          code: "POINT_WORLDTEXT_NON_ASCII_SKIPPED",
          entityId: entry.entityId,
          targetname: entry.targetname,
          originalText: entry.originalText,
        });
        continue;
      }
      warnings.push({
        code: "POINT_WORLDTEXT_NON_ASCII_RISK",
        entityId: entry.entityId,
        targetname: entry.targetname,
        originalText: entry.originalText,
      });
    }
    const safe = escapeVmfValue(nextText);
    if (!safe) {
      skippedCount++;
      continue;
    }
    if (entry.kind === "entity_message") {
      edits.push({
        start: entry.valueSpan[0],
        end: entry.valueSpan[1],
        replacement: `"${safe}"`,
      });
      replacedCount++;
    } else if (entry.kind === "io_say") {
      // Avoid introducing comma into comma-delimited IO payload
      const cleanParam = entry.sep === "," ? safe.replace(/,/g, "，") : safe;
      const newParts = [...entry.parts];
      newParts[2] = `${entry.sayPrefix} ${cleanParam}`;
      edits.push({
        start: entry.valueSpan[0],
        end: entry.valueSpan[1],
        replacement: `"${newParts.join(entry.sep)}"`,
      });
      replacedCount++;
    }
  }

  const outText = applySpanEdits(text, edits);
  return {
    schema: MAP_LOCALIZATION_SCHEMA,
    totalEntries: extracted.count,
    replacedCount,
    skippedCount,
    skippedPointWorldtextNonAscii,
    warnings,
    vmfText: outText,
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * Scan an extracted asset directory (`materials/<subdir>/<name>.vtf`) for sign/rule/panel VTF candidates,
 * optionally cross-referencing VMF `info_overlay` and non-tiled brush faces so:
 *   1) Normal/bump/mask maps (`_n.vtf`, `$bumpmap`) and heavily tiled structural wall/floor
 *      materials (`tx_paneling_diff`, `dark_wood_board`) are excluded automatically.
 *   2) Custom sign textures with non-English filenames (`1.vtf`, `jb_01.vtf`) referenced by
 *      `info_overlay` or `$decal 1` VMTs are discovered without filename guessing.
 */
export function discoverSignVtfCandidates(assetDir, { vmfText = null } = {}) {
  const absDir = resolve(assetDir);
  const matRoot = join(absDir, "materials");
  if (!existsSync(matRoot)) {
    return { schema: MAP_LOCALIZATION_SCHEMA, assetDir: absDir, candidateCount: 0, candidates: [] };
  }

  // Index VMTs to resolve material -> $basetexture VTF, $decal/$translucent flags, and exclude $bumpmap VTFs
  const matToBaseVtf = new Map();
  const nonAlbedoVtfs = new Set();
  const decalOrOverlayVtfs = new Set();
  const walkVmt = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        if (name.toLowerCase() === "skybox" || name.toLowerCase() === "maps") continue;
        walkVmt(full);
        continue;
      }
      if (!name.toLowerCase().endsWith(".vmt")) continue;
      const relMat = relative(matRoot, full).replace(/\\/g, "/").toLowerCase().replace(/\.vmt$/, "");
      const txt = readFileSync(full, "utf8").replace(/\/\/[^\r\n]*/g, "");
      const baseM = txt.match(/["']?\$basetexture["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
      if (baseM) {
        const baseRel = (baseM[1] || baseM[2]).toLowerCase().replace(/\\/g, "/").replace(/^\/+/, "").replace(/^materials\//, "").replace(/\.vtf$/, "");
        const vtfKey = `materials/${baseRel}.vtf`;
        matToBaseVtf.set(relMat, vtfKey);
        if (/["']?\$decal["']?\s+"?1"?/i.test(txt)) decalOrOverlayVtfs.add(vtfKey);
      }
      for (const auxRe of [
        /["']?\$bumpmap["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gi,
        /["']?\$normalmap["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gi,
        /["']?\$envmapmask["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gi,
        /["']?\$lightwarptexture["']?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gi,
      ]) {
        for (const m of txt.matchAll(auxRe)) {
          const auxRel = (m[1] || m[2]).toLowerCase().replace(/\\/g, "/").replace(/^\/+/, "").replace(/^materials\//, "").replace(/\.vtf$/, "");
          nonAlbedoVtfs.add(`materials/${auxRel}.vtf`);
        }
      }
    }
  };
  walkVmt(matRoot);

  const overlayVtfs = new Set();
  const brushUseCount = new Map();
  const largeBrushFaceCount = new Map();
  if (typeof vmfText === "string" && vmfText.length > 0) {
    const resolveMat = (rawMat) => {
      const m = rawMat.toLowerCase().replace(/\\/g, "/").replace(/^\/+/, "").replace(/^materials\//, "").replace(/\.vmt$/, "");
      return matToBaseVtf.get(m) || `materials/${m}.vtf`;
    };
    for (const block of vmfText.split(/(?=\bentity\r?\n\{)/).slice(1)) {
      if (!/"classname"\s+"info_overlay"/i.test(block)) continue;
      const mm = block.match(/"material"\s+"([^"]+)"/i);
      if (mm) overlayVtfs.add(resolveMat(mm[1]));
    }
    for (const solid of vmfText.split(/\bsolid\r?\n\t*\{/).slice(1)) {
      const pts = [...solid.matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)]
        .map((m) => [+m[1], +m[2], +m[3]]);
      let maxSpan = 0;
      if (pts.length) {
        const dx = Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
        const dy = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
        const dz = Math.max(...pts.map((p) => p[2])) - Math.min(...pts.map((p) => p[2]));
        maxSpan = Math.max(dx, dy, dz);
      }
      for (const sb of solid.split(/\bside\r?\n\t*\{/).slice(1)) {
        const mm = sb.match(/"material"\s+"([^"]+)"/i);
        if (!mm || mm[1].toLowerCase().startsWith("tools/")) continue;
        const vk = resolveMat(mm[1]);
        brushUseCount.set(vk, (brushUseCount.get(vk) || 0) + 1);
        if (maxSpan >= 384) largeBrushFaceCount.set(vk, (largeBrushFaceCount.get(vk) || 0) + 1);
      }
    }
  }

  const candidates = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        if (name.toLowerCase() === "skybox" || name.toLowerCase() === "maps") continue;
        walk(full);
        continue;
      }
      if (!name.toLowerCase().endsWith(".vtf")) continue;
      const rel = relative(matRoot, full).replace(/\\/g, "/");
      const vtfKey = `materials/${rel.toLowerCase()}`;
      if (NON_ALBEDO_VTF_RE.test(name) || nonAlbedoVtfs.has(vtfKey)) continue;

      const isOverlay = overlayVtfs.has(vtfKey) || decalOrOverlayVtfs.add && decalOrOverlayVtfs.has(vtfKey);
      const matchesName = SIGN_PATH_RE.test(rel) || SIGN_NAME_RE.test(name);
      if (!isOverlay && !matchesName) continue;

      // Exclude structural wall/floor materials used heavily across large world solids (unless also placed as an info_overlay)
      if (!overlayVtfs.has(vtfKey) && (largeBrushFaceCount.get(vtfKey) || 0) >= 8 && (brushUseCount.get(vtfKey) || 0) >= 12) {
        continue;
      }

      const hdr = readFileSync(full);
      if (hdr.length < 64 || hdr.toString("ascii", 0, 4) !== "VTF\0") continue;
      candidates.push({
        relPath: `materials/${rel}`,
        absPath: full,
        name: name.replace(/\.vtf$/i, ""),
        version: `${hdr.readUInt32LE(4)}.${hdr.readUInt32LE(8)}`,
        width: hdr.readUInt16LE(16),
        height: hdr.readUInt16LE(18),
        imageFormat: hdr.readUInt32LE(52),
        mipmapCount: hdr.readUInt8(56),
        bytes: hdr.length,
        usedByOverlay: overlayVtfs.has(vtfKey),
        brushFaces: brushUseCount.get(vtfKey) || 0,
      });
    }
  };
  walk(matRoot);
  candidates.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return {
    schema: MAP_LOCALIZATION_SCHEMA,
    assetDir: absDir,
    candidateCount: candidates.length,
    candidates,
  };
}

function downsampleRgba2x(src, w, h) {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = Buffer.alloc(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, sy0 + 1);
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.min(w - 1, x * 2);
      const sx1 = Math.min(w - 1, sx0 + 1);
      const i00 = (sy0 * w + sx0) * 4;
      const i10 = (sy0 * w + sx1) * 4;
      const i01 = (sy1 * w + sx0) * 4;
      const i11 = (sy1 * w + sx1) * 4;
      const o = (y * nw + x) * 4;
      for (let c = 0; c < 4; c++) {
        dst[o + c] = (src[i00 + c] + src[i10 + c] + src[i01 + c] + src[i11 + c] + 2) >> 2;
      }
    }
  }
  return { buf: dst, width: nw, height: nh };
}

/**
 * Encode an RGBA8888 buffer (power-of-two width & height) into a valid VTF v7.4
 * uncompressed RGBA8888 binary with a full mipmap chain (smallest mip first, per VTF spec).
 * Can be passed directly to `recompressUncompressedVtfToDxt` for DXT1/DXT5 output.
 */
export function buildVtf74FromRgba(rgbaBuf, width, height, { generateMipmaps = true, flags = 0 } = {}) {
  const isPow2 = (n) => n >= 4 && (n & (n - 1)) === 0;
  if (!isPow2(width) || !isPow2(height)) {
    throw new Error(`VTF_INVALID_DIMS: width (${width}) and height (${height}) must be powers of two >= 4`);
  }
  const expected = width * height * 4;
  if (!Buffer.isBuffer(rgbaBuf) || rgbaBuf.length !== expected) {
    throw new Error(`VTF_INVALID_RGBA: expected ${expected} bytes, got ${rgbaBuf?.length ?? 0}`);
  }

  // Build mip chain from largest -> smallest, then reverse (VTF stores smallest mip first)
  const mipsDesc = [{ buf: rgbaBuf, width, height }];
  if (generateMipmaps) {
    let cur = mipsDesc[0];
    while (cur.width > 1 || cur.height > 1) {
      cur = downsampleRgba2x(cur.buf, cur.width, cur.height);
      mipsDesc.push(cur);
    }
  }
  const mipsAsc = [...mipsDesc].reverse();

  // VTF 7.4 spec: 80-byte base header + 8-byte resource directory entry (tag 0x30 0x00 0x00 -> image data offset 88)
  const headerSize = 88;
  const header = Buffer.alloc(headerSize, 0);
  header.write("VTF\0", 0, "ascii");
  header.writeUInt32LE(7, 4);               // major
  header.writeUInt32LE(4, 8);               // minor (7.4 — 100% GMod/CSS compatible)
  header.writeUInt32LE(headerSize, 12);     // headerSize
  header.writeUInt16LE(width, 16);
  header.writeUInt16LE(height, 18);
  header.writeUInt32LE(flags >>> 0, 20);
  header.writeUInt16LE(1, 24);              // frames
  header.writeUInt16LE(0, 26);              // firstFrame
  header.writeFloatLE(0.5, 32);             // reflectivity R
  header.writeFloatLE(0.5, 36);             // reflectivity G
  header.writeFloatLE(0.5, 40);             // reflectivity B
  header.writeFloatLE(1.0, 48);             // bumpmapScale
  header.writeUInt32LE(0, 52);              // highResImageFormat = IMAGE_FORMAT_RGBA8888 (0)
  header.writeUInt8(mipsAsc.length, 56);    // mipmapCount
  header.writeUInt32LE(0xFFFFFFFF, 57);     // lowResImageFormat = NONE
  header.writeUInt8(0, 61);                 // lowResWidth
  header.writeUInt8(0, 62);                 // lowResHeight
  header.writeUInt16LE(1, 63);              // depth = 1
  header.writeUInt32LE(1, 68);              // numResources = 1
  // Resource entry 0 at byte 80: High-Res Image Data (0x30, 0x00, 0x00, flags=0, offset=88)
  header[80] = 0x30;
  header[81] = 0x00;
  header[82] = 0x00;
  header[83] = 0x00;
  header.writeUInt32LE(headerSize, 84);

  return Buffer.concat([header, ...mipsAsc.map((m) => m.buf)]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(r, g, b) {
  return `#${[r, g, b].map((c) => clampByte(c).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function colorDist(r1, g1, b1, r2, g2, b2) {
  return Math.hypot(r1 - r2, g1 - g2, b1 - b2);
}

function luma(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[s.length >> 1];
}

function medianRgb(pixels) {
  if (!pixels.length) return [240, 240, 240];
  const rs = [], gs = [], bs = [];
  for (const p of pixels) {
    rs.push(p[0]);
    gs.push(p[1]);
    bs.push(p[2]);
  }
  return [medianOf(rs), medianOf(gs), medianOf(bs)];
}

function computeOpaqueRowBackgrounds(rgbaBuf, width, height) {
  const rowBg = new Array(height);
  const rawRow = new Array(height);
  for (let y = 0; y < height; y++) {
    const rs = [], gs = [], bs = [];
    const step = width > 256 ? 2 : 1;
    for (let x = 0; x < width; x += step) {
      const o = (y * width + x) * 4;
      rs.push(rgbaBuf[o]);
      gs.push(rgbaBuf[o + 1]);
      bs.push(rgbaBuf[o + 2]);
    }
    rawRow[y] = [medianOf(rs), medianOf(gs), medianOf(bs)];
  }
  for (let y = 0; y < height; y++) {
    const wr = [], wg = [], wb = [];
    for (let dy = -2; dy <= 2; dy++) {
      const ny = Math.max(0, Math.min(height - 1, y + dy));
      wr.push(rawRow[ny][0]);
      wg.push(rawRow[ny][1]);
      wb.push(rawRow[ny][2]);
    }
    const seed = [medianOf(wr), medianOf(wg), medianOf(wb)];
    const cr = [], cg = [], cb = [];
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorDist(rgbaBuf[o], rgbaBuf[o + 1], rgbaBuf[o + 2], seed[0], seed[1], seed[2]) <= 48) {
        cr.push(rgbaBuf[o]);
        cg.push(rgbaBuf[o + 1]);
        cb.push(rgbaBuf[o + 2]);
      }
    }
    rowBg[y] = cr.length >= Math.max(4, width * 0.15) ? [medianOf(cr), medianOf(cg), medianOf(cb)] : seed;
  }
  return rowBg;
}

function buildOpaqueGlyphMask(rgbaBuf, width, height, rowBg, { preserveBorderRatio = 0.05 } = {}) {
  const bx = Math.max(1, Math.round(width * preserveBorderRatio));
  const by = Math.max(1, Math.round(height * preserveBorderRatio));
  const rawHigh = new Uint8Array(width * height);
  for (let y = by; y < height - by; y++) {
    const bg = rowBg[y];
    for (let x = bx; x < width - bx; x++) {
      const o = (y * width + x) * 4;
      if (colorDist(rgbaBuf[o], rgbaBuf[o + 1], rgbaBuf[o + 2], bg[0], bg[1], bg[2]) >= 44) {
        rawHigh[y * width + x] = 1;
      }
    }
  }

  // Filter out thick solid illustration blocks while keeping thin/medium text strokes
  const maxStrokePx = Math.max(6, Math.round(Math.min(width, height) * 0.24));
  const coreMask = new Uint8Array(width * height);
  for (let y = by; y < height - by; y++) {
    for (let x = bx; x < width - bx; x++) {
      const idx = y * width + x;
      if (!rawHigh[idx]) continue;
      let hRun = 1;
      for (let lx = x - 1; lx >= bx && rawHigh[y * width + lx] && hRun <= maxStrokePx + 1; lx--) hRun++;
      for (let rx = x + 1; rx < width - bx && rawHigh[y * width + rx] && hRun <= maxStrokePx + 1; rx++) hRun++;
      let vRun = 1;
      for (let ty = y - 1; ty >= by && rawHigh[ty * width + x] && vRun <= maxStrokePx + 1; ty--) vRun++;
      for (let by2 = y + 1; by2 < height - by && rawHigh[by2 * width + x] && vRun <= maxStrokePx + 1; by2++) vRun++;
      if (hRun <= maxStrokePx || vRun <= maxStrokePx) {
        coreMask[idx] = 1;
      }
    }
  }

  // Dilate by 1px (8-neighbor) to sweep DXT 4x4 block ringing and 1px bevels around glyph strokes
  const dilated = new Uint8Array(width * height);
  for (let y = by; y < height - by; y++) {
    for (let x = bx; x < width - bx; x++) {
      if (!coreMask[y * width + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= bx && nx < width - bx && ny >= by && ny < height - by) {
            dilated[ny * width + nx] = 1;
          }
        }
      }
    }
  }
  return { coreMask, dilatedMask: dilated, borderX: bx, borderY: by };
}

/**
 * Analyze an untouched original CS:GO sign VTF's RGBA pixels (`decodeVtfTopMip`) to extract
 * its authentic visual DNA (transparent decal vs opaque plaque, exact alpha/glyph UV window,
 * vertical fill gradient, metallic outer glow vs dark stroke, pixel-art bevel, and serif/sans/pixel class).
 */
export function analyzeOriginalSignStyle(rgbaBuf, width, height) {
  const total = width * height;
  let transparentCount = 0, visibleCount = 0, semiCount = 0, opaqueCount = 0;
  for (let i = 0; i < total; i++) {
    const a = rgbaBuf[i * 4 + 3];
    if (a < 32) transparentCount++;
    else {
      visibleCount++;
      if (a < 185) semiCount++;
      else opaqueCount++;
    }
  }

  const isPixelArt = width <= 256 && height <= 128;
  const isTransparentDecal = transparentCount >= total * 0.12 && visibleCount >= 16;

  if (isTransparentDecal) {
    const rowCounts = new Int32Array(height);
    const colCounts = new Int32Array(width);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (rgbaBuf[(y * width + x) * 4 + 3] >= 36) {
          rowCounts[y]++;
          colCounts[x]++;
        }
      }
    }
    const rowThr = Math.max(1, Math.floor(Math.max(...rowCounts) * 0.03));
    const colThr = Math.max(1, Math.floor(Math.max(...colCounts) * 0.03));
    let minX = 0, maxX = width - 1, minY = 0, maxY = height - 1;
    while (minX < width - 1 && colCounts[minX] < colThr) minX++;
    while (maxX > minX && colCounts[maxX] < colThr) maxX--;
    while (minY < height - 1 && rowCounts[minY] < rowThr) minY++;
    while (maxY > minY && rowCounts[maxY] < rowThr) maxY--;
    const contentRect = { x: minX, y: minY, w: Math.max(8, maxX - minX + 1), h: Math.max(8, maxY - minY + 1) };

    const erodeR = Math.min(width, height) <= 128 ? 1 : 3;
    const midY = minY + contentRect.h * 0.5;
    const coreAll = [], coreTop = [], coreBot = [], fallbackOpaque = [], rimPixels = [];
    let stemRunsSum = 0, stemRunsCount = 0;

    for (let y = minY; y <= maxY; y++) {
      let curRun = 0;
      for (let x = minX; x <= maxX; x++) {
        const o = (y * width + x) * 4;
        const r = rgbaBuf[o], g = rgbaBuf[o + 1], b = rgbaBuf[o + 2], a = rgbaBuf[o + 3];
        if (a >= 185) {
          curRun++;
          fallbackOpaque.push([r, g, b]);
          const inBounds = x - erodeR >= 0 && x + erodeR < width && y - erodeR >= 0 && y + erodeR < height;
          const isDeep = inBounds
            && rgbaBuf[(y * width + (x - erodeR)) * 4 + 3] >= 170
            && rgbaBuf[(y * width + (x + erodeR)) * 4 + 3] >= 170
            && rgbaBuf[((y - erodeR) * width + x) * 4 + 3] >= 170
            && rgbaBuf[((y + erodeR) * width + x) * 4 + 3] >= 170;
          if (isDeep) {
            coreAll.push([r, g, b]);
            if (y < midY) coreTop.push([r, g, b]);
            else coreBot.push([r, g, b]);
          } else {
            rimPixels.push([r, g, b]);
          }
        } else {
          if (curRun >= 2) {
            stemRunsSum += curRun;
            stemRunsCount++;
          }
          curRun = 0;
          if (a >= 32) rimPixels.push([r, g, b]);
        }
      }
      if (curRun >= 2) {
        stemRunsSum += curRun;
        stemRunsCount++;
      }
    }

    const useCore = coreAll.length >= 20 ? coreAll : fallbackOpaque;
    const fillRgb = medianRgb(useCore);
    const topRgb = coreTop.length >= 10 ? medianRgb(coreTop) : fillRgb;
    const botRgb = coreBot.length >= 10 ? medianRgb(coreBot) : fillRgb;

    const distinctRim = rimPixels.filter((p) => colorDist(p[0], p[1], p[2], fillRgb[0], fillRgb[1], fillRgb[2]) >= 24);
    const outlineRgb = distinctRim.length >= 12 ? medianRgb(distinctRim) : [16, 12, 12];
    const semiRatio = semiCount / Math.max(1, opaqueCount);
    const fillL = luma(fillRgb[0], fillRgb[1], fillRgb[2]);
    const outL = luma(outlineRgb[0], outlineRgb[1], outlineRgb[2]);
    const hasOutlineOrGlow = distinctRim.length >= 12 || semiRatio >= 0.16;
    const outlineIsGlow = distinctRim.length >= 12 && (outL > fillL + 16 || (semiRatio >= 0.25 && outL >= 75));

    const avgStemWidth = stemRunsCount > 0 ? stemRunsSum / stemRunsCount : contentRect.h * 0.18;
    const stemToHeightRatio = avgStemWidth / Math.max(1, contentRect.h);
    const fontCategory = isPixelArt
      ? "pixel"
      : (stemToHeightRatio < 0.135 || (outlineIsGlow && fillL < 115))
        ? "serif"
        : "sans";

    return {
      mode: "transparent_decal",
      width,
      height,
      isPixelArt,
      fontCategory,
      contentRect,
      fillHex: rgbToHex(fillRgb[0], fillRgb[1], fillRgb[2]),
      fillTopHex: rgbToHex(topRgb[0], topRgb[1], topRgb[2]),
      fillBottomHex: rgbToHex(botRgb[0], botRgb[1], botRgb[2]),
      outlineHex: rgbToHex(outlineRgb[0], outlineRgb[1], outlineRgb[2]),
      hasOutlineOrGlow,
      outlineIsGlow,
      outlineWidthRatio: outlineIsGlow ? 0.08 : 0.15,
      hasBevelShadow: false,
      bevelHex: null,
    };
  }

  // Opaque sign board / plaque / note analysis
  const rowBg = computeOpaqueRowBackgrounds(rgbaBuf, width, height);
  const { coreMask, borderX, borderY } = buildOpaqueGlyphMask(rgbaBuf, width, height, rowBg);
  const darkPixels = [], lightPixels = [], bevelCandidates = [];
  let minX = width, maxX = -1, minY = height, maxY = -1;

  for (let y = borderY; y < height - borderY; y++) {
    const bgL = luma(rowBg[y][0], rowBg[y][1], rowBg[y][2]);
    for (let x = borderX; x < width - borderX; x++) {
      if (!coreMask[y * width + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      const o = (y * width + x) * 4;
      const r = rgbaBuf[o], g = rgbaBuf[o + 1], b = rgbaBuf[o + 2];
      if (luma(r, g, b) < bgL) darkPixels.push([r, g, b, x, y]);
      else lightPixels.push([r, g, b, x, y]);
    }
  }

  const inkIsDark = darkPixels.length >= lightPixels.length;
  const primaryInk = inkIsDark ? darkPixels : lightPixels;
  const fillRgb = primaryInk.length >= 6
    ? medianRgb(primaryInk)
    : (luma(rowBg[height >> 1][0], rowBg[height >> 1][1], rowBg[height >> 1][2]) > 120 ? [20, 16, 12] : [242, 244, 248]);

  for (const [, , , x, y] of primaryInk) {
    if (y + 1 >= height - borderY) continue;
    if (coreMask[(y + 1) * width + x] && (inkIsDark
      ? luma(rgbaBuf[((y + 1) * width + x) * 4], rgbaBuf[((y + 1) * width + x) * 4 + 1], rgbaBuf[((y + 1) * width + x) * 4 + 2])
        < luma(rowBg[y + 1][0], rowBg[y + 1][1], rowBg[y + 1][2])
      : luma(rgbaBuf[((y + 1) * width + x) * 4], rgbaBuf[((y + 1) * width + x) * 4 + 1], rgbaBuf[((y + 1) * width + x) * 4 + 2])
        >= luma(rowBg[y + 1][0], rowBg[y + 1][1], rowBg[y + 1][2]))) {
      continue;
    }
    const no = ((y + 1) * width + x) * 4;
    const nr = rgbaBuf[no], ng = rgbaBuf[no + 1], nb = rgbaBuf[no + 2];
    const bg = rowBg[y + 1];
    if (colorDist(nr, ng, nb, bg[0], bg[1], bg[2]) >= 18) {
      const nl = luma(nr, ng, nb), bgl = luma(bg[0], bg[1], bg[2]);
      if ((inkIsDark && nl > bgl + 10) || (!inkIsDark && nl < bgl - 10)) {
        bevelCandidates.push([nr, ng, nb]);
      }
    }
  }

  const hasBevelShadow = bevelCandidates.length >= Math.max(4, primaryInk.length * 0.08);
  const bevelRgb = hasBevelShadow ? medianRgb(bevelCandidates) : null;
  const contentRect = maxX >= minX && maxY >= minY
    ? {
        x: Math.max(borderX, minX - Math.round(width * 0.04)),
        y: Math.max(borderY, minY - Math.round(height * 0.06)),
        w: Math.min(width - borderX * 2, maxX - minX + 1 + Math.round(width * 0.08)),
        h: Math.min(height - borderY * 2, maxY - minY + 1 + Math.round(height * 0.12)),
      }
    : { x: borderX, y: borderY, w: width - borderX * 2, h: height - borderY * 2 };

  return {
    mode: "opaque_inpaint",
    width,
    height,
    isPixelArt,
    fontCategory: isPixelArt ? "pixel" : "sans",
    contentRect,
    fillHex: rgbToHex(fillRgb[0], fillRgb[1], fillRgb[2]),
    fillTopHex: rgbToHex(fillRgb[0], fillRgb[1], fillRgb[2]),
    fillBottomHex: rgbToHex(fillRgb[0], fillRgb[1], fillRgb[2]),
    outlineHex: bevelRgb ? rgbToHex(bevelRgb[0], bevelRgb[1], bevelRgb[2]) : "#100C0A",
    hasOutlineOrGlow: false,
    outlineIsGlow: false,
    outlineWidthRatio: 0,
    hasBevelShadow,
    bevelHex: bevelRgb ? rgbToHex(bevelRgb[0], bevelRgb[1], bevelRgb[2]) : null,
  };
}

/**
 * Erase foreground English glyph strokes from an opaque sign RGBA buffer in-place while
 * preserving 100% of the original wood planks, paper grain, borders, and non-text icons.
 * Uses block-stride same-row texel cloning for pixel-art signs and clean row-neighbor sampling
 * for high-resolution signs. When `textRect` is provided, only pixels inside `textRect` are erased.
 */
export function inpaintSignBackgroundRgba(rgbaBuf, width, height, { preserveBorderRatio = 0.05, textRect = null } = {}) {
  const out = Buffer.from(rgbaBuf);
  const rowBg = computeOpaqueRowBackgrounds(rgbaBuf, width, height);
  const { dilatedMask } = buildOpaqueGlyphMask(rgbaBuf, width, height, rowBg, { preserveBorderRatio });
  const isPixelArt = width <= 256 && height <= 128;
  const blockStep = isPixelArt ? Math.max(4, Math.round(width / 16)) : 0;
  const rx0 = textRect ? Math.max(0, Math.floor(textRect.x)) : 0;
  const ry0 = textRect ? Math.max(0, Math.floor(textRect.y)) : 0;
  const rx1 = textRect ? Math.min(width, Math.ceil(textRect.x + textRect.w)) : width;
  const ry1 = textRect ? Math.min(height, Math.ceil(textRect.y + textRect.h)) : height;

  let inpaintedPixels = 0;
  for (let y = ry0; y < ry1; y++) {
    for (let x = rx0; x < rx1; x++) {
      if (!dilatedMask[y * width + x]) continue;
      inpaintedPixels++;
      let srcIdx = -1;

      // 1) For pixel-art signs (e.g. 16x8 oak planks), try texel-aligned stride along the same plank band first
      if (blockStep > 0) {
        for (let k = 1; k <= 12 && srcIdx < 0; k++) {
          const lx = x - k * blockStep;
          const rx = x + k * blockStep;
          if (lx >= 0 && !dilatedMask[y * width + lx]) srcIdx = y * width + lx;
          else if (rx < width && !dilatedMask[y * width + rx]) srcIdx = y * width + rx;
        }
      }

      // 2) Nearest clean pixel on the same horizontal row
      if (srcIdx < 0) {
        for (let d = 1; d < width && srcIdx < 0; d++) {
          if (x - d >= 0 && !dilatedMask[y * width + (x - d)]) srcIdx = y * width + (x - d);
          else if (x + d < width && !dilatedMask[y * width + (x + d)]) srcIdx = y * width + (x + d);
        }
      }

      // 3) Nearby row clean pixel fallback
      if (srcIdx < 0) {
        for (let dy = 1; dy <= 4 && srcIdx < 0; dy++) {
          for (const ny of [y - dy, y + dy]) {
            if (ny >= 0 && ny < height && !dilatedMask[ny * width + x]) {
              srcIdx = ny * width + x;
              break;
            }
          }
        }
      }

      const dstO = (y * width + x) * 4;
      if (srcIdx >= 0) {
        const srcO = srcIdx * 4;
        out[dstO] = rgbaBuf[srcO];
        out[dstO + 1] = rgbaBuf[srcO + 1];
        out[dstO + 2] = rgbaBuf[srcO + 2];
        out[dstO + 3] = 255;
      } else {
        out[dstO] = rowBg[y][0];
        out[dstO + 1] = rowBg[y][1];
        out[dstO + 2] = rowBg[y][2];
        out[dstO + 3] = 255;
      }
    }
  }

  return { rgba: out, inpaintedPixels };
}
