/**
 * HB-043B — AI-Hammer universal asset kernel (Phase 3, `src/core/assets.mjs`).
 *
 * Three problems this module exists to remove, all of them previously solved with
 * hand-written per-map scripts and blind guesses:
 *
 *  1. AI guessing texture names. `searchMaterials` reads the real VMT `$basetexture`,
 *     decodes the real VTF pixels (DXT1/DXT5/RGBA8888) and reports measured colour so
 *     a multimodal model can pick a wall by its actual appearance instead of by name.
 *  2. AI guessing model yaw. `inspectModel` reads the real MDL header and front-axis
 *     registry, and `computeSemanticYaw` converts "face this direction" into the exact
 *     Source 1 yaw, so nothing is ever rotated 90/180 degrees the wrong way.
 *  3. Being stuck with HL2/CS:S grime. `registerCustomMaterial` writes a genuine
 *     `LightmappedGeneric` VMT plus an uncompressed RGBA8888 VTF v7.2 into the project,
 *     so clean modern surfaces can be authored instead of borrowed.
 *
 * Content sources are the installed game VPKs plus an optional project overlay
 * (`<projectDir>/materials`, `<projectDir>/models`). Content bytes are read through
 * `source-vpk-model.mjs` (which re-validates the VPK tree CRC on every read); MDL hull
 * parsing is delegated to `source-vpk-model.mjs`; model-space geometry is delegated to
 * `source-native-real-mesh.mjs`. Only the new work lives here.
 *
 * Honesty boundaries:
 *  - Pixel statistics describe the decoded top mip. They do not simulate lighting,
 *    $envmap, $bumpmap, blend modulation, or the engine's gamma pipeline.
 *  - `luma` is Rec.709 relative luminance of the sRGB-encoded values as stored.
 *  - Front-axis entries marked `estimated` come from geometry heuristics, not from a
 *    human looking at the prop in game; entries marked `verified` were cross-checked in
 *    the earlier photo/VVD/VTX rounds recorded in the registry table.
 */
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync
} from "node:fs";
import {delimiter, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {deflateSync} from "node:zlib";
import {getVtfImageDataRange} from "../formats/vtf.mjs";
import {VmfError} from "../vmf-lossless.mjs";
import {
  inspectSourceMdlHeader, locateAssetsInValveVpkR270
} from "../source-vpk-model.mjs";
import {inspectModelBuffersForTesting} from "../source-native-real-mesh.mjs";
import {resolveGameSubpath} from "../steam-paths.mjs";

export const ASSETS_SCHEMA = "ai-hammer-assets-hb043b-v1";

const fail = (code, detail) => {
  throw new VmfError(code, detail);
};

/* ------------------------------------------------------------------ sources */

/** Installed Source 1 content roots discovered on this machine, in `_dir.vpk` form. */
export const DEFAULT_GAME_SOURCES = Object.freeze([
  Object.freeze({
    id: "css", game: "Counter-Strike: Source", kind: "vpk",
    index: resolveGameSubpath("Counter-Strike Source", "cstrike", "cstrike_pak_dir.vpk")
  }),
  Object.freeze({
    id: "css-hl2", game: "Half-Life 2 (mounted by CS:S)", kind: "vpk",
    index: resolveGameSubpath("Counter-Strike Source", "hl2", "hl2_misc_dir.vpk")
  }),
  Object.freeze({
    id: "css-hl2-textures", game: "Half-Life 2 textures (mounted by CS:S)", kind: "vpk",
    index: resolveGameSubpath("Counter-Strike Source", "hl2", "hl2_textures_dir.vpk")
  }),
  Object.freeze({
    id: "gmod", game: "Garry's Mod", kind: "vpk",
    index: resolveGameSubpath("GarrysMod", "garrysmod", "garrysmod_dir.vpk")
  })
]);

/* ------------------------------------------------------------ yaw table */

/**
 * Canonical local front axis per verified model: the horizontal direction the model
 * faces in its own model space, before any entity yaw is applied.
 * `evidence` records how the orientation was established, so an entry can be audited
 * later instead of being taken on faith.
 */
export const CANONICAL_MODEL_ORIENTATIONS = Object.freeze({
  "models/props/cs_office/sofa.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; back mass sits at local -X"
  }),
  "models/props/cs_office/sofa_chair.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; backrest at local -X"
  }),
  "models/props/cs_office/chair_office.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; backrest leans to local -X, seat cantilevers +X"
  }),
  "models/props/cs_office/bookshelf1.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; closed back panel occupies local -X"
  }),
  "models/props/de_tides/patio_chair2.mdl": Object.freeze({
    frontAxis: "-y", backAxis: "+y", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; backrest mass sits at local +Y"
  }),
  "models/props/de_inferno/bench_wood.mdl": Object.freeze({
    frontAxis: "-x", backAxis: "+x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; bench back rail sits at local +X"
  }),
  "models/props/de_inferno/bed.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; head end established as local -X. " +
      "The mesh itself is mirror-symmetric across X, so no geometry signal can re-derive this"
  }),
  "models/props/de_inferno/chairantique.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; backrest at local -X"
  }),
  "models/props_c17/furnituredrawer001a.mdl": Object.freeze({
    frontAxis: "+x", backAxis: "-x", confidence: "verified",
    evidence: "round-4 photo + VVD/VTX campaign; drawer fronts are the local +X extent. " +
      "The mesh hull is vertically centred (-20..+20), so this module's geometry estimator " +
      "returns `unknown` here instead of guessing from an upper half that does not exist"
  })
});

const AXIS_VECTOR = Object.freeze({
  "+x": Object.freeze([1, 0]), "-x": Object.freeze([-1, 0]),
  "+y": Object.freeze([0, 1]), "-y": Object.freeze([0, -1])
});
const AXIS_ANGLE = Object.freeze({"+x": 0, "+y": 90, "-x": 180, "-y": 270});
const OPPOSITE_AXIS = Object.freeze({"+x": "-x", "-x": "+x", "+y": "-y", "-y": "+y"});

/* ------------------------------------------------------- material palettes */

/**
 * The four curated stylistic palettes. Every material is a stock Counter-Strike:
 * Source surface that exists in `cstrike_pak_dir.vpk`; `getCuratedPalettes` measures
 * each one at call time and reports whether it was actually readable, so a palette is
 * never a wish list. They are starting points for a modern stylised interior: the
 * values are what the engine will really draw, not what a mood board claims.
 */
export const CURATED_PALETTES = Object.freeze([
  Object.freeze({
    id: "modern-coastal",
    label: "Modern coastal",
    description: "Bright cool-grey render walls, chalk-white soffit, pale warm tile floor and brushed steel trim.",
    palette: Object.freeze({
      wall: "concrete/concretewall021a",
      ceiling: "plaster/milceil001",
      floor: "tile/tilefloor011a",
      trim: "metal/drtrimc",
      stone: "stone/infwllftop",
      glass: "glass/prodwndwa"
    })
  }),
  Object.freeze({
    id: "japandi-warm",
    label: "Japandi warm",
    description: "Warm sand plaster walls, timber plank ceiling, low-sheen oak floor and pale wood joinery.",
    palette: Object.freeze({
      wall: "plaster/infintwllc",
      ceiling: "wood/milwall016",
      floor: "wood/milflr002lit",
      trim: "wood/woodshelf005a",
      stone: "stone/stonefloor003a",
      glass: "glass/prodwndwa"
    })
  }),
  Object.freeze({
    id: "minimal-stone",
    label: "Minimal stone",
    description: "Honed limestone shell, pale plaster soffit, smooth stone floor and satin trim.",
    palette: Object.freeze({
      wall: "stone/infwllftop",
      ceiling: "plaster/milceil001",
      floor: "stone/stonefloor008a",
      trim: "metal/drtrimc",
      stone: "stone/stonetrim003a",
      glass: "glass/prodwndwa"
    })
  }),
  Object.freeze({
    id: "industrial-loft",
    label: "Industrial loft",
    description: "Smooth grey concrete shell, pale concrete soffit, polished production tile floor and steel trim.",
    palette: Object.freeze({
      wall: "concrete/concretewall011c",
      ceiling: "concrete/milwall002",
      floor: "tile/prodflrb",
      trim: "metal/milwall003",
      stone: "stone/stonefloor003a",
      glass: "glass/prodwndwa"
    })
  })
]);

/** Default "this is grime, not style" thresholds, all overridable per call. */
export const CLEAN_THRESHOLDS = Object.freeze({
  maxDarkShare: 0.06, maxSd: 58, minLuma: 42
});

/* ------------------------------------------------------------------- VTF */

const VTF_FORMATS = Object.freeze({
  0: "RGBA8888",
  1: "ABGR8888",
  2: "RGB888",
  3: "BGR888",
  11: "ARGB8888",
  12: "BGRA8888",
  13: "DXT1",
  14: "DXT3",
  15: "DXT5",
  16: "BGRX8888",
  20: "DXT1_ONEBITALPHA"
});

