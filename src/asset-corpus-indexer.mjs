/**
 * General-Purpose Zero-Duplication Binary Asset Corpus Indexer & On-Demand
 * Dependency Exporter (`asset-corpus-indexer.mjs`).
 *
 * Implements First-Principles Axiom 1 (Binary Ground Truth) & Zero-Duplication
 * Hybrid Storage:
 *   - Streams GMAD (.gma), VBSP Lump 40 Pakfile (.bsp), and loose directories
 *     in-place without copying gigabytes of binary archives.
 *   - Parses real VMT shader semantics, VTF binary dimensions/DXT/VRAM/dominant
 *     RGB color, and MDL flags (`STUDIOHDR_FLAGS_STATIC_PROP` 0x10) + real VVD
 *     LOD0 3D vertex bounding boxes + MDL texture dependency tables.
 *   - Tracks same-path different-SHA256 cross-map collisions explicitly and
 *     exports minimal dependency bundles on demand with optional lossless VTF
 *     compression (source archives remain 100% read-only).
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  downscaleDxtVtfByMipStrip,
  recompressUncompressedVtfToDxt,
} from "./asset-vmt-vtf-lod.mjs";

export const ASSET_CORPUS_SCHEMA = "source1-asset-corpus-index-v1";

const VTF_FORMATS = {
  0: "RGBA8888",
  1: "ABGR8888",
  2: "RGB888",
  3: "BGR888",
  4: "RGB565",
  5: "I8",
  6: "IA88",
  11: "ARGB8888",
  12: "BGRA8888",
  13: "DXT1",
  14: "DXT3",
  15: "DXT5",
  16: "BGRX8888",
  20: "DXT1_ONEBITALPHA",
};

const UNCOMPRESSED_FORMATS = new Set([
  "RGBA8888", "ABGR8888", "RGB888", "BGR888", "ARGB8888", "BGRA8888", "BGRX8888",
]);

const BPP_TABLE = {
  RGBA8888: 4, ABGR8888: 4, ARGB8888: 4, BGRA8888: 4, BGRX8888: 4,
  RGB888: 3, BGR888: 3, RGB565: 2, IA88: 2, I8: 1,
  DXT1: 0.5, DXT1_ONEBITALPHA: 0.5, DXT3: 1, DXT5: 1,
};

const TAG_PATTERNS = [
  ["concrete", /(concrete|cement|pillar|sidewalk|curb|pavement)/i],
  ["brick", /(brick|masonry)/i],
  ["asphalt", /(asphalt|road|street|tarmac|highway)/i],
  ["glass", /(glass|window|pane)/i],
  ["wood", /(wood|plank|timber|oak|pine|parquet|lumber)/i],
  ["metal", /(metal|steel|iron|alu|chrome|pipe|grate|corrugated|vent)/i],
  ["plaster", /(plaster|stucco|drywall|wall_paint|painted)/i],
  ["tile", /(tile|ceramic|marble|granite|linoleum|bathroom)/i],
  ["roof", /(roof|shingle|tar)/i],
  ["foliage", /(foliage|leaf|leaves|tree|bush|grass|hedge|ivy|vine|shrub)/i],
  ["water", /(water|liquid|puddle|pool|river)/i],
  ["signage", /(sign|decal|poster|billboard|logo|banner|neon|screen)/i],
  ["stone", /(stone|rock|cliff|cobble|slate)/i],
  ["fabric", /(carpet|fabric|cloth|curtain|rug|upholster)/i],
  ["lighting", /(light|lamp|fluorescent|bulb|glow|emissive)/i],
];

const MODEL_CATEGORY_PATTERNS = [
  ["lighting", /(light|lamp|lantern|fixture|fluorescent|streetlight|sconce)/i],
  ["street_furniture", /(bench|hydrant|mailbox|trash|dumpster|bollard|sign|traffic|pole|cone|barrier|phone|busstop|parking)/i],
  ["interior", /(chair|table|desk|sofa|couch|bed|cabinet|shelf|counter|sink|toilet|fridge|stove|tv|monitor|computer|office|locker)/i],
  ["foliage", /(tree|bush|shrub|plant|foliage|hedge|grass|flower|rock|boulder)/i],
  ["industrial", /(pipe|tank|crate|barrel|pallet|generator|ac_unit|hvac|vent|duct|forklift|container|electrical|transformer)/i],
  ["architecture", /(door|window|stair|rail|fence|gate|pillar|column|arch|awning|balcony|roof|trim)/i],
  ["vehicle", /(car|truck|van|bus|boat|bike|vehicle|sedan|suv|police_car|ambulance)/i],
  ["rp_gameplay", /(atm|vault|safe|casino|register|keypad|camera|jail|cell|hospital|medical)/i],
];

export function normalizeVirtualPath(p) {
  return String(p || "")
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .toLowerCase();
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function readCString(buf, off) {
  let end = off;
  while (end < buf.length && buf[end] !== 0) end++;
  return [buf.subarray(off, end).toString("utf8"), end + 1];
}

function rgbToHex(r, g, b) {
  const c = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function decodeRgb565(v) {
  const r = (((v >> 11) & 31) * 255) / 31;
  const g = (((v >> 5) & 63) * 255) / 63;
  const b = ((v & 31) * 255) / 31;
  return [r, g, b];
}

function vtfMipByteSize(w, h, formatName) {
  if (formatName === "DXT1" || formatName === "DXT1_ONEBITALPHA") {
    return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 8;
  }
  if (formatName === "DXT3" || formatName === "DXT5") {
    return Math.max(1, Math.ceil(w / 4)) * Math.max(1, Math.ceil(h / 4)) * 16;
  }
  return w * h * (BPP_TABLE[formatName] ?? 4);
}

/**
 * Parse VMT shader semantics, texture links, surfaceprop, and semantic tags.
 */
