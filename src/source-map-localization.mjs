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

export const MAP_LOCALIZATION_SCHEMA = "source1-map-localization-v1";

const SIGN_PATH_RE = /(?:^|\/)(?:signs?|schilder|rules?|info|boards?|panels?|labels?|banners?|posters?|screens?|menus?|text|titles?|hints?|instructions?)(?:\/|_|-|\.)/i;
const SIGN_NAME_RE = /(?:sign|schild|rule|info|board|panel|label|banner|poster|winner|loser|looser|start|stop|level|game|deathrun|soccer|race|climb|disco|roulette|volleyball|basketball|toss|contest)/i;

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

    if (classname === "game_text" || classname === "env_message") {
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
 */
export function applyVmfEntityTranslations(vmfInput, translations) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const text = buf.toString("utf8");
  const extracted = extractVmfEntityTexts(buf);
  const lookup = typeof translations === "function"
    ? translations
    : (orig) => (translations && Object.hasOwn(translations, orig) ? translations[orig] : null);

  const edits = [];
  let replacedCount = 0;
  let skippedCount = 0;

  for (const entry of extracted.entries) {
    const nextText = lookup(entry.originalText, entry);
    if (!nextText || typeof nextText !== "string" || nextText === entry.originalText) {
      skippedCount++;
      continue;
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
    vmfText: outText,
    bytes: Buffer.from(outText, "utf8"),
  };
}

/**
 * Scan an extracted asset directory (`materials/**\/*.vtf`) for sign/rule/panel VTF candidates
 * and inspect their binary VTF headers.
 */
export function discoverSignVtfCandidates(assetDir) {
  const absDir = resolve(assetDir);
  const matRoot = join(absDir, "materials");
  if (!existsSync(matRoot)) {
    return { schema: MAP_LOCALIZATION_SCHEMA, assetDir: absDir, candidateCount: 0, candidates: [] };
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
      if (!SIGN_PATH_RE.test(rel) && !SIGN_NAME_RE.test(name)) continue;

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