const VTF_UNCOMP_BPP = Object.freeze({
  0: 4, 1: 4, 2: 3, 3: 3, 11: 4, 12: 4, 16: 4
});

const isDxtFormat = (format) => format === 13 || format === 14 || format === 15 || format === 20;
const isPowerOfTwo = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;

/** Byte size of one image level for a supported format, using Valve's 4-px DXT clamp. */
function levelBytes(format, width, height) {
  if (format === 13 || format === 20) {
    return Math.max(1, Math.ceil(Math.max(4, width) / 4)) *
      Math.max(1, Math.ceil(Math.max(4, height) / 4)) * 8;
  }
  if (format === 14 || format === 15) {
    return Math.max(1, Math.ceil(Math.max(4, width) / 4)) *
      Math.max(1, Math.ceil(Math.max(4, height) / 4)) * 16;
  }
  return Math.max(1, width) * Math.max(1, height) * (VTF_UNCOMP_BPP[format] || 4);
}

/** Level dimensions for a given format and mip index (DXT never drops below 4 px). */
function levelSize(format, width, height, mip) {
  const clamp = isDxtFormat(format) ? 4 : 1;
  return {
    width: Math.max(clamp, width >> mip),
    height: Math.max(clamp, height >> mip)
  };
}

const rgb565 = (n) => [
  ((n >>> 11) & 31) * 255 / 31,
  ((n >>> 5) & 63) * 255 / 63,
  (n & 31) * 255 / 31
];

function dxtColorPalette(c0, c1, withAlpha) {
  const first = rgb565(c0).map(Math.round), second = rgb565(c1).map(Math.round);
  if (withAlpha) {
    return [
      [...first, 255], [...second, 255],
      [0, 1, 2].map((k) => Math.round((2 * first[k] + second[k]) / 3)).concat(255),
      [0, 1, 2].map((k) => Math.round((first[k] + 2 * second[k]) / 3)).concat(255)
    ];
  }
  if (c0 > c1) {
    return [
      [...first, 255], [...second, 255],
      [0, 1, 2].map((k) => Math.round((2 * first[k] + second[k]) / 3)).concat(255),
      [0, 1, 2].map((k) => Math.round((first[k] + 2 * second[k]) / 3)).concat(255)
    ];
  }
  return [
    [...first, 255], [...second, 255],
    [0, 1, 2].map((k) => Math.round((first[k] + second[k]) / 2)).concat(255),
    [0, 0, 0, 255]
  ];
}

function decodeDxt(bytes, width, height, format) {
  const isDxt1 = format === 13 || format === 20;
  const isDxt3 = format === 14;
  const isDxt5 = format === 15;
  const blockBytes = isDxt1 ? 8 : 16;
  const blocksX = Math.max(1, Math.ceil(width / 4));
  const blocksY = Math.max(1, Math.ceil(height / 4));
  if (bytes.length < blocksX * blocksY * blockBytes) {
    fail("ASSET_VTF_PIXELS", "DXT block data shorter than the declared dimensions");
  }
  const out = Buffer.alloc(width * height * 4);
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      const at = (by * blocksX + bx) * blockBytes;
      let colorAt = at;
      let alphaTable = null;
      let alphaLo = 0;
      let alphaHi = 0;
      if (isDxt5) {
        const a0 = bytes[at], a1 = bytes[at + 1];
        // Full 48-bit DXT5 alpha index table (two 24-bit halves so bottom-row cells never wrap 32-bit shifts)
        alphaLo = bytes[at + 2] | (bytes[at + 3] << 8) | (bytes[at + 4] << 16);
        alphaHi = bytes[at + 5] | (bytes[at + 6] << 8) | (bytes[at + 7] << 16);
        alphaTable = [a0, a1];
        if (a0 > a1) {
          for (let i = 1; i <= 6; i++) {
            alphaTable.push(Math.round(((7 - i) * a0 + i * a1) / 7));
          }
        } else {
          for (let i = 1; i <= 4; i++) {
            alphaTable.push(Math.round(((5 - i) * a0 + i * a1) / 5));
          }
          alphaTable.push(0, 255);
        }
        colorAt = at + 8;
      } else if (isDxt3) {
        colorAt = at + 8;
      }
      const c0 = bytes.readUInt16LE(colorAt);
      const c1 = bytes.readUInt16LE(colorAt + 2);
      const bits = bytes.readUInt32LE(colorAt + 4);
      const colors = dxtColorPalette(c0, c1, isDxt3 || isDxt5);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const px = bx * 4 + x, py = by * 4 + y;
          if (px >= width || py >= height) continue;
          const cell = y * 4 + x;
          const colorIdx = (bits >>> (cell * 2)) & 3;
          const color = colors[colorIdx];
          let a = (format === 20 && c0 <= c1 && colorIdx === 3) ? 0 : 255;
          if (isDxt5) {
            const bitPos = cell * 3;
            const code = bitPos < 24
              ? ((alphaLo >>> bitPos) & 7)
              : ((alphaHi >>> (bitPos - 24)) & 7);
            a = alphaTable[code];
          } else if (isDxt3) {
            const byteVal = bytes[at + (cell >> 1)];
            const nibble = (cell & 1) ? (byteVal >> 4) : (byteVal & 0x0F);
            a = (nibble << 4) | nibble;
          }
          const outAt = (py * width + px) * 4;
          out[outAt] = color[0];
          out[outAt + 1] = color[1];
          out[outAt + 2] = color[2];
          out[outAt + 3] = a;
        }
      }
    }
  }
  return out;
}

function decodeUncompressedToRgba(slice, width, height, format) {
  if (format === 0) return Buffer.from(slice);
  const bpp = VTF_UNCOMP_BPP[format];
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * bpp;
    const o = i * 4;
    let r = 0, g = 0, b = 0, a = 255;
    if (format === 1) { a = slice[s]; b = slice[s + 1]; g = slice[s + 2]; r = slice[s + 3]; }
    else if (format === 2) { r = slice[s]; g = slice[s + 1]; b = slice[s + 2]; }
    else if (format === 3) { b = slice[s]; g = slice[s + 1]; r = slice[s + 2]; }
    else if (format === 11) { a = slice[s]; r = slice[s + 1]; g = slice[s + 2]; b = slice[s + 3]; }
    else if (format === 12) { b = slice[s]; g = slice[s + 1]; r = slice[s + 2]; a = slice[s + 3]; }
    else if (format === 16) { b = slice[s]; g = slice[s + 1]; r = slice[s + 2]; a = 255; }
    out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
  }
  return out;
}

/**
 * Decode the top mip of a Source VTF (7.0..7.5, single frame, 2D) using `getVtfImageDataRange`
 * as the single binary header/resource-directory parser. Supports DXT1/DXT1_1BIT/DXT3/DXT5
 * and uncompressed RGBA/ABGR/RGB/BGR/ARGB/BGRA/BGRX formats.
 */
export function decodeVtfTopMip(bytes, { allowAnimatedFirstFrame = false } = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 64) {
    fail("ASSET_VTF_HEADER", "Full VTF bytes required");
  }
  if (bytes.toString("ascii", 0, 4) !== "VTF\0") fail("ASSET_VTF_HEADER", "Missing VTF\0 signature");
  const major = bytes.readUInt32LE(4), minor = bytes.readUInt32LE(8);
  const headerSize = bytes.readUInt32LE(12);
  const width = bytes.readUInt16LE(16), height = bytes.readUInt16LE(18);
  const flags = bytes.readUInt32LE(20);
  const frames = bytes.readUInt16LE(24);
  const format = bytes.readInt32LE(52);
  const mipCount = bytes.readUInt8(56);
  const lowFormat = bytes.readInt32LE(57);
  if (major !== 7 || minor > 5) {
    fail("ASSET_VTF_HEADER", `Unsupported VTF version ${major}.${minor}`);
  }
  if (headerSize < 64 || headerSize > 512 || headerSize > bytes.length) {
    fail("ASSET_VTF_HEADER", "Implausible VTF header size");
  }
  if (!VTF_FORMATS[format]) fail("ASSET_VTF_FORMAT", `Unsupported VTF image format ${format}`);
  if (!isPowerOfTwo(width) || !isPowerOfTwo(height) || width < 4 || height < 4 ||
      width > 4096 || height > 4096) {
    fail("ASSET_VTF_SIZE", "VTF dimensions must be power-of-two within 4..4096");
  }
  if (!allowAnimatedFirstFrame && frames !== 1) fail("ASSET_VTF_ANIMATED", "Only single-frame 2D textures are decoded");
  if (frames < 1) fail("ASSET_VTF_ANIMATED", "Implausible VTF frame count");
  if (mipCount < 1 || mipCount > 16) fail("ASSET_VTF_MIPS", "Implausible VTF mip count");
  const depth = (minor >= 2 && headerSize >= 65 && bytes.length >= 65) ? bytes.readUInt16LE(63) : 1;
  if (depth !== 0 && depth !== 1) fail("ASSET_VTF_VOLUME", "Only 2D textures are decoded");

  const range = getVtfImageDataRange(bytes, { allowAnimated: allowAnimatedFirstFrame });
  if (!range) {
    fail("ASSET_VTF_HEADER", `Unable to locate image data range in VTF ${major}.${minor}`);
  }

  let chainBytes = 0;
  for (let mip = 0; mip < mipCount; mip++) {
    const level = levelSize(format, width, height, mip);
    chainBytes += levelBytes(format, level.width, level.height) * frames;
  }
  const dataOffset = range.imageDataOffset;
  const availableBytes = range.imageDataEnd - dataOffset;
  if (minor <= 2 ? (dataOffset + chainBytes !== bytes.length) : (chainBytes > availableBytes)) {
    fail("ASSET_VTF_LAYOUT",
      `Declared mip chain does not match file bytes (${dataOffset + chainBytes} vs ${bytes.length})`);
  }
  const topBytes = levelBytes(format, width, height);
  // Source VTF stores mipmaps smallest -> largest; for animated VTFs each mip holds `frames` consecutive frames, so frame 0 of mip 0 starts at `topBytes * frames` before the end.
  const topOffset = dataOffset + chainBytes - topBytes * frames;
  const topSlice = bytes.subarray(topOffset, topOffset + topBytes);
  const rgba = isDxtFormat(format)
    ? decodeDxt(topSlice, width, height, format)
    : decodeUncompressedToRgba(topSlice, width, height, format);
  return {
    major, minor, headerSize, width, height, flags, mipCount,
    format: VTF_FORMATS[format], formatCode: format,
    hasAlphaFormat: format === 15 || format === 14 || format === 20 || format === 0 || format === 1 || format === 11 || format === 12,
    lowResPresent: lowFormat !== -1, topMipOffset: topOffset,
    pixelBytes: topBytes, rgba
  };
}

