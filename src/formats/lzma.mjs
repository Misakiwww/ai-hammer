/**
 * Authoritative Source 1 LZMA stream codec (`src/formats/lzma.mjs`).
 *
 * Leaf format module (zero internal dependencies). Handles Valve BSP/sprp
 * LZMA headers ("LZMA" + uint32 actualSize + uint32 lzmaSize + 5B props + raw stream)
 * via Python stdlib `lzma`, with automatic cross-platform fallback to `7z` / `xz`
 * on hosts without Python (e.g. Windows Store stub exit 9009).
 */
import { spawnSync } from "node:child_process";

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
  // Build standard 13-byte standalone .lzma header (5B props + 8B uncompressed size LE)
  const stdHeader = Buffer.alloc(13);
  buffer.copy(stdHeader, 0, 12, 17);
  stdHeader.writeBigUInt64LE(BigInt(actualSize), 5);
  const stdPayload = Buffer.concat([stdHeader, buffer.subarray(17, 17 + lzmaSize)]);

  // Decode via system python's stdlib lzma (zero npm dependency).
  // Try exact-size FORMAT_ALONE header first (Valve BSP lumps without EOPM),
  // then fall back to unknown-size (0xFFFFFFFFFFFFFFFF) header for EOPM-terminated streams
  // on strict liblzma >=5.4 builds (e.g. Windows Python 3.12+).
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