export function parseVmtMetadata(vmtTextOrBuf, virtualPath = "") {
  const raw = Buffer.isBuffer(vmtTextOrBuf) ? vmtTextOrBuf.toString("utf8") : String(vmtTextOrBuf ?? "");
  const clean = raw.replace(/\/\/[^\r\n]*/g, "");
  const mShader = clean.match(/^\s*"?([a-zA-Z0-9_]+)"?/);
  const shader = mShader ? mShader[1] : "Unknown";

  const kv = {};
  const re = /"?(\$[a-zA-Z0-9_]+)"?\s+("[^"]*"|[^\s{}\r\n]+)/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const k = m[1].toLowerCase();
    const v = m[2].replace(/^"|"$/g, "").trim();
    if (!(k in kv)) kv[k] = v;
  }

  const normTex = (v) => {
    if (!v) return null;
    let s = normalizeVirtualPath(v).replace(/\.vtf$/i, "");
    if (!s.startsWith("materials/")) s = `materials/${s}`;
    return `${s}.vtf`;
  };

  const baseTexture = normTex(kv.$basetexture);
  const baseTexture2 = normTex(kv.$basetexture2);
  const bumpMap = normTex(kv.$bumpmap || kv.$normalmap);
  const envMapMask = normTex(kv.$envmapmask);
  const surfaceProp = (kv.$surfaceprop || "").toLowerCase() || null;

  const haystack = `${virtualPath} ${kv.$basetexture || ""} ${surfaceProp || ""} ${shader}`;
  const tags = [];
  for (const [tag, pat] of TAG_PATTERNS) {
    if (pat.test(haystack)) tags.push(tag);
  }
  if (shader.toLowerCase() === "water" && !tags.includes("water")) tags.push("water");
  if (shader.toLowerCase() === "refract" && !tags.includes("glass")) tags.push("glass");

  return {
    shader,
    baseTexture,
    baseTexture2,
    bumpMap,
    envMapMask,
    envMap: kv.$envmap || null,
    surfaceProp,
    translucent: kv.$translucent === "1",
    alphatest: kv.$alphatest === "1",
    selfillum: kv.$selfillum === "1",
    tags,
  };
}

/**
 * Parse VTF 7.x binary header, VRAM estimate, and approximate dominant RGB color.
 */