const lumaOf = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Measured colour statistics of a decoded RGBA buffer. */
export function measureMaterialPixels(rgba, width, height) {
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) {
    fail("ASSET_PIXELS_BUDGET", "RGBA buffer must be exactly width*height*4");
  }
  const count = width * height;
  let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, dark = 0, partialAlpha = 0;
  for (let i = 0; i < count; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const l = lumaOf(r, g, b);
    sr += r; sg += g; sb += b; sl += l; sl2 += l * l;
    if (l < 24) dark++;
    if (rgba[i * 4 + 3] < 250) partialAlpha++;
  }
  const luma = sl / count;
  const variance = Math.max(0, sl2 / count - luma * luma);
  return {
    width, height, pixelCount: count,
    meanRGB: [sr / count, sg / count, sb / count].map((v) => Math.round(v)),
    luma: Math.round(luma * 10) / 10,
    sd: Math.round(Math.sqrt(variance) * 10) / 10,
    darkShare: Math.round((dark / count) * 1000) / 1000,
    alphaShare: Math.round((partialAlpha / count) * 1000) / 1000
  };
}

/* ------------------------------------------------------------------ PNG */

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(value) {
  let n = 0xffffffff;
  for (const octet of value) {
    n ^= octet;
    for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  }
  return (n ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([name, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encode an RGBA buffer as a real PNG (8-bit truecolour + alpha), pure Node. */
export function encodeRgbaPng(rgba, width, height) {
  if (!Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) {
    fail("ASSET_PNG_BUDGET", "RGBA buffer must be exactly width*height*4");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 4096 || height > 4096) {
    fail("ASSET_PNG_BUDGET", "PNG dimensions must be within 1..4096");
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const stride = 1 + width * 4;
  const scanlines = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    rgba.copy(scanlines, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanlines, {level: 6})),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

/* --------------------------------------------------- 5x7 label font (digits) */

const GLYPH_5X7 = Object.freeze({
  "0": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"]
});

function drawText(canvas, canvasWidth, canvasHeight, text, left, top, scale, color) {
  let cursor = left;
  for (const character of text) {
    const glyph = GLYPH_5X7[character];
    if (!glyph) { cursor += 6 * scale; continue; }
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 5; column++) {
        if (glyph[row][column] !== "1") continue;
        for (let dy = 0; dy < scale; dy++) {
          for (let dx = 0; dx < scale; dx++) {
            const x = cursor + column * scale + dx;
            const y = top + row * scale + dy;
            if (x < 0 || y < 0 || x >= canvasWidth || y >= canvasHeight) continue;
            const at = (y * canvasWidth + x) * 4;
            canvas[at] = color[0];
            canvas[at + 1] = color[1];
            canvas[at + 2] = color[2];
            canvas[at + 3] = 255;
          }
        }
      }
    }
    cursor += 6 * scale;
  }
}

/* ------------------------------------------------------------------ helpers */

const normalizeModelPath = (modelPath) => {
  if (typeof modelPath !== "string" || modelPath.length < 6 || modelPath.length > 200) {
    fail("ASSET_MODEL_PATH", "A Source-relative `models/....mdl` path is required");
  }
  let path = modelPath.replaceAll("\\", "/").trim().toLowerCase();
  if (path.startsWith("./")) path = path.slice(2);
  if (!path.startsWith("models/")) path = "models/" + path;
  if (!path.endsWith(".mdl")) path += ".mdl";
  if (!/^models\/[a-z0-9_\-/]+\.mdl$/.test(path) || path.includes("..") || path.includes("//")) {
    fail("ASSET_MODEL_PATH", "Model path must be a plain lowercase Source path");
  }
  return path;
};

const normalizeMaterialName = (name) => {
  if (typeof name !== "string" || name.length < 2 || name.length > 200) {
    fail("ASSET_MATERIAL_PATH", "A material name such as `concrete/offwlla` is required");
  }
  let path = name.replaceAll("\\", "/").trim().toLowerCase();
  while (path.startsWith("./")) path = path.slice(2);
  if (path.startsWith("materials/")) path = path.slice("materials/".length);
  if (path.startsWith("/")) path = path.slice(1);
  if (path.endsWith(".vmt")) path = path.slice(0, -4);
  if (!/^[a-z0-9_\-/]+$/.test(path) || path.includes("..") || path.includes("//") || !path) {
    fail("ASSET_MATERIAL_PATH", "Material names must be plain lowercase Source paths");
  }
  return path;
};

const withinRoot = (root, candidate) => {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/* --------------------------------------------------------------------- VMT */

const VMT_SHADERS = new Set([
  "LightmappedGeneric", "WorldVertexTransition", "VertexLitGeneric",
  "UnlitGeneric", "Modulate", "Sprite", "DecalModulate"
]);

/** Parse the handful of keys the asset kernel actually needs from a VMT. */
export function parseMaterialVmt(text) {
  if (typeof text !== "string" || text.length > 65536) {
    fail("ASSET_VMT_INPUT", "Material VMT text must be a bounded string");
  }
  const withoutComments = text.replace(/\/\/[^\r\n]*/g, "");
  const shaderMatch = withoutComments.match(/^\s*"?([A-Za-z][A-Za-z0-9]+)"?\s*\{/);
  if (!shaderMatch) fail("ASSET_VMT_SHADER", "VMT does not open with a shader block");
  // Stock VMTs are inconsistent about shader casing ("lightmappedGeneric"), so the
  // shader is canonicalised by case-insensitive match rather than compared verbatim.
  const shader = [...VMT_SHADERS].find(
    (known) => known.toLowerCase() === shaderMatch[1].toLowerCase());
  if (!shader) fail("ASSET_VMT_SHADER", `Unsupported VMT shader ${shaderMatch[1]}`);
  const keys = new Map();
  const pairs = /"([^"\r\n]+)"\s*"([^"\r\n]*)"/g;
  let match;
  while ((match = pairs.exec(withoutComments))) {
    const key = match[1].trim().toLowerCase();
    if (!keys.has(key)) keys.set(key, match[2].trim());
  }
  const base = keys.get("$basetexture");
  const baseTexture = base
    ? "materials/" + base.replaceAll("\\", "/").toLowerCase().replace(/\.vtf$/, "") + ".vtf"
    : null;
  if (baseTexture && (baseTexture.includes("..") || !/^materials\/[a-z0-9_\-/]+\.vtf$/.test(baseTexture))) {
    fail("ASSET_VMT_BASE", "Untrusted $basetexture path");
  }
  return {
    shader,
    baseTexture,
    translucent: keys.has("$translucent") && keys.get("$translucent") !== "0",
    alphatest: keys.has("$alphatest") && keys.get("$alphatest") !== "0",
    basealphaenvmapmask: keys.has("$basealphaenvmapmask") && keys.get("$basealphaenvmapmask") !== "0",
    surfaceprop: keys.get("$surfaceprop") ?? null,
    keys: Object.fromEntries(keys)
  };
}

/* ----------------------------------------------------------------- registry */

/**
 * Discovery scan of one `_dir.vpk` tree: returns every entry path for one extension.
 * Discovery only — content bytes are always fetched through the audited reader, which
 * re-checks the tree CRC for every asset it returns.
 */
function listVpkExtension(indexPath, extension) {
  if (!existsSync(indexPath)) return {available: false, entries: []};
  const stat = lstatSync(indexPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    fail("ASSET_SOURCE_REDIRECT", "VPK directory index must be a regular file");
  }
  if (stat.size < 12 || stat.size > 16 * 1024 * 1024) {
    fail("ASSET_SOURCE_SIZE", "VPK directory index size is implausible");
  }
  const bytes = readFileSync(indexPath);
  if (bytes.readUInt32LE(0) !== 0x55aa1234) fail("ASSET_SOURCE_HEADER", "Not a Source VPK");
  const version = bytes.readUInt32LE(4), treeSize = bytes.readUInt32LE(8);
  if (![1, 2].includes(version) || treeSize < 1 || treeSize > 12 * 1024 * 1024) {
    fail("ASSET_SOURCE_HEADER", "Unsupported VPK directory tree");
  }
  const begin = version === 1 ? 12 : 28, end = begin + treeSize;
  if (end > bytes.length) fail("ASSET_SOURCE_TRUNCATED", "VPK tree runs past the file");
  const entries = [];
  let at = begin, records = 0;
  const readCString = () => {
    const start = at;
    while (at < end && bytes[at] !== 0 && at - start < 300) at++;
    if (at >= end) fail("ASSET_SOURCE_TREE", "Unterminated VPK path token");
    const value = bytes.toString("utf8", start, at);
    at++;
    return value;
  };
  while (at < end) {
    const ext = readCString();
    if (!ext) break;
    while (at < end) {
      const folder = readCString();
      if (!folder) break;
      while (at < end) {
        const file = readCString();
        if (!file) break;
        if (at + 18 > end) fail("ASSET_SOURCE_TREE", "Truncated VPK record");
        const preload = bytes.readUInt16LE(at + 4);
        at += 18;
        if (at + preload > end) fail("ASSET_SOURCE_TREE", "Truncated VPK preload");
        at += preload;
        if (++records > 400000) fail("ASSET_SOURCE_BUDGET", "Excessive VPK entries");
        if (ext !== extension) continue;
        entries.push(((folder === " " ? "" : folder + "/") + file).toLowerCase());
      }
    }
  }
  return {available: true, entries};
}

function walkProjectMaterials(root, limit = 5000) {
  const found = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try {
      names = readdirSync(dir, {withFileTypes: true});
    } catch {
      continue;
    }
    for (const entry of names) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (relative(root, full).split(sep).length <= 5) stack.push(full);
        continue;
      }
      if (!entry.name.toLowerCase().endsWith(".vmt")) continue;
      if (found.length >= limit) {
        fail("ASSET_PROJECT_BUDGET", "Project material tree is larger than the supported budget");
      }
      found.push(relative(root, full).replaceAll("\\", "/").replace(/\.vmt$/i, "").toLowerCase());
    }
  }
  return found;
}

/**
 * Centre square crop window, so a wide trim strip (512x64) and a tiling floor (512x512)
 * both land in the same square tile without being stretched out of recognition.
 */
function squareCrop(width, height) {
  const side = Math.min(width, height);
  return {
    offsetX: Math.floor((width - side) / 2),
    offsetY: Math.floor((height - side) / 2),
    windowWidth: side,
    windowHeight: side
  };
}

const boxAverage = (rgba, sw, sh, dw, dh, {offsetX = 0, offsetY = 0, windowWidth = sw, windowHeight = sh} = {}) => {
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const y0 = offsetY + Math.floor(y * windowHeight / dh);
    const y1 = Math.max(y0 + 1, offsetY + Math.floor((y + 1) * windowHeight / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = offsetX + Math.floor(x * windowWidth / dw);
      const x1 = Math.max(x0 + 1, offsetX + Math.floor((x + 1) * windowWidth / dw));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = y0; sy < Math.min(y1, sh); sy++) {
        for (let sx = x0; sx < Math.min(x1, sw); sx++) {
          const at = (sy * sw + sx) * 4;
          r += rgba[at]; g += rgba[at + 1]; b += rgba[at + 2]; a += rgba[at + 3];
          n++;
        }
      }
      const at = (y * dw + x) * 4;
      out[at] = Math.round(r / n);
      out[at + 1] = Math.round(g / n);
      out[at + 2] = Math.round(b / n);
      out[at + 3] = Math.round(a / n);
    }
  }
  return out;
};

/**
 * Unified asset registry over the installed Source 1 VPKs plus an optional project
 * overlay. Instances are cheap; decoded material statistics are memoised per instance.
 */
export class AssetRegistry {
  constructor({projectDir = null, sources = DEFAULT_GAME_SOURCES} = {}) {
    if (!Array.isArray(sources) || sources.length > 16 ||
        sources.some((source) => !source || typeof source.index !== "string")) {
      fail("ASSET_SOURCES", "Sources must be a bounded array of {id,index} entries");
    }
    this.projectDir = projectDir === null ? null : resolve(projectDir);
    this.sources = sources.map((source) => ({
      id: String(source.id ?? source.game ?? "source"),
      game: source.game ?? String(source.id ?? "source"),
      index: source.index,
      available: existsSync(source.index)
    }));
    this._materialIndex = null;
    this._materialCache = new Map();
    this._modelCache = new Map();
  }

  /** One-line description of what this registry can currently reach. */
  describe() {
    return {
      schema: ASSETS_SCHEMA,
      projectDir: this.projectDir,
      sources: this.sources.map((source) => ({
        id: source.id, game: source.game, index: source.index, available: source.available
      })),
      availableSourceCount: this.sources.filter((source) => source.available).length,
      hasProjectOverlay: this.projectDir !== null && existsSync(join(this.projectDir, "materials")),
      canonicalOrientationCount: Object.keys(CANONICAL_MODEL_ORIENTATIONS).length,
      paletteCount: CURATED_PALETTES.length
    };
  }

  /* ------------------------------------------------------- material index */

  /** Lazily build the material name index (project overlay first, then VPK trees). */
  materialIndex() {
    if (this._materialIndex) return this._materialIndex;
    const rows = [];
    const projectMaterials = join(this.projectDir ?? "", "materials");
    if (this.projectDir) {
      const overlay = join(this.projectDir, "materials");
      if (existsSync(overlay)) {
        for (const name of walkProjectMaterials(overlay)) {
          rows.push({material: name, source: "project", vmtPath: `materials/${name}.vmt`});
        }
      }
    }
    const seen = new Set(rows.map((row) => row.material));
    for (const source of this.sources) {
      if (!source.available) continue;
      const listing = listVpkExtension(source.index, "vmt");
      for (const path of listing.entries) {
        const name = path.replace(/^materials\//, "");
        if (seen.has(name)) continue;
        seen.add(name);
        rows.push({material: name, source: source.id, vmtPath: `materials/${name}.vmt`});
      }
    }
    this._materialIndex = rows;
    this._projectMaterialsDir = projectMaterials;
    return rows;
  }

  /** Invalidate cached index/statistics after the project overlay changes. */
  refresh() {
    this._materialIndex = null;
    this._materialCache.clear();
    this._modelCache.clear();
  }

  /* ------------------------------------------------------------- materials */

  _readMaterial(name) {
    const material = normalizeMaterialName(name);
    if (this._materialCache.has(material)) return this._materialCache.get(material);
    const result = this._loadMaterialBytes(material);
    this._materialCache.set(material, result);
    return result;
  }

  _loadMaterialBytes(material) {
    const overlayVmt = this.projectDir ? join(this.projectDir, "materials", ...material.split("/")) + ".vmt" : null;
    let vmtText = null;
    let source = null;
    if (overlayVmt && existsSync(overlayVmt)) {
      if (!withinRoot(join(this.projectDir, "materials"), overlayVmt)) {
        fail("ASSET_MATERIAL_PATH", "Project material resolves outside the materials tree");
      }
      const stat = lstatSync(overlayVmt);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        fail("ASSET_MATERIAL_REDIRECT", "Project material must be a regular file");
      }
      if (stat.size < 4 || stat.size > 65536) fail("ASSET_MATERIAL_SIZE", "Implausible VMT size");
      vmtText = readFileSync(overlayVmt, "utf8");
      source = "project";
    } else {
      const vmtPath = `materials/${material}.vmt`;
      for (const candidate of this.sources) {
        if (!candidate.available) continue;
        const found = locateAssetsInValveVpkR270(candidate.index, [vmtPath]).get(vmtPath);
        if (!found?.found) continue;
        if (found.assetBytes > 65536) fail("ASSET_MATERIAL_SIZE", "Implausible VMT size");
        vmtText = found.content.toString("utf8");
        source = candidate.id;
        break;
      }
      if (vmtText === null) {
        fail("ASSET_MATERIAL_NOT_FOUND", `No material ${material} in the registered sources`);
      }
    }
    const vmt = parseMaterialVmt(vmtText);
    if (!vmt.baseTexture) {
      fail("ASSET_MATERIAL_BASE", `Material ${material} declares no $basetexture`);
    }
    const textureName = vmt.baseTexture.replace(/^materials\//, "");
    let bytes = null;
    let textureSource = null;
    if (source === "project") {
      const probe = join(this.projectDir, "materials", ...textureName.split("/"));
      if (!existsSync(probe)) {
        fail("ASSET_MATERIAL_TEXTURE_MISSING", `Project material ${material} points at a missing VTF`);
      }
      if (!withinRoot(join(this.projectDir, "materials"), probe)) {
        fail("ASSET_MATERIAL_TEXTURE_PATH", "VTF resolves outside the materials tree");
      }
      const stat = lstatSync(probe);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        fail("ASSET_MATERIAL_TEXTURE_REDIRECT", "VTF must be a regular file");
      }
      bytes = readFileSync(probe);
    } else {
      const found = locateAssetsInValveVpkR270(this._sourceIndex(source), [vmt.baseTexture]).get(vmt.baseTexture);
      if (!found?.found) {
        fail("ASSET_MATERIAL_TEXTURE_MISSING", `Material ${material} points at a missing VTF`);
      }
      bytes = found.content;
      textureSource = source;
    }
    const texture = decodeVtfTopMip(bytes);
    const stats = measureMaterialPixels(texture.rgba, texture.width, texture.height);
    return {
      material,
      vmtPath: `materials/${material}.vmt`,
      baseTexturePath: vmt.baseTexture,
      source,
      textureSource: textureSource ?? source,
      shader: vmt.shader,
      surfaceprop: vmt.surfaceprop,
      flags: {
        translucent: vmt.translucent,
        alphatest: vmt.alphatest,
        basealphaenvmapmask: vmt.basealphaenvmapmask
      },
      texture: {
        width: texture.width, height: texture.height,
        format: texture.format, mipCount: texture.mipCount, flags: texture.flags
      },
      stats,
      rgba: texture.rgba
    };
  }

  _sourceIndex(id) {
    const source = this.sources.find((entry) => entry.id === id);
    if (!source) fail("ASSET_SOURCE_UNKNOWN", `Unknown material source ${id}`);
    return source.index;
  }

  /**
   * Search surface materials by name/category, decoding real pixels for each hit.
   * `cleanOnly` drops near-black, high-noise waste textures so a modern interior is not
   * dragged back to a HL2 ruin aesthetic.
   */
  searchMaterials({
    query = "", category = null, cleanOnly = false, maxResults = 8,
    thresholds = CLEAN_THRESHOLDS, examinedLimit = 48
  } = {}) {
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 64) {
      fail("ASSET_SEARCH_RESULTS", "maxResults must be an integer within 1..64");
    }
    if (!Number.isInteger(examinedLimit) || examinedLimit < maxResults || examinedLimit > 400) {
      fail("ASSET_SEARCH_BUDGET", "examinedLimit must be an integer >= maxResults and <= 400");
    }
    const needle = String(query ?? "").trim().toLowerCase();
    const prefix = category === null
      ? null
      : normalizeMaterialName(category).replace(/\/$/, "") + "/";
    const indexed = this.materialIndex()
      .filter((row) => (prefix === null || row.material.startsWith(prefix)))
      .filter((row) => (needle === "" || row.material.includes(needle)))
      .sort((a, b) => {
        const aBase = a.material.slice(a.material.lastIndexOf("/") + 1);
        const bBase = b.material.slice(b.material.lastIndexOf("/") + 1);
        const aRank = aBase.startsWith(needle) ? 0 : 1;
        const bRank = bBase.startsWith(needle) ? 0 : 1;
        if (aRank !== bRank) return aRank - bRank;
        if (a.material.length !== b.material.length) return a.material.length - b.material.length;
        return a.material.localeCompare(b.material);
      });
    const results = [];
    let examined = 0;
    const rejected = [];
    for (const row of indexed) {
      if (results.length >= maxResults || examined >= examinedLimit) break;
      examined++;
      let loaded;
      try {
        loaded = this._readMaterial(row.material);
      } catch (error) {
        rejected.push({material: row.material, reason: error.code ?? "ASSET_MATERIAL_ERROR"});
        continue;
      }
      const judgement = judgeMaterialClean(loaded.stats, thresholds);
      if (cleanOnly && !judgement.clean) {
        rejected.push({material: row.material, reason: judgement.reasons.join("+")});
        continue;
      }
      results.push(toMaterialResult(loaded, judgement));
    }
    return {
      schema: ASSETS_SCHEMA,
      query: needle, category, cleanOnly,
      examined,
      hitCount: indexed.length,
      results,
      rejectedCount: rejected.length,
      rejectedSample: rejected.slice(0, 8)
    };
  }

  /** Full decoded statistics for one material (throws when it is unreachable). */
  inspectMaterial(name) {
    return toMaterialResult(this._readMaterial(name), undefined, true);
  }

  /** Statistics for one material, or null when it is not present in any source. */
  tryInspectMaterial(name) {
    try {
      return toMaterialResult(this._readMaterial(name), undefined, false);
    } catch (error) {
      // A material that is absent, or present in a form this decoder does not support
      // (animated, volume, unknown format), is reported as "not usable here" instead of
      // aborting a whole search or palette verification.
      if (error instanceof VmfError &&
          /^ASSET_(MATERIAL|VTF|PIXELS)/.test(error.code)) return null;
      throw error;
    }
  }

  /**
   * The four curated modern palettes, each slot measured against the real content.
   * A slot that cannot be read is reported `available: false` with the reason instead
   * of being silently substituted.
   */
  getCuratedPalettes({verify = true} = {}) {
    const palettes = CURATED_PALETTES.map((entry) => {
      const slots = {};
      for (const [role, material] of Object.entries(entry.palette)) {
        if (!verify) {
          slots[role] = {role, material, available: null, verified: false};
          continue;
        }
        const measured = this.tryInspectMaterial(material);
        slots[role] = measured === null
          ? {role, material, available: false, verified: true, reason: "not found in the registered sources"}
          : {
            role, material, available: true, verified: true,
            stats: measured.stats,
            flags: measured.flags,
            clean: measured.clean
          };
      }
      return {
        id: entry.id, label: entry.label, description: entry.description,
        slots,
        complete: Object.values(slots).every((slot) => slot.available === true),
        measured: verify
      };
    });
    return {
      schema: ASSETS_SCHEMA,
      verified: verify,
      paletteCount: palettes.length,
      completePaletteCount: palettes.filter((palette) => palette.complete).length,
      palettes
    };
  }

  /**
   * Build one numbered PNG contact sheet of decoded textures so a multimodal model can
   * choose a material by looking at it. Pure Node: `node:zlib` writes the PNG.
   */
  buildMaterialContactSheet({materials, outPath, tileSize = 96, cols = 4, labelMargin = 14} = {}) {
    if (!Array.isArray(materials) || materials.length < 1 || materials.length > 48) {
      fail("ASSET_CONTACT_INPUT", "materials must be an array of 1..48 entries");
    }
    if (!Number.isInteger(tileSize) || tileSize < 32 || tileSize > 256) {
      fail("ASSET_CONTACT_TILE", "tileSize must be an integer within 32..256");
    }
    if (!Number.isInteger(cols) || cols < 1 || cols > 8) {
      fail("ASSET_CONTACT_COLS", "cols must be an integer within 1..8");
    }
    if (typeof outPath !== "string" || outPath.length < 5 || outPath.length > 400) {
      fail("ASSET_CONTACT_PATH", "A PNG output path is required");
    }
    const absolute = resolve(outPath);
    const labelHeight = Math.round(labelMargin * Math.max(1, tileSize / 64));
    const gutter = Math.max(2, Math.round(tileSize / 32));
    const margin = gutter;
    const cellWidth = tileSize;
    const cellHeight = tileSize + labelHeight;
    const rows = Math.ceil(materials.length / cols);
    const width = margin * 2 + cols * cellWidth + (cols - 1) * gutter;
    const height = margin * 2 + rows * cellHeight + (rows - 1) * gutter;
    if (width > 2048 || height > 2048) {
      fail("ASSET_CONTACT_BUDGET", "Contact sheet exceeds 2048 px; reduce materials, cols or tileSize");
    }
    const canvas = Buffer.alloc(width * height * 4, 255);
    for (let i = 0; i < width * height; i++) {
      canvas[i * 4] = 24; canvas[i * 4 + 1] = 26; canvas[i * 4 + 2] = 30; canvas[i * 4 + 3] = 255;
    }
    const tiles = [];
    const scale = Math.max(1, Math.floor(tileSize / 48));

    materials.forEach((entry, index) => {
      const name = typeof entry === "string"
        ? entry
        : String(entry?.material ?? entry?.name ?? "");
      const loaded = this._readMaterial(name);
      const column = index % cols, row = Math.floor(index / cols);
      const left = margin + column * (cellWidth + gutter);
      const top = margin + row * (cellHeight + gutter);
      const thumb = boxAverage(loaded.rgba, loaded.texture.width, loaded.texture.height, tileSize, tileSize,
        squareCrop(loaded.texture.width, loaded.texture.height));
      for (let y = 0; y < tileSize; y++) {
        thumb.copy(canvas, ((top + y) * width + left) * 4, y * tileSize * 4, (y + 1) * tileSize * 4);
      }
      // Tile frame: 1 px mid-grey so neighbouring tiles stay visually separable even
      // when two materials happen to share a colour.
      for (let x = 0; x < tileSize; x++) {
        for (const y of [top, top + tileSize - 1]) {
          const at = (y * width + left + x) * 4;
          canvas[at] = 120; canvas[at + 1] = 124; canvas[at + 2] = 130;
        }
      }
      for (let y = 0; y < tileSize; y++) {
        for (const x of [left, left + tileSize - 1]) {
          const at = ((top + y) * width + x) * 4;
          canvas[at] = 120; canvas[at + 1] = 124; canvas[at + 2] = 130;
        }
      }
      // Label strip with the 1-based index.
      for (let y = 0; y < labelHeight; y++) {
        const at = ((top + tileSize + y) * width + left) * 4;
        for (let x = 0; x < tileSize; x++) {
          const px = at + x * 4;
          canvas[px] = 16; canvas[px + 1] = 17; canvas[px + 2] = 20;
        }
      }
      const text = String(index + 1).padStart(2, "0");
      const textTop = top + tileSize + Math.max(1, Math.floor((labelHeight - 7 * scale) / 2));
      drawText(canvas, width, height, text, left + 3 * scale, textTop, scale, [242, 244, 248]);
      // Small luma ramp on the right of the label strip: brightness is the property a
      // model most often needs to compare, and it is readable even in a thumbnail.
      const barWidth = Math.max(6, Math.round(tileSize * 0.34));
      const barLeft = left + tileSize - barWidth - 2;
      const barTop = top + tileSize + Math.max(1, Math.floor((labelHeight - 5) / 2));
      const level = Math.round((loaded.stats.luma / 255) * (barWidth - 2));
      for (let x = 0; x < barWidth; x++) {
        for (let y = 0; y < 5; y++) {
          const px = ((barTop + y) * width + barLeft + x) * 4;
          const on = x >= 1 && x - 1 < level;
          canvas[px] = on ? 226 : 54;
          canvas[px + 1] = on ? 228 : 56;
          canvas[px + 2] = on ? 232 : 62;
        }
      }
      tiles.push({
        index: index + 1,
        material: loaded.material,
        luma: loaded.stats.luma,
        sd: loaded.stats.sd,
        rgb: loaded.stats.meanRGB,
        darkShare: loaded.stats.darkShare,
        flags: loaded.flags,
        source: loaded.source
      });
    });

    mkdirSync(dirname(absolute), {recursive: true});
    const png = encodeRgbaPng(canvas, width, height);
    writeFileSync(absolute, png);
    return {
      schema: ASSETS_SCHEMA,
      outPath: absolute,
      width, height,
      tileSize, cols, rows,
      pngBytes: png.length,
      tiles
    };
  }

  /**
   * Write a clean modern material into the project: a `LightmappedGeneric` VMT plus an
   * uncompressed RGBA8888 VTF v7.2 whose mip chain is really generated (box filter down
   * to 1x1), so the texture is usable without any external converter.
   */
  registerCustomMaterial({
    projectDir = this.projectDir, name, width, height, rgba,
    shader = "LightmappedGeneric", surfaceprop = "plaster", translucent = false
  } = {}) {
    if (typeof projectDir !== "string" || projectDir.length < 3) {
      fail("ASSET_PROJECT_DIR", "A project directory is required to register a material");
    }
    const material = normalizeMaterialName(name);
    if (!VMT_SHADERS.has(shader)) fail("ASSET_VMT_SHADER", `Unsupported shader ${shader}`);
    if (!isPowerOfTwo(width) || !isPowerOfTwo(height) || width < 4 || height < 4 ||
        width > 2048 || height > 2048) {
      fail("ASSET_CUSTOM_SIZE", "width and height must be power-of-two within 4..2048");
    }
    if (!Buffer.isBuffer(rgba) && !(rgba instanceof Uint8Array)) {
      fail("ASSET_CUSTOM_PIXELS", "rgba must be a Buffer or Uint8Array");
    }
    const pixels = Buffer.from(rgba);
    if (pixels.length !== width * height * 4) {
      fail("ASSET_CUSTOM_PIXELS", "rgba length must equal width*height*4");
    }
    if (typeof surfaceprop !== "string" || !/^[a-z0-9_]{1,40}$/.test(surfaceprop)) {
      fail("ASSET_CUSTOM_SURFACE", "surfaceprop must be a plain lowercase token");
    }
    const root = resolve(projectDir);
    const vmtPath = join(root, "materials", ...material.split("/")) + ".vmt";
    const vtfPath = join(root, "materials", ...material.split("/")) + ".vtf";
    if (!withinRoot(root, vmtPath) || !withinRoot(root, vtfPath)) {
      fail("ASSET_CUSTOM_PATH", "Material would be written outside the project directory");
    }

    const vmtLines = [
      `"${shader}"`,
      "{",
      `\t"$basetexture" "${material}"`,
      `\t"$surfaceprop" "${surfaceprop}"`
    ];
    if (translucent) {
      vmtLines.push('\t"$translucent" "1"');
      vmtLines.push('\t"$nocull" "1"');
    }
    vmtLines.push("}", "");
    const vmtText = vmtLines.join("\n");

    const mipCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const levels = [];
    let source = pixels;
    let levelWidth = width, levelHeight = height;
    for (let mip = 0; mip < mipCount; mip++) {
      levels.push(source);
      if (levelWidth === 1 && levelHeight === 1) break;
      const nextWidth = Math.max(1, levelWidth >> 1);
      const nextHeight = Math.max(1, levelHeight >> 1);
      source = boxAverage(source, levelWidth, levelHeight, nextWidth, nextHeight);
      levelWidth = nextWidth;
      levelHeight = nextHeight;
    }
    const headerSize = 80;
    const header = Buffer.alloc(headerSize);
    header.write("VTF\0", 0, "ascii");
    header.writeUInt32LE(7, 4);
    header.writeUInt32LE(2, 8);
    header.writeUInt32LE(headerSize, 12);
    header.writeUInt16LE(width, 16);
    header.writeUInt16LE(height, 18);
    header.writeUInt32LE(translucent ? 0x2000 : 0, 20);
    header.writeUInt16LE(1, 24);
    header.writeUInt16LE(0, 26);
    let sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < width * height; i++) {
      sr += pixels[i * 4]; sg += pixels[i * 4 + 1]; sb += pixels[i * 4 + 2];
    }
    const count = width * height;
    header.writeFloatLE(sr / count / 255, 28);
    header.writeFloatLE(sg / count / 255, 32);
    header.writeFloatLE(sb / count / 255, 36);
    header.writeFloatLE(1, 48);
    header.writeInt32LE(0, 52); // IMAGE_FORMAT_RGBA8888
    header.writeUInt8(levels.length, 56);
    header.writeInt32LE(-1, 57);
    header.writeUInt8(0, 61);
    header.writeUInt8(0, 62);
    header.writeUInt16LE(1, 63);
    header.writeUInt8(0, 65);
    const vtfBytes = Buffer.concat([header, ...levels]);

    mkdirSync(dirname(vmtPath), {recursive: true});
    writeFileSync(vmtPath, vmtText, "utf8");
    writeFileSync(vtfPath, vtfBytes);
    this.refresh();
    const decoded = decodeVtfTopMip(vtfBytes);
    return {
      schema: ASSETS_SCHEMA,
      material, name: material, shader, surfaceprop, translucent,
      vmtPath, vtfPath,
      vmtBytes: Buffer.byteLength(vmtText, "utf8"),
      vtfBytes: vtfBytes.length,
      vtf: {
        major: decoded.major, minor: decoded.minor, headerSize,
        format: decoded.format, formatCode: decoded.formatCode,
        width: decoded.width, height: decoded.height, mipCount: decoded.mipCount
      },
      stats: measureMaterialPixels(decoded.rgba, decoded.width, decoded.height),
      created: true
    };
  }

  /* ---------------------------------------------------------------- models */

  /** Load MDL/VVD/VTX/PHY for one model and cache the parsed result. */
  _loadModel(modelPath) {
    const path = normalizeModelPath(modelPath);
    if (this._modelCache.has(path)) return this._modelCache.get(path);
    const stem = path.slice(0, -4);
    const wanted = [stem + ".mdl", stem + ".vvd", stem + ".dx90.vtx", stem + ".phy"];
    let bundle = null;
    let sourceId = null;
    let projectModel = null;
    if (this.projectDir) {
      const localMdl = join(this.projectDir, ...path.split("/"));
      if (existsSync(localMdl)) projectModel = {mdlPath: localMdl, dir: dirname(localMdl), stem: path.slice(0, -4)};
    }
    if (projectModel) {
      const local = (ext) => join(this.projectDir, ...(projectModel.stem + ext).split("/"));
      const read = (file) => {
        if (!existsSync(file)) return null;
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          fail("ASSET_MODEL_REDIRECT", "Project model components must be regular files");
        }
        return readFileSync(file);
      };
      bundle = {
        mdl: read(local(".mdl")),
        vvd: read(local(".vvd")),
        vtx: read(local(".dx90.vtx")),
        phy: read(local(".phy"))
      };
      sourceId = "project";
    } else {
      for (const candidate of this.sources) {
        if (!candidate.available) continue;
        const found = locateAssetsInValveVpkR270(candidate.index, wanted);
        const mdl = found.get(stem + ".mdl");
        if (!mdl?.found) continue;
        bundle = {
          mdl: mdl.content,
          vvd: found.get(stem + ".vvd")?.content ?? null,
          vtx: found.get(stem + ".dx90.vtx")?.content ?? null,
          phy: found.get(stem + ".phy")?.content ?? null
        };
        sourceId = candidate.id;
        break;
      }
    }
    if (!bundle?.mdl) {
      fail("ASSET_MODEL_NOT_FOUND", `No model ${path} in the registered sources`);
    }
    const header = inspectSourceMdlHeader(bundle.mdl);
    const flags = bundle.mdl.readInt32LE(152);
    const result = {
      modelPath: path,
      source: sourceId,
      header,
      flags,
      staticPropEligible: (flags & 16) !== 0,
      phyPresent: bundle.phy !== null,
      vvdPresent: bundle.vvd !== null,
      vtxPresent: bundle.vtx !== null,
      vertexCount: null,
      geometry: null
    };
    if (bundle.vvd && bundle.vtx) {
      try {
        const {pool, topology} = inspectModelBuffersForTesting(bundle.mdl, bundle.vvd, bundle.vtx);
        const bounds = {min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity]};
        for (const point of pool.vertices) {
          for (let axis = 0; axis < 3; axis++) {
            bounds.min[axis] = Math.min(bounds.min[axis], point[axis]);
            bounds.max[axis] = Math.max(bounds.max[axis], point[axis]);
          }
        }
        result.vertexCount = pool.vertices.length;
        result.geometry = {vertices: pool.vertices, triangles: topology.triangles, bounds};
      } catch (error) {
        result.geometryError = error.code ?? "ASSET_MODEL_GEOMETRY";
      }
    }
    this._modelCache.set(path, result);
    return result;
  }

  /**
   * Inspect one model: hull bounds, `flags & 16` (static prop legality), `.phy`
   * presence, and the resolved canonical front axis with its confidence.
   */
  inspectModel(modelPath) {
    const loaded = this._loadModel(modelPath);
    const orientation = this.resolveCanonicalFrontAxis(loaded.modelPath);
    return {
      schema: ASSETS_SCHEMA,
      modelPath: loaded.modelPath,
      source: loaded.source,
      modelName: loaded.header.modelName,
      mdlVersion: loaded.header.version,
      studioChecksum: loaded.header.checksum,
      hull: loaded.header.headerHullBounds,
      viewBounds: loaded.header.headerViewBounds,
      flags: loaded.flags,
      staticPropEligible: loaded.staticPropEligible,
      phyPresent: loaded.phyPresent,
      vvdPresent: loaded.vvdPresent,
      vtxPresent: loaded.vtxPresent,
      vertexCount: loaded.vertexCount,
      geometryBounds: loaded.geometry?.bounds ?? null,
      geometryError: loaded.geometryError ?? null,
      frontAxis: orientation.axis,
      frontAxisVector: orientation.vector,
      frontAxisConfidence: orientation.confidence,
      frontAxisEvidence: orientation.evidence,
      frontAxisMethod: orientation.method,
      canonicalRegistered: orientation.registered
    };
  }

  /**
   * Resolve the model's canonical local front axis: the hand-verified registry first,
   * then a documented geometry estimate, otherwise an explicit unknown.
   */
  resolveCanonicalFrontAxis(modelPath) {
    const path = normalizeModelPath(modelPath);
    const registered = CANONICAL_MODEL_ORIENTATIONS[path];
    if (registered) {
      return {
        modelPath: path,
        axis: registered.frontAxis,
        backAxis: registered.backAxis,
        vector: AXIS_VECTOR[registered.frontAxis],
        confidence: registered.confidence,
        evidence: registered.evidence,
        method: "canonical-registry",
        registered: true
      };
    }
    const loaded = this._loadModel(path);
    if (!loaded.geometry) {
      return {
        modelPath: path,
        axis: null,
        backAxis: null,
        vector: null,
        confidence: "unknown",
        evidence: "No VVD/VTX geometry was readable, so the front axis cannot be estimated",
        method: "unavailable",
        registered: false
      };
    }
    const estimate = estimateFrontAxis(loaded.geometry);
    return {modelPath: path, registered: false, ...estimate};
  }

  /**
   * Cross-check the hand-verified registry against the geometric estimator. Disagreement
   * is reported, never averaged: an `estimated` axis must never silently override a
   * `verified` one, and a registry entry that the geometry contradicts needs a fresh
   * look rather than a quiet fix-up.
   */
  selfCheckOrientationAgreement() {
    const rows = [];
    for (const [path, entry] of Object.entries(CANONICAL_MODEL_ORIENTATIONS)) {
      let estimate;
      try {
        const loaded = this._loadModel(path);
        estimate = loaded.geometry
          ? estimateFrontAxis(loaded.geometry)
          : {axis: null, method: "unavailable"};
      } catch (error) {
        rows.push({modelPath: path, registryAxis: entry.frontAxis, estimateAxis: null,
          agreement: "unavailable", reason: error.code ?? "error"});
        continue;
      }
      const agreement = estimate.axis === null ? "undecided"
        : estimate.axis === entry.frontAxis ? "agree" : "disagree";
      rows.push({
        modelPath: path, registryAxis: entry.frontAxis,
        estimateAxis: estimate.axis, estimateMethod: estimate.method,
        agreement
      });
    }
    return {
      schema: ASSETS_SCHEMA,
      checked: rows.length,
      agree: rows.filter((row) => row.agreement === "agree").length,
      disagree: rows.filter((row) => row.agreement === "disagree").length,
      undecided: rows.filter((row) => row.agreement === "undecided").length,
      unavailable: rows.filter((row) => row.agreement === "unavailable").length,
      rows
    };
  }

  /**
   * Exact Source 1 yaw that makes `modelPath`'s front face `target`.
   * `target` is "+x" | "-x" | "+y" | "-y" or a world point `[x, y]` read relative to
   * `origin`. Yaw 0 faces +X and increases counter-clockwise seen from above, which is
   * the engine's own convention.
   */
  computeSemanticYaw(modelPath, target, {origin = [0, 0]} = {}) {
    const orientation = this.resolveCanonicalFrontAxis(modelPath);
    if (!orientation.axis) {
      fail("ASSET_FRONT_AXIS_UNKNOWN",
        `Front axis of ${orientation.modelPath} is unknown; register it before yawing it`);
    }
    let targetAngle;
    if (typeof target === "string") {
      const axis = target.trim().toLowerCase().replace(/\s+/g, "");
      // "+x" maps to 0 degrees, which is falsy — test membership, not truthiness.
      if (!Object.hasOwn(AXIS_ANGLE, axis)) {
        fail("ASSET_YAW_INPUT", 'target must be "+x", "-x", "+y", "-y" or a [x, y] point');
      }
      targetAngle = AXIS_ANGLE[axis];
    } else if (Array.isArray(target) && target.length === 2 &&
        target.every((value) => Number.isFinite(value))) {
      if (!Array.isArray(origin) || origin.length !== 2 || !origin.every((value) => Number.isFinite(value))) {
        fail("ASSET_YAW_INPUT", "origin must be a finite [x, y] pair");
      }
      const dx = target[0] - origin[0], dy = target[1] - origin[1];
      if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) {
        fail("ASSET_YAW_INPUT", "target point coincides with origin, so its direction is undefined");
      }
      targetAngle = Math.atan2(dy, dx) * 180 / Math.PI;
    } else {
      fail("ASSET_YAW_INPUT", 'target must be "+x", "-x", "+y", "-y" or a [x, y] point');
    }
    const frontAngle = AXIS_ANGLE[orientation.axis];
    const yaw = ((targetAngle - frontAngle) % 360 + 360) % 360;
    const radians = yaw * Math.PI / 180;
    const rotated = [
      Math.cos(radians) * orientation.vector[0] - Math.sin(radians) * orientation.vector[1],
      Math.sin(radians) * orientation.vector[0] + Math.cos(radians) * orientation.vector[1]
    ];
    const targetUnit = [Math.cos(targetAngle * Math.PI / 180), Math.sin(targetAngle * Math.PI / 180)];
    const error = Math.hypot(rotated[0] - targetUnit[0], rotated[1] - targetUnit[1]);
    return {
      schema: ASSETS_SCHEMA,
      modelPath: orientation.modelPath,
      frontAxis: orientation.axis,
      frontAxisConfidence: orientation.confidence,
      target,
      targetAngle: Math.round(targetAngle * 1000) / 1000,
      yaw: Math.round(yaw * 1000) / 1000,
      yawDegrees: Math.round(yaw * 1000) / 1000,
      facingAfterYaw: rotated.map((value) => Math.round(value * 1e6) / 1e6),
      facingError: error,
      withinTolerance: error < 1e-6
    };
  }
}

