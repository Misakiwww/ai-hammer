/**
 * Authoritative Source 1 LZMA stream codec (`src/formats/lzma.mjs`).
 *
 * Leaf format module (zero internal dependencies). Handles Valve BSP/sprp
 * LZMA headers ("LZMA" + uint32 actualSize + uint32 lzmaSize + 5B props + raw stream)
 * via Python stdlib `lzma`, with automatic cross-platform fallback to `7z` / `xz`
 * on hosts without Python (e.g. Windows Store stub exit 9009).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Shared single-source decoder for a standard 13-byte `.lzma` standalone payload
 * (5B LZMA properties + 8B uncompressed size LE + raw LZMA stream).
 */
function decodeStandaloneLzma(stdPayload, actualSize) {
  const pyCode = [
    "import sys, lzma",
    "raw = sys.stdin.buffer.read()",
    "try:",
    "    out = lzma.LZMADecompressor(format=lzma.FORMAT_ALONE).decompress(raw)",
    "except lzma.LZMAError:",
    "    out = lzma.LZMADecompressor(format=lzma.FORMAT_ALONE).decompress(raw[:5] + b'\\xff'*8 + raw[13:])",
    `sys.stdout.buffer.write(out[:${actualSize}])`,
  ].join("\n");
  let lastRes = null;
  const maxBuf = Math.max(actualSize + 1024, 32 * 1024 * 1024);
  for (const bin of ["python", "python3"]) {
    const res = spawnSync(bin, ["-c", pyCode], { input: stdPayload, maxBuffer: maxBuf, windowsHide: true });
    if (!res.error) {
      lastRes = res;
      if (res.status === 0 && res.stdout && res.stdout.length === actualSize) {
        return { ok: true, actualSize, data: res.stdout };
      }
    }
  }
  // Fallback 2: 7z / xz native LZMA stream decoders (covers Windows hosts without Python)
  for (const [bin, args] of [["7z", ["x", "-tlzma", "-si", "-so"]], ["xz", ["-dc", "--format=lzma"]]]) {
    const res = spawnSync(bin, args, { input: stdPayload, maxBuffer: maxBuf, windowsHide: true });
    if (!res.error) {
      lastRes = res;
      if (res.status === 0 && res.stdout && res.stdout.length >= actualSize) {
        return { ok: true, actualSize, data: res.stdout.subarray(0, actualSize) };
      }
    }
  }
  const stderr = lastRes?.stderr ? String(lastRes.stderr).trim().slice(0, 160) : "";
  return {
    ok: false,
    error: `LZMA_DECOMPRESS_FAILED (status=${lastRes?.status ?? "ENOENT"}, got=${lastRes?.stdout?.length ?? 0}, expected=${actualSize}${stderr ? `, stderr=${stderr}` : ""})`,
    data: null,
  };
}

/**
 * Decompress a Valve Source 1 LZMA payload (header: "LZMA" + uint32 actualSize
 * + uint32 lzmaSize + 5-byte LZMA properties + raw stream).
 * Returns `{ ok: boolean, actualSize?: number, data: Buffer | null, error?: string }`.
 */
export function decompressSourceLzma(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 17 || buffer.toString("ascii", 0, 4) !== "LZMA") {
    return { ok: false, error: "NOT_SOURCE_LZMA_HEADER", data: null };
  }
  const actualSize = buffer.readUInt32LE(4);
  const lzmaSize = buffer.readUInt32LE(8);
  if (17 + lzmaSize > buffer.length || actualSize > 128 * 1024 * 1024) {
    return { ok: false, error: "INVALID_LZMA_BOUNDS", data: null };
  }
  const stdHeader = Buffer.alloc(13);
  buffer.copy(stdHeader, 0, 12, 17);
  stdHeader.writeBigUInt64LE(BigInt(actualSize), 5);
  const stdPayload = Buffer.concat([stdHeader, buffer.subarray(17, 17 + lzmaSize)]);
  return decodeStandaloneLzma(stdPayload, actualSize);
}

/**
 * Decompress a PKWARE APPNOTE 5.8.8 ZIP method 14 (LZMA) entry payload:
 * 2B LZMA SDK version + 2B propSize (5) + 5B LZMA properties + raw LZMA stream.
 */