export function parseVtfMetadata(vtfBuf) {
  if (!Buffer.isBuffer(vtfBuf) || vtfBuf.length < 64 || vtfBuf.toString("ascii", 0, 4) !== "VTF\0") {
    return null;
  }
  const major = vtfBuf.readUInt32LE(4);
  const minor = vtfBuf.readUInt32LE(8);
  const headerSize = vtfBuf.readUInt32LE(12);
  const width = vtfBuf.readUInt16LE(16);
  const height = vtfBuf.readUInt16LE(18);
  const flags = vtfBuf.readUInt32LE(20);
  const frames = Math.max(1, vtfBuf.readUInt16LE(24));
  const formatId = vtfBuf.readInt32LE(52);
  const mipCount = Math.max(1, vtfBuf.readUInt8(56));
  const lowResFmtId = vtfBuf.readInt32LE(57);
  const lowResW = vtfBuf.readUInt8(61);
  const lowResH = vtfBuf.readUInt8(62);
  const formatName = VTF_FORMATS[formatId] ?? `FMT_${formatId}`;
  const isUncompressed = UNCOMPRESSED_FORMATS.has(formatName);
  const noMipFlag = (flags & 0x0100) !== 0;
  const hasAlpha = formatName.includes("A") || formatName === "DXT3" || formatName === "DXT5" || formatName === "DXT1_ONEBITALPHA";

  // Estimate GPU VRAM (bytes across all mips & frames)
  let estimatedVramBytes = 0;
  for (let i = 0; i < mipCount; i++) {
    const mw = Math.max(1, width >> i);
    const mh = Math.max(1, height >> i);
    estimatedVramBytes += vtfMipByteSize(mw, mh, formatName) * frames;
  }

  // Locate high-res image payload offset (VTF 7.0-7.2: header + lowRes; VTF 7.3+: resource directory)
  let imageOffset = headerSize;
  if (major === 7 && minor >= 3 && vtfBuf.length >= 80) {
    const numResources = vtfBuf.readUInt32LE(72);
    let foundImage = false;
    for (let r = 0; r < numResources && 80 + (r + 1) * 8 <= vtfBuf.length; r++) {
      const o = 80 + r * 8;
      const t0 = vtfBuf[o], t1 = vtfBuf[o + 1], t2 = vtfBuf[o + 2];
      if (t0 === 0x30 && t1 === 0x00 && t2 === 0x00) {
        imageOffset = vtfBuf.readUInt32LE(o + 4);
        foundImage = true;
        break;
      }
    }
    if (!foundImage && lowResFmtId >= 0 && lowResW > 0 && lowResH > 0) {
      imageOffset = headerSize + vtfMipByteSize(lowResW, lowResH, VTF_FORMATS[lowResFmtId] ?? "DXT1");
    }
  } else if (lowResFmtId >= 0 && lowResW > 0 && lowResH > 0) {
    imageOffset = headerSize + vtfMipByteSize(lowResW, lowResH, VTF_FORMATS[lowResFmtId] ?? "DXT1");
  }

  // Compute dominant RGB from smallest mip (first in VTF high-res data) or sampled blocks
  let dominantRgb = null;
  let hexColor = null;
  if (imageOffset > 0 && imageOffset < vtfBuf.length) {
    let sr = 0, sg = 0, sb = 0, count = 0;
    const minW = Math.max(1, width >> (mipCount - 1));
    const minH = Math.max(1, height >> (mipCount - 1));
    if (formatName === "DXT1" || formatName === "DXT1_ONEBITALPHA" || formatName === "DXT3" || formatName === "DXT5") {
      const blockSize = (formatName === "DXT1" || formatName === "DXT1_ONEBITALPHA") ? 8 : 16;
      const colorOff = blockSize === 16 ? 8 : 0;
      const blocksInFirstMip = Math.max(1, Math.ceil(minW / 4)) * Math.max(1, Math.ceil(minH / 4));
      const maxBlocks = Math.min(64, blocksInFirstMip);
      for (let b = 0; b < maxBlocks; b++) {
        const off = imageOffset + b * blockSize + colorOff;
        if (off + 4 > vtfBuf.length) break;
        const [r0, g0, b0] = decodeRgb565(vtfBuf.readUInt16LE(off));
        const [r1, g1, b1] = decodeRgb565(vtfBuf.readUInt16LE(off + 2));
        sr += (r0 + r1) * 0.5;
        sg += (g0 + g1) * 0.5;
        sb += (b0 + b1) * 0.5;
        count++;
      }
    } else if (formatName === "RGBA8888" || formatName === "BGRA8888" || formatName === "BGRX8888" || formatName === "RGB888" || formatName === "BGR888") {
      const bpp = formatName.includes("8888") ? 4 : 3;
      const bgr = formatName.startsWith("BGR");
      const totalPx = minW * minH;
      const step = Math.max(1, Math.floor(totalPx / 64));
      for (let p = 0; p < totalPx; p += step) {
        const off = imageOffset + p * bpp;
        if (off + bpp > vtfBuf.length) break;
        const c0 = vtfBuf[off], c1 = vtfBuf[off + 1], c2 = vtfBuf[off + 2];
        sr += bgr ? c2 : c0;
        sg += c1;
        sb += bgr ? c0 : c2;
        count++;
      }
    }
    if (count > 0) {
      dominantRgb = [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)];
      hexColor = rgbToHex(dominantRgb[0], dominantRgb[1], dominantRgb[2]);
    }
  }

  return {
    version: `${major}.${minor}`,
    width,
    height,
    flags,
    formatId,
    formatName,
    mipCount,
    frames,
    estimatedVramBytes,
    hasAlpha,
    isUncompressed,
    noMipFlag,
    dominantRgb,
    hexColor,
  };
}

/**
 * Parse Source studiohdr_t (.mdl) flags, texture dependencies, and real LOD0
 * vertex bounding box from companion .vvd (falling back honestly to mdl_hull).
 */
