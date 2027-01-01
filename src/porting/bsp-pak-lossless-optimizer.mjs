/**
 * Blueprint v3 Red-Team-Approved Lossless BSP LUMP_PAKFILE Optimizer & 63-Lump
 * Cryptographic Invariance Engine (`src/porting/bsp-pak-lossless-optimizer.mjs`).
 *
 * Guarantees:
 *  - Zero VBSP/VVIS/VRAD recompile: 100% of the 62 regular non-pak lumps AND
 *    all non-zero Lump 35 (`sprp`/`dprp`) decoded sub-lumps are cryptographically
 *    verified bit-for-bit identical before vs after optimization (`computeBspNonPak63DecodedDigest`).
 *  - AppId-4000 First-Hit deduplication strictly restricted to the 6 immutable official
 *    VPKs (zero local loose files in allowlist), mandatory `cstrike_pak_dir.vpk` presence
 *    check, full `conflictVeto` across `cstrike`, `fallbacks`, `content_hl2/cstrike`, and
 *    local loose directories, full SHA-256 payload verification, and model-stem All-or-Nothing atomicity.
 *  - Same-pak `.dx90.vtx` (`version === 7`, `checkSum` at offset 16 === `.mdl`/`.vvd` `checksum`
 *    at offset 8) verification before pruning `.dx80.vtx` / `.sw.vtx` / `.xbox.vtx`.
 *  - Active Forward Seed Queue fixed-point transitive closure (`skyname` 12-face + `skybox/**`,
 *    `LUMP_TEXDATA_STRING_DATA` + `stripBspCubemapPatchMaterial`, Lump 35 `sprp`/`dprp`,
 *    `LUMP_ENTITIES`, exempted directories, stock VPK reverse refs, and reverse-substring fuse).
 *  - Pure-Buffer lossless MP3 leading ID3v2/cover stripping (`stripMp3MetadataLossless`) and
 *    full-mount `Patch/include`-verified opaque `DXT3/DXT5 -> DXT1` (`convertOpaqueDxtToDxt1Lossless`,
 *    requiring `referencingVmts.length >= 1`).
 */
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripMp3MetadataLossless } from "../formats/audio.mjs";
import {
  decodePakZipAllEntriesInMemory,
  decompressSourceLzma,
  isSafePakRelativePath,
} from "../formats/lzma.mjs";
import { MDL_MIN_HEADER_BYTES } from "../formats/mdl.mjs";
import { convertOpaqueDxtToDxt1Lossless } from "../formats/vtf.mjs";
import { stripBspCubemapPatchMaterial } from "../source-bsp-decompile.mjs";
import { isCsgoDeadPakAsset } from "../source-porting-pipeline.mjs";
import { discoverSteamLibraries, resolveGameSubpath } from "../steam-paths.mjs";

export const PAK_LOSSLESS_OPT_RECEIPT_SCHEMA = "ai-hammer-pak-lossless-opt-v1";

const APPID_4000_OFFICIAL_VPKS = Object.freeze([
  "garrysmod/garrysmod_dir.vpk",
  "sourceengine/hl2_textures_dir.vpk",
  "sourceengine/hl2_sound_vo_english_dir.vpk",
  "sourceengine/hl2_sound_misc_dir.vpk",
  "sourceengine/hl2_misc_dir.vpk",
  "platform/platform_misc_dir.vpk",
]);

const GMOD_EXTRA_CONFLICT_VPKS = Object.freeze([
  "garrysmod/fallbacks_dir.vpk",
  "sourceengine/content_hl2_dir.vpk",
  "sourceengine/content_cstrike_dir.vpk",
]);

const ALLOWED_OPAQUE_DXT1_SHADERS = new Set([
  "lightmappedgeneric",
  "vertexlitgeneric",
]);

const ALPHA_SENSITIVE_VMT_RE =
  /\$(?:translucent|alphatest|alpha|vertexalpha|distancealpha|selfillum\w*|basealphaenvmapmask|basemapalphaphongmask|normalmapalphaenvmapmask|blendmodulatetexture|phong\w*|rimmask|ssbump|decal|envmapmask|detailblendmode)\b/i;

