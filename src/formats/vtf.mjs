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

/**
 * 100% bit-exact RGB lossless VTF DXT3(14) / DXT5(15) -> DXT1(13) converter.
 *
 * Leaf pure-Buffer primitive (Blueprint v3 B3 + RS1 + N1). Converts ONLY when:
 *   1. VTF 7.0..7.4, single-frame (`frames === 1`), 2D (`depth === 1`), `w >= 4 && h >= 4`,
 *      not cubemap (`!(flags & 0x4000)`), not SSBUMP (`!(flags & 0x08000000)`), format 14 or 15.
 *   2. Exact mip chain byte span `imageDataOffset + totalBlocks * 16 <= imageDataEnd <= buf.length`.
 *   3. Across ALL `mipCount` levels, ALL `totalBlocks` blocks, and ALL 16 texels (including
 *      non-multiple-of-4 boundary padding texels), decoded integer BC2/BC3 alpha === 255
 *      (using hardware integer floor `Math.floor` so `254` never rounds up to `255`, and
 *      catching `a0 === 255 && a1 === 255 && index === 6` -> `alpha === 0`).
 *   4. Every 8-byte color sub-block satisfies `c0 > c1` (copied verbatim) or `c0 === c1`
 *      (normalized to `indices = 0x00000000` so BC1 1-bit punch-through `index === 3` never fires);
 *      Fail-Closed skips the entire VTF if any block has `c0 < c1`.
 *   5. Preserves `[0, imageDataOffset)` (headerSize & lowRes DXT1 thumbnail) and trailing suffix
 *      `[imageDataOffset + totalBlocks * 16, buf.length)` (padding & VTF_RSRC_SHEET / KVD data),
 *      shifts trailing non-inline resource offsets by `-(totalBlocks * 8)`, strips `'CRC'`
 *      (`0x43, 0x52, 0x43`) entry in-place without changing `headerSize`, updates format to `13`,
 *      and clears `ONEBITALPHA (0x1000) | EIGHTBITALPHA (0x2000) | HINT_DXT5 (0x0020)`.
 */
