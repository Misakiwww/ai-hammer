/**
 * Authoritative Source 1 Valve Texture Format (VTF 7.0..7.5) binary module (`src/formats/vtf.mjs`).
 *
 * Single source of truth (leaf format module, zero internal dependencies) for:
 *   - Garry's Mod / Source 2013 VTF 7.5 incompatibility checks (exempting 6-face 0x4000 cubemaps)
 *   - VTF 7.0 (64B) .. 7.5 (resource directory) image-data range parsing
 *   - DXT1 / DXT1_ONEBITALPHA / DXT3 / DXT5 block byte calculation
 *   - Lossless VTF 7.5 -> 7.4 header downgrade (buffer & directory)
 *   - Real highest-mip pixel alpha histogram analysis for `$translucent` -> `$alphatest` proof
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const PORTING_EXTENSIONS_SCHEMA = "source1-porting-extensions-v1";

/**
 * Single authoritative Source 1 / Garry's Mod VTF 7.5 incompatibility predicate.
 * Exempts 6-face cubemaps/envmaps (`TEXTUREFLAGS_ENVMAP = 0x4000`) because GMod
 * natively loads 6-face VTF 7.5 envmaps and rewriting them to 7.4 causes EOF errors.
 */
export function isVtf75IncompatibleForGmod(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 24) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.toString("ascii", 0, 4) !== "VTF\0") return false;
  const major = b.readUInt32LE(4);
  const minor = b.readUInt32LE(8);
  if (major < 7 || (major === 7 && minor < 5)) return false;
  const flags = b.readUInt32LE(20);
  if ((flags & 0x4000) !== 0) return false;
  return true;
}

const VTF_UNCOMP_BPP = new Map([
  [0, 4], [1, 4], [2, 3], [3, 3], [11, 4], [12, 4], [16, 4],
]);

export function dxtLevelBytes(w, h, fmtId) {
  const bx = Math.max(1, (w + 3) >> 2);
  const by = Math.max(1, (h + 3) >> 2);
  return bx * by * (fmtId === 13 || fmtId === 20 ? 8 : 16);
}

/**
 * Parse VTF 7.0..7.5 header and locate the exact `[imageDataOffset, imageDataEnd)` range.
 * Handles 64-byte VTF 7.0/7.1 headers, 80-byte VTF 7.2 headers, and VTF 7.3+ resource
 * directories (clamping `imageDataEnd` before any trailing non-inline resources).
 */
export function getVtfImageDataRange(buf, { allowAnimated = false } = {}) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 64 || b.toString("ascii", 0, 4) !== "VTF\0") return null;
  const verMaj = b.readUInt32LE(4);
  const verMin = b.readUInt32LE(8);
  const headerSize = b.readUInt32LE(12);
  const w = b.readUInt16LE(16);
  const h = b.readUInt16LE(18);
  const flags = b.readUInt32LE(20);
  const frames = b.readUInt16LE(24) || 1;
  const fmtId = b.readInt32LE(52);
  const mipCount = b.readUInt8(56) || 1;
  const lowFmt = b.readInt32LE(57);
  const lowW = b.readUInt8(61);
  const lowH = b.readUInt8(62);
  const depth = (verMin >= 2 && headerSize >= 65 && b.length >= 65) ? (b.readUInt16LE(63) || 1) : 1;
  if (verMaj !== 7 || (!allowAnimated && frames !== 1) || depth > 1 || (flags & 0x4000) !== 0) return null;
  if (headerSize < 64 || headerSize > b.length) return null;

  let imageDataOffset = -1;
  let imageDataEnd = b.length;
  if (verMin <= 2) {
    let lowBytes = 0;
    if (lowFmt === -1 || lowW === 0 || lowH === 0) {
      lowBytes = 0;
    } else if (lowFmt === 13 || lowFmt === 14 || lowFmt === 15 || lowFmt === 20) {
      lowBytes = dxtLevelBytes(lowW, lowH, lowFmt);
    } else if (VTF_UNCOMP_BPP.has(lowFmt)) {
      lowBytes = lowW * lowH * VTF_UNCOMP_BPP.get(lowFmt);
    } else {
      return null;
    }
    imageDataOffset = headerSize + lowBytes;
  } else {
    if (b.length < 80 || headerSize < 80) return null;
    const numRes = b.readUInt32LE(68);
    if (80 + numRes * 8 > b.length) return null;
    const offsets = [];
    for (let i = 0; i < numRes; i++) {
      const off = 80 + i * 8;
      const t0 = b[off], t1 = b[off + 1], t2 = b[off + 2];
      const rFlags = b[off + 3];
      const rOff = b.readUInt32LE(off + 4);
      if (!(rFlags & 0x02)) offsets.push({ tag: (t0 | (t1 << 8) | (t2 << 16)), off: rOff });
      if (t0 === 0x30 && t1 === 0x00 && t2 === 0x00) imageDataOffset = rOff;
    }
    if (imageDataOffset < 0) return null;
    for (const r of offsets) {
      if (r.off > imageDataOffset && r.off < imageDataEnd) imageDataEnd = r.off;
    }
  }
  if (imageDataOffset < 0 || imageDataOffset > imageDataEnd) return null;
  return { verMaj, verMin, headerSize, w, h, flags, frames, fmtId, mipCount, imageDataOffset, imageDataEnd };
}