const VMT_REF_KEYS_RE =
  /["'\s]\$(?:basetexture\d*|hdrbasetexture|hdrcompressedtexture|envmap|bumpmap\d*|normalmap|envmapmask|detail|lightwarptexture|colorwarptexture|phongexponenttexture|ambientoccltexture|blendmodulatetexture|selfillummask|tintmasktexture|emissiveblend\w*|flowmap|flow_noise_texture|dudvmap|iris|corneatexture|fallbackmaterial|bottommaterial|underwateroverlay|refracttinttexture|animatedtexturevar|texturescrollvar)?["']?\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"{}]+))/gi;

const VMT_INCLUDE_RE = /\binclude\b\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"{}]+))/gi;

const SOUND_MODIFIER_PREFIX_RE = /^[*#@><^)$!?~+]+/;

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

export function crc32Uint(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function normalizePakPath(raw) {
  let s = String(raw || "").trim().replaceAll("\\", "/");
  while (s.includes("//")) s = s.replaceAll("//", "/");
  return s.replace(/^\/+/, "").toLowerCase();
}

function normalizeMaterialRef(raw) {
  let s = normalizePakPath(raw);
  if (!s || s.startsWith("$") || s === "env_cubemap") return null;
  while (s.startsWith("materials/materials/")) s = s.slice("materials/".length);
  if (s.startsWith("materials/")) s = s.slice("materials/".length);
  s = s.replace(/\.(vmt|vtf|spr)$/i, "");
  return s || null;
}

/**
 * Build a 4-byte-aligned STORED (method 0) PKWARE ZIP archive buffer from `{ name, data }[]`.
 */
export function buildStoredPakZip(entries) {
  if (entries.length > 65534) {
    throw new Error(`PAK_ZIP_TOO_MANY_ENTRIES: ${entries.length} exceeds 16-bit ZIP EOCD limit 65534`);
  }
  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data);
    const crc = crc32Uint(data);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0, 6);  // flags
    lfh.writeUInt16LE(0, 8);  // method 0 = STORED
    lfh.writeUInt16LE(0, 10); // time
    lfh.writeUInt16LE(0x21, 12); // date 1980-01-01
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localOff = offset;
    localChunks.push(lfh, nameBuf, data);
    offset += 30 + nameBuf.length + data.length;
    if (offset > 0x7fffffff) {
      throw new Error(`PAK_ZIP_OVERFLOW_2GB: STORED pakfile exceeded 2 GiB (${offset})`);
    }

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10); // STORED
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x21, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(localOff, 42);
    cdChunks.push(cdh, nameBuf);
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function decodeRegularLump(bspBuf, lumpIndex) {
  const base = 8 + lumpIndex * 16;
  const fileofs = bspBuf.readInt32LE(base);
  const filelen = bspBuf.readInt32LE(base + 4);
  const version = bspBuf.readInt32LE(base + 8);
  if (filelen === 0) {
    return { lumpIndex, version, decodedLen: 0, data: Buffer.alloc(0) };
  }
  if (fileofs < 1036 || filelen < 0 || fileofs + filelen > bspBuf.length) {
    throw new Error(`BSP_LUMP_OUT_OF_BOUNDS: Lump ${lumpIndex} (ofs=${fileofs}, len=${filelen}, bsp=${bspBuf.length})`);
  }
  const raw = bspBuf.subarray(fileofs, fileofs + filelen);
  if (raw.length >= 17 && raw.toString("ascii", 0, 4) === "LZMA") {
    const dec = decompressSourceLzma(raw);
    if (!dec.ok || !Buffer.isBuffer(dec.data)) {
      throw new Error(`BSP_LUMP_LZMA_DECODE_FAILED: Lump ${lumpIndex}: ${dec.error}`);
    }
    return { lumpIndex, version, decodedLen: dec.data.length, data: dec.data };
  }
  return { lumpIndex, version, decodedLen: raw.length, data: raw };
}

/**
 * Decode Lump 35 (`LUMP_GAME_LUMP`) and return every non-zero sub-lump (`sprp`, `dprp`, etc.)
 * with strict bounds & `GAMELUMPFLAG_COMPRESSED (flags & 1)` LZMA decompression checks (B6).
 */
export function decodeBspGameLumpSubLumps(bspBuf) {
  const base = 8 + 35 * 16;
  const gOfs = bspBuf.readInt32LE(base);
  const gLen = bspBuf.readInt32LE(base + 4);
  const gVer = bspBuf.readInt32LE(base + 8);
  if (gLen === 0) {
    return { version: gVer, subLumps: [] };
  }
  if (gOfs < 1036 || gLen < 4 || gOfs + gLen > bspBuf.length) {
    throw new Error(`BSP_GAMELUMP_OUT_OF_BOUNDS: ofs=${gOfs}, len=${gLen}`);
  }
  const rawSlice = bspBuf.subarray(gOfs, gOfs + gLen);
  let dirBuf = rawSlice;
  let topDecompressed = false;
  if (rawSlice.length >= 17 && rawSlice.toString("ascii", 0, 4) === "LZMA") {
    const dec = decompressSourceLzma(rawSlice);
    if (!dec.ok || !dec.data) throw new Error(`BSP_GAMELUMP_TOP_LZMA_FAIL: ${dec.error}`);
    dirBuf = dec.data;
    topDecompressed = true;
  }

  const glCount = dirBuf.readInt32LE(0);
  if (glCount < 0 || glCount > 64 || 4 + glCount * 16 > dirBuf.length) {
    throw new Error(`BSP_GAMELUMP_INVALID_COUNT: count=${glCount}, dirLen=${dirBuf.length}`);
  }

  const subLumps = [];
  for (let i = 0; i < glCount; i++) {
    const eo = 4 + i * 16;
    const id = dirBuf.readInt32LE(eo);
    const flags = dirBuf.readUInt16LE(eo + 4);
    const version = dirBuf.readUInt16LE(eo + 6);
    const subOfs = dirBuf.readInt32LE(eo + 8);
    const subLen = dirBuf.readInt32LE(eo + 12);
    if (id === 0) continue; // bspzip -repack trailing sentinel entry
    if (subLen === 0) {
      subLumps.push({ id, version, decodedLen: 0, data: Buffer.alloc(0) });
      continue;
    }

    let relOfs;
    if (topDecompressed) {
      relOfs = (subOfs >= gOfs && subOfs - gOfs < dirBuf.length) ? (subOfs - gOfs) : subOfs;
    } else {
      if (subOfs < gOfs || subOfs >= gOfs + gLen) {
        throw new Error(`BSP_GAMELUMP_SUB_ESCAPE: id=0x${id.toString(16)} subOfs=${subOfs} outside [${gOfs}, ${gOfs + gLen})`);
      }
      relOfs = subOfs - gOfs;
    }

    if ((flags & 1) !== 0) {
      if (relOfs < 4 + glCount * 16 || relOfs + 17 > dirBuf.length) {
        throw new Error(`BSP_GAMELUMP_COMP_HEADER_OOB: id=0x${id.toString(16)} relOfs=${relOfs}`);
      }
      if (dirBuf.toString("ascii", relOfs, relOfs + 4) !== "LZMA") {
        throw new Error(`BSP_GAMELUMP_COMP_MAGIC_MISSING: id=0x${id.toString(16)}`);
      }
      const actualSize = dirBuf.readUInt32LE(relOfs + 4);
      const lzmaSize = dirBuf.readUInt32LE(relOfs + 8);
      if (relOfs + 17 + lzmaSize > dirBuf.length) {
        throw new Error(`BSP_GAMELUMP_COMP_STREAM_ESCAPE: id=0x${id.toString(16)} end=${relOfs + 17 + lzmaSize} > ${dirBuf.length}`);
      }
      if (actualSize !== subLen) {
        throw new Error(`BSP_GAMELUMP_COMP_LEN_MISMATCH: id=0x${id.toString(16)} actual=${actualSize} != filelen=${subLen}`);
      }
      const dec = decompressSourceLzma(dirBuf.subarray(relOfs, relOfs + 17 + lzmaSize));
      if (!dec.ok || !dec.data || dec.data.length !== subLen) {
        throw new Error(`BSP_GAMELUMP_COMP_DECODE_FAIL: id=0x${id.toString(16)} ${dec.error || "len mismatch"}`);
      }
      subLumps.push({ id, version, decodedLen: dec.data.length, data: dec.data });
    } else {
      if (relOfs < 4 + glCount * 16 || relOfs + subLen > dirBuf.length) {
        throw new Error(`BSP_GAMELUMP_RAW_ESCAPE: id=0x${id.toString(16)} end=${relOfs + subLen} > ${dirBuf.length}`);
      }
      let subData = dirBuf.subarray(relOfs, relOfs + subLen);
      if (subData.length >= 17 && subData.toString("ascii", 0, 4) === "LZMA") {
        const dec = decompressSourceLzma(subData);
        if (!dec.ok || !dec.data) throw new Error(`BSP_GAMELUMP_IMPLICIT_LZMA_FAIL: ${dec.error}`);
        subData = dec.data;
      }
      subLumps.push({ id, version, decodedLen: subData.length, data: subData });
    }
  }
  return { version: gVer, subLumps };
}

/**
 * Compute the canonical SHA-256 digest across all 63 non-pak lumps (62 regular lumps +
 * Lump 35 decoded sub-lumps) so both the optimizer and `verify-flow-gate.mjs` can
 * cryptographically prove 0 bytes of geometry, lighting, PVS, entities, overlays, or
 * static props changed (B6 + B7).
 */
export function computeBspNonPak63DecodedDigest(bspBuf) {
  if (!Buffer.isBuffer(bspBuf) || bspBuf.length < 1036 || bspBuf.toString("ascii", 0, 4) !== "VBSP") {
    throw new Error("INVALID_VBSP_HEADER: Buffer is not a valid Source VBSP binary");
  }
  const bspVersion = bspBuf.readInt32LE(4);
  const master = crypto.createHash("sha256");
  master.update(`VBSP:v=${bspVersion}\n`);
  const perLump = [];

  for (let i = 0; i < 64; i++) {
    if (i === 40) continue;
    if (i === 35) {
      const gl = decodeBspGameLumpSubLumps(bspBuf);
      const subSummary = gl.subLumps.map((s) => ({
        id: s.id,
        version: s.version,
        decodedLen: s.decodedLen,
        sha256: sha256Hex(s.data),
      }));
      const line = `L35:v=${gl.version}:subs=${subSummary.map((s) => `${s.id}@${s.version}:${s.decodedLen}:${s.sha256}`).join(",")}\n`;
      master.update(line);
      perLump.push({ lump: 35, version: gl.version, subLumps: subSummary });
    } else {
      const dec = decodeRegularLump(bspBuf, i);
      const h = sha256Hex(dec.data);
      const line = `L${i}:v=${dec.version}:len=${dec.decodedLen}:sha=${h}\n`;
      master.update(line);
      perLump.push({ lump: i, version: dec.version, decodedLen: dec.decodedLen, sha256: h });
    }
  }

  return {
    bspVersion,
    nonPak63DecodedDigestSha256: master.digest("hex"),
    perLump,
  };
}

function readCString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  return { str: buf.toString("utf8", off, end), next: end + 1 };
}

function parseVpkDirectoryEntries(dirVpkPath) {
  const buf = fs.readFileSync(dirVpkPath);
  if (buf.length < 12 || buf.readUInt32LE(0) !== 0x55aa1234) {
    throw new Error(`INVALID_VPK_MAGIC: ${dirVpkPath}`);
  }
  const ver = buf.readUInt32LE(4);
  const treeSize = buf.readUInt32LE(8);
  const headerSize = ver === 2 ? 28 : 12;
  let pos = headerSize;
  const treeEnd = pos + treeSize;
  const prefixStem = dirVpkPath.replace(/_dir\.vpk$/i, "");
  const entries = new Map();

  while (pos < treeEnd) {
    const extR = readCString(buf, pos); pos = extR.next;
    if (!extR.str) break;
    while (pos < treeEnd) {
      const pathR = readCString(buf, pos); pos = pathR.next;
      if (!pathR.str) break;
      while (pos < treeEnd) {
        const nameR = readCString(buf, pos); pos = nameR.next;
        if (!nameR.str) break;
        const crc = buf.readUInt32LE(pos);
        const preloadBytes = buf.readUInt16LE(pos + 4);
        const archiveIndex = buf.readUInt16LE(pos + 6);
        const entryOffset = buf.readUInt32LE(pos + 8);
        const entryBytes = buf.readUInt32LE(pos + 12);
        const preloadOffset = pos + 18;
        pos += 18 + preloadBytes;
        const dirPart = pathR.str === " " ? "" : `${pathR.str.replaceAll("\\", "/")}/`;
        const extPart = extR.str === " " ? "" : `.${extR.str}`;
        const norm = normalizePakPath(`${dirPart}${nameR.str}${extPart}`);
        if (!entries.has(norm)) {
          entries.set(norm, {
            dirVpkPath,
            prefixStem,
            dirBuf: buf,
            treeEnd,
            crc: crc >>> 0,
            size: preloadBytes + entryBytes,
            preloadBytes,
            preloadOffset,
            archiveIndex,
            entryOffset,
            entryBytes,
          });
        }
      }
    }
  }
  return entries;
}