/* ---------------------------------------------------------------- utilities */

function judgeMaterialClean(stats, thresholds = CLEAN_THRESHOLDS) {
  const limits = {...CLEAN_THRESHOLDS, ...thresholds};
  const reasons = [];
  if (stats.darkShare > limits.maxDarkShare) reasons.push("dark");
  if (stats.sd > limits.maxSd) reasons.push("noisy");
  if (stats.luma < limits.minLuma) reasons.push("dim");
  return {clean: reasons.length === 0, reasons, thresholds: limits};
}

function toMaterialResult(loaded, judgement, includePixels = false) {
  const result = {
    material: loaded.material,
    vmtPath: loaded.vmtPath,
    baseTexturePath: loaded.baseTexturePath,
    source: loaded.source,
    shader: loaded.shader,
    surfaceprop: loaded.surfaceprop,
    texture: loaded.texture,
    flags: loaded.flags,
    stats: loaded.stats,
    clean: judgement ?? judgeMaterialClean(loaded.stats)
  };
  if (includePixels) result.pixels = {width: loaded.texture.width, height: loaded.texture.height, rgba: loaded.rgba};
  return result;
}

/**
 * Heuristic front-axis estimate for models absent from the canonical registry.
 * Two independent signals, in order of reliability for furniture:
 *  1. Upper-mass offset: the mass above 55% of the height (a backrest, headboard or
 *     canopy) pulls toward the model's back. Needs a clear horizontal offset.
 *  2. Back-panel mass: the largest near-vertical face area sitting on an extreme of one
 *     axis (a shelf back, a cabinet rear). The opposite direction is the front.
 * If neither signal is decisive the axis is reported unknown rather than guessed.
 */