export function decompressZipLzmaEntry(compData, uncompressedSize) {
  if (!Buffer.isBuffer(compData) || compData.length < 9) {
    return { ok: false, error: "INVALID_ZIP_LZMA_HEADER", data: null };
  }
  const propSize = compData.readUInt16LE(2);
  if (propSize !== 5 || 4 + propSize > compData.length || uncompressedSize < 0 || uncompressedSize > 128 * 1024 * 1024) {
    return { ok: false, error: `INVALID_ZIP_LZMA_PROPS (propSize=${propSize})`, data: null };
  }
  const stdHeader = Buffer.alloc(13);
  compData.copy(stdHeader, 0, 4, 9);
  stdHeader.writeBigUInt64LE(BigInt(uncompressedSize), 5);
  const stdPayload = Buffer.concat([stdHeader, compData.subarray(9)]);
  return decodeStandaloneLzma(stdPayload, uncompressedSize);
}

/**
 * Returns true only when a normalized lowercase forward-slash ZIP/pakfile entry
 * path is safe to materialize beneath an extraction directory on Windows & POSIX.
 * Rejects drive-letter absolute paths (e.g. `c:/...`), illegal Windows filename
 * characters, control bytes, empty paths, and `..` traversal segments.
 */
export function isSafePakRelativePath(norm) {
  if (!norm || typeof norm !== "string") return false;
  if (norm.startsWith("/") || norm.endsWith("/")) return false;
  if (/^[a-z]:/i.test(norm)) return false;
  if (/[:<>"|?*\x00-\x1f]/.test(norm)) return false;
  const parts = norm.split("/");
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return false;
  return true;
}

/**
 * Fast single-process batch extractor for ZIP archives containing method-14 (LZMA)
 * entries (common in `bspzip -repack -compress` BSP pakfiles). Uses `7z` first,
 * falling back to Python stdlib `zipfile`. Returns extracted file list with
 * normalized lowercase forward-slash relative paths written to `outDir`.
 */
export function extractLzmaZipArchiveToDir(zipBuffer, outDir) {
  const absOut = path.resolve(outDir);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-pak-"));
  const zipPath = path.join(tmpRoot, "pak.zip");
  const stageDir = path.join(tmpRoot, "stage");
  try {
    fs.writeFileSync(zipPath, zipBuffer);
    fs.mkdirSync(stageDir, { recursive: true });
    let extractedOk = false;
    const sevenZ = spawnSync("7z", ["x", "-y", `-o${stageDir}`, zipPath], { windowsHide: true });
    if (!sevenZ.error && sevenZ.status === 0) {
      extractedOk = true;
    } else {
      const pyScript = "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])";
      for (const bin of ["python", "python3"]) {
        const py = spawnSync(bin, ["-c", pyScript, zipPath, stageDir], { windowsHide: true });
        if (!py.error && py.status === 0) {
          extractedOk = true;
          break;
        }
      }
    }
    if (!extractedOk) {
      return { ok: false, error: "BATCH_ZIP_LZMA_UNAVAILABLE", entries: [], writtenCount: 0 };
    }
    const entries = [];
    let writtenCount = 0;
    function walk(dir) {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, item.name);
        if (item.isDirectory()) {
          walk(full);
          continue;
        }
        const rel = path.relative(stageDir, full).replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
        if (!isSafePakRelativePath(rel)) continue;
        const target = path.resolve(absOut, rel);
        const checkRel = path.relative(absOut, target);
        if (!checkRel || checkRel.startsWith("..") || path.isAbsolute(checkRel)) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(full, target);
        const stat = fs.statSync(target);
        entries.push({ path: rel, bytes: stat.size });
        writtenCount++;
      }
    }
    walk(stageDir);
    return { ok: true, entries, writtenCount };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {}
  }
}

const BSP_HEADER_BYTES = 1036;
const BSP_LUMP_COUNT = 64;
const LUMP_GAME_LUMP = 35;
const LUMP_PAKFILE = 40;

