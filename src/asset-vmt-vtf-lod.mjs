/**
 * P1 Companion GMA Asset Auditor & Shader/VTF/LOD Optimization Pipeline
 * (`asset-vmt-vtf-lod.mjs`).
 *
 * Strictly outputs optimized overrides to an isolated companion asset directory
 * (never mutating the original .gma archive). Targets verified Garry's Mod
 * Source 2013 rendering bottlenecks:
 *   1. Water VMT pass control (strip hardcoded `$forceexpensive 1` so `water_lod_control`
 *      works at >2200..4200u while keeping near-field reflections 100% identical; strip
 *      useless `$refracttexture` from micro decorative puddles / `$refractamount 0` water)
 *   2. Glass `Refract` -> crisp `VertexLitGeneric`/`LightmappedGeneric` translucent envmap
 *      glass (eliminates per-frame `_rt_FullFrameFB` CopyRenderTarget GPU stalls)
 *   3. Foliage / fence / grate `$translucent 1` -> `$alphatest 1` (restores GPU Early-Z
 *      and kills alpha sorting / overdraw in forests & streets)
 *   4. Full VTF header audit (`NO_MIP`, `NO_LOD`, missing mipmaps, uncompressed formats, 2K+)
 *   5. High-impact zero-LOD `.mdl` identification (targets `lod0Verts >= 1500` or total
 *      placed static verts >= 25,000, preserving LOD0 & `.phy` byte-for-byte)
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createAssetSource } from "./source-asset-resolve.mjs";
import { parseVmf } from "./vmf-lossless.mjs";

export const ASSET_OPTIMIZER_SCHEMA = "source1-gma-asset-optimizer-v1";

const VTF_FORMATS = {
  0: "RGBA8888", 1: "ABGR8888", 2: "RGB888", 3: "BGR888", 4: "RGB565",
  5: "I8", 6: "IA88", 11: "ARGB8888", 12: "BGRA8888",
  13: "DXT1", 14: "DXT3", 15: "DXT5", 16: "BGRX8888", 20: "DXT1_ONEBITALPHA",
};

const UNCOMPRESSED_VTF_FORMATS = new Set([
  "RGBA8888", "ABGR8888", "RGB888", "BGR888", "ARGB8888", "BGRA8888", "BGRX8888",
]);

const FOLIAGE_OR_FENCE_RE = /(foliage|leaf|leaves|tree|bush|hedge|plant|grass|fence|grate|chain|wire|ivy|vine|shrub|weed|bananaleaf)/i;
const LUT_OR_UI_WHITELIST_RE = /(lightwarp|colorcorrection|vgui\/|hud\/|sprites\/|effects\/)/i;

/**
 * Deterministic VMT shader optimizer for water, Refract glass, and Early-Z foliage/fences.
 * Returns `{ changed, reason, text }`.
 */
