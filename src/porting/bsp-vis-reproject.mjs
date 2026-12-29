/**
 * Conservative cross-BSP PVS/PAS visibility reprojection primitive (Source 1 BSP v19/v20/v21).
 *
 * Uses a same-geometry source BSP's valid `LUMP_VISIBILITY` (Lump 4) + `LUMP_LEAFS` (Lump 10)
 * to reconstruct conservative PVS and PAS bitsets for a target BSP whose VVIS collapsed or
 * lost visibility clusters.
 *
 * Safety guarantees:
 *  - Always runs `decompressBspBuffer()` from `src/formats/lzma.mjs` before reading lumps.
 *  - Handles version-dependent `LUMP_LEAFS` stride (`version === 0 ? 56 : 32`).
 *  - Reprojects BOTH PVS and PAS bitsets via bidirectional leaf AABB center + inset corner sampling.
 *  - Writes Lump 4 with O(1) zero-perturbation strategy (in-place when `<= oldLen`, or 4-byte
 *    aligned EOF append when larger) so `LUMP_GAME_LUMP` (Lump 35) absolute file offsets and
 *    all other 62 lumps remain byte-identical and uncorrupted.
 */

import { decompressBspBuffer } from "../formats/lzma.mjs";

const LUMP_VISIBILITY = 4;
const LUMP_LEAFS = 10;
const DVIS_PVS = 0;
const DVIS_PAS = 1;

function readLumpDir(buf, index) {
  const base = 8 + index * 16;
  return {
    fileofs: buf.readInt32LE(base),
    filelen: buf.readInt32LE(base + 4),
    version: buf.readInt32LE(base + 8),
    fourCC: buf.readInt32LE(base + 12),
  };
}

/**
 * Decode a Source 1 RLE-compressed visibility row (PVS or PAS) starting at `offset` in `visBuf`.
 */
export function decodeVisRow(visBuf, offset, numClusters) {
  const rowBytes = Math.ceil(numClusters / 8);
  const out = new Uint8Array(rowBytes);
  if (!visBuf || offset < 0 || offset >= visBuf.length || rowBytes === 0) return out;
  let inPos = offset;
  let outPos = 0;
  while (outPos < rowBytes && inPos < visBuf.length) {
    const b = visBuf[inPos++];
    if (b !== 0) {
      out[outPos++] = b;
    } else {
      if (inPos >= visBuf.length) break;
      const run = visBuf[inPos++];
      outPos += run; // out is already zero-initialized
    }
  }
  return out;
}

/**
 * Encode a visibility bitset row into Source 1 zero-run-length RLE bytes.
 */
export function encodeVisRow(row) {
  const out = [];
  let i = 0;
  while (i < row.length) {
    if (row[i] !== 0) {
      out.push(row[i++]);
    } else {
      let run = 0;
      while (i < row.length && row[i] === 0 && run < 255) {
        run++;
        i++;
      }
      out.push(0, run);
    }
  }
  return Buffer.from(out);
}

function parseBspLeafs(buf) {
  const dir = readLumpDir(buf, LUMP_LEAFS);
  const stride = dir.version === 0 ? 56 : 32;
  const count = dir.filelen > 0 ? Math.floor(dir.filelen / stride) : 0;
  const leafs = [];
  for (let i = 0; i < count; i++) {
    const off = dir.fileofs + i * stride;
    if (off + 24 > buf.length) break;
    const cluster = buf.readInt16LE(off + 4);
    const minX = buf.readInt16LE(off + 8);
    const minY = buf.readInt16LE(off + 10);
    const minZ = buf.readInt16LE(off + 12);
    const maxX = buf.readInt16LE(off + 14);
    const maxY = buf.readInt16LE(off + 16);
    const maxZ = buf.readInt16LE(off + 18);
    leafs.push({
      index: i,
      cluster,
      mins: [minX, minY, minZ],
      maxs: [maxX, maxY, maxZ],
    });
  }
  return { leafs, stride, version: dir.version };
}