function readVpkEntryBytes(rec, maxBytes = Infinity) {
  const total = Math.min(rec.size, maxBytes);
  if (total <= 0) return Buffer.alloc(0);
  const preSlice = rec.preloadBytes > 0
    ? rec.dirBuf.subarray(rec.preloadOffset, rec.preloadOffset + Math.min(rec.preloadBytes, total))
    : Buffer.alloc(0);
  const rem = total - preSlice.length;
  if (rem <= 0) return Buffer.from(preSlice);

  if (rec.archiveIndex === 0x7fff) {
    const start = rec.treeEnd + rec.entryOffset;
    return Buffer.concat([preSlice, rec.dirBuf.subarray(start, start + rem)]);
  }
  const archPath = `${rec.prefixStem}_${String(rec.archiveIndex).padStart(3, "0")}.vpk`;
  const fd = fs.openSync(archPath, "r");
  try {
    const chunk = Buffer.allocUnsafe(rem);
    const got = fs.readSync(fd, chunk, 0, rem, rec.entryOffset);
    return Buffer.concat([preSlice, chunk.subarray(0, got)]);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Build the RB1-compliant AppId-4000 6-VPK First-Hit Deduplication Index + Full Conflict Veto Pool.
 */
export function buildAppId4000StockDedupIndex({ gmodRoot = null, cssRoot = null, steamLibraries = null } = {}) {
  const resolvedGmod = gmodRoot || process.env.GMOD_ROOT || resolveGameSubpath("GarrysMod");
  const resolvedCss = cssRoot || process.env.CSS_ROOT || resolveGameSubpath("Counter-Strike Source");
  const cssPakPath = resolvedCss ? path.join(resolvedCss, "cstrike", "cstrike_pak_dir.vpk") : "";
  if (!cssPakPath || !fs.existsSync(cssPakPath)) {
    throw new Error(`CSS_VPK_REQUIRED_FOR_CONFLICT_VETO: Missing ${cssPakPath || "Counter-Strike Source cstrike_pak_dir.vpk"}`);
  }

  // 1. Strictly ONLY the 6 official immutable AppId-4000 VPKs in First-Hit order (RB1)
  const firstHit = new Map();
  for (const rel of APPID_4000_OFFICIAL_VPKS) {
    const vp = path.join(resolvedGmod, rel);
    if (!fs.existsSync(vp)) {
      throw new Error(`APPID_4000_VPK_MISSING: Required official VPK not found at ${vp}`);
    }
    const parsed = parseVpkDirectoryEntries(vp);
    for (const [k, rec] of parsed) {
      if (!firstHit.has(k)) firstHit.set(k, rec);
    }
  }

  // 2. Conflict Veto Pool: cstrike_pak_dir.vpk + fallbacks/content_*.vpk + loose directories
  const conflictVeto = new Set();
  const mountedReadOrder = []; // For reading stock VMT/MDL text during closure & Patch/include

  const cssEntries = parseVpkDirectoryEntries(cssPakPath);
  mountedReadOrder.push(cssEntries);
  for (const [k, cssRec] of cssEntries) {
    const fh = firstHit.get(k);
    if (fh && (fh.crc !== cssRec.crc || fh.size !== cssRec.size)) {
      conflictVeto.add(k);
    }
  }

  for (const rel of GMOD_EXTRA_CONFLICT_VPKS) {
    const vp = path.join(resolvedGmod, rel);
    if (!fs.existsSync(vp)) continue;
    const extraEntries = parseVpkDirectoryEntries(vp);
    mountedReadOrder.push(extraEntries);
    for (const [k, exRec] of extraEntries) {
      const fh = firstHit.get(k);
      if (fh && (fh.crc !== exRec.crc || fh.size !== exRec.size)) {
        conflictVeto.add(k);
      }
    }
  }
  mountedReadOrder.push(firstHit);

  // Scan loose files in cstrike/ and all discovered SteamLibraries' garrysmod/ for conflicts
  const libs = steamLibraries || discoverSteamLibraries();
  const looseRoots = new Set([
    path.join(resolvedCss, "cstrike"),
    path.join(resolvedGmod, "garrysmod"),
    ...libs.map((l) => path.join(l, "steamapps", "common", "GarrysMod", "garrysmod")),
  ]);
  for (const root of looseRoots) {
    if (!fs.existsSync(root)) continue;
    for (const sub of ["materials", "models", "sound", "particles", "scripts"]) {
      const subAbs = path.join(root, sub);
      if (!fs.existsSync(subAbs)) continue;
      const stack = [subAbs];
      while (stack.length > 0) {
        const cur = stack.pop();
        for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, ent.name);
          if (ent.isDirectory()) stack.push(full);
          else if (ent.isFile()) {
            const rel = normalizePakPath(path.relative(root, full));
            const fh = firstHit.get(rel);
            if (!fh || conflictVeto.has(rel)) continue;
            const st = fs.statSync(full);
            if (st.size !== fh.size) {
              conflictVeto.add(rel);
            } else {
              const looseCrc = crc32Uint(fs.readFileSync(full));
              if (looseCrc !== fh.crc) conflictVeto.add(rel);
            }
          }
        }
      }
    }
  }

  const shaCache = new Map();
  function isExactAppId4000StockMatch(normPath, pakBuf, pakCrc) {
    if (conflictVeto.has(normPath)) return false;
    const fh = firstHit.get(normPath);
    if (!fh) return false;
    if (fh.size !== pakBuf.length || fh.crc !== (pakCrc >>> 0)) return false;
    let stockSha = shaCache.get(normPath);
    if (!stockSha) {
      const raw = readVpkEntryBytes(fh);
      if (raw.length !== fh.size) return false;
      stockSha = sha256Hex(raw);
      shaCache.set(normPath, stockSha);
    }
    return stockSha === sha256Hex(pakBuf);
  }

  function hasUnconflictedFirstHit(normPath) {
    return firstHit.has(normPath) && !conflictVeto.has(normPath);
  }

  function readMountedAsset(normPath, maxBytes = Infinity) {
    for (const table of mountedReadOrder) {
      const rec = table.get(normPath);
      if (rec) return readVpkEntryBytes(rec, maxBytes);
    }
    return null;
  }

  return {
    firstHitCount: firstHit.size,
    conflictVetoCount: conflictVeto.size,
    isExactAppId4000StockMatch,
    hasUnconflictedFirstHit,
    readMountedAsset,
  };
}

function getModelStemAndKind(normPath) {
  if (!normPath.startsWith("models/")) return null;
  const m = normPath.match(/^(models\/.+?)\.(dx90\.vtx|dx80\.vtx|sw\.vtx|xbox\.vtx|vtx|mdl|vvd|phy|ani)$/i);
  if (!m) return null;
  return { stem: m[1].toLowerCase(), ext: `.${m[2].toLowerCase()}` };
}

function parseStudioMdlDependencies(mdlBuf) {
  const textures = new Set();
  const cdDirs = new Set();
  const childMdls = new Set();
  const sounds = new Set();
  const rawStrings = [];

  if (!Buffer.isBuffer(mdlBuf) || mdlBuf.length < MDL_MIN_HEADER_BYTES || mdlBuf.toString("ascii", 0, 4) !== "IDST") {
    return { textures, cdDirs, childMdls, sounds, rawStrings };
  }

  const readZStr = (off) => {
    if (off < 0 || off >= mdlBuf.length) return "";
    let end = off;
    while (end < mdlBuf.length && mdlBuf[end] !== 0 && end - off < 260) end++;
    return mdlBuf.toString("latin1", off, end).trim();
  };

  // Uncapped studiohdr_t texture & cdmaterials tables (>= 240 header bound per RB2)
  const numTex = mdlBuf.readInt32LE(204);
  const texIdx = mdlBuf.readInt32LE(208);
  if (numTex > 0 && numTex <= 8192 && texIdx >= MDL_MIN_HEADER_BYTES && texIdx + numTex * 64 <= mdlBuf.length) {
    for (let i = 0; i < numTex; i++) {
      const entryOff = texIdx + i * 64;
      const nameRel = mdlBuf.readInt32LE(entryOff);
      const tName = normalizeMaterialRef(readZStr(entryOff + nameRel));
      if (tName) textures.add(tName);
    }
  }

  const numCd = mdlBuf.readInt32LE(212);
  const cdIdx = mdlBuf.readInt32LE(216);
  if (numCd > 0 && numCd <= 1024 && cdIdx >= MDL_MIN_HEADER_BYTES && cdIdx + numCd * 4 <= mdlBuf.length) {
    for (let i = 0; i < numCd; i++) {
      const strOff = mdlBuf.readInt32LE(cdIdx + i * 4);
      let d = normalizePakPath(readZStr(strOff));
      if (d.startsWith("materials/")) d = d.slice("materials/".length);
      d = d.replace(/\/+$/, "");
      cdDirs.add(d); // note: "" and "models" are preserved for exact (cdDir + texName).vmt join!
    }
  }

  // Embedded KeyValues section (offsets 288, 292)
  if (mdlBuf.length >= 296) {
    const kvIdx = mdlBuf.readInt32LE(288);
    const kvSize = mdlBuf.readInt32LE(292);
    if (kvSize > 0 && kvIdx >= MDL_MIN_HEADER_BYTES && kvIdx + kvSize <= mdlBuf.length) {
      rawStrings.push(mdlBuf.toString("latin1", kvIdx, kvIdx + kvSize));
    }
  }

  // Conservative printable string sweep across entire .mdl (catches $includemodel, anim event sounds, gibs)
  const latin = mdlBuf.toString("latin1");
  for (const m of latin.matchAll(/[ -~]{3,200}/g)) {
    const tok = m[0].trim();
    rawStrings.push(tok);
    const norm = normalizePakPath(tok.replace(SOUND_MODIFIER_PREFIX_RE, ""));
    if (norm.endsWith(".mdl")) {
      childMdls.add(norm.startsWith("models/") ? norm : `models/${norm}`);
    } else if (norm.endsWith(".wav") || norm.endsWith(".mp3")) {
      sounds.add(norm.startsWith("sound/") ? norm : `sound/${norm}`);
    }
  }

  return { textures, cdDirs, childMdls, sounds, rawStrings };
}

function stripVmtComments(vmtText) {
  return String(vmtText || "").replace(/\/\/[^\r\n]*/g, "");
}