export function estimateFrontAxis({vertices, triangles, bounds}) {
  const mn = bounds.min, mx = bounds.max;
  const spanX = mx[0] - mn[0], spanY = mx[1] - mn[1], spanZ = mx[2] - mn[2];
  if (!Array.isArray(vertices) || vertices.length < 24 || !(spanZ > 0)) {
    return {axis: null, backAxis: null, vector: null, confidence: "unknown",
      evidence: "Too little geometry to infer a front axis", method: "none"};
  }
  const all = [0, 0, 0];
  for (const point of vertices) {
    all[0] += point[0]; all[1] += point[1]; all[2] += point[2];
  }
  const centroid = all.map((value) => value / vertices.length);
  // The upper-mass signal reads "the top of the model leans backwards", which only holds
  // for a prop that stands on the z=0 plane. A vertically centred mesh (a drawer whose hull
  // spans -20..+20) has no meaningful "upper" half, so the signal is skipped rather than
  // applied to the wrong geometry.
  const grounded = Math.abs(mn[2]) <= Math.max(2, spanZ * 0.15);
  const upperThreshold = mn[2] + spanZ * 0.55;
  const upper = grounded ? vertices.filter((point) => point[2] > upperThreshold) : [];
  if (upper.length >= 24) {
    const upperMass = [0, 0];
    for (const point of upper) {
      upperMass[0] += point[0]; upperMass[1] += point[1];
    }
    const upperCentroid = upperMass.map((value) => value / upper.length);
    const offset = [upperCentroid[0] - centroid[0], upperCentroid[1] - centroid[1]];
    const usable = Math.max(2.5, Math.max(spanX, spanY) * 0.06);
    if (Math.hypot(offset[0], offset[1]) >= usable) {
      const back = Math.abs(offset[0]) >= Math.abs(offset[1])
        ? (offset[0] > 0 ? "+x" : "-x")
        : (offset[1] > 0 ? "+y" : "-y");
      return {
        axis: OPPOSITE_AXIS[back], backAxis: back, vector: AXIS_VECTOR[OPPOSITE_AXIS[back]],
        confidence: "estimated", method: "upper-mass-offset",
        evidence: `Upper ${Math.round((upper.length / vertices.length) * 100)}% of the model leans ` +
          `${back} by ${Math.hypot(offset[0], offset[1]).toFixed(1)} units, so the front faces ` +
          `${OPPOSITE_AXIS[back]}`
      };
    }
  }
  if (Array.isArray(triangles) && triangles.length > 0) {
    // Only the horizontal extremes can reveal a back. For each axis, weigh the outward
    // facing area at the two ends; a closed back makes one end far heavier than the other,
    // while a symmetric object (bed, symmetric cabinet) stays balanced on both axes.
    const padX = spanX * 0.12, padY = spanY * 0.12;
    const outward = {"+x": 0, "-x": 0, "+y": 0, "-y": 0};
    for (const [ia, ib, ic] of triangles) {
      const A = vertices[ia], B = vertices[ib], C = vertices[ic];
      if (!A || !B || !C) continue;
      const u = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
      const v = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
      const normal = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0]
      ];
      const length = Math.hypot(normal[0], normal[1], normal[2]);
      if (length === 0) continue;
      const area = length / 2;
      const nx = normal[0] / length, ny = normal[1] / length;
      const cx = (A[0] + B[0] + C[0]) / 3, cy = (A[1] + B[1] + C[1]) / 3;
      // Winding is not trusted: Source meshes mix conventions, so what is measured is
      // "how much near-vertical surface sits on this end", regardless of normal sign.
      if (Math.abs(nx) > 0.9) {
        if (cx > mx[0] - padX) outward["+x"] += area;
        else if (cx < mn[0] + padX) outward["-x"] += area;
      }
      if (Math.abs(ny) > 0.9) {
        if (cy > mx[1] - padY) outward["+y"] += area;
        else if (cy < mn[1] + padY) outward["-y"] += area;
      }
    }
    const axes = [
      {plus: "+x", minus: "-x"},
      {plus: "+y", minus: "-y"}
    ].map(({plus, minus}) => {
      const a = outward[plus], b = outward[minus];
      const total = a + b;
      return {plus, minus, a, b, total, asymmetry: total > 0 ? Math.abs(a - b) / total : 0};
    }).sort((left, right) => right.asymmetry - left.asymmetry);
    const winner = axes[0];
    // A 3:1 area ratio on one axis and no comparable signal on the other is a back panel.
    if (winner.asymmetry >= 0.5 && winner.total > 0) {
      const back = winner.a > winner.b ? winner.plus : winner.minus;
      const front = OPPOSITE_AXIS[back];
      const share = Math.round((Math.max(winner.a, winner.b) / winner.total) * 100);
      return {
        axis: front, backAxis: back, vector: AXIS_VECTOR[front],
        confidence: "estimated", method: "back-panel-mass",
        evidence: `The ${back} end carries ${share}% of the end-facing area on that axis, ` +
          `so the front faces ${front}`
      };
    }
  }
  return {
    axis: null, backAxis: null, vector: null, confidence: "unknown", method: "none",
    evidence: "Neither the upper-mass nor the back-panel signal is decisive; register this model by hand"
  };
}