function parseVisibilityLump(buf) {
  const dir = readLumpDir(buf, LUMP_VISIBILITY);
  if (dir.filelen < 4 || dir.fileofs < 0 || dir.fileofs + dir.filelen > buf.length) {
    return { numClusters: 0, visBuf: Buffer.alloc(0), offsets: [] };
  }
  const visBuf = buf.subarray(dir.fileofs, dir.fileofs + dir.filelen);
  const numClusters = visBuf.readInt32LE(0);
  if (numClusters <= 0 || 4 + numClusters * 8 > visBuf.length) {
    return { numClusters: 0, visBuf: Buffer.alloc(0), offsets: [] };
  }
  const offsets = new Array(numClusters);
  for (let c = 0; c < numClusters; c++) {
    offsets[c] = [visBuf.readInt32LE(4 + c * 8), visBuf.readInt32LE(4 + c * 8 + 4)];
  }
  return { numClusters, visBuf, offsets };
}

function buildClusterSamplePoints(leafs, numClusters) {
  const clusterPoints = Array.from({ length: numClusters }, () => []);
  const clusterBounds = Array.from({ length: numClusters }, () => null);
  for (const lf of leafs) {
    const c = lf.cluster;
    if (c < 0 || c >= numClusters) continue;
    const [x0, y0, z0] = lf.mins;
    const [x1, y1, z1] = lf.maxs;
    if (!clusterBounds[c]) {
      clusterBounds[c] = { min: [x0, y0, z0], max: [x1, y1, z1] };
    } else {
      const b = clusterBounds[c];
      b.min[0] = Math.min(b.min[0], x0);
      b.min[1] = Math.min(b.min[1], y0);
      b.min[2] = Math.min(b.min[2], z0);
      b.max[0] = Math.max(b.max[0], x1);
      b.max[1] = Math.max(b.max[1], y1);
      b.max[2] = Math.max(b.max[2], z1);
    }
    const cx = (x0 + x1) * 0.5;
    const cy = (y0 + y1) * 0.5;
    const cz = (z0 + z1) * 0.5;
    clusterPoints[c].push([cx, cy, cz]);
    // Inset corners (15% inward) to handle slight leaf-split boundary shifts conservatively
    const dx = (x1 - x0) * 0.35;
    const dy = (y1 - y0) * 0.35;
    const dz = (z1 - z0) * 0.35;
    if (dx > 1 || dy > 1 || dz > 1) {
      clusterPoints[c].push(
        [cx - dx, cy - dy, cz - dz],
        [cx + dx, cy + dy, cz + dz],
        [cx - dx, cy + dy, cz],
        [cx + dx, cy - dy, cz]
      );
    }
  }
  return { clusterPoints, clusterBounds };
}

function pointInLeaf(pt, lf, eps = 1) {
  return (
    pt[0] >= lf.mins[0] - eps &&
    pt[0] <= lf.maxs[0] + eps &&
    pt[1] >= lf.mins[1] - eps &&
    pt[1] <= lf.maxs[1] + eps &&
    pt[2] >= lf.mins[2] - eps &&
    pt[2] <= lf.maxs[2] + eps
  );
}

function findContainingClusters(pt, validLeafs) {
  const found = [];
  for (const lf of validLeafs) {
    if (pointInLeaf(pt, lf, 1)) {
      found.push(lf.cluster);
    }
  }
  return found;
}

function packVisibilityLump(numClusters, pvsRows, pasRows) {
  const headerBytes = 4 + numClusters * 8;
  const header = Buffer.alloc(headerBytes, 0);
  header.writeInt32LE(numClusters, 0);
  const chunks = [header];
  let cursor = headerBytes;

  for (let c = 0; c < numClusters; c++) {
    const pvsEnc = encodeVisRow(pvsRows[c]);
    header.writeInt32LE(cursor, 4 + c * 8 + DVIS_PVS * 4);
    chunks.push(pvsEnc);
    cursor += pvsEnc.length;

    const pasEnc = encodeVisRow(pasRows[c]);
    header.writeInt32LE(cursor, 4 + c * 8 + DVIS_PAS * 4);
    chunks.push(pasEnc);
    cursor += pasEnc.length;
  }
  return Buffer.concat(chunks);
}

/**
 * Conservatively reproject PVS & PAS visibility from `sourceBspBuf` onto `targetBspBuf`.
 *
 * @param {object} params
 * @param {Buffer|Uint8Array} params.sourceBspBuf
 * @param {Buffer|Uint8Array} params.targetBspBuf
 * @returns {{ ok: boolean, outputBspBuf: Buffer, sourceClusters: number, targetClusters: number, visdataBytes: number, writeMode: string, unmappedTargetClusters: number }}
 */