/**
 * Downgrade a CS:GO VTF v7.5 buffer header in-place (on a copy) to v7.4 so
 * Source 1 v20 / Garry's Mod can load it without falling back to purple-black.
 * Preserves 6-face VTF 7.5 cubemaps/envmaps (`TEXTUREFLAGS_ENVMAP = 0x4000`).
 */
export function downgradeVtf75Buffer(buf) {
  if (!(buf instanceof Uint8Array) || buf.length < 24) {
    return { changed: false, version: null, buffer: buf };
  }
  const b = Buffer.from(buf);
  if (b.toString("ascii", 0, 4) !== "VTF\0") {
    return { changed: false, version: null, buffer: b };
  }
  const major = b.readUInt32LE(4);
  const minor = b.readUInt32LE(8);
  if (!isVtf75IncompatibleForGmod(b)) {
    const flags = b.readUInt32LE(20);
    const reason = (major === 7 && minor >= 5 && (flags & 0x4000) !== 0) ? "envmap_v75_6face_preserve" : undefined;
    return { changed: false, version: `${major}.${minor}`, ...(reason ? { reason } : {}), buffer: b };
  }
  const out = Buffer.from(b);
  out.writeUInt32LE(4, 8);
  return { changed: true, fromVersion: `${major}.${minor}`, toVersion: "7.4", buffer: out };
}

/**
 * Recursively scan an asset directory and downgrade all VTF v7.5+ files to v7.4.
 */
export function downgradeVtf75Directory(assetDir, { dryRun = false } = {}) {
  const absDir = resolve(assetDir);
  const downgraded = [];
  const scanned = { totalVtf: 0, alreadyCompatible: 0 };
  if (!existsSync(absDir)) {
    return { schema: PORTING_EXTENSIONS_SCHEMA, scanned, downgraded, ok: true };
  }
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".vtf")) {
        scanned.totalVtf++;
        const raw = readFileSync(full);
        const res = downgradeVtf75Buffer(raw);
        if (res.changed) {
          if (!dryRun) writeFileSync(full, res.buffer);
          downgraded.push({
            path: full.slice(absDir.length + 1).replaceAll("\\", "/"),
            fromVersion: res.fromVersion,
            toVersion: res.toVersion,
          });
        } else {
          scanned.alreadyCompatible++;
        }
      }
    }
  };
  walk(absDir);
  return { schema: PORTING_EXTENSIONS_SCHEMA, scanned, downgraded, ok: true };
}

/**
 * Analyze the real pixel alpha channel of a Source VTF texture (highest mip).
 * Supports RGBA8888 (0), ABGR8888 (1), RGB888 (2), BGR888 (3), BGRA8888 (12),
 * DXT1 (13), DXT3 (14), DXT5 (15), BGRX8888 (16), and DXT1_ONEBITALPHA (20).
 *
 * Mathematical lossless criterion for `$translucent 1` -> `$alphatest 1`:
 *   The texture must contain genuine transparent cutout pixels (`alpha <= 15`)
 *   AND almost no intermediate semi-transparent pixels (`15 < alpha < 240`,
 *   default threshold `midAlphaRatio <= 0.02` to tolerate minor DXT5 edge antialiasing).
 */