export function optimizeVmtText(relPath, rawText, {
  allowWaterLodDeForce = true,
  microWaterNoRefractMaterials = ["materials/liquids/militiawater.vmt", "materials/brush/beach/misc/beach_sea_water.vmt"],
  replaceGlassRefract = true,
  upgradeFoliageTranslucentToAlphatest = true,
} = {}) {
  const pathLow = relPath.toLowerCase().replaceAll("\\", "/");
  const clean = rawText.replace(/\/\/[^\r\n]*/g, "");
  const mShader = clean.match(/^\s*"?([a-zA-Z0-9_]+)"?/);
  const shader = (mShader ? mShader[1] : "").toLowerCase();

  // 1. Water VMTs
  if (shader === "water") {
    if (microWaterNoRefractMaterials.includes(pathLow)) {
      // Remove $refracttexture & force cheap cubemap reflection on tiny decorative puddles / refractamount=0 water
      let out = rawText
        .replace(/^\s*"?\$refracttexture"?[^\r\n]*$/gim, "// [ai-hammer P1] removed useless micro-water refraction RT pass")
        .replace(/^\s*"?\$forceexpensive"?[^\r\n]*$/gim, "");
      if (!/\$forcecheap/i.test(out)) {
        out = out.replace(/\{/, '{\r\n\t"$forcecheap" "1"');
      } else {
        out = out.replace(/\/\/\s*"?\$forcecheap"?[^\r\n]*/gi, '\t"$forcecheap" "1"');
      }
      return { changed: out !== rawText, reason: "MICRO_WATER_REFRACT_REMOVED", text: out };
    }
    if (allowWaterLodDeForce && /\$forceexpensive\s+"?1"?/i.test(clean)) {
      // Remove hardcoded $forceexpensive 1 so water_lod_control can keep near-field 100% expensive
      // and smoothly downgrade >4200u distant views!
      let out = rawText.replace(/^\s*"?\$forceexpensive"?\s+"?1"?[^\r\n]*$/gim, '// [ai-hammer P1] delegated to water_lod_control (near-true / far-cheap)');
      if (!/\$envmap\s+"?env_cubemap"?/i.test(clean)) {
        out = out.replace(/\{/, '{\r\n\t"$envmap" "env_cubemap"');
      }
      return { changed: out !== rawText, reason: "WATER_FORCEEXPENSIVE_DELEGATED_TO_LOD", text: out };
    }
    return { changed: false, reason: null, text: rawText };
  }

  // 2. Refract glass doors & windows -> crisp translucent Envmap glass (zero _rt_FullFrameFB copy stall!)
  if (replaceGlassRefract && shader === "refract" && pathLow.includes("glass")) {
    const isModel = /\$model\s+"?1"?/i.test(clean) || pathLow.includes("door");
    const targetShader = isModel ? "VertexLitGeneric" : "LightmappedGeneric";
    const tintMatch = clean.match(/\$refracttint\s+("[^"]+"|\S+)/i);
    const envTintMatch = clean.match(/\$envmaptint\s+("[^"]+"|\S+)/i);
    const normMatch = clean.match(/\$normalmap\s+("[^"]+"|\S+)/i);
    const out = [
      `"${targetShader}"`,
      `{`,
      `\t// [ai-hammer P1] replaced full-screen Refract copy stall with translucent envmap glass`,
      `\t"$basetexture" "glass/glasswindow007a"`,
      `\t"$translucent" "1"`,
      `\t"$alpha" "0.35"`,
      `\t"$color2" ${tintMatch ? tintMatch[1] : '"{225 235 255}"'}`,
      `\t"$envmap" "env_cubemap"`,
      `\t"$envmaptint" ${envTintMatch ? envTintMatch[1] : '"[0.45 0.45 0.55]"'}`,
      normMatch ? `\t"$bumpmap" ${normMatch[1]}` : null,
      `\t"$surfaceprop" "glass"`,
      `}`,
    ].filter(Boolean).join("\r\n") + "\r\n";
    return { changed: true, reason: "GLASS_REFRACT_TO_ENVMAP", text: out };
  }

  // 3. Foliage / fence / grate `$translucent 1` -> `$alphatest 1` (restores Early-Z!)
  if (upgradeFoliageTranslucentToAlphatest && FOLIAGE_OR_FENCE_RE.test(pathLow)) {
    const hasTrans = /["\s]\$translucent["\s]+"?1"?/i.test(clean);
    const hasAlpha = /["\s]\$alphatest["\s]+"?1"?/i.test(clean);
    if (hasTrans && !hasAlpha) {
      const out = rawText.replace(
        /("?\$translucent"?\s+"?1"?)/gi,
        '"$alphatest" "1"\r\n\t"$alphatestreference" "0.45"\r\n\t// [ai-hammer P1] restored Early-Z over $translucent',
      );
      return { changed: out !== rawText, reason: "FOLIAGE_EARLYZ_ALPHATEST", text: out };
    }
  }

  return { changed: false, reason: null, text: rawText };
}

/**
 * Full read-only audit of a companion GMA archive paired with a map VMF:
 * returns `.mdl` bounding boxes (for 5-tier prop policy), VMT shader optimization targets,
 * VTF flag/compression targets, high-impact zero-LOD models, and orphan files.
 */
export function auditGmaAssets(gmaPath, vmfBytes = null) {
  const gmaSrc = createAssetSource({ id: "audit-gma", kind: "gma", file: gmaPath });
  const fd = openSync(gmaPath, "r");
  const mdlBboxMap = new Map();
  const staticPropCounts = new Map();
  const usedModels = new Set();

  if (vmfBytes) {
    const parsed = parseVmf(vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8"));
    for (const ent of parsed.entities) {
      let cls = "", mdl = "";
      for (const ch of ent.children) {
        if (ch.kind === "pair") {
          const k = ch.key.toLowerCase();
          if (k === "classname") cls = ch.value.toLowerCase();
          else if (k === "model") mdl = ch.value.toLowerCase().replaceAll("\\", "/");
        }
      }
      if (mdl.endsWith(".mdl")) {
        usedModels.add(mdl);
        if (cls === "prop_static") staticPropCounts.set(mdl, (staticPropCounts.get(mdl) || 0) + 1);
      }
    }
  }

  const vmtTargets = [];
  const vtfNoMipTargets = [];
  const vtfUncompressedTargets = [];
  const vtf2kClutterTargets = [];
  const zeroLodHighImpact = [];
  const referencedVtfs = new Set();
  const hdr160 = Buffer.alloc(160);
  const hdr64 = Buffer.alloc(64);

  try {
    for (const [k, ent] of gmaSrc.entries.entries()) {
      if (!Number.isSafeInteger(ent.absoluteOffset)) continue;
      if (k.endsWith(".mdl") && ent.bytes >= 160) {
        readSync(fd, hdr160, 0, 160, ent.absoluteOffset);
        if (hdr160.toString("ascii", 0, 4) === "IDST") {
          const hmin = [hdr160.readFloatLE(104), hdr160.readFloatLE(108), hdr160.readFloatLE(112)];
          const hmax = [hdr160.readFloatLE(116), hdr160.readFloatLE(120), hdr160.readFloatLE(124)];
          const vmin = [hdr160.readFloatLE(128), hdr160.readFloatLE(132), hdr160.readFloatLE(136)];
          const vmax = [hdr160.readFloatLE(140), hdr160.readFloatLE(144), hdr160.readFloatLE(148)];
          const hDiag = Math.hypot(hmax[0] - hmin[0], hmax[1] - hmin[1], hmax[2] - hmin[2]);
          const vDiag = Math.hypot(vmax[0] - vmin[0], vmax[1] - vmin[1], vmax[2] - vmin[2]);
          const diag = Number.isFinite(hDiag) && hDiag > 1 ? hDiag : (Number.isFinite(vDiag) ? vDiag : 0);
          const mdlFlags = hdr160.readInt32LE(152);
          const isStaticProp = Boolean(mdlFlags & 0x10); // STUDIOHDR_FLAGS_STATIC_PROP

          let numLODs = 1, lod0Verts = 0;
          const vvd = gmaSrc.entries.get(k.replace(/\.mdl$/, ".vvd"));
          if (vvd && Number.isSafeInteger(vvd.absoluteOffset) && vvd.bytes >= 64) {
            readSync(fd, hdr64, 0, 64, vvd.absoluteOffset);
            if (hdr64.toString("ascii", 0, 4) === "IDSV") {
              numLODs = hdr64.readInt32LE(12);
              lod0Verts = hdr64.readInt32LE(16);
            }
          }
          mdlBboxMap.set(k, { diag: +diag.toFixed(1), numLODs, lod0Verts, isStaticProp });
          const inst = staticPropCounts.get(k) || 0;
          if (inst > 0 && numLODs <= 1 && (lod0Verts >= 1500 || inst * lod0Verts >= 25000)) {
            zeroLodHighImpact.push({ model: k, instances: inst, lod0Verts, totalStaticVerts: inst * lod0Verts, diag: +diag.toFixed(1) });
          }
        }
      } else if (k.endsWith(".vmt") && ent.bytes <= 256 * 1024) {
        const b = Buffer.alloc(ent.bytes);
        readSync(fd, b, 0, ent.bytes, ent.absoluteOffset);
        const txt = b.toString("utf8");
        const res = optimizeVmtText(k, txt);
        if (res.changed) vmtTargets.push({ path: k, reason: res.reason });
        const texRe = /\$(?:basetexture2?|bumpmap2?|normalmap|detail|envmapmask|phongexponenttexture|blendmodulatetexture|selfillummask|refracttinttexture)["\s]+"?([^"\r\n\s}]+)"?/gi;
        let m;
        while ((m = texRe.exec(txt.replace(/\/\/[^\r\n]*/g, ""))) !== null) {
          referencedVtfs.add(`materials/${m[1].toLowerCase().replaceAll("\\", "/").replace(/\.vtf$/, "")}.vtf`);
        }
      } else if (k.endsWith(".vtf") && ent.bytes >= 64) {
        readSync(fd, hdr64, 0, 64, ent.absoluteOffset);
        if (hdr64.toString("ascii", 0, 4) === "VTF\0") {
          const w = hdr64.readUInt16LE(16), h = hdr64.readUInt16LE(18);
          const flags = hdr64.readUInt32LE(20);
          const fmt = VTF_FORMATS[hdr64.readInt32LE(52)] ?? `FMT_${hdr64.readInt32LE(52)}`;
          const mipCount = hdr64.readUInt8(56);
          const isLut = LUT_OR_UI_WHITELIST_RE.test(k);
          if (!isLut && ((flags & 0x0100) || ((w >= 256 || h >= 256) && mipCount <= 1))) {
            vtfNoMipTargets.push({ path: k, w, h, fmt, mipCount, flags, mb: +(ent.bytes / 1048576).toFixed(2) });
          }
          if (!isLut && UNCOMPRESSED_VTF_FORMATS.has(fmt) && ent.bytes >= 64 * 1024) {
            vtfUncompressedTargets.push({ path: k, w, h, fmt, mb: +(ent.bytes / 1048576).toFixed(2) });
          } else if (!isLut && (w >= 2048 || h >= 2048) && k.includes("materials/models/") && !k.includes("skybox/")) {
            vtf2kClutterTargets.push({ path: k, w, h, fmt, mb: +(ent.bytes / 1048576).toFixed(2) });
          }
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  zeroLodHighImpact.sort((a, b) => b.totalStaticVerts - a.totalStaticVerts);
  return {
    schema: ASSET_OPTIMIZER_SCHEMA,
    gmaEntries: gmaSrc.entryCount,
    mdlBboxMap,
    summary: {
      vmtOptimizationTargets: vmtTargets.length,
      vtfNoMipOrMissingMipTargets: vtfNoMipTargets.length,
      vtfUncompressedTargets: vtfUncompressedTargets.length,
      vtfUncompressedMB: +vtfUncompressedTargets.reduce((a, x) => a + x.mb, 0).toFixed(1),
      vtf2kModelTargets: vtf2kClutterTargets.length,
      vtf2kModelMB: +vtf2kClutterTargets.reduce((a, x) => a + x.mb, 0).toFixed(1),
      zeroLodHighImpactModels: zeroLodHighImpact.length,
      zeroLodHighImpactVerts: zeroLodHighImpact.reduce((a, x) => a + x.totalStaticVerts, 0),
    },
    vmtTargets,
    vtfNoMipTargets,
    vtfUncompressedTargets,
    vtf2kClutterTargets,
    zeroLodHighImpact,
  };
}

// ---------------------------------------------------------------------------
// Native Binary VTF Optimizers (Zero External Tooling / Zero Recompression Loss)
// ---------------------------------------------------------------------------

const UNCOMP_FMT_META = new Map([
  [0, { name: "RGBA8888", bpp: 4, hasAlpha: true }],
  [1, { name: "ABGR8888", bpp: 4, hasAlpha: true }],
  [2, { name: "RGB888", bpp: 3, hasAlpha: false }],
  [3, { name: "BGR888", bpp: 3, hasAlpha: false }],
  [11, { name: "ARGB8888", bpp: 4, hasAlpha: true }],
  [12, { name: "BGRA8888", bpp: 4, hasAlpha: true }],
  [16, { name: "BGRX8888", bpp: 4, hasAlpha: false }],
]);

function dxtLevelBytes(w, h, fmtId) {
  const bx = Math.max(1, (w + 3) >> 2);
  const by = Math.max(1, (h + 3) >> 2);
  return bx * by * (fmtId === 13 ? 8 : 16);
}

function getVtfImageDataRange(buf) {
  if (buf.length < 80 || buf.toString("ascii", 0, 4) !== "VTF\0") return null;
  const verMaj = buf.readUInt32LE(4);
  const verMin = buf.readUInt32LE(8);
  const headerSize = buf.readUInt32LE(12);
  const w = buf.readUInt16LE(16);
  const h = buf.readUInt16LE(18);
  const flags = buf.readUInt32LE(20);
  const frames = buf.readUInt16LE(24);
  const fmtId = buf.readInt32LE(52);
  const mipCount = buf.readUInt8(56);
  const lowFmt = buf.readInt32LE(57);
  const lowW = buf.readUInt8(61);
  const lowH = buf.readUInt8(62);
  const depth = buf.readUInt16LE(63) || 1;
  if (verMaj !== 7 || frames !== 1 || depth > 1 || (flags & 0x4000)) return null;

  let imageDataOffset = -1;
  let imageDataEnd = buf.length;
  if (verMin <= 2) {
    let lowBytes = 0;
    if (lowFmt === 13 && lowW > 0 && lowH > 0) lowBytes = dxtLevelBytes(lowW, lowH, 13);
    else if (lowFmt === 15 && lowW > 0 && lowH > 0) lowBytes = dxtLevelBytes(lowW, lowH, 15);
    else if (lowFmt >= 0 && UNCOMP_FMT_META.has(lowFmt) && lowW > 0 && lowH > 0) {
      lowBytes = lowW * lowH * UNCOMP_FMT_META.get(lowFmt).bpp;
    } else if (lowFmt !== -1) {
      return null;
    }
    imageDataOffset = headerSize + lowBytes;
  } else {
    const numRes = buf.readUInt32LE(68);
    if (80 + numRes * 8 > buf.length) return null;
    const offsets = [];
    for (let i = 0; i < numRes; i++) {
      const off = 80 + i * 8;
      const t0 = buf[off], t1 = buf[off + 1], t2 = buf[off + 2];
      const rFlags = buf[off + 3];
      const rOff = buf.readUInt32LE(off + 4);
      if (!(rFlags & 0x02)) offsets.push({ tag: (t0 | (t1 << 8) | (t2 << 16)), off: rOff });
      if (t0 === 0x30 && t1 === 0x00 && t2 === 0x00) imageDataOffset = rOff;
    }
    if (imageDataOffset < 0) return null;
    // Check if any non-inline resource lies strictly after imageDataOffset
    for (const r of offsets) {
      if (r.off > imageDataOffset && r.off < imageDataEnd) imageDataEnd = r.off;
    }
  }
  return { verMaj, verMin, headerSize, w, h, flags, frames, fmtId, mipCount, imageDataOffset, imageDataEnd };
}

/**
 * Zero-recompression lossless downscale of mipmapped DXT1/DXT5 VTFs (7.2 / 7.3 / 7.4)
 * by stripping top mip level(s) when exact byte layout invariants match.
 */
export function downscaleDxtVtfByMipStrip(buf, maxDim = 1024) {
  const info = getVtfImageDataRange(buf);
  if (!info) return { changed: false, reason: "unsupported_vtf" };
  if (info.fmtId !== 13 && info.fmtId !== 15) return { changed: false, reason: "not_dxt1_or_dxt5" };
  if (info.w <= maxDim && info.h <= maxDim) return { changed: false, reason: "already_within_maxDim" };
  if (info.mipCount <= 1) return { changed: false, reason: "no_mipmaps" };
  // Must be at tail of file so truncating top mip(s) affects zero other resources
  if (info.imageDataEnd !== buf.length) return { changed: false, reason: "trailing_resource_present" };

  // Compute exact mipmap chain sizes (stored smallest -> largest)
  const levelSizes = [];
  let expectedTotal = 0;
  for (let m = info.mipCount - 1; m >= 0; m--) {
    const mw = Math.max(1, info.w >> m);
    const mh = Math.max(1, info.h >> m);
    const sz = dxtLevelBytes(mw, mh, info.fmtId);
    levelSizes.push({ m, mw, mh, sz });
    expectedTotal += sz;
  }
  if (info.imageDataOffset + expectedTotal !== buf.length) {
    return { changed: false, reason: "mip_byte_layout_mismatch" };
  }

  let newW = info.w, newH = info.h, newMipCount = info.mipCount;
  let stripBytes = 0;
  while ((newW > maxDim || newH > maxDim) && newMipCount > 1) {
    const top = levelSizes.pop();
    stripBytes += top.sz;
    newW = Math.max(1, newW >> 1);
    newH = Math.max(1, newH >> 1);
    newMipCount--;
  }
  if (stripBytes === 0) return { changed: false, reason: "nothing_stripped" };

  const out = Buffer.from(buf.subarray(0, buf.length - stripBytes));
  out.writeUInt16LE(newW, 16);
  out.writeUInt16LE(newH, 18);
  out.writeUInt32LE((info.flags & ~0x0300) >>> 0, 20);
  out.writeUInt8(newMipCount, 56);
  return {
    changed: true,
    buffer: out,
    beforeW: info.w,
    beforeH: info.h,
    afterW: newW,
    afterH: newH,
    bytesSaved: buf.length - out.length,
  };
}

function rgb565(r, g, b) {
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
}

function expand565(c) {
  const r = (c >> 11) & 31;
  const g = (c >> 5) & 63;
  const b = c & 31;
  return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (b << 3) | (b >> 2)];
}

function encodeDxt1ColorBlock(rgba, w, h, bx, by, dst, dstOff) {
  let minR = 255, minG = 255, minB = 255;
  let maxR = 0, maxG = 0, maxB = 0;
  const px = new Uint8Array(64);
  for (let py = 0; py < 4; py++) {
    const sy = Math.min(h - 1, by + py);
    for (let pxIdx = 0; pxIdx < 4; pxIdx++) {
      const sx = Math.min(w - 1, bx + pxIdx);
      const s = (sy * w + sx) * 4;
      const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2];
      const o = (py * 4 + pxIdx) * 4;
      px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = rgba[s + 3];
      if (r < minR) minR = r; if (r > maxR) maxR = r;
      if (g < minG) minG = g; if (g > maxG) maxG = g;
      if (b < minB) minB = b; if (b > maxB) maxB = b;
    }
  }
  // Inset bounding box by 1/16 to reduce color error (standard Waveren DXT optimization)
  const inR = (maxR - minR) >> 4, inG = (maxG - minG) >> 4, inB = (maxB - minB) >> 4;
  minR = Math.min(255, minR + inR); maxR = Math.max(0, maxR - inR);
  minG = Math.min(255, minG + inG); maxG = Math.max(0, maxG - inG);
  minB = Math.min(255, minB + inB); maxB = Math.max(0, maxB - inB);

  let c0 = rgb565(maxR, maxG, maxB);
  let c1 = rgb565(minR, minG, minB);
  if (c0 < c1) { const t = c0; c0 = c1; c1 = t; }
  if (c0 === c1) {
    dst.writeUInt16LE(c0, dstOff);
    dst.writeUInt16LE(c1, dstOff + 2);
    dst.writeUInt32LE(0, dstOff + 4);
    return;
  }
  const [r0, g0, b0] = expand565(c0);
  const [r1, g1, b1] = expand565(c1);
  const pal = [
    r0, g0, b0,
    r1, g1, b1,
    ((2 * r0 + r1 + 1) / 3) | 0, ((2 * g0 + g1 + 1) / 3) | 0, ((2 * b0 + b1 + 1) / 3) | 0,
    ((r0 + 2 * r1 + 1) / 3) | 0, ((g0 + 2 * g1 + 1) / 3) | 0, ((b0 + 2 * b1 + 1) / 3) | 0,
  ];
  let bits = 0;
  for (let i = 0; i < 16; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    let bestIdx = 0, bestDist = 0x7fffffff;
    for (let k = 0; k < 4; k++) {
      const dr = r - pal[k * 3], dg = g - pal[k * 3 + 1], db = b - pal[k * 3 + 2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) { bestDist = d; bestIdx = k; }
    }
    bits |= (bestIdx << (i * 2));
  }
  dst.writeUInt16LE(c0, dstOff);
  dst.writeUInt16LE(c1, dstOff + 2);
  dst.writeUInt32LE(bits >>> 0, dstOff + 4);
}

function encodeDxt5AlphaBlock(rgba, w, h, bx, by, dst, dstOff) {
  let minA = 255, maxA = 0;
  const alphas = new Uint8Array(16);
  for (let py = 0; py < 4; py++) {
    const sy = Math.min(h - 1, by + py);
    for (let pxIdx = 0; pxIdx < 4; pxIdx++) {
      const sx = Math.min(w - 1, bx + pxIdx);
      const a = rgba[(sy * w + sx) * 4 + 3];
      alphas[py * 4 + pxIdx] = a;
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
    }
  }
  dst[dstOff] = maxA;
  dst[dstOff + 1] = minA;
  if (maxA === minA) {
    dst.fill(0, dstOff + 2, dstOff + 8);
    return;
  }
  const pal = [
    maxA, minA,
    ((6 * maxA + 1 * minA) / 7) | 0,
    ((5 * maxA + 2 * minA) / 7) | 0,
    ((4 * maxA + 3 * minA) / 7) | 0,
    ((3 * maxA + 4 * minA) / 7) | 0,
    ((2 * maxA + 5 * minA) / 7) | 0,
    ((1 * maxA + 6 * minA) / 7) | 0,
  ];
  let lo = 0, hi = 0; // 48 bits packed across 6 bytes
  for (let i = 0; i < 16; i++) {
    const a = alphas[i];
    let best = 0, bestD = 256;
    for (let k = 0; k < 8; k++) {
      const d = Math.abs(a - pal[k]);
      if (d < bestD) { bestD = d; best = k; }
    }
    const bitPos = i * 3;
    if (bitPos < 24) {
      lo |= (best << bitPos);
    } else {
      hi |= (best << (bitPos - 24));
    }
  }
  dst[dstOff + 2] = lo & 0xff;
  dst[dstOff + 3] = (lo >> 8) & 0xff;
  dst[dstOff + 4] = (lo >> 16) & 0xff;
  dst[dstOff + 5] = hi & 0xff;
  dst[dstOff + 6] = (hi >> 8) & 0xff;
  dst[dstOff + 7] = (hi >> 16) & 0xff;
}

function encodeDxtLevel(rgba, w, h, fmtId) {
  const bxCount = Math.max(1, (w + 3) >> 2);
  const byCount = Math.max(1, (h + 3) >> 2);
  const blockSize = fmtId === 13 ? 8 : 16;
  const out = Buffer.alloc(bxCount * byCount * blockSize);
  let off = 0;
  for (let by = 0; by < byCount; by++) {
    for (let bx = 0; bx < bxCount; bx++) {
      if (fmtId === 15) {
        encodeDxt5AlphaBlock(rgba, w, h, bx * 4, by * 4, out, off);
        encodeDxt1ColorBlock(rgba, w, h, bx * 4, by * 4, out, off + 8);
      } else {
        encodeDxt1ColorBlock(rgba, w, h, bx * 4, by * 4, out, off);
      }
      off += blockSize;
    }
  }
  return out;
}

function downsampleRgba2x(src, w, h, isNormal = false) {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);
  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.min(w - 1, x * 2);
      const sx1 = Math.min(w - 1, x * 2 + 1);
      const i00 = (sy0 * w + sx0) * 4;
      const i10 = (sy0 * w + sx1) * 4;
      const i01 = (sy1 * w + sx0) * 4;
      const i11 = (sy1 * w + sx1) * 4;
      const o = (y * nw + x) * 4;
      let r = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
      let g = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
      let b = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
      const a = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
      if (isNormal) {
        const nx = r / 127.5 - 1, ny = g / 127.5 - 1, nz = b / 127.5 - 1;
        const len = Math.hypot(nx, ny, nz);
        if (len > 1e-4) {
          r = Math.max(0, Math.min(255, Math.round((nx / len + 1) * 127.5)));
          g = Math.max(0, Math.min(255, Math.round((ny / len + 1) * 127.5)));
          b = Math.max(0, Math.min(255, Math.round((nz / len + 1) * 127.5)));
        }
      }
      dst[o] = r; dst[o + 1] = g; dst[o + 2] = b; dst[o + 3] = a;
    }
  }
  return { data: dst, w: nw, h: nh };
}

/**
 * Recompress single-frame 2D uncompressed VTF (RGBA8888/BGRA8888/BGRX8888/RGB888/BGR888/ABGR8888/ARGB8888)
 * into a standards-compliant VTF 7.2 DXT1 (opaque) or DXT5 (variable alpha) with full mipmap pyramid
 * and 8x8 DXT1 thumbnail, preserving rendering/normal/srgb flags and clearing NO_MIP/NO_LOD.
 */
export function recompressUncompressedVtfToDxt(buf, { maxDim = 1024 } = {}) {
  const info = getVtfImageDataRange(buf);
  if (!info) return { changed: false, reason: "unsupported_vtf" };
  const fmtInfo = UNCOMP_FMT_META.get(info.fmtId);
  if (!fmtInfo) return { changed: false, reason: "not_uncompressed" };
  if (info.w < 16 || info.h < 16 || (info.w & (info.w - 1)) !== 0 || (info.h & (info.h - 1)) !== 0) {
    return { changed: false, reason: "non_pow2_or_tiny" };
  }

  // Verify exact uncompressed mipmap payload byte count so we always read top mip accurately
  let expectedUncomp = 0;
  for (let m = info.mipCount - 1; m >= 0; m--) {
    expectedUncomp += Math.max(1, info.w >> m) * Math.max(1, info.h >> m) * fmtInfo.bpp;
  }
  const topBytes = info.w * info.h * fmtInfo.bpp;
  if (info.imageDataOffset + expectedUncomp > info.imageDataEnd || info.imageDataEnd - topBytes < info.imageDataOffset) {
    return { changed: false, reason: "uncomp_layout_mismatch" };
  }

  // Top-level mip is ALWAYS at the very end of the image data block
  const topOff = info.imageDataOffset + expectedUncomp - topBytes;
  let rgba = new Uint8Array(info.w * info.h * 4);
  let minAlpha = 255;
  const name = fmtInfo.name;
  const bpp = fmtInfo.bpp;
  for (let i = 0; i < info.w * info.h; i++) {
    const s = topOff + i * bpp;
    let r, g, b, a = 255;
    if (name === "RGBA8888") { r = buf[s]; g = buf[s + 1]; b = buf[s + 2]; a = buf[s + 3]; }
    else if (name === "BGRA8888") { b = buf[s]; g = buf[s + 1]; r = buf[s + 2]; a = buf[s + 3]; }
    else if (name === "BGRX8888") { b = buf[s]; g = buf[s + 1]; r = buf[s + 2]; a = 255; }
    else if (name === "ABGR8888") { a = buf[s]; b = buf[s + 1]; g = buf[s + 2]; r = buf[s + 3]; }
    else if (name === "ARGB8888") { a = buf[s]; r = buf[s + 1]; g = buf[s + 2]; b = buf[s + 3]; }
    else if (name === "RGB888") { r = buf[s]; g = buf[s + 1]; b = buf[s + 2]; }
    else if (name === "BGR888") { b = buf[s]; g = buf[s + 1]; r = buf[s + 2]; }
    const o = i * 4;
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    if (a < minAlpha) minAlpha = a;
  }

  const isNormal = Boolean(info.flags & 0x0080);
  let curW = info.w, curH = info.h;
  while (maxDim > 0 && (curW > maxDim || curH > maxDim) && curW > 16 && curH > 16) {
    const down = downsampleRgba2x(rgba, curW, curH, isNormal);
    rgba = down.data; curW = down.w; curH = down.h;
  }

  // Auto-choose DXT5 if real variable alpha exists (transparency or normal-alpha specular mask), else DXT1
  const outFmt = (fmtInfo.hasAlpha && minAlpha < 252) ? 15 : 13;

  // Build full mip pyramid largest -> 1x1
  const pyramid = [{ data: rgba, w: curW, h: curH }];
  let cw = curW, ch = curH, cdata = rgba;
  while (cw > 1 || ch > 1) {
    const down = downsampleRgba2x(cdata, cw, ch, isNormal);
    pyramid.push(down);
    cdata = down.data; cw = down.w; ch = down.h;
  }

  // Thumbnail (8x8 or smaller) in DXT1
  const thumbEntry = pyramid.find((p) => p.w <= 8 && p.h <= 8) ?? pyramid[pyramid.length - 1];
  const thumbBuf = encodeDxtLevel(thumbEntry.data, thumbEntry.w, thumbEntry.h, 13);

  // Encode mips smallest -> largest (VTF binary order!)
  const mipBuffers = [];
  for (let i = pyramid.length - 1; i >= 0; i--) {
    const lvl = pyramid[i];
    mipBuffers.push(encodeDxtLevel(lvl.data, lvl.w, lvl.h, outFmt));
  }

  // Construct clean VTF 7.2 header (80 bytes)
  const hdr = Buffer.alloc(80);
  hdr.write("VTF\0", 0, "ascii");
  hdr.writeUInt32LE(7, 4);
  hdr.writeUInt32LE(2, 8);
  hdr.writeUInt32LE(80, 12);
  hdr.writeUInt16LE(curW, 16);
  hdr.writeUInt16LE(curH, 18);
  let outFlags = (info.flags & 0x00DF) >>> 0; // preserve POINTSAMPLE/TRILINEAR/CLAMPS/CLAMPT/ANISO/SRGB/NORMAL
  if (outFmt === 15) outFlags = (outFlags | 0x2000) >>> 0; // EIGHTBITALPHA
  hdr.writeUInt32LE(outFlags, 20);
  hdr.writeUInt16LE(1, 24); // frames
  hdr.writeUInt16LE(0, 26); // firstFrame
  // Copy original reflectivity[3] + bumpmapScale
  buf.copy(hdr, 32, 32, 44);
  buf.copy(hdr, 48, 48, 52);
  hdr.writeInt32LE(outFmt, 52);
  hdr.writeUInt8(pyramid.length, 56);
  hdr.writeInt32LE(13, 57); // lowRes DXT1
  hdr.writeUInt8(thumbEntry.w, 61);
  hdr.writeUInt8(thumbEntry.h, 62);
  hdr.writeUInt16LE(1, 63); // depth = 1

  const out = Buffer.concat([hdr, thumbBuf, ...mipBuffers]);
  if (out.length >= buf.length) return { changed: false, reason: "not_smaller" };
  return {
    changed: true,
    buffer: out,
    beforeW: info.w,
    beforeH: info.h,
    afterW: curW,
    afterH: curH,
    outFormat: outFmt === 15 ? "DXT5" : "DXT1",
    mipCount: pyramid.length,
    bytesSaved: buf.length - out.length,
  };
}

/**
 * Pure-JS binary VTF v7.5 -> v7.4 downgrade for CS:S / Garry's Mod compatibility.
 *
 * Source 2007/2013 (CS:S/GMod) rejects VTF v7.5 even though the 80-byte resource-directory
 * header layout of v7.5 is identical to v7.4 (v7.5 only added the SRGB texture flag and
 * auxiliary metadata). Rewriting minorVersion 5 -> 4 preserves all mipmaps and resources
 * losslessly with zero external dependencies.
 */
export function downgradeVtf75To74(buf) {
  const src = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (src.length < 80 || src.toString("ascii", 0, 4) !== "VTF\0") {
    return { changed: false, reason: "invalid_vtf" };
  }
  const major = src.readUInt32LE(4);
  const minor = src.readUInt32LE(8);
  if (major !== 7 || minor !== 5) {
    return { changed: false, reason: `version_${major}_${minor}`, major, minor };
  }
  // VTF 7.5 cubemaps/envmaps (TEXTUREFLAGS_ENVMAP = 0x4000) store 6 faces (no 7th
  // spheremap face). Rewriting 7.5 -> 7.4 without synthesizing face 7 causes GMod
  // to read past EOF (`Cannot read ... bytes, only ... available`); GMod natively
  // loads 6-face VTF 7.5 envmaps (its own vbsp.exe writes them as 7.5).
  const flags = src.readUInt32LE(20);
  if ((flags & 0x4000) !== 0) {
    return { changed: false, reason: "envmap_v75_6face_preserve", major, minor };
  }
  const out = Buffer.from(src);
  out.writeUInt32LE(4, 8);
  return {
    changed: true,
    buffer: out,
    fromVersion: "7.5",
    toVersion: "7.4",
    bytes: out.length,
  };
}

const CSGO_INCOMPATIBLE_VMT_KEYS = new Set([
  "$phongalbedoboost",
  "$phongalbedotint",
  "$phongdisablehalflambert",
  "$envmapfresnel",
  "$phongbasetint",
  "$disablecsmlookup",
  "$csmlookup",
]);

const VMT_TEXTURE_SUFFIX_RE = /^(\s*"?\$(?:base|bump|envmap|detail|normal|height|phong|selfillum|bottom)\w*"?\s+)"([^"]+?)\.vt[fx]"/i;
const VMT_ENVMAPTINT_RE = /^(\s*)"?(\$envmaptint)"?\s+"([^"[\]{}]+)"(.*)$/i;
const FLOAT_TOKEN_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Repair CS:GO-origin VMT text for CS:S / Garry's Mod compatibility:
 *   - Strip CS:GO-only shader keys ($phongalbedoboost, $disablecsmlookup, $treesway*, etc.)
 *   - Downgrade `Lightmapped_4WayBlend` -> `LightmappedGeneric`
 *   - Bracket unbracketed `$envmaptint` string/scalar values (`"0.5"` -> `"[0.5 0.5 0.5]"`)
 *   - Strip `.vtf`/`.vtx` extensions from texture-key values
 *   - Optionally remap `materials/maps/<old_map>/` cubemap references to `targetMapName`
 */
export function repairCompatVmtText(relPath, rawText, {
  targetMapName = null,
  stripCsgoShaders = true,
  fixEnvmaptint = true,
  fixTextureSuffixes = true,
  downgrade4WayBlend = true,
} = {}) {
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const shaderMatch = rawText.match(/^\s*"?([a-zA-Z0-9_]+)"?/);
  const shaderName = shaderMatch ? shaderMatch[1].toLowerCase() : "";
  let workingText = rawText;
  const actions = [];
  // Strip invalid WaterLOD proxy from non-Water shaders (prevents GMod console error)
  if (shaderName !== "water" && /"?waterlod"?\s*\{[^}]*\}/i.test(workingText)) {
    workingText = workingText.replace(/[ \t]*"?waterlod"?\s*\{[^}]*\}[ \t]*\r?\n?/gi, "");
    actions.push("strip_invalid_waterlod_proxy");
  }
  const lines = workingText.split(/\r?\n/);
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("//")) {
      out.push(line);
      continue;
    }

    if (downgrade4WayBlend && /^\s*"?lightmapped_4wayblend"?\s*$/i.test(line)) {
      line = line.replace(/lightmapped_4wayblend/i, "LightmappedGeneric");
      actions.push("downgrade_4wayblend");
    }

    if (stripCsgoShaders) {
      const km = /^\s*"?(\$\w+)"?\s+/.exec(line);
      if (km) {
        const keyLower = km[1].toLowerCase();
        if (CSGO_INCOMPATIBLE_VMT_KEYS.has(keyLower) || keyLower.startsWith("$treesway")) {
          actions.push(`strip_${keyLower}`);
          continue;
        }
      }
    }

    if (fixEnvmaptint && line.toLowerCase().includes("envmaptint")) {
      const em = VMT_ENVMAPTINT_RE.exec(line);
      if (em) {
        const [, indent, key, val, rest] = em;
        const toks = val.trim().split(/\s+/);
        const vec = toks.length === 1 && FLOAT_TOKEN_RE.test(toks[0])
          ? `[${toks[0]} ${toks[0]} ${toks[0]}]`
          : `[${val.trim()}]`;
        line = `${indent}"${key}"\t"${vec}"${rest.trim() ? `\t${rest.trim()}` : ""}`;
        actions.push("fix_envmaptint");
      }
    }

    if (fixTextureSuffixes && VMT_TEXTURE_SUFFIX_RE.test(line)) {
      line = line.replace(VMT_TEXTURE_SUFFIX_RE, '$1"$2"');
      actions.push("strip_vtf_suffix");
    }

    if (targetMapName && /materials[\\/]maps[\\/][^\\/"]+[\\/]/i.test(line)) {
      const replaced = line.replace(/materials[\\/]maps[\\/][^\\/"]+[\\/]/gi, `materials/maps/${targetMapName}/`);
      if (replaced !== line) {
        line = replaced;
        actions.push("remap_cubemap_path");
      }
    }

    out.push(line);
  }

  return {
    relPath,
    changed: actions.length > 0,
    actions: [...new Set(actions)],
    actionCount: actions.length,
    text: out.join(eol),
  };
}

/**
 * Batch-repair an extracted asset directory for CS:S / Garry's Mod compatibility:
 *   - Downgrade all VTF v7.5 -> v7.4 in-place
 *   - Repair all VMTs (CS:GO shaders, $envmaptint, .vtf suffixes, 4WayBlend, cubemap map path)
 *   - Optionally remove orphan model fragments (.vvd/.vtx/.phy) whose base .mdl is missing
 */
export function fixSubBlockDxtVtf(buf) {
  if (!buf || buf.length < 80 || buf.toString("ascii", 0, 4) !== "VTF\0") {
    return { changed: false, buffer: buf };
  }
  const width = buf.readUInt16LE(16);
  const height = buf.readUInt16LE(18);
  const fmt = buf.readUInt32LE(52);
  // DirectX 9 requires DXT1/DXT3/DXT5 (formats 13, 14, 15) dimensions to be >= 4x4.
  if (![13, 14, 15].includes(fmt) || (width >= 4 && height >= 4)) {
    return { changed: false, buffer: buf };
  }
  const r = Math.max(0, Math.min(255, Math.round((buf.readFloatLE(32) || 0) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((buf.readFloatLE(36) || 0) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((buf.readFloatLE(40) || 0) * 255)));
  const headerSize = 80;
  const w = Math.max(4, width);
  const h = Math.max(4, height);
  const out = Buffer.alloc(headerSize + w * h * 4, 0);
  out.write("VTF\0", 0, "ascii");
  out.writeUInt32LE(7, 4);
  out.writeUInt32LE(2, 8);
  out.writeUInt32LE(headerSize, 12);
  out.writeUInt16LE(w, 16);
  out.writeUInt16LE(h, 18);
  out.writeUInt32LE(buf.readUInt32LE(20), 20);
  out.writeUInt16LE(1, 24);
  out.writeUInt16LE(0, 26);
  out.writeFloatLE(r / 255, 32);
  out.writeFloatLE(g / 255, 36);
  out.writeFloatLE(b / 255, 40);
  out.writeFloatLE(1.0, 48);
  out.writeUInt32LE(0, 52); // RGBA8888
  out.writeUInt8(1, 56);
  out.writeUInt32LE(0xFFFFFFFF, 57);
  out.writeUInt16LE(1, 63);
  for (let i = 0; i < w * h; i++) {
    const off = headerSize + i * 4;
    out[off] = r;
    out[off + 1] = g;
    out[off + 2] = b;
    out[off + 3] = 255;
  }
  return { changed: true, buffer: out, from: { width, height, fmt }, to: { width: w, height: h, fmt: 0 } };
}

export function repairCompatAssetDirectory(assetDir, {
  targetMapName = null,
  stripOrphanModelFragments = true,
  dryRun = false,
} = {}) {
  const absDir = path.resolve(assetDir);
  if (!existsSync(absDir)) {
    throw new Error(`ASSET_DIR_MISSING: Asset directory not found: ${absDir}`);
  }
  const files = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) files.push(full);
    }
  };
  walk(absDir);

  const stats = {
    scannedFiles: files.length,
    vtfScanned: 0,
    vtfDowngraded: 0,
    vmtScanned: 0,
    vmtRepaired: 0,
    orphanModelFragmentsRemoved: 0,
  };
  const mdlBases = new Set();
  for (const full of files) {
    const rel = path.relative(absDir, full).replaceAll("\\", "/").toLowerCase();
    if (rel.endsWith(".mdl")) mdlBases.add(rel.slice(0, -4));
  }

  const repairedVmts = [];
  const downgradedVtfs = [];
  const removedOrphans = [];

  for (const full of files) {
    const rel = path.relative(absDir, full).replaceAll("\\", "/").toLowerCase();
    if (rel.endsWith(".vtf")) {
      stats.vtfScanned++;
      let curBuf = readFileSync(full);
      let vtfModified = false;
      const res = downgradeVtf75To74(curBuf);
      if (res.changed) {
        curBuf = res.buffer;
        vtfModified = true;
      }
      const subFix = fixSubBlockDxtVtf(curBuf);
      if (subFix.changed) {
        curBuf = subFix.buffer;
        vtfModified = true;
      }
      if (vtfModified) {
        stats.vtfDowngraded++;
        downgradedVtfs.push(rel);
        if (!dryRun) writeFileSync(full, curBuf);
      }
    } else if (rel.endsWith(".vmt")) {
      stats.vmtScanned++;
      const raw = readFileSync(full, "utf8");
      const res = repairCompatVmtText(rel, raw, { targetMapName });
      if (res.changed) {
        stats.vmtRepaired++;
        repairedVmts.push({ path: rel, actions: res.actions });
        if (!dryRun) writeFileSync(full, res.text, "utf8");
      }
    } else if (stripOrphanModelFragments && /\.(?:vvd|phy|dx80\.vtx|dx90\.vtx|sw\.vtx|vtx)$/i.test(rel)) {
      const base = rel.replace(/\.(?:dx80\.vtx|dx90\.vtx|sw\.vtx|vvd|phy|vtx)$/i, "");
      if (!mdlBases.has(base)) {
        stats.orphanModelFragmentsRemoved++;
        removedOrphans.push(rel);
        if (!dryRun) unlinkSync(full);
      }
    }
  }

  return {
    schema: ASSET_OPTIMIZER_SCHEMA,
    assetDir: absDir,
    dryRun,
    stats,
    vtfDowngradedSample: downgradedVtfs.slice(0, 20),
    vmtRepairedSample: repairedVmts.slice(0, 20),
    removedOrphansSample: removedOrphans.slice(0, 20),
  };
}