/**
 * Decompress any LZMA-compressed standard lumps inside a Source 1 VBSP buffer,
 * returning an uncompressed in-memory VBSP buffer with 4-byte aligned lumps and
 * relocated `LUMP_GAME_LUMP` sub-lump absolute file offsets.
 *
 * When the input BSP has no LZMA-compressed standard lumps, returns the original
 * Buffer directly with zero copy (`decompressedLumps: 0`).
 */
export function decompressBspBuffer(bytes) {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < BSP_HEADER_BYTES || buf.toString("ascii", 0, 4) !== "VBSP") {
    return { ok: true, buffer: buf, decompressedLumps: 0 };
  }

  const lumps = [];
  let compressedCount = 0;
  for (let i = 0; i < BSP_LUMP_COUNT; i++) {
    const o = 8 + i * 16;
    const fileofs = buf.readInt32LE(o);
    const filelen = buf.readInt32LE(o + 4);
    const version = buf.readInt32LE(o + 8);
    const fourCC = buf.readInt32LE(o + 12);
    const validBounds = fileofs >= 0 && filelen > 0 && fileofs + filelen <= buf.length;
    const isLzma =
      i !== LUMP_GAME_LUMP &&
      i !== LUMP_PAKFILE &&
      validBounds &&
      filelen >= 17 &&
      buf.toString("ascii", fileofs, fileofs + 4) === "LZMA";
    if (isLzma) compressedCount++;
    lumps.push({ index: i, fileofs, filelen, version, fourCC, isLzma, validBounds });
  }

  if (compressedCount === 0) {
    return { ok: true, buffer: buf, decompressedLumps: 0 };
  }

  const payloads = new Array(BSP_LUMP_COUNT).fill(null);
  let totalSize = BSP_HEADER_BYTES;
  for (const l of lumps) {
    if (!l.validBounds || l.filelen <= 0) continue;
    let payload;
    if (l.isLzma) {
      const dec = decompressSourceLzma(buf.subarray(l.fileofs, l.fileofs + l.filelen));
      if (!dec.ok || !dec.data) {
        return {
          ok: false,
          buffer: null,
          decompressedLumps: 0,
          error: `BSP lump ${l.index} LZMA decompress failed: ${dec.error}`,
        };
      }
      payload = dec.data;
    } else if (l.index === LUMP_GAME_LUMP) {
      payload = Buffer.from(buf.subarray(l.fileofs, l.fileofs + l.filelen));
    } else {
      payload = buf.subarray(l.fileofs, l.fileofs + l.filelen);
    }
    const newOfs = (totalSize + 3) & ~3;
    payloads[l.index] = {
      data: payload,
      newOfs,
      oldOfs: l.fileofs,
      version: l.version,
      fourCC: l.isLzma ? 0 : l.fourCC,
    };
    totalSize = newOfs + payload.length;
  }

  const out = Buffer.alloc(totalSize);
  buf.copy(out, 0, 0, BSP_HEADER_BYTES);
  for (let i = 0; i < BSP_LUMP_COUNT; i++) {
    const p = payloads[i];
    const hdrOfs = 8 + i * 16;
    if (!p) {
      out.writeInt32LE(0, hdrOfs);
      out.writeInt32LE(0, hdrOfs + 4);
      out.writeInt32LE(lumps[i].version, hdrOfs + 8);
      out.writeInt32LE(0, hdrOfs + 12);
      continue;
    }
    if (i === LUMP_GAME_LUMP && p.data.length >= 4) {
      const delta = p.newOfs - p.oldOfs;
      const glCount = p.data.readInt32LE(0);
      if (delta !== 0 && glCount > 0 && glCount <= 128 && 4 + glCount * 16 <= p.data.length) {
        for (let k = 0; k < glCount; k++) {
          const entryOfs = 4 + k * 16;
          const subOfs = p.data.readInt32LE(entryOfs + 8);
          if (subOfs > 0) {
            p.data.writeInt32LE(subOfs + delta, entryOfs + 8);
          }
        }
      }
    }
    p.data.copy(out, p.newOfs);
    out.writeInt32LE(p.newOfs, hdrOfs);
    out.writeInt32LE(p.data.length, hdrOfs + 4);
    out.writeInt32LE(p.version, hdrOfs + 8);
    out.writeInt32LE(p.fourCC, hdrOfs + 12);
  }

  return { ok: true, buffer: out, decompressedLumps: compressedCount };
}