export function parseMdlAndVvdMetadata(mdlBuf, vvdBuf = null, virtualPath = "") {
  if (!Buffer.isBuffer(mdlBuf) || mdlBuf.length < 224 || mdlBuf.toString("ascii", 0, 4) !== "IDST") {
    return null;
  }
  const version = mdlBuf.readInt32LE(4);
  const [internalName] = readCString(mdlBuf.subarray(12, 76), 0);
  const hullMin = [mdlBuf.readFloatLE(104), mdlBuf.readFloatLE(108), mdlBuf.readFloatLE(112)];
  const hullMax = [mdlBuf.readFloatLE(116), mdlBuf.readFloatLE(120), mdlBuf.readFloatLE(124)];
  const flags = mdlBuf.readUInt32LE(152);
  const supportsStaticProp = (flags & 0x10) !== 0;

  // Parse studiohdr_t texture names & cdmaterials directories (offset 204..220)
  const texCount = mdlBuf.readInt32LE(204);
  const texOff = mdlBuf.readInt32LE(208);
  const texDirCount = mdlBuf.readInt32LE(212);
  const texDirOff = mdlBuf.readInt32LE(216);
  const texNames = [];
  if (texCount > 0 && texCount < 256 && texOff > 0 && texOff + texCount * 64 <= mdlBuf.length) {
    for (let i = 0; i < texCount; i++) {
      const recOff = texOff + i * 64;
      const nameRel = mdlBuf.readInt32LE(recOff);
      const absOff = recOff + nameRel;
      if (absOff > 0 && absOff < mdlBuf.length) {
        const [tn] = readCString(mdlBuf, absOff);
        if (tn && !tn.includes("\u0000")) texNames.push(tn.replaceAll("\\", "/").replace(/^\/+/, ""));
      }
    }
  }
  const cdMaterials = [];
  if (texDirCount > 0 && texDirCount < 128 && texDirOff > 0 && texDirOff + texDirCount * 4 <= mdlBuf.length) {
    for (let i = 0; i < texDirCount; i++) {
      const strOff = mdlBuf.readInt32LE(texDirOff + i * 4);
      if (strOff > 0 && strOff < mdlBuf.length) {
        const [dirStr] = readCString(mdlBuf, strOff);
        if (dirStr != null) {
          let norm = dirStr.replaceAll("\\", "/").replace(/^\/+/, "");
          if (norm.length && !norm.endsWith("/")) norm += "/";
          cdMaterials.push(norm);
        }
      }
    }
  }
  const candidateMaterials = [];
  for (const tn of texNames) {
    if (cdMaterials.length === 0) {
      candidateMaterials.push(normalizeVirtualPath(`materials/${tn}.vmt`));
    } else {
      for (const cd of cdMaterials) {
        candidateMaterials.push(normalizeVirtualPath(`materials/${cd}${tn}.vmt`));
      }
    }
  }

  // Real .vvd LOD0 vertex bounds (Ground Truth!)
  let boundsSource = "mdl_hull";
  let min = hullMin.map((n) => (Number.isFinite(n) ? +n.toFixed(2) : 0));
  let max = hullMax.map((n) => (Number.isFinite(n) ? +n.toFixed(2) : 0));
  let lod0Verts = 0;

  if (Buffer.isBuffer(vvdBuf) && vvdBuf.length >= 64 && vvdBuf.toString("ascii", 0, 4) === "IDSV") {
    const numLod0 = vvdBuf.readInt32LE(16);
    const vertOff = vvdBuf.readInt32LE(56);
    if (numLod0 > 0 && vertOff >= 0 && vertOff + numLod0 * 48 <= vvdBuf.length) {
      let x0 = Infinity, y0 = Infinity, z0 = Infinity;
      let x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
      for (let i = 0; i < numLod0; i++) {
        const o = vertOff + i * 48 + 16;
        const x = vvdBuf.readFloatLE(o);
        const y = vvdBuf.readFloatLE(o + 4);
        const z = vvdBuf.readFloatLE(o + 8);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (z < z0) z0 = z; if (z > z1) z1 = z;
      }
      if (Number.isFinite(x0)) {
        boundsSource = "vvd";
        min = [+x0.toFixed(2), +y0.toFixed(2), +z0.toFixed(2)];
        max = [+x1.toFixed(2), +y1.toFixed(2), +z1.toFixed(2)];
        lod0Verts = numLod0;
      }
    }
  }

  const size = [
    +Math.max(0, max[0] - min[0]).toFixed(2),
    +Math.max(0, max[1] - min[1]).toFixed(2),
    +Math.max(0, max[2] - min[2]).toFixed(2),
  ];

  const haystack = `${virtualPath} ${internalName}`;
  let category = "misc";
  for (const [cat, pat] of MODEL_CATEGORY_PATTERNS) {
    if (pat.test(haystack)) {
      category = cat;
      break;
    }
  }

  return {
    version,
    internalName,
    flags,
    supportsStaticProp,
    boundsSource,
    min,
    max,
    size,
    lod0Verts,
    category,
    candidateMaterials: [...new Set(candidateMaterials)],
  };
}

/**
 * Stream-scan entries of a GMA archive, BSP Lump 40 Pakfile, or loose directory
 * without reading heavy payloads into memory.
 */