export function convertOpaqueDxtToDxt1Lossless(vtfBuffer) {
  if (!(vtfBuffer instanceof Uint8Array) || vtfBuffer.length < 64) {
    return { changed: false, reason: "invalid_buffer", bytesSaved: 0, buffer: vtfBuffer };
  }
  const b = Buffer.isBuffer(vtfBuffer) ? vtfBuffer : Buffer.from(vtfBuffer);
  if (b.toString("ascii", 0, 4) !== "VTF\0") {
    return { changed: false, reason: "invalid_vtf_magic", bytesSaved: 0, buffer: b };
  }
  const info = getVtfImageDataRange(b, { allowAnimated: false });
  if (!info) {
    return { changed: false, reason: "unsupported_vtf_layout", bytesSaved: 0, buffer: b };
  }
  const { verMaj, verMin, headerSize, w, h, flags, frames, fmtId, mipCount, imageDataOffset, imageDataEnd } = info;
  if (verMaj !== 7 || verMin > 4 || headerSize < 64) {
    return { changed: false, reason: "unsupported_vtf_version", bytesSaved: 0, buffer: b };
  }
  if (fmtId !== 14 && fmtId !== 15) {
    return { changed: false, reason: "not_dxt3_or_dxt5", bytesSaved: 0, buffer: b };
  }
  if (w < 4 || h < 4 || w > 8192 || h > 8192 || frames !== 1) {
    return { changed: false, reason: "dimensions_below_4x4_or_animated", bytesSaved: 0, buffer: b };
  }
  if ((flags & 0x4000) !== 0 || (flags & 0x08000000) !== 0) {
    return { changed: false, reason: "envmap_or_ssbump_protected", bytesSaved: 0, buffer: b };
  }

  let totalBlocks = 0;
  for (let m = mipCount - 1; m >= 0; m--) {
    const mw = Math.max(1, w >> m);
    const mh = Math.max(1, h >> m);
    totalBlocks += Math.max(1, (mw + 3) >> 2) * Math.max(1, (mh + 3) >> 2);
  }
  const oldImgBytes = totalBlocks * 16;
  const newImgBytes = totalBlocks * 8;
  const deltaBytes = oldImgBytes - newImgBytes;
  if (totalBlocks <= 0 || imageDataOffset + oldImgBytes > imageDataEnd || imageDataEnd > b.length) {
    return { changed: false, reason: "image_data_bounds_mismatch", bytesSaved: 0, buffer: b };
  }

  if (verMin >= 3) {
    const numRes = b.readUInt32LE(68);
    if (80 + numRes * 8 > headerSize || headerSize > imageDataOffset) {
      return { changed: false, reason: "corrupt_resource_directory", bytesSaved: 0, buffer: b };
    }
    for (let i = 0; i < numRes; i++) {
      const ro = 80 + i * 8;
      const rFlags = b[ro + 3];
      const rOff = b.readUInt32LE(ro + 4);
      if ((rFlags & 0x02) === 0 && rOff > imageDataOffset && rOff < imageDataOffset + oldImgBytes) {
        return { changed: false, reason: "overlapping_resource_offset", bytesSaved: 0, buffer: b };
      }
    }
  }

  const dxt1Payload = Buffer.allocUnsafe(newImgBytes);
  const pal = new Uint8Array(8);
  for (let bi = 0; bi < totalBlocks; bi++) {
    const srcOff = imageDataOffset + bi * 16;
    if (fmtId === 14) {
      // DXT3: 64-bit explicit 4-bit alpha must be all 0xF (15 * 17 === 255)
      if (b.readUInt32LE(srcOff) !== 0xffffffff || b.readUInt32LE(srcOff + 4) !== 0xffffffff) {
        return { changed: false, reason: "non_opaque_dxt3_alpha", bytesSaved: 0, buffer: b };
      }
    } else {
      // DXT5: decode full 8-entry integer BC3 LUT and verify all 16 3-bit indices === 255
      const a0 = b[srcOff];
      const a1 = b[srcOff + 1];
      if (a0 < 255 && a1 < 255) {
        return { changed: false, reason: "non_opaque_dxt5_endpoints", bytesSaved: 0, buffer: b };
      }
      pal[0] = a0;
      pal[1] = a1;
      if (a0 > a1) {
        for (let k = 1; k <= 6; k++) pal[k + 1] = Math.floor(((7 - k) * a0 + k * a1) / 7);
      } else {
        for (let k = 1; k <= 4; k++) pal[k + 1] = Math.floor(((5 - k) * a0 + k * a1) / 5);
        pal[6] = 0;
        pal[7] = 255;
      }
      const lo24 = b[srcOff + 2] | (b[srcOff + 3] << 8) | (b[srcOff + 4] << 16);
      const hi24 = b[srcOff + 5] | (b[srcOff + 6] << 8) | (b[srcOff + 7] << 16);
      for (let p = 0; p < 8; p++) {
        if (pal[(lo24 >> (p * 3)) & 7] !== 255 || pal[(hi24 >> (p * 3)) & 7] !== 255) {
          return { changed: false, reason: "non_opaque_dxt5_texel", bytesSaved: 0, buffer: b };
        }
      }
    }

    const c0 = b.readUInt16LE(srcOff + 8);
    const c1 = b.readUInt16LE(srcOff + 10);
    if (c0 < c1) {
      return { changed: false, reason: "c0_lt_c1_bc1_incompatible", bytesSaved: 0, buffer: b };
    }
    const dstOff = bi * 8;
    dxt1Payload.writeUInt16LE(c0, dstOff);
    dxt1Payload.writeUInt16LE(c1, dstOff + 2);
    if (c0 === c1) {
      dxt1Payload.writeUInt32LE(0x00000000, dstOff + 4);
    } else {
      dxt1Payload.writeUInt32LE(b.readUInt32LE(srcOff + 12), dstOff + 4);
    }
  }

  const prefix = Buffer.from(b.subarray(0, imageDataOffset));
  const suffix = b.subarray(imageDataOffset + oldImgBytes);

  // Patch VTF header fields on prefix copy (never mutating headerSize at offset 12)
  const cleanFlags = (flags & ~(0x1000 | 0x2000 | 0x0020)) >>> 0;
  prefix.writeUInt32LE(cleanFlags, 20);
  prefix.writeInt32LE(13, 52); // IMAGE_FORMAT_DXT1

  if (verMin >= 3) {
    const numRes = prefix.readUInt32LE(68);
    const keptEntries = [];
    for (let i = 0; i < numRes; i++) {
      const ro = 80 + i * 8;
      const t0 = prefix[ro], t1 = prefix[ro + 1], t2 = prefix[ro + 2];
      const rFlags = prefix[ro + 3];
      let rOff = prefix.readUInt32LE(ro + 4);
      // Strip stale 'CRC' (0x43, 0x52, 0x43) entry while keeping headerSize untouched
      if (t0 === 0x43 && t1 === 0x52 && t2 === 0x43) {
        continue;
      }
      if ((rFlags & 0x02) === 0 && rOff >= imageDataOffset + oldImgBytes) {
        rOff -= deltaBytes;
      }
      const entryBuf = Buffer.allocUnsafe(8);
      entryBuf[0] = t0;
      entryBuf[1] = t1;
      entryBuf[2] = t2;
      entryBuf[3] = rFlags;
      entryBuf.writeUInt32LE(rOff >>> 0, 4);
      keptEntries.push(entryBuf);
    }
    prefix.fill(0, 80, 80 + numRes * 8);
    for (let i = 0; i < keptEntries.length; i++) {
      keptEntries[i].copy(prefix, 80 + i * 8);
    }
    prefix.writeUInt32LE(keptEntries.length, 68);
  }

  const out = Buffer.concat([prefix, dxt1Payload, suffix]);
  return {
    changed: true,
    fromFormat: fmtId === 14 ? "DXT3" : "DXT5",
    toFormat: "DXT1",
    totalBlocks,
    bytesSaved: b.length - out.length,
    buffer: out,
  };
}