function parseVmtLinks(vmtText) {
  const clean = stripVmtComments(vmtText);
  const shaderM = clean.match(/^\s*"?([a-zA-Z0-9_]+)"?\s*\{/);
  const rootShader = (shaderM?.[1] || "").toLowerCase();
  const hasAnimatedProxy = /\bAnimatedTexture\b/i.test(clean);
  const vtfRefs = new Set();
  const vmtIncludes = new Set();

  for (const m of clean.matchAll(VMT_INCLUDE_RE)) {
    const raw = m[1] || m[2] || m[3] || "";
    const norm = normalizePakPath(raw);
    if (norm) {
      const full = norm.startsWith("materials/") ? norm : `materials/${norm}`;
      vmtIncludes.add(full.endsWith(".vmt") ? full : `${full}.vmt`);
    }
  }

  for (const m of clean.matchAll(VMT_REF_KEYS_RE)) {
    const raw = m[1] || m[2] || m[3] || "";
    const mat = normalizeMaterialRef(raw);
    if (!mat) continue;
    vtfRefs.add(`materials/${mat}.vtf`);
    vtfRefs.add(`materials/${mat}_hdr.vtf`);
  }

  // Fallback sweep for any quoted path inside single-line / Patch / Proxies blocks
  for (const m of clean.matchAll(/"([^"\r\n]{2,200})"/g)) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith("$") || raw.startsWith("%") || /^[\d.\s[\]{}-]+$/.test(raw)) continue;
    const low = normalizePakPath(raw);
    if (low === "env_cubemap" || low.startsWith("tools/")) continue;
    if (low.endsWith(".vmt")) {
      vmtIncludes.add(low.startsWith("materials/") ? low : `materials/${low}`);
    } else if (low.includes("/") || low.endsWith(".vtf")) {
      const mat = normalizeMaterialRef(low);
      if (mat) {
        vtfRefs.add(`materials/${mat}.vtf`);
        vtfRefs.add(`materials/${mat}_hdr.vtf`);
      }
    }
  }

  return { rootShader, clean, hasAnimatedProxy, vtfRefs, vmtIncludes };
}

/**
 * Resolve a VMT's effective root shader and merged text across `Patch { include ... }` chains
 * spanning both Pakfile and mounted stock VPKs (`S2` + `RS1`). Fail-Closed on missing include!
 */