export function reprojectBspVisibilityConservative({ sourceBspBuf, targetBspBuf } = {}) {
  const srcRaw = Buffer.isBuffer(sourceBspBuf) ? sourceBspBuf : Buffer.from(sourceBspBuf || []);
  const dstRaw = Buffer.isBuffer(targetBspBuf) ? targetBspBuf : Buffer.from(targetBspBuf || []);
  if (srcRaw.length < 1036 || srcRaw.toString("ascii", 0, 4) !== "VBSP") {
    throw new Error("VIS_REPROJECT_INVALID_SOURCE_BSP: Source buffer is not a valid VBSP binary");
  }
  if (dstRaw.length < 1036 || dstRaw.toString("ascii", 0, 4) !== "VBSP") {
    throw new Error("VIS_REPROJECT_INVALID_TARGET_BSP: Target buffer is not a valid VBSP binary");
  }

  const srcDecomp = decompressBspBuffer(srcRaw);
  const dstDecomp = decompressBspBuffer(dstRaw);
  const srcBuf = srcDecomp.buffer;
  const dstBuf = dstDecomp.buffer;

  const srcVis = parseVisibilityLump(srcBuf);
  if (srcVis.numClusters <= 0) {
    throw new Error("VIS_REPROJECT_EMPTY_SOURCE_VIS: Source BSP has no valid LUMP_VISIBILITY clusters");
  }

  const srcLeafInfo = parseBspLeafs(srcBuf);
  const dstLeafInfo = parseBspLeafs(dstBuf);
  const srcValidLeafs = srcLeafInfo.leafs.filter((l) => l.cluster >= 0 && l.cluster < srcVis.numClusters);

  let targetClusters = 0;
  for (const l of dstLeafInfo.leafs) {
    if (l.cluster >= targetClusters) targetClusters = l.cluster + 1;
  }
  if (targetClusters <= 0) {
    throw new Error("VIS_REPROJECT_NO_TARGET_CLUSTERS: Target BSP has no valid visibility clusters in LUMP_LEAFS");
  }
  const dstValidLeafs = dstLeafInfo.leafs.filter((l) => l.cluster >= 0 && l.cluster < targetClusters);

  // Decode source PVS & PAS matrices
  const srcPvs = new Array(srcVis.numClusters);
  const srcPas = new Array(srcVis.numClusters);
  for (let sc = 0; sc < srcVis.numClusters; sc++) {
    srcPvs[sc] = decodeVisRow(srcVis.visBuf, srcVis.offsets[sc][DVIS_PVS], srcVis.numClusters);
    srcPas[sc] = decodeVisRow(srcVis.visBuf, srcVis.offsets[sc][DVIS_PAS], srcVis.numClusters);
  }

  // Bidirectional mapping: target cluster <-> source cluster(s)
  const targetToSource = Array.from({ length: targetClusters }, () => new Set());
  const sourceToTarget = Array.from({ length: srcVis.numClusters }, () => new Set());

  const dstSamples = buildClusterSamplePoints(dstValidLeafs, targetClusters);
  for (let tc = 0; tc < targetClusters; tc++) {
    for (const pt of dstSamples.clusterPoints[tc]) {
      for (const sc of findContainingClusters(pt, srcValidLeafs)) {
        targetToSource[tc].add(sc);
        sourceToTarget[sc].add(tc);
      }
    }
  }

  const srcSamples = buildClusterSamplePoints(srcValidLeafs, srcVis.numClusters);
  for (let sc = 0; sc < srcVis.numClusters; sc++) {
    for (const pt of srcSamples.clusterPoints[sc]) {
      for (const tc of findContainingClusters(pt, dstValidLeafs)) {
        targetToSource[tc].add(sc);
        sourceToTarget[sc].add(tc);
      }
    }
  }

  // Build conservative target PVS & PAS rows
  const dstRowBytes = Math.ceil(targetClusters / 8);
  const dstPvs = Array.from({ length: targetClusters }, () => new Uint8Array(dstRowBytes));
  const dstPas = Array.from({ length: targetClusters }, () => new Uint8Array(dstRowBytes));
  let unmappedTargetClusters = 0;

  for (let tc = 0; tc < targetClusters; tc++) {
    // Always self-visible
    dstPvs[tc][tc >> 3] |= 1 << (tc & 7);
    dstPas[tc][tc >> 3] |= 1 << (tc & 7);

    const mappedSrcs = targetToSource[tc];
    if (mappedSrcs.size === 0) {
      // Conservative fallback for unmapped target clusters: mark all clusters visible so nothing disappears
      unmappedTargetClusters++;
      dstPvs[tc].fill(0xff);
      dstPas[tc].fill(0xff);
      const remBits = targetClusters & 7;
      if (remBits !== 0) {
        const tailMask = (1 << remBits) - 1;
        dstPvs[tc][dstRowBytes - 1] &= tailMask;
        dstPas[tc][dstRowBytes - 1] &= tailMask;
      }
      continue;
    }

    for (const sc of mappedSrcs) {
      const pvsRow = srcPvs[sc];
      const pasRow = srcPas[sc];
      for (let scOther = 0; scOther < srcVis.numClusters; scOther++) {
        const byteIdx = scOther >> 3;
        const bitMask = 1 << (scOther & 7);
        const visPvs = (pvsRow[byteIdx] & bitMask) !== 0;
        const visPas = (pasRow[byteIdx] & bitMask) !== 0;
        if (!visPvs && !visPas) continue;
        for (const tcOther of sourceToTarget[scOther]) {
          if (visPvs) dstPvs[tc][tcOther >> 3] |= 1 << (tcOther & 7);
          if (visPas) dstPas[tc][tcOther >> 3] |= 1 << (tcOther & 7);
        }
      }
    }
  }

  // Enforce symmetry conservatively (if A sees B, B sees A)
  for (let a = 0; a < targetClusters; a++) {
    for (let b = a + 1; b < targetClusters; b++) {
      if ((dstPvs[a][b >> 3] & (1 << (b & 7))) !== 0 || (dstPvs[b][a >> 3] & (1 << (a & 7))) !== 0) {
        dstPvs[a][b >> 3] |= 1 << (b & 7);
        dstPvs[b][a >> 3] |= 1 << (a & 7);
      }
      if ((dstPas[a][b >> 3] & (1 << (b & 7))) !== 0 || (dstPas[b][a >> 3] & (1 << (a & 7))) !== 0) {
        dstPas[a][b >> 3] |= 1 << (b & 7);
        dstPas[b][a >> 3] |= 1 << (a & 7);
      }
    }
  }

  const newVisLump = packVisibilityLump(targetClusters, dstPvs, dstPas);
  const oldVisDir = readLumpDir(dstBuf, LUMP_VISIBILITY);

  let outputBspBuf;
  let writeMode;
  if (oldVisDir.fileofs > 0 && oldVisDir.filelen >= newVisLump.length && oldVisDir.fileofs + oldVisDir.filelen <= dstBuf.length) {
    outputBspBuf = Buffer.from(dstBuf);
    outputBspBuf.fill(0, oldVisDir.fileofs, oldVisDir.fileofs + oldVisDir.filelen);
    newVisLump.copy(outputBspBuf, oldVisDir.fileofs);
    outputBspBuf.writeInt32LE(newVisLump.length, 8 + LUMP_VISIBILITY * 16 + 4);
    writeMode = "in_place";
  } else {
    // O(1) zero-perturbation append: never shifts Lump 35 (LUMP_GAME_LUMP) or any other lump offset
    const pad = (4 - (dstBuf.length % 4)) % 4;
    const newOfs = dstBuf.length + pad;
    outputBspBuf = Buffer.concat([dstBuf, Buffer.alloc(pad, 0), newVisLump]);
    outputBspBuf.writeInt32LE(newOfs, 8 + LUMP_VISIBILITY * 16);
    outputBspBuf.writeInt32LE(newVisLump.length, 8 + LUMP_VISIBILITY * 16 + 4);
    writeMode = "eof_append";
  }

  return {
    ok: true,
    outputBspBuf,
    sourceClusters: srcVis.numClusters,
    targetClusters,
    visdataBytes: newVisLump.length,
    writeMode,
    unmappedTargetClusters,
  };
}