/** Convenience factory; the class is exported too for callers that prefer `new`. */
export function createAssetRegistry(options = {}) {
  return new AssetRegistry(options);
}

/** One-line module description for capability manifests and CLI help. */
export function describeAssetsModule() {
  return {
    schema: ASSETS_SCHEMA,
    module: "src/core/assets.mjs",
    capabilities: [
      "searchMaterials (VMT -> $basetexture -> VTF pixel statistics, cleanOnly filter)",
      "getCuratedPalettes (four measured modern palettes)",
      "buildMaterialContactSheet (pure-Node numbered PNG contact sheet)",
      "registerCustomMaterial (VMT + RGBA8888 VTF v7.2 into the project)",
      "inspectModel (MDL hull, flags & 16, PHY presence, front axis)",
      "resolveCanonicalFrontAxis (verified registry, then measured estimate)",
      "computeSemanticYaw (front axis -> exact Source 1 yaw)"
    ],
    sourceSchema: "source-vpk-model.mjs (audited VPK reads) + source-native-real-mesh.mjs (VVD/VTX geometry)",
    defaultSources: DEFAULT_GAME_SOURCES.map((source) => ({id: source.id, index: source.index}))
  };
}

export default {
  ASSETS_SCHEMA,
  AssetRegistry,
  CANONICAL_MODEL_ORIENTATIONS,
  CLEAN_THRESHOLDS,
  CURATED_PALETTES,
  DEFAULT_GAME_SOURCES,
  createAssetRegistry,
  decodeVtfTopMip,
  describeAssetsModule,
  encodeRgbaPng,
  estimateFrontAxis,
  measureMaterialPixels,
  parseMaterialVmt
};