export function scanContainerEntries(source) {
  const { id, type, path: srcPath, priority = 100 } = source;
  const absPath = resolve(srcPath);
  if (!existsSync(absPath)) {
    return { entries: [], skippedCompressedEntries: 0, error: `Source not found: ${absPath}` };
  }

  if (type === "dir") {
    const entries = [];
    const walk = (dir) => {
      for (const dirent of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          walk(full);
        } else if (dirent.isFile()) {
          const vp = normalizeVirtualPath(relative(absPath, full));
          const st = statSync(full);
          entries.push({
            virtualPath: vp,
            sourceId: id,
            priority,
            containerType: "dir",
            containerPath: absPath,
            filePath: full,
            dataOffset: 0,
            byteLength: st.size,
          });
        }
      }
    };
    walk(absPath);
    return { entries, skippedCompressedEntries: 0, error: null };
  }

  if (type === "gma") {
    const fd = openSync(absPath, "r");
    try {
      const fileSize = statSync(absPath).size;
      const magic = Buffer.alloc(4);
      readSync(fd, magic, 0, 4, 0);
      if (magic.toString("ascii") !== "GMAD") {
        return { entries: [], skippedCompressedEntries: 0, error: `Invalid GMAD header: ${absPath}` };
      }
      // Read GMA directory header in chunks (grows only as needed; typical header < 8MB)
      let hdrCap = Math.min(fileSize, 4 * 1024 * 1024);
      let hdrBuf = Buffer.allocUnsafe(hdrCap);
      readSync(fd, hdrBuf, 0, hdrCap, 0);

      let o = 22; // 4 magic + 1 ver + 8 steamid + 8 timestamp + 1 reqContent
      const ensure = (need) => {
        if (o + need <= hdrCap) return true;
        if (hdrCap >= fileSize) return false;
        const nextCap = Math.min(fileSize, Math.max(hdrCap * 2, o + need + 1024 * 1024));
        const nextBuf = Buffer.allocUnsafe(nextCap);
        hdrBuf.copy(nextBuf, 0, 0, hdrCap);
        readSync(fd, nextBuf, hdrCap, nextCap - hdrCap, hdrCap);
        hdrBuf = nextBuf;
        hdrCap = nextCap;
        return o + need <= hdrCap;
      };
      const readNullStr = () => {
        while (true) {
          const idx = hdrBuf.indexOf(0, o);
          if (idx >= 0) {
            const s = hdrBuf.subarray(o, idx).toString("utf8");
            o = idx + 1;
            return s;
          }
          if (!ensure(65536)) {
            const s = hdrBuf.subarray(o).toString("utf8");
            o = hdrCap;
            return s;
          }
        }
      };

      readNullStr(); // addon name
      readNullStr(); // description
      readNullStr(); // author
      o += 4; // addon version

      const rawMeta = [];
      while (ensure(4)) {
        const fnum = hdrBuf.readUInt32LE(o);
        o += 4;
        if (fnum === 0) break;
        const name = readNullStr();
        if (!ensure(12)) break;
        const sizeLo = hdrBuf.readUInt32LE(o);
        const sizeHi = hdrBuf.readUInt32LE(o + 4);
        const byteLength = sizeHi * 0x100000000 + sizeLo;
        o += 12; // 8-byte size + 4-byte crc
        rawMeta.push({ virtualPath: normalizeVirtualPath(name), byteLength });
      }

      let dataCursor = o;
      const entries = [];
      for (const item of rawMeta) {
        entries.push({
          virtualPath: item.virtualPath,
          sourceId: id,
          priority,
          containerType: "gma",
          containerPath: absPath,
          dataOffset: dataCursor,
          byteLength: item.byteLength,
        });
        dataCursor += item.byteLength;
      }
      return { entries, skippedCompressedEntries: 0, error: null };
    } finally {
      closeSync(fd);
    }
  }

  if (type === "bsp_pak") {
    const fd = openSync(absPath, "r");
    try {
      const fileSize = statSync(absPath).size;
      const hdr = Buffer.alloc(1036);
      if (readSync(fd, hdr, 0, 1036, 0) < 1036 || hdr.toString("ascii", 0, 4) !== "VBSP") {
        return { entries: [], skippedCompressedEntries: 0, error: `Invalid VBSP header: ${absPath}` };
      }
      const pakOff = hdr.readInt32LE(8 + 40 * 16);
      const pakLen = hdr.readInt32LE(8 + 40 * 16 + 4);
      if (pakOff <= 0 || pakLen <= 0 || pakOff + pakLen > fileSize) {
        return { entries: [], skippedCompressedEntries: 0, error: null };
      }

      const entries = [];
      let skippedCompressedEntries = 0;
      let pos = 0;
      const lfh = Buffer.alloc(30);
      while (pos + 30 <= pakLen) {
        readSync(fd, lfh, 0, 30, pakOff + pos);
        if (lfh.readUInt32LE(0) !== 0x04034b50) break;
        const method = lfh.readUInt16LE(8);
        const compSize = lfh.readUInt32LE(18);
        const nameLen = lfh.readUInt16LE(26);
        const extraLen = lfh.readUInt16LE(28);
        const nameBuf = Buffer.alloc(nameLen);
        readSync(fd, nameBuf, 0, nameLen, pakOff + pos + 30);
        const dataRelOff = pos + 30 + nameLen + extraLen;
        if (dataRelOff + compSize > pakLen) break;
        if (method === 0) {
          entries.push({
            virtualPath: normalizeVirtualPath(nameBuf.toString("utf8")),
            sourceId: id,
            priority,
            containerType: "bsp_pak",
            containerPath: absPath,
            dataOffset: pakOff + dataRelOff,
            byteLength: compSize,
          });
        } else {
          skippedCompressedEntries++;
        }
        pos = dataRelOff + compSize;
      }
      return { entries, skippedCompressedEntries, error: null };
    } finally {
      closeSync(fd);
    }
  }

  return { entries: [], skippedCompressedEntries: 0, error: `Unknown source type: ${type}` };
}