export function analyzeVtfAlphaDistribution(vtfBuffer, { maxMidAlphaRatio = 0.02 } = {}) {
  const buf = Buffer.isBuffer(vtfBuffer) ? vtfBuffer : Buffer.from(vtfBuffer);
  if (buf.length < 64 || buf.toString("ascii", 0, 4) !== "VTF\0") {
    return { ok: false, reason: "invalid_vtf_header", isBinaryCutout: false };
  }
  const width = buf.readUInt16LE(16);
  const height = buf.readUInt16LE(18);
  const frames = buf.readUInt16LE(24) || 1;
  const format = buf.readInt32LE(52);
  if (width <= 0 || height <= 0 || width > 8192 || height > 8192) {
    return { ok: false, reason: "invalid_dimensions", isBinaryCutout: false };
  }
  if (frames > 1) {
    return { ok: false, reason: "animated_vtf", width, height, frames, format, isBinaryCutout: false };
  }
  const total = width * height;
  if (format === 2 || format === 3 || format === 16) {
    return {
      ok: true, width, height, format, total,
      transparent: 0, midAlpha: 0, opaque: total,
      transparentRatio: 0, midAlphaRatio: 0, isBinaryCutout: false,
    };
  }

  let mipBytes = -1;
  if (format === 0 || format === 1 || format === 12) mipBytes = total * 4;
  else if (format === 13 || format === 20) mipBytes = dxtLevelBytes(width, height, format);
  else if (format === 14 || format === 15) mipBytes = dxtLevelBytes(width, height, format);
  else return { ok: false, reason: `unsupported_format_${format}`, width, height, format, isBinaryCutout: false };

  let start = -1;
  const range = getVtfImageDataRange(buf);
  if (range) {
    let expectedTotal = 0;
    for (let m = range.mipCount - 1; m >= 0; m--) {
      const mw = Math.max(1, width >> m);
      const mh = Math.max(1, height >> m);
      expectedTotal += (format === 0 || format === 1 || format === 12)
        ? mw * mh * 4
        : dxtLevelBytes(mw, mh, format);
    }
    if (range.imageDataOffset + expectedTotal <= range.imageDataEnd) {
      start = range.imageDataOffset + expectedTotal - mipBytes;
    } else if (range.imageDataEnd - range.imageDataOffset >= mipBytes) {
      start = range.imageDataEnd - mipBytes;
    }
  } else {
    const flags = buf.readUInt32LE(20);
    if ((flags & 0x4000) !== 0) {
      return { ok: false, reason: "cubemap_vtf", width, height, format, isBinaryCutout: false };
    }
    if (buf.length >= 64 + mipBytes) {
      start = buf.length - mipBytes;
    }
  }

  if (start < 0 || start + mipBytes > buf.length) {
    return { ok: false, reason: "truncated_vtf", width, height, format, isBinaryCutout: false };
  }
  let transparent = 0;
  let midAlpha = 0;
  let opaque = 0;
  const tally = (a) => {
    if (a <= 15) transparent++;
    else if (a >= 240) opaque++;
    else midAlpha++;
  };

  if (format === 0 || format === 12) {
    for (let i = 0; i < total; i++) tally(buf[start + i * 4 + 3]);
  } else if (format === 1) {
    for (let i = 0; i < total; i++) tally(buf[start + i * 4]);
  } else if (format === 13 || format === 20) {
    const bw = Math.max(1, Math.ceil(width / 4));
    const bh = Math.max(1, Math.ceil(height / 4));
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const bo = start + (by * bw + bx) * 8;
        const c0 = buf.readUInt16LE(bo);
        const c1 = buf.readUInt16LE(bo + 2);
        const idx = buf.readUInt32LE(bo + 4);
        const hasPunchThrough = (c0 <= c1);
        for (let py = 0; py < 4; py++) {
          for (let px = 0; px < 4; px++) {
            if (bx * 4 + px >= width || by * 4 + py >= height) continue;
            const ci = (idx >> ((py * 4 + px) * 2)) & 3;
            tally(hasPunchThrough && ci === 3 ? 0 : 255);
          }
        }
      }
    }
  } else if (format === 14) {
    const bw = Math.max(1, Math.ceil(width / 4));
    const bh = Math.max(1, Math.ceil(height / 4));
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const bo = start + (by * bw + bx) * 16;
        for (let py = 0; py < 4; py++) {
          const rowWord = buf.readUInt16LE(bo + py * 2);
          for (let px = 0; px < 4; px++) {
            if (bx * 4 + px >= width || by * 4 + py >= height) continue;
            const nibble = (rowWord >> (px * 4)) & 0xf;
            tally(nibble * 17);
          }
        }
      }
    }
  } else if (format === 15) {
    const bw = Math.max(1, Math.ceil(width / 4));
    const bh = Math.max(1, Math.ceil(height / 4));
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        const bo = start + (by * bw + bx) * 16;
        const a0 = buf[bo];
        const a1 = buf[bo + 1];
        const pal = [a0, a1, 0, 0, 0, 0, 0, 0];
        if (a0 > a1) {
          for (let k = 1; k <= 6; k++) pal[k + 1] = Math.round(((7 - k) * a0 + k * a1) / 7);
        } else {
          for (let k = 1; k <= 4; k++) pal[k + 1] = Math.round(((5 - k) * a0 + k * a1) / 5);
          pal[6] = 0;
          pal[7] = 255;
        }
        let bits = 0n;
        for (let k = 0; k < 6; k++) bits |= BigInt(buf[bo + 2 + k]) << BigInt(k * 8);
        for (let py = 0; py < 4; py++) {
          for (let px = 0; px < 4; px++) {
            if (bx * 4 + px >= width || by * 4 + py >= height) continue;
            const p = py * 4 + px;
            tally(pal[Number((bits >> BigInt(p * 3)) & 7n)]);
          }
        }
      }
    }
  }

  const transparentRatio = total > 0 ? transparent / total : 0;
  const midAlphaRatio = total > 0 ? midAlpha / total : 0;
  const isBinaryCutout = transparent > 0 && midAlphaRatio <= maxMidAlphaRatio;
  return {
    ok: true, width, height, format, total,
    transparent, midAlpha, opaque,
    transparentRatio, midAlphaRatio, isBinaryCutout,
  };
}