function resolveEffectiveVmtAlphaSafety(vmtPath, getVmtText) {
  const visited = new Set();
  let curPath = vmtPath;
  let effectiveShader = "";
  const mergedChunks = [];

  for (let depth = 0; depth < 12; depth++) {
    if (visited.has(curPath)) break;
    visited.add(curPath);
    const raw = getVmtText(curPath);
    if (raw == null) {
      return { alphaSafe: false, reason: "missing_vmt_in_include_chain" };
    }
    const clean = stripVmtComments(raw);
    mergedChunks.push(clean);
    const shaderM = clean.match(/^\s*"?([a-zA-Z0-9_]+)"?\s*\{/);
    const sh = (shaderM?.[1] || "").toLowerCase();
    if (sh === "patch") {
      const incM = /\binclude\b\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"{}]+))/i.exec(clean);
      if (!incM) return { alphaSafe: false, reason: "patch_missing_include" };
      const incNorm = normalizePakPath(incM[1] || incM[2] || incM[3]);
      curPath = incNorm.startsWith("materials/") ? incNorm : `materials/${incNorm}`;
      if (!curPath.endsWith(".vmt")) curPath += ".vmt";
      continue;
    }
    effectiveShader = sh;
    break;
  }

  if (!ALLOWED_OPAQUE_DXT1_SHADERS.has(effectiveShader)) {
    return { alphaSafe: false, reason: `disallowed_shader_${effectiveShader || "unknown"}` };
  }
  const fullText = mergedChunks.join("\n");
  if (ALPHA_SENSITIVE_VMT_RE.test(fullText)) {
    return { alphaSafe: false, reason: "alpha_parameter_present" };
  }
  return { alphaSafe: true, effectiveShader };
}

/**
 * In-memory analysis and transformation of a single BSP's `LUMP_PAKFILE` according to Blueprint v3.
 */
export function analyzeAndTransformBspPakInMemory({
  bspBuf,
  mapName,
  vmfText = "",
  mapLuaText = "",
  runtimeCoreLuaText = "",
  protectedSignVtfs = [],
  stockIndex,
}) {
  if (!Buffer.isBuffer(bspBuf) || bspBuf.length < 1036 || bspBuf.toString("ascii", 0, 4) !== "VBSP") {
    throw new Error("INVALID_BSP_BUFFER");
  }
  const pakOff = bspBuf.readInt32LE(8 + 40 * 16);
  const pakLen = bspBuf.readInt32LE(8 + 40 * 16 + 4);
  if (pakLen <= 0 || pakOff < 1036 || pakOff + pakLen > bspBuf.length) {
    throw new Error(`INVALID_PAK_LUMP_BOUNDS: ofs=${pakOff}, len=${pakLen}`);
  }

  // Verify Lump 40 sits at EOF after all other 63 lumps with zero non-zero tail bytes (B6)
  let maxOtherEnd = 1036;
  for (let i = 0; i < 64; i++) {
    if (i === 40) continue;
    const lo = bspBuf.readInt32LE(8 + i * 16);
    const ll = bspBuf.readInt32LE(8 + i * 16 + 4);
    if (ll > 0 && lo + ll > maxOtherEnd) maxOtherEnd = lo + ll;
  }
  if (pakOff < maxOtherEnd) {
    throw new Error(`PAK_LUMP_NOT_AT_EOF: pakOff=${pakOff} < maxOtherEnd=${maxOtherEnd}`);
  }
  for (let k = pakOff + pakLen; k < bspBuf.length; k++) {
    if (bspBuf[k] !== 0) {
      throw new Error(`NON_ZERO_BYTES_AFTER_PAK_LUMP at offset ${k}`);
    }
  }

  const pakSlice = bspBuf.subarray(pakOff, pakOff + pakLen);
  const decodedPak = decodePakZipAllEntriesInMemory(pakSlice);
  if (!decodedPak.ok) {
    throw new Error(decodedPak.error);
  }

  // Deduplicate exact normalized safe paths (keeping last entry per standard ZIP semantics)
  const pakMap = new Map();
  for (const e of decodedPak.entries) {
    const norm = normalizePakPath(e.rawName);
    if (!norm || norm.endsWith("/") || !isSafePakRelativePath(norm)) continue;
    pakMap.set(norm, {
      name: norm,
      origMethod: e.method,
      origCrc: e.crc >>> 0,
      origCompSize: e.compSize,
      origUncompSize: e.uncompSize,
      data: e.data,
    });
  }

  // Decode authoritative compiled BSP lumps for forward seed discovery (RB2)
  const entitiesText = decodeRegularLump(bspBuf, 0).data.toString("utf8");
  const texdataStringsRaw = decodeRegularLump(bspBuf, 43).data.toString("latin1");
  const gameLump = decodeBspGameLumpSubLumps(bspBuf);

  const aliveFiles = new Set();
  const vmtQueue = [];
  const mdlQueue = [];
  const visitedVmts = new Set();
  const visitedMdls = new Set();
  const overlayOrSpriteVtfs = new Set(protectedSignVtfs.map((p) => normalizePakPath(p)));
  const projectedTextureVtfs = new Set();
  const reverseFuseChunks = [entitiesText, texdataStringsRaw, vmfText, mapLuaText, runtimeCoreLuaText];

  // Index animated frame VTF candidates by directory + alpha prefix
  const pakVtfsByDir = new Map();
  for (const norm of pakMap.keys()) {
    if (norm.endsWith(".vtf")) {
      const slash = norm.lastIndexOf("/");
      const dir = slash >= 0 ? norm.slice(0, slash + 1) : "";
      if (!pakVtfsByDir.has(dir)) pakVtfsByDir.set(dir, []);
      pakVtfsByDir.get(dir).push(norm);
    }
  }

  function markVtfAndVariantsAlive(vtfNorm, { expandAnimFrames = false } = {}) {
    const clean = normalizePakPath(vtfNorm);
    if (!clean) return;
    const withPrefix = clean.startsWith("materials/") ? clean : `materials/${clean}`;
    const full = withPrefix.endsWith(".vtf") ? withPrefix : `${withPrefix}.vtf`;
    aliveFiles.add(full);
    aliveFiles.add(full.replace(/\.vtf$/i, "_hdr.vtf"));
    aliveFiles.add(full.replace(/\.vtf$/i, ".hdr.vtf"));
    const stemNoDigits = full.slice(0, -4).replace(/\d+$/, "");
    const slash = full.lastIndexOf("/");
    const dir = slash >= 0 ? full.slice(0, slash + 1) : "";
    if (expandAnimFrames && stemNoDigits.length > dir.length + 1) {
      for (const cand of pakVtfsByDir.get(dir) || []) {
        if (cand.startsWith(stemNoDigits)) aliveFiles.add(cand);
      }
    }
  }

  function enqueueVmt(rawVmtPath) {
    const mat = normalizeMaterialRef(rawVmtPath);
    if (!mat) return;
    const vmtFull = `materials/${mat}.vmt`;
    aliveFiles.add(vmtFull);
    markVtfAndVariantsAlive(`materials/${mat}.vtf`);
    if (!visitedVmts.has(vmtFull)) {
      visitedVmts.add(vmtFull);
      vmtQueue.push(vmtFull);
    }
  }

  function enqueueMdl(rawMdlPath) {
    let norm = normalizePakPath(rawMdlPath);
    if (!norm || !norm.endsWith(".mdl")) return;
    if (!norm.startsWith("models/")) norm = `models/${norm}`;
    const stem = norm.slice(0, -4);
    for (const ext of [".mdl", ".vvd", ".dx90.vtx", ".vtx", ".phy", ".ani"]) {
      aliveFiles.add(`${stem}${ext}`);
    }
    if (!visitedMdls.has(norm)) {
      visitedMdls.add(norm);
      mdlQueue.push(norm);
    }
  }

  function markSoundAlive(rawSound) {
    let s = normalizePakPath(String(rawSound || "").replace(SOUND_MODIFIER_PREFIX_RE, ""));
    if (!s) return;
    if (s.startsWith("sound/")) aliveFiles.add(s);
    else aliveFiles.add(`sound/${s}`);
  }

  function ingestArbitraryToken(rawTok) {
    const stripped = String(rawTok || "").trim().replace(SOUND_MODIFIER_PREFIX_RE, "");
    if (!stripped || stripped.length > 260) return;
    const norm = normalizePakPath(stripped);
    if (!norm) return;
    if (norm.endsWith(".mdl")) {
      enqueueMdl(norm);
    } else if (norm.endsWith(".mp3") || norm.endsWith(".wav")) {
      markSoundAlive(norm);
    } else if (norm.endsWith(".vmt") || norm.endsWith(".spr")) {
      enqueueVmt(norm);
    } else if (norm.endsWith(".vtf")) {
      markVtfAndVariantsAlive(norm);
      enqueueVmt(norm);
    } else if (norm.endsWith(".vbsp") || norm.endsWith(".pcf") || norm.endsWith(".raw")) {
      aliveFiles.add(norm);
      aliveFiles.add(`materials/${norm}`);
      aliveFiles.add(`maps/${norm}`);
      aliveFiles.add(`particles/${norm}`);
    } else if (norm.includes("/") && !norm.startsWith("tools/")) {
      enqueueVmt(norm);
      if (pakMap.has(`sound/${norm}.wav`)) aliveFiles.add(`sound/${norm}.wav`);
      if (pakMap.has(`sound/${norm}.mp3`)) aliveFiles.add(`sound/${norm}.mp3`);
    }
  }

  // Seed 1 (RB2.1): worldspawn.skyname 12+6 faces + hard-exempt materials/skybox/** as active seeds
  const skyMatch = entitiesText.match(/"skyname"\s+"([^"\r\n]+)"/i) || vmfText.match(/"skyname"\s+"([^"\r\n]+)"/i);
  if (skyMatch) {
    const sky = skyMatch[1].trim().toLowerCase();
    for (const suf of ["rt", "lf", "bk", "ft", "up", "dn", "_hdrrt", "_hdrlf", "_hdrbk", "_hdrft", "_hdrup", "_hdrdn", "rt_hdr", "lf_hdr", "bk_hdr", "ft_hdr", "up_hdr", "dn_hdr"]) {
      enqueueVmt(`skybox/${sky}${suf}`);
    }
  }
  for (const norm of pakMap.keys()) {
    if (norm.startsWith("materials/skybox/")) {
      aliveFiles.add(norm);
      if (norm.endsWith(".vmt")) enqueueVmt(norm);
    }
  }

  // Seed 2 (RB2.2): LUMP_TEXDATA_STRING_DATA raw + stripBspCubemapPatchMaterial unwrapped VMT seeds
  for (const rawMat of texdataStringsRaw.split("\x00")) {
    const t = rawMat.trim();
    if (!t) continue;
    enqueueVmt(t);
    const unwrapped = stripBspCubemapPatchMaterial(t);
    if (unwrapped && unwrapped !== t) enqueueVmt(unwrapped);
  }

  // Seed 3 (RB2.3): Binary LUMP_GAME_LUMP sprp (0x73707270) & dprp (0x64707270) model dictionaries
  for (const sub of gameLump.subLumps) {
    if ((sub.id === 0x73707270 || sub.id === 0x64707270) && sub.data.length >= 4) {
      const dictCount = sub.data.readInt32LE(0);
      if (dictCount > 0 && dictCount <= 16384 && 4 + dictCount * 128 <= sub.data.length) {
        for (let d = 0; d < dictCount; d++) {
          const slice = sub.data.subarray(4 + d * 128, 4 + (d + 1) * 128);
          const nul = slice.indexOf(0);
          const mStr = slice.toString("latin1", 0, nul >= 0 ? nul : 128).trim();
          if (mStr) enqueueMdl(mStr);
        }
      }
    }
  }

  // Seed 4 (B4.4 + RB2.5): Binary LUMP_ENTITIES (+ VMF + Lua) full entity & command scan
  for (const blkMatch of entitiesText.matchAll(/\{([\s\S]*?)\}/g)) {
    const blk = blkMatch[1];
    const cls = (blk.match(/"classname"\s+"([^"\r\n]+)"/i)?.[1] || "").toLowerCase();
    for (const kv of blk.matchAll(/"([^"\r\n]+)"\s+"([^"\r\n]*)"/g)) {
      const k = kv[1].trim().toLowerCase();
      const v = kv[2].trim();
      if (!v) continue;

      if ((cls === "info_overlay" || cls === "infodecal" || cls === "env_sprite") && (k === "material" || k === "model" || k === "texture")) {
        const mat = normalizeMaterialRef(v);
        if (mat) {
          overlayOrSpriteVtfs.add(`materials/${mat}.vtf`);
          enqueueVmt(mat);
        }
      }
      if (cls === "env_projectedtexture" && k === "texturename") {
        const mat = normalizeMaterialRef(v);
        if (mat) {
          projectedTextureVtfs.add(`materials/${mat}.vtf`);
          markVtfAndVariantsAlive(`materials/${mat}.vtf`, { expandAnimFrames: true });
          enqueueVmt(mat);
        }
      }
      if (k === "detailvbsp" || k === "detailmaterial" || k === "smokematerial" || k === "ropematerial" || k === "texture" || k === "texturename" || /^overlayname\d*$/.test(k)) {
        ingestArbitraryToken(v);
      }
      if (k.includes("sound") || k.startsWith("noise") || k === "message") {
        markSoundAlive(v);
      }

      ingestArbitraryToken(v);
      if (v.includes(",")) {
        for (const part of v.split(",")) ingestArbitraryToken(part);
      }
      // Console commands inside point_clientcommand / point_servercommand I/O parameters
      for (const cmdM of v.matchAll(/\b(?:play|playgamesound|r_screenoverlay)\s+([^\s;,"]+)/gi)) {
        ingestArbitraryToken(cmdM[1]);
      }
    }
  }

  for (const extraSrc of [vmfText, mapLuaText, runtimeCoreLuaText]) {
    if (!extraSrc) continue;
    for (const qm of extraSrc.matchAll(/"([^"\r\n]{2,260})"/g)) {
      ingestArbitraryToken(qm[1]);
    }
  }

  // Seed 5 (B4.2 + RB2.4): Hard-exempted pakfile directories & files, ALSO parsed as active seeds!
  for (const [norm, entry] of pakMap) {
    const isProtectedDir =
      norm.startsWith("materials/maps/") ||
      norm.startsWith("materials/cable/") ||
      norm.startsWith("scripts/") ||
      norm.startsWith("particles/") ||
      norm.startsWith("maps/") ||
      norm.startsWith("resource/") ||
      norm.endsWith(".raw") ||
      norm.endsWith(".vbsp") ||
      norm.endsWith(".pcf") ||
      overlayOrSpriteVtfs.has(norm);

    if (isProtectedDir) {
      aliveFiles.add(norm);
      if (norm.endsWith(".vmt")) {
        enqueueVmt(norm);
      } else if (norm.endsWith(".txt") || norm.endsWith(".pcf") || norm.endsWith(".vbsp") || norm.endsWith(".res")) {
        const latin = entry.data.toString("latin1");
        reverseFuseChunks.push(latin);
        for (const qm of latin.matchAll(/"([^"\r\n]{2,240})"/g)) {
          ingestArbitraryToken(qm[1]);
        }
        if (norm.endsWith(".pcf")) {
          for (const pm of latin.matchAll(/[a-zA-Z0-9_/-]{3,160}\.(?:vmt|vtf|mdl|wav|mp3)/gi)) {
            ingestArbitraryToken(pm[0]);
          }
        }
      }
    }
  }

  const getVmtTextAnyMount = (vmtNorm) => {
    const pakHit = pakMap.get(vmtNorm);
    if (pakHit) return pakHit.data.toString("latin1");
    const stockBuf = stockIndex.readMountedAsset(vmtNorm);
    return stockBuf ? stockBuf.toString("latin1") : null;
  };

  const getMdlBufAnyMount = (mdlNorm) => {
    const pakHit = pakMap.get(mdlNorm);
    if (pakHit) return pakHit.data;
    return stockIndex.readMountedAsset(mdlNorm);
  };

  function drainForwardClosureQueues() {
    while (vmtQueue.length > 0 || mdlQueue.length > 0) {
      while (vmtQueue.length > 0) {
        const vmtPath = vmtQueue.pop();
        const txt = getVmtTextAnyMount(vmtPath);
        if (!txt) continue;
        if (!pakMap.has(vmtPath)) reverseFuseChunks.push(txt); // stock VMT referencing custom VTF
        const parsed = parseVmtLinks(txt);
        for (const vtf of parsed.vtfRefs) {
          markVtfAndVariantsAlive(vtf, { expandAnimFrames: parsed.hasAnimatedProxy });
        }
        for (const inc of parsed.vmtIncludes) {
          enqueueVmt(inc);
        }
      }

      while (mdlQueue.length > 0) {
        const mdlPath = mdlQueue.pop();
        const mdlBuf = getMdlBufAnyMount(mdlPath);
        if (!mdlBuf) continue;
        const deps = parseStudioMdlDependencies(mdlBuf);
        for (const s of deps.rawStrings) reverseFuseChunks.push(s);
        for (const child of deps.childMdls) enqueueMdl(child);
        for (const snd of deps.sounds) markSoundAlive(snd);

        // Also inspect companion .phy text section for breakable gib models / sounds
        const phyPath = `${mdlPath.slice(0, -4)}.phy`;
        const phyBuf = pakMap.get(phyPath)?.data || stockIndex.readMountedAsset(phyPath);
        if (phyBuf) {
          const phyTxt = phyBuf.toString("latin1");
          reverseFuseChunks.push(phyTxt);
          for (const qm of phyTxt.matchAll(/"([^"\r\n]{3,200})"/g)) {
            ingestArbitraryToken(qm[1]);
          }
        }

        // Exact (cdDir + texName).vmt join + non-root cdmaterials whole-directory $skin protection
        const dirs = deps.cdDirs.size > 0 ? [...deps.cdDirs] : [""];
        for (const cd of dirs) {
          const prefix = cd ? `${cd}/` : "";
          for (const tex of deps.textures) {
            enqueueVmt(`${prefix}${tex}`);
          }
          if (cd && cd !== "models") {
            const folderPrefix = `materials/${cd}/`;
            for (const cand of pakMap.keys()) {
              if (cand.endsWith(".vmt") && cand.startsWith(folderPrefix)) {
                enqueueVmt(cand);
              }
            }
          }
        }
      }
    }
  }

  drainForwardClosureQueues();

  // B4.5 + RB2.4: Reverse Substring Fail-Closed Fuse, re-enqueuing rescued .vmt/.mdl until convergence!
  for (let pass = 0; pass < 4; pass++) {
    const normalizedPool = reverseFuseChunks
      .join("\n")
      .replaceAll("\\", "/")
      .replace(/\/+/g, "/")
      .toLowerCase();

    let rescuedAny = false;
    for (const norm of pakMap.keys()) {
      if (aliveFiles.has(norm) || isCsgoDeadPakAsset(norm)) continue;
      const noTop = norm.replace(/^(?:materials|models|sound|particles|scripts|maps|resource)\//, "");
      const stemNoExt = noTop.replace(/\.(?:dx90\.vtx|dx80\.vtx|sw\.vtx|xbox\.vtx|vtx|mdl|vvd|phy|ani|vmt|vtf|mp3|wav|pcf|txt|raw|vbsp)$/i, "");
      if ((noTop && normalizedPool.includes(noTop)) || (stemNoExt && normalizedPool.includes(stemNoExt))) {
        aliveFiles.add(norm);
        if (norm.endsWith(".vmt")) {
          enqueueVmt(norm);
          rescuedAny = true;
        } else if (norm.endsWith(".mdl")) {
          enqueueMdl(norm);
          rescuedAny = true;
        } else if (norm.startsWith("models/")) {
          const mi = getModelStemAndKind(norm);
          if (mi) {
            enqueueMdl(`${mi.stem}.mdl`);
            rescuedAny = true;
          }
        }
      }
    }
    if (!rescuedAny) break;
    drainForwardClosureQueues();
  }

  // Ensure atomic model family liveness: if ANY component of <stem> is alive, keep all non-legacy components alive
  const aliveModelStems = new Set();
  for (const f of aliveFiles) {
    const mi = getModelStemAndKind(f);
    if (mi) aliveModelStems.add(mi.stem);
  }
  for (const norm of pakMap.keys()) {
    const mi = getModelStemAndKind(norm);
    if (mi && aliveModelStems.has(mi.stem)) {
      aliveFiles.add(norm);
    }
  }

  // Pre-evaluate Model Stem All-or-Nothing AppId-4000 Stock Deduplication (B1)
  const pakModelGroups = new Map();
  for (const [norm, entry] of pakMap) {
    const mi = getModelStemAndKind(norm);
    if (!mi) continue;
    if (!pakModelGroups.has(mi.stem)) pakModelGroups.set(mi.stem, []);
    pakModelGroups.get(mi.stem).push({ ...mi, entry });
  }
  const deduplicableModelStems = new Set();
  for (const [stem, members] of pakModelGroups) {
    const primaryMembers = members.filter((m) => m.ext !== ".dx80.vtx" && m.ext !== ".sw.vtx" && m.ext !== ".xbox.vtx");
    if (primaryMembers.length > 0 && primaryMembers.every((m) => stockIndex.isExactAppId4000StockMatch(m.entry.name, m.entry.data, m.entry.origCrc))) {
      deduplicableModelStems.add(stem);
    }
  }

  // Pre-evaluate Same-Container .dx90.vtx checksum (offset 16 === offset 8) for B2 legacy .vtx pruning
  const validSamePakDx90Stems = new Set();
  for (const [stem, members] of pakModelGroups) {
    const dx90 = members.find((m) => m.ext === ".dx90.vtx")?.entry?.data;
    const mdl = members.find((m) => m.ext === ".mdl")?.entry?.data;
    const vvd = members.find((m) => m.ext === ".vvd")?.entry?.data;
    const primaryCount = members.filter((m) => m.ext !== ".dx80.vtx" && m.ext !== ".sw.vtx" && m.ext !== ".xbox.vtx").length;

    if (primaryCount === 0) {
      if (stockIndex.hasUnconflictedFirstHit(`${stem}.dx90.vtx`)) {
        validSamePakDx90Stems.add(stem);
      }
      continue;
    }
    if (!dx90 || dx90.length < 36 || dx90.readInt32LE(0) !== 7) continue;
    const vtxChecksum = dx90.readInt32LE(16);
    if (mdl && (mdl.length < 16 || mdl.readInt32LE(8) !== vtxChecksum)) continue;
    if (vvd && (vvd.length < 16 || vvd.readInt32LE(8) !== vtxChecksum)) continue;
    validSamePakDx90Stems.add(stem);
  }

  // Build VTF -> referencing VMTs map across ALL packed + visited stock VMTs for S2 + RS1
  const vtfReferencingVmts = new Map();
  const allKnownVmts = new Set([...visitedVmts]);
  for (const norm of pakMap.keys()) {
    if (norm.endsWith(".vmt")) allKnownVmts.add(norm);
  }
  for (const vmtNorm of allKnownVmts) {
    const txt = getVmtTextAnyMount(vmtNorm);
    if (!txt) continue;
    const parsed = parseVmtLinks(txt);
    for (const vtfNorm of parsed.vtfRefs) {
      if (!vtfReferencingVmts.has(vtfNorm)) vtfReferencingVmts.set(vtfNorm, new Set());
      vtfReferencingVmts.get(vtfNorm).add(vmtNorm);
    }
  }
  const vmtSafetyCache = new Map();
  const isVmtAlphaSafeCached = (vmtNorm) => {
    if (!vmtSafetyCache.has(vmtNorm)) {
      vmtSafetyCache.set(vmtNorm, resolveEffectiveVmtAlphaSafety(vmtNorm, getVmtTextAnyMount));
    }
    return vmtSafetyCache.get(vmtNorm).alphaSafe;
  };

  // Sweep all pak entries and apply P1..P4
  const prunedEntries = [];
  const rewrittenEntries = [];
  const keptEntries = [];
  const stats = {
    origEntryCount: pakMap.size,
    keptEntryCount: 0,
    prunedDeadCount: 0,
    prunedDeadCompBytes: 0,
    prunedStockDupCount: 0,
    prunedStockDupCompBytes: 0,
    prunedLegacyVtxCount: 0,
    prunedLegacyVtxCompBytes: 0,
    prunedOrphanCount: 0,
    prunedOrphanCompBytes: 0,
    mp3StrippedCount: 0,
    mp3BytesSavedUncomp: 0,
    vtfOpaqueDxt1Count: 0,
    vtfVramBytesSaved: 0,
  };

  for (const norm of [...pakMap.keys()].sort()) {
    const entry = pakMap.get(norm);
    const mi = getModelStemAndKind(norm);

    // 1) CS:GO dead extensions / prefixes / stale.txt / .bak (S4)
    if (isCsgoDeadPakAsset(norm)) {
      stats.prunedDeadCount++;
      stats.prunedDeadCompBytes += entry.origCompSize;
      prunedEntries.push({ path: norm, reason: "csgo_dead_asset", origCompBytes: entry.origCompSize });
      continue;
    }

    // 2) Legacy .dx80.vtx / .sw.vtx / .xbox.vtx with verified same-pak .dx90.vtx checkSum (B2)
    if (mi && (mi.ext === ".dx80.vtx" || mi.ext === ".sw.vtx" || mi.ext === ".xbox.vtx")) {
      if (deduplicableModelStems.has(mi.stem) || validSamePakDx90Stems.has(mi.stem) || !aliveFiles.has(norm)) {
        stats.prunedLegacyVtxCount++;
        stats.prunedLegacyVtxCompBytes += entry.origCompSize;
        prunedEntries.push({ path: norm, reason: "obsolete_legacy_vtx", origCompBytes: entry.origCompSize });
        continue;
      }
    }

    // 3) AppId-4000 6-VPK First-Hit SHA-256 exact match (with Model Stem All-or-Nothing atomicity, B1 + RB1)
    if (mi) {
      if (deduplicableModelStems.has(mi.stem)) {
        stats.prunedStockDupCount++;
        stats.prunedStockDupCompBytes += entry.origCompSize;
        prunedEntries.push({ path: norm, reason: "appid4000_stock_model_exact_sha256", origCompBytes: entry.origCompSize });
        continue;
      }
    } else if (!norm.startsWith("materials/maps/") && stockIndex.isExactAppId4000StockMatch(norm, entry.data, entry.origCrc)) {
      stats.prunedStockDupCount++;
      stats.prunedStockDupCompBytes += entry.origCompSize;
      prunedEntries.push({ path: norm, reason: "appid4000_stock_exact_sha256", origCompBytes: entry.origCompSize });
      continue;
    }

    // 4) Strict forward-closure + reverse-fuse zero-reference orphan pruning (B4 + RB2)
    if (!aliveFiles.has(norm)) {
      stats.prunedOrphanCount++;
      stats.prunedOrphanCompBytes += entry.origCompSize;
      prunedEntries.push({ path: norm, reason: "unreferenced_orphan", origCompBytes: entry.origCompSize });
      continue;
    }

    // 5) Alive asset lossless payload optimization (P1 MP3 ID3/cover + P2 Opaque DXT3/5 -> DXT1)
    let finalData = entry.data;
    if (norm.endsWith(".mp3")) {
      const stripped = stripMp3MetadataLossless(finalData);
      if (stripped.changed && stripped.bytesSaved > 0) {
        finalData = stripped.buffer;
        stats.mp3StrippedCount++;
        stats.mp3BytesSavedUncomp += stripped.bytesSaved;
        rewrittenEntries.push({ path: norm, kind: "mp3_id3_strip", bytesSaved: stripped.bytesSaved });
      }
    } else if (
      norm.endsWith(".vtf") &&
      !norm.startsWith("materials/maps/") &&
      !norm.startsWith("materials/skybox/") &&
      !overlayOrSpriteVtfs.has(norm) &&
      !projectedTextureVtfs.has(norm)
    ) {
      const refVmts = [...(vtfReferencingVmts.get(norm) || [])];
      // RS1: Mandatory referencingVmts.length >= 1 guard against vacuous truth!
      if (refVmts.length >= 1 && refVmts.every(isVmtAlphaSafeCached)) {
        const conv = convertOpaqueDxtToDxt1Lossless(finalData);
        if (conv.changed && conv.bytesSaved > 0) {
          finalData = conv.buffer;
          stats.vtfOpaqueDxt1Count++;
          stats.vtfVramBytesSaved += conv.bytesSaved;
          rewrittenEntries.push({
            path: norm,
            kind: `${conv.fromFormat}_to_DXT1`,
            bytesSaved: conv.bytesSaved,
          });
        }
      }
    }

    keptEntries.push({ name: norm, data: finalData });
  }

  stats.keptEntryCount = keptEntries.length;
  const totalChanges = prunedEntries.length + rewrittenEntries.length;

  return {
    mapName,
    pakOff,
    pakLen,
    totalChanges,
    stats,
    prunedEntries,
    rewrittenEntries,
    keptEntries,
  };
}

/**
 * Truncate old Lump 40 at EOF and write a fresh 4-byte-aligned STORED Lump 40 ready for `bspzip -repack -compress`.
 */
export function rebuildBspWithStoredPak(origBspBuf, pakOff, keptEntries) {
  const prefix = origBspBuf.subarray(0, pakOff);
  const padLen = (4 - (prefix.length % 4)) % 4;
  const newPakOff = prefix.length + padLen;
  const zipBuf = buildStoredPakZip(keptEntries);
  const out = Buffer.concat([prefix, Buffer.alloc(padLen, 0), zipBuf]);
  out.writeInt32LE(newPakOff, 8 + 40 * 16);
  out.writeInt32LE(zipBuf.length, 8 + 40 * 16 + 4);
  return out;
}

export function checkDiskFreeSpaceGates({ workDrivePath, targetPaths = [], minWorkMB = 2048, minTargetMB = 600 } = {}) {
  const checkOne = (p, minMB, label) => {
    const root = path.parse(path.resolve(p)).root || path.resolve(p);
    const st = fs.statfsSync(root);
    const freeMB = Number(((BigInt(st.bavail) * BigInt(st.bsize)) / 1048576n));
    if (freeMB < minMB) {
      throw new Error(`DISK_FREE_SPACE_GATE_FAILED: ${label} (${root}) has ${freeMB} MB free (< required ${minMB} MB)`);
    }
    return { root, freeMB };
  };

  const checked = [];
  if (workDrivePath) checked.push(checkOne(workDrivePath, minWorkMB, "workSlot"));
  const seenRoots = new Set();
  for (const tp of targetPaths) {
    const root = path.parse(path.resolve(tp)).root.toLowerCase();
    if (seenRoots.has(root)) continue;
    seenRoots.add(root);
    checked.push(checkOne(tp, minTargetMB, "targetVolume"));
  }
  return checked;
}

export function resolveBspzipCandidates({ gmodRoot = null, cssRoot = null } = {}) {
  const gr = gmodRoot || process.env.GMOD_ROOT || resolveGameSubpath("GarrysMod");
  const cr = cssRoot || process.env.CSS_ROOT || resolveGameSubpath("Counter-Strike Source");
  const raw = [
    cr ? { exe: path.join(cr, "bin", "x64", "bspzip.exe"), gameDir: path.join(cr, "cstrike"), label: "css/x64/bspzip.exe" } : null,
    cr ? { exe: path.join(cr, "bin", "bspzip.exe"), gameDir: path.join(cr, "cstrike"), label: "css/bspzip.exe" } : null,
    gr ? { exe: path.join(gr, "bin", "win64", "bspzip.exe"), gameDir: path.join(gr, "garrysmod"), label: "gmod/win64/bspzip.exe" } : null,
    gr ? { exe: path.join(gr, "bin", "bspzip.exe"), gameDir: path.join(gr, "garrysmod"), label: "gmod/bspzip.exe" } : null,
  ].filter((c) => c && fs.existsSync(c.exe));
  if (raw.length === 0) {
    throw new Error("BSPZIP_NOT_FOUND: No bspzip.exe found in CS:S/bin/x64, CS:S/bin, GarrysMod/bin/win64, or GarrysMod/bin");
  }
  return raw;
}

/**
 * Execute end-to-end lossless BSP optimization on a single map directory using a single
 * reusable work slot, 64-bit `bspzip -repack -compress`, 63-Lump decoded SHA-256
 * invariance verification, `assets/` mirror sync, and same-volume atomic `.opt_tmp` replacement.
 */
export function optimizeMapBspLossless({
  mapDir,
  mapName,
  runtimeCorePath,
  stockIndex,
  workRoot = process.env.AI_HAMMER_PAK_OPT_WORK_ROOT || path.join(os.tmpdir(), "ai_hammer_pak_opt"),
  minBspSaveMB = 0.25,
  minVramSaveMB = 1.0,
  dryRun = false,
}) {
  const absMapDir = path.resolve(mapDir);
  const bspPath = path.join(absMapDir, `${mapName}.bsp`);
  const vmfPath = path.join(absMapDir, `${mapName}.vmf`);
  const luaPath = path.join(absMapDir, `ai_hammer_map_${mapName}.lua`);
  if (!fs.existsSync(bspPath)) {
    throw new Error(`MAP_BSP_NOT_FOUND: ${bspPath}`);
  }

  const origBspBuf = fs.readFileSync(bspPath);
  const preBspBytes = origBspBuf.length;
  const preBspSha256 = sha256Hex(origBspBuf);
  const vmfText = fs.existsSync(vmfPath) ? fs.readFileSync(vmfPath, "utf8") : "";
  const mapLuaText = fs.existsSync(luaPath) ? fs.readFileSync(luaPath, "utf8") : "";
  const runtimeCoreLuaText = runtimeCorePath && fs.existsSync(runtimeCorePath) ? fs.readFileSync(runtimeCorePath, "utf8") : "";

  // Collect protected sign VTFs from localization-dict.json & localization-receipt.json
  const protectedSignVtfs = [];
  for (const lf of ["localization-dict.json", "localization-receipt.json"]) {
    const lp = path.join(absMapDir, lf);
    if (fs.existsSync(lp)) {
      try {
        const raw = fs.readFileSync(lp, "utf8");
        for (const m of raw.matchAll(/"([^"\r\n]+\.vtf)"/gi)) {
          const norm = normalizePakPath(m[1]);
          protectedSignVtfs.push(norm.startsWith("materials/") ? norm : `materials/${norm}`);
        }
      } catch {
        // Ignore malformed optional metadata
      }
    }
  }

  const analysis = analyzeAndTransformBspPakInMemory({
    bspBuf: origBspBuf,
    mapName,
    vmfText,
    mapLuaText,
    runtimeCoreLuaText,
    protectedSignVtfs,
    stockIndex,
  });

  const estCompPrunedMB = (
    analysis.stats.prunedDeadCompBytes +
    analysis.stats.prunedStockDupCompBytes +
    analysis.stats.prunedLegacyVtxCompBytes +
    analysis.stats.prunedOrphanCompBytes +
    analysis.stats.mp3BytesSavedUncomp
  ) / 1048576;
  const vramSavedMB = analysis.stats.vtfVramBytesSaved / 1048576;

  if (analysis.totalChanges === 0 || (estCompPrunedMB < minBspSaveMB && vramSavedMB < minVramSaveMB)) {
    return {
      map: mapName,
      status: "SKIPPED_BELOW_ROI_THRESHOLD",
      preBspMB: +(preBspBytes / 1048576).toFixed(2),
      estBspSaveMB: +estCompPrunedMB.toFixed(2),
      vramSavedMB: +vramSavedMB.toFixed(2),
      stats: analysis.stats,
    };
  }

  if (dryRun) {
    return {
      map: mapName,
      status: "DRY_RUN_ELIGIBLE",
      preBspMB: +(preBspBytes / 1048576).toFixed(2),
      estBspSaveMB: +estCompPrunedMB.toFixed(2),
      vramSavedMB: +vramSavedMB.toFixed(2),
      stats: analysis.stats,
      samplePruned: analysis.prunedEntries.slice(0, 15),
      sampleRewritten: analysis.rewrittenEntries.slice(0, 15),
    };
  }

  // Enforce disk free space gate before writing to D:\ work slot or F:\ / E:\ (B8)
  const libs = discoverSteamLibraries();
  checkDiskFreeSpaceGates({
    workDrivePath: workRoot,
    targetPaths: [absMapDir, ...libs],
    minWorkMB: 2048,
    minTargetMB: 600,
  });

  const tmpDir = path.join(workRoot, "tmp");
  const backupDir = path.join(workRoot, "backups");
  const workSlotBsp = path.join(workRoot, "_work_slot.bsp");
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  // Compute pre-optimization 63-Lump cryptographic digest
  const preDigest = computeBspNonPak63DecodedDigest(origBspBuf);

  // Preserve original BSP backup on D:\ (if not already backed up)
  const backupBspPath = path.join(backupDir, `${mapName}.${preBspSha256.slice(0, 12)}.bsp`);
  if (!fs.existsSync(backupBspPath)) {
    fs.writeFileSync(backupBspPath, origBspBuf);
  }

  // Build STORED BSP in single reusable D:\ work slot and run 64-bit bspzip -repack -compress
  const storedBspBuf = rebuildBspWithStoredPak(origBspBuf, analysis.pakOff, analysis.keptEntries);
  fs.writeFileSync(workSlotBsp, storedBspBuf);

  const bspzipCandidates = resolveBspzipCandidates();
  let repackOk = false;
  let usedBspzip = "";
  let lastErr = "";
  for (const cand of bspzipCandidates) {
    const childEnv = {
      ...process.env,
      TMP: tmpDir,
      TEMP: tmpDir,
      ...(cand.gameDir && fs.existsSync(cand.gameDir) ? { VPROJECT: cand.gameDir } : {}),
    };
    const r = spawnSync(cand.exe, ["-repack", "-compress", workSlotBsp], {
      encoding: "utf8",
      windowsHide: true,
      env: childEnv,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (!r.error && r.status === 0) {
      repackOk = true;
      usedBspzip = cand.label;
      break;
    }
    lastErr = `${cand.exe} exit=${r.status}: ${String(r.stderr || r.stdout || "").slice(-300)}`;
    // Restore storedBspBuf before trying fallback candidate
    fs.writeFileSync(workSlotBsp, storedBspBuf);
  }
  if (!repackOk) {
    throw new Error(`BSPZIP_REPACK_COMPRESS_FAILED (${mapName}): ${lastErr}`);
  }

  const postBspBuf = fs.readFileSync(workSlotBsp);
  const postBspBytes = postBspBuf.length;
  const postBspSha256 = sha256Hex(postBspBuf);

  // Hard Invariant Gate 1: All 63 non-pak lumps (including Lump 35 sub-lumps) MUST be 100% decoded-identical!
  const postDigest = computeBspNonPak63DecodedDigest(postBspBuf);
  if (postDigest.nonPak63DecodedDigestSha256 !== preDigest.nonPak63DecodedDigestSha256) {
    throw new Error(
      `NON_PAK_63_LUMPS_DIGEST_MISMATCH (${mapName}): pre=${preDigest.nonPak63DecodedDigestSha256} != post=${postDigest.nonPak63DecodedDigestSha256}`,
    );
  }

  // Hard Invariant Gate 2: Must strictly reduce BSP size (or meet VRAM threshold without growing BSP)
  const savedBytes = preBspBytes - postBspBytes;
  if (savedBytes <= 0) {
    return {
      map: mapName,
      status: "SKIPPED_NO_BYTE_REDUCTION",
      preBspMB: +(preBspBytes / 1048576).toFixed(2),
      postBspMB: +(postBspBytes / 1048576).toFixed(2),
      stats: analysis.stats,
    };
  }

  // Same-volume atomic replacement: copy -> read-back SHA-256 verify -> rename (B8)
  const sameVolTmp = `${bspPath}.opt_tmp`;
  fs.writeFileSync(sameVolTmp, postBspBuf);
  const verifyWrittenSha = sha256Hex(fs.readFileSync(sameVolTmp));
  if (verifyWrittenSha !== postBspSha256) {
    throw new Error(`ATOMIC_WRITE_READBACK_SHA_MISMATCH (${mapName})`);
  }
  fs.renameSync(sameVolTmp, bspPath);

  // Mirror identical pruning & lossless rewrites to Ported-Maps/<map>/assets/ if present (S5 / B7.3)
  let assetsMirrored = { present: false, movedToBackup: 0, rewritten: 0 };
  const assetsDir = path.join(absMapDir, "assets");
  if (fs.existsSync(assetsDir)) {
    assetsMirrored.present = true;
    const assetsBackupRoot = path.join(workRoot, "assets_backups", mapName);
    const prunedSet = new Set(analysis.prunedEntries.map((p) => p.path));
    const rewrittenMap = new Map(analysis.keptEntries.map((k) => [k.name, k.data]));
    const rewrittenPaths = new Set(analysis.rewrittenEntries.map((r) => r.path));

    for (const rel of prunedSet) {
      const srcAbs = path.join(assetsDir, rel);
      if (fs.existsSync(srcAbs)) {
        const dstAbs = path.join(assetsBackupRoot, rel);
        fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
        fs.copyFileSync(srcAbs, dstAbs);
        // Move out of assets/ without rm by renaming if same drive, else unlink after verified D:\ backup?
        // Wait: Rule #2 forbids rm/del/Remove-Item destructive deletes; move to mapDir top-level _pruned_assets_bak or Recycle Bin!
        const localStageBak = path.join(absMapDir, "_pruned_assets_bak", rel);
        fs.mkdirSync(path.dirname(localStageBak), { recursive: true });
        fs.renameSync(srcAbs, localStageBak);
        assetsMirrored.movedToBackup++;
      }
    }
    for (const rel of rewrittenPaths) {
      const srcAbs = path.join(assetsDir, rel);
      const newBuf = rewrittenMap.get(rel);
      if (fs.existsSync(srcAbs) && newBuf) {
        fs.writeFileSync(srcAbs, newBuf);
        assetsMirrored.rewritten++;
      }
    }
  }

  // Write cryptographic pak-lossless-opt-receipt.json (B7 + RS4)
  const optReceipt = {
    schema: PAK_LOSSLESS_OPT_RECEIPT_SCHEMA,
    timestamp: new Date().toISOString(),
    map: mapName,
    preOptBspSha256: preBspSha256,
    postOptBspSha256: postBspSha256,
    nonPak63DecodedDigestSha256: postDigest.nonPak63DecodedDigestSha256,
    all63NonPakLumpsIdentical: true,
    usedBspzip,
    preBspBytes,
    postBspBytes,
    savedBytes,
    preBspMB: +(preBspBytes / 1048576).toFixed(2),
    postBspMB: +(postBspBytes / 1048576).toFixed(2),
    savedMB: +(savedBytes / 1048576).toFixed(2),
    vramSavedMB: +vramSavedMB.toFixed(2),
    backupBspPath,
    assetsMirrored,
    stats: analysis.stats,
    prunedEntries: analysis.prunedEntries,
    rewrittenEntries: analysis.rewrittenEntries,
  };
  fs.writeFileSync(
    path.join(absMapDir, "pak-lossless-opt-receipt.json"),
    JSON.stringify(optReceipt, null, 2) + "\n",
    "utf8",
  );

  // Refresh compile_pack_receipt_<map>.json if present (preserving lighting/staticHealth/entities & keeping mtime >= vmf)
  const cpPath = path.join(absMapDir, `compile_pack_receipt_${mapName}.json`);
  if (fs.existsSync(cpPath)) {
    try {
      const cp = JSON.parse(fs.readFileSync(cpPath, "utf8"));
      cp.packing = {
        ...(cp.packing || {}),
        keptFiles: analysis.stats.keptEntryCount,
        finalMB: +(postBspBytes / 1048576).toFixed(2),
        compressed: true,
        pakLosslessOptimizedAt: optReceipt.timestamp,
        pakLosslessSavedMB: optReceipt.savedMB,
        pakLosslessVramSavedMB: optReceipt.vramSavedMB,
      };
      fs.writeFileSync(cpPath, JSON.stringify(cp, null, 2) + "\n", "utf8");
    } catch {
      // Non-fatal if legacy receipt format
    }
  }

  return {
    map: mapName,
    status: "OPTIMIZED",
    preOptBspSha256: preBspSha256,
    postOptBspSha256: postBspSha256,
    nonPak63DecodedDigestSha256: postDigest.nonPak63DecodedDigestSha256,
    usedBspzip,
    preBspMB: optReceipt.preBspMB,
    postBspMB: optReceipt.postBspMB,
    savedMB: optReceipt.savedMB,
    vramSavedMB: optReceipt.vramSavedMB,
    stats: analysis.stats,
    backupBspPath,
  };
}