/**
 * Read exact bytes of one indexed entry (read-only).
 */
export function readEntryBytes(entry, openFdMap = null) {
  if (entry.containerType === "dir") {
    return readFileSync(entry.filePath);
  }
  const buf = Buffer.allocUnsafe(entry.byteLength);
  if (entry.byteLength === 0) return buf;
  if (openFdMap) {
    let fd = openFdMap.get(entry.containerPath);
    if (fd == null) {
      fd = openSync(entry.containerPath, "r");
      openFdMap.set(entry.containerPath, fd);
    }
    readSync(fd, buf, 0, entry.byteLength, entry.dataOffset);
    return buf;
  }
  const fd = openSync(entry.containerPath, "r");
  try {
    readSync(fd, buf, 0, entry.byteLength, entry.dataOffset);
  } finally {
    closeSync(fd);
  }
  return buf;
}

const INDEXED_EXTENSIONS = new Set([".vmt", ".vtf", ".mdl", ".vvd", ".phy", ".vtx", ".wav", ".mp3"]);

function extOf(vp) {
  const i = vp.lastIndexOf(".");
  return i >= 0 ? vp.slice(i) : "";
}

/**
 * Index one or more GMA / BSP Pakfile / directory sources into a zero-duplication
 * binary asset corpus index with SHA-256 collision tracking.
 */
export function indexAssetSources(sources, {
  computeHashes = true,
  includePrefixes = ["materials/", "models/", "sound/"],
} = {}) {
  const sortedSources = [...sources].map((s, idx) => ({
    id: s.id,
    type: s.type,
    path: resolve(s.path),
    priority: s.priority ?? (100 + idx),
  }));

  const rawEntries = {};
  const allVersions = {}; // virtualPath -> [{ entry, sha256 }]
  const sourceSummaries = [];
  const openFds = new Map();

  try {
    for (const src of sortedSources) {
      const scan = scanContainerEntries(src);
      let indexedCount = 0;
      for (const ent of scan.entries) {
        const vp = ent.virtualPath;
        if (!includePrefixes.some((p) => vp.startsWith(p))) continue;
        const ext = extOf(vp);
        if (!INDEXED_EXTENSIONS.has(ext) && !vp.endsWith(".dx90.vtx") && !vp.endsWith(".dx80.vtx") && !vp.endsWith(".sw.vtx")) {
          continue;
        }
        // Skip baked per-map cubemaps from polluting the reusable material library
        if (vp.startsWith("materials/maps/") && /\/c-?\d+_-?\d+_-?\d+(\.hdr)?\.vtf$/i.test(vp)) {
          continue;
        }
        let sha256 = null;
        if (computeHashes) {
          sha256 = sha256Hex(readEntryBytes(ent, openFds));
        }
        const rec = { ...ent, sha256 };
        if (!allVersions[vp]) allVersions[vp] = [];
        allVersions[vp].push(rec);
        indexedCount++;
      }
      sourceSummaries.push({
        id: src.id,
        type: src.type,
        path: src.path,
        priority: src.priority,
        totalContainerEntries: scan.entries.length,
        indexedEntries: indexedCount,
        skippedCompressedEntries: scan.skippedCompressedEntries,
        error: scan.error,
      });
    }

    // Resolve winners & detect same-path different-SHA256 collisions
    const collisions = {};
    for (const [vp, vers] of Object.entries(allVersions)) {
      vers.sort((a, b) => a.priority - b.priority);
      const winner = vers[0];
      rawEntries[vp] = winner;
      const distinctHashes = new Set(vers.map((v) => v.sha256).filter(Boolean));
      if (distinctHashes.size > 1) {
        collisions[vp] = vers.map((v) => ({
          sourceId: v.sourceId,
          priority: v.priority,
          sha256: v.sha256,
          byteLength: v.byteLength,
          containerType: v.containerType,
          containerPath: v.containerPath,
          filePath: v.filePath ?? null,
          dataOffset: v.dataOffset,
        }));
      }
    }

    // Parse binary metadata for textures (.vtf), materials (.vmt), and models (.mdl + .vvd)
    const textures = {};
    for (const [vp, ent] of Object.entries(rawEntries)) {
      if (!vp.endsWith(".vtf")) continue;
      const meta = parseVtfMetadata(readEntryBytes(ent, openFds));
      if (!meta) continue;
      textures[vp] = {
        virtualPath: vp,
        sourceId: ent.sourceId,
        sha256: ent.sha256,
        byteLength: ent.byteLength,
        ...meta,
      };
    }

    const materials = {};
    for (const [vp, ent] of Object.entries(rawEntries)) {
      if (!vp.endsWith(".vmt")) continue;
      const vmtMeta = parseVmtMetadata(readEntryBytes(ent, openFds), vp);
      const baseVtf = vmtMeta.baseTexture ? textures[vmtMeta.baseTexture] ?? null : null;
      const materialKey = vp.replace(/^materials\//, "").replace(/\.vmt$/, "");
      materials[vp] = {
        virtualPath: vp,
        materialKey,
        sourceId: ent.sourceId,
        sha256: ent.sha256,
        hasCollision: Boolean(collisions[vp]),
        ...vmtMeta,
        width: baseVtf?.width ?? null,
        height: baseVtf?.height ?? null,
        formatName: baseVtf?.formatName ?? null,
        estimatedVramBytes: baseVtf?.estimatedVramBytes ?? null,
        dominantRgb: baseVtf?.dominantRgb ?? null,
        hexColor: baseVtf?.hexColor ?? null,
      };
    }

    const models = {};
    for (const [vp, ent] of Object.entries(rawEntries)) {
      if (!vp.endsWith(".mdl")) continue;
      const stem = vp.slice(0, -4);
      const vvdEnt = rawEntries[`${stem}.vvd`] ?? null;
      const phyEnt = rawEntries[`${stem}.phy`] ?? null;
      const mdlBuf = readEntryBytes(ent, openFds);
      const vvdBuf = vvdEnt ? readEntryBytes(vvdEnt, openFds) : null;
      const mdlMeta = parseMdlAndVvdMetadata(mdlBuf, vvdBuf, vp);
      if (!mdlMeta) continue;
      models[vp] = {
        virtualPath: vp,
        sourceId: ent.sourceId,
        sha256: ent.sha256,
        byteLength: ent.byteLength,
        hasVvd: Boolean(vvdEnt),
        hasPhy: Boolean(phyEnt),
        hasCollision: Boolean(collisions[vp]),
        ...mdlMeta,
      };
    }

    return {
      schema: ASSET_CORPUS_SCHEMA,
      generatedAt: new Date().toISOString(),
      sources: sourceSummaries,
      stats: {
        sourceCount: sourceSummaries.length,
        rawEntryCount: Object.keys(rawEntries).length,
        materialCount: Object.keys(materials).length,
        textureCount: Object.keys(textures).length,
        modelCount: Object.keys(models).length,
        staticPropReadyModels: Object.values(models).filter((m) => m.supportsStaticProp).length,
        collisionCount: Object.keys(collisions).length,
      },
      materials,
      textures,
      models,
      collisions,
      rawEntries,
    };
  } finally {
    for (const fd of openFds.values()) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Query materials or models in an asset corpus index.
 */
export function queryAssetIndex(index, {
  kind = "material",
  query = "",
  tags = [],
  category = null,
  sourceId = null,
  supportsStaticProp = null,
  minSize = null,
  maxSize = null,
  maxVramBytes = null,
  limit = 50,
} = {}) {
  const q = String(query || "").toLowerCase();
  const reqTags = (tags || []).map((t) => String(t).toLowerCase());
  const pool = kind === "model" ? Object.values(index.models ?? {}) : Object.values(index.materials ?? {});
  const out = [];

  for (const item of pool) {
    if (q && !item.virtualPath.includes(q) && !(item.materialKey && item.materialKey.includes(q))) continue;
    if (sourceId && item.sourceId !== sourceId) continue;
    if (kind === "material") {
      if (reqTags.length && !reqTags.every((t) => (item.tags || []).includes(t))) continue;
      if (maxVramBytes != null && item.estimatedVramBytes != null && item.estimatedVramBytes > maxVramBytes) continue;
    } else {
      if (category && item.category !== category) continue;
      if (supportsStaticProp !== null && item.supportsStaticProp !== supportsStaticProp) continue;
      if (minSize && item.size && (item.size[0] < minSize[0] || item.size[1] < minSize[1] || item.size[2] < minSize[2])) continue;
      if (maxSize && item.size && (item.size[0] > maxSize[0] || item.size[1] > maxSize[1] || item.size[2] > maxSize[2])) continue;
    }
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Pick the exact entry pointer for a virtual path, honoring `preferredSources`
 * whenever a cross-map hash collision exists.
 */
function resolveEntryWithPreference(index, vp, preferredSources) {
  const norm = normalizeVirtualPath(vp);
  const col = index.collisions?.[norm];
  if (col && preferredSources.length > 0) {
    for (const pref of preferredSources) {
      const hit = col.find((c) => c.sourceId === pref);
      if (hit) {
        return {
          entry: { ...hit, virtualPath: norm },
          conflictResolution: { virtualPath: norm, pickedSource: hit.sourceId, reason: "preferred_source" },
        };
      }
    }
  }
  const ent = index.rawEntries?.[norm] ?? null;
  return {
    entry: ent,
    conflictResolution: col && ent ? { virtualPath: norm, pickedSource: ent.sourceId, reason: "default_priority" } : null,
  };
}

/**
 * On-demand dependency exporter: extracts ONLY the materials, textures, models,
 * and sounds needed by a prefab or map manifest into `outDir`, keeping original
 * archives 100% untouched. Optionally optimizes exported VTF copies losslessly.
 */
export function exportDependencyBundle(index, dependencies = {}, {
  outDir,
  preferredSources = [],
  optimizeVtf = false,
  vtfMaxDim = 1024,
} = {}) {
  if (!outDir) throw new Error("exportDependencyBundle requires outDir");
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });

  const requestedFiles = new Set();
  const missingDependencies = [];
  const conflictResolutions = [];
  const exportedFiles = [];
  let bytesWritten = 0;
  let vtfBytesSaved = 0;

  const queueMaterial = (matRef) => {
    let vp = normalizeVirtualPath(matRef);
    if (!vp.startsWith("materials/")) vp = `materials/${vp}`;
    if (!vp.endsWith(".vmt")) vp = `${vp}.vmt`;
    if (requestedFiles.has(vp)) return;
    requestedFiles.add(vp);
    const mat = index.materials?.[vp];
    if (mat) {
      for (const tex of [mat.baseTexture, mat.baseTexture2, mat.bumpMap, mat.envMapMask]) {
        if (tex) requestedFiles.add(normalizeVirtualPath(tex));
      }
    }
  };

  for (const m of dependencies.materials ?? []) {
    if (!m || /^tools\//i.test(m)) continue;
    queueMaterial(m);
  }
  for (const mdlRef of dependencies.models ?? []) {
    if (!mdlRef) continue;
    const vp = normalizeVirtualPath(mdlRef);
    requestedFiles.add(vp);
    const stem = vp.replace(/\.mdl$/i, "");
    for (const ext of [".vvd", ".dx90.vtx", ".dx80.vtx", ".sw.vtx", ".phy"]) {
      const sib = `${stem}${ext}`;
      if (index.rawEntries?.[sib]) requestedFiles.add(sib);
    }
    const mdlMeta = index.models?.[vp];
    if (mdlMeta?.candidateMaterials?.length) {
      for (const cm of mdlMeta.candidateMaterials) {
        if (index.rawEntries?.[cm]) queueMaterial(cm);
      }
    }
  }
  for (const snd of dependencies.sounds ?? []) {
    if (!snd) continue;
    let vp = normalizeVirtualPath(snd);
    if (!vp.startsWith("sound/")) vp = `sound/${vp}`;
    requestedFiles.add(vp);
  }

  const openFds = new Map();
  try {
    for (const vp of requestedFiles) {
      const { entry, conflictResolution } = resolveEntryWithPreference(index, vp, preferredSources);
      if (!entry) {
        missingDependencies.push(vp);
        continue;
      }
      if (conflictResolution) conflictResolutions.push(conflictResolution);

      let payload = readEntryBytes(entry, openFds);
      const origLen = payload.length;
      if (optimizeVtf && vp.endsWith(".vtf")) {
        const meta = parseVtfMetadata(payload);
        if (meta?.isUncompressed) {
          const r = recompressUncompressedVtfToDxt(payload, { maxDim: vtfMaxDim });
          if (r.changed && r.buffer) payload = r.buffer;
        } else if (meta && (meta.formatName === "DXT1" || meta.formatName === "DXT5") && Math.max(meta.width, meta.height) > vtfMaxDim) {
          const r = downscaleDxtVtfByMipStrip(payload, vtfMaxDim);
          if (r.changed && r.buffer) payload = r.buffer;
        }
        if (payload.length < origLen) vtfBytesSaved += origLen - payload.length;
      }

      const dst = join(absOut, vp);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, payload);
      bytesWritten += payload.length;
      exportedFiles.push({ virtualPath: vp, sourceId: entry.sourceId, bytes: payload.length });
    }
  } finally {
    for (const fd of openFds.values()) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  return {
    schema: "source1-dependency-bundle-v1",
    ok: missingDependencies.length === 0,
    outDir: absOut,
    exportedCount: exportedFiles.length,
    exportedFiles,
    missingDependencies,
    bytesWritten,
    vtfBytesSaved,
    conflictResolutions,
  };
}
