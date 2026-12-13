import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { decodeVtfTopMip, encodeRgbaPng } from "./core/assets.mjs";
import { VmfError } from "./vmf-lossless.mjs";

export const BSP_VISUAL_DIFF_SCHEMA = "source1-bsp-visual-diff-v1";

const SKIP_RENDER_CLASSES = new Set([
  "trigger_multiple",
  "trigger_once",
  "trigger_hurt",
  "trigger_teleport",
  "trigger_push",
  "trigger_gravity",
  "trigger_changelevel",
  "func_areaportal",
  "func_areaportalwindow",
  "func_occluder",
  "func_buyzone",
  "func_clip_vphysics",
  "func_nav_blocker",
  "func_smokevolume",
  "func_dustmotes",
  "func_dustcloud",
  "func_water_analog",
]);

function lumpOf(buf, idx) {
  return {
    off: buf.readInt32LE(8 + idx * 16),
    len: buf.readInt32LE(12 + idx * 16),
  };
}

function parsePakfileMap(buf) {
  const map = new Map();
  const pak = lumpOf(buf, 40);
  if (pak.len < 22) return map;
  const slice = buf.subarray(pak.off, pak.off + pak.len);
  let eocd = -1;
  for (let i = slice.length - 22; i >= Math.max(0, slice.length - 65558); i--) {
    if (slice.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return map;
  const count = slice.readUInt16LE(eocd + 10);
  let pos = slice.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && pos + 46 <= slice.length; i++) {
    if (slice.readUInt32LE(pos) !== 0x02014b50) break;
    const comp = slice.readUInt16LE(pos + 10);
    const size = slice.readUInt32LE(pos + 20);
    const nLen = slice.readUInt16LE(pos + 28);
    const eLen = slice.readUInt16LE(pos + 30);
    const cLen = slice.readUInt16LE(pos + 32);
    const lhOff = slice.readUInt32LE(pos + 42);
    const name = slice.toString("utf8", pos + 46, pos + 46 + nLen).replaceAll("\\", "/").toLowerCase();
    if (comp === 0 && lhOff + 30 <= slice.length) {
      const lhN = slice.readUInt16LE(lhOff + 26);
      const lhE = slice.readUInt16LE(lhOff + 28);
      const dOff = lhOff + 30 + lhN + lhE;
      if (dOff + size <= slice.length) {
        map.set(name, slice.subarray(dOff, dOff + size));
      }
    }
    pos += 46 + nLen + eLen + cLen;
  }
  return map;
}

function parseEntities(buf) {
  const e = lumpOf(buf, 0);
  const text = buf.toString("utf8", e.off, e.off + e.len);
  const ents = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t === "{") {
      cur = { keys: {}, ioCount: 0 };
      continue;
    }
    if (t === "}") {
      if (cur) ents.push(cur);
      cur = null;
      continue;
    }
    const m = /^"([^"]*)"\s+"([^"]*)"$/.exec(t);
    if (m && cur) {
      const [, k, v] = m;
      if (v.includes("\x1b") || (/^(?:On[A-Z]|OutValue$|PressedAttack)/.test(k) && v.split(",").length >= 4)) {
        cur.ioCount++;
      } else {
        cur.keys[k.toLowerCase()] = v;
      }
    }
  }
  return ents;
}

function parseVec3(raw) {
  if (!raw) return [0, 0, 0];
  const p = raw.trim().split(/\s+/).map(Number);
  return p.length === 3 && p.every(Number.isFinite) ? p : [0, 0, 0];
}

function fallbackColorForMaterial(mat) {
  if (mat.includes("grass")) return [88, 150, 62];
  if (mat.includes("dirt")) return [134, 96, 67];
  if (mat.includes("stone") || mat.includes("cobble")) return [128, 128, 128];
  if (mat.includes("wood") || mat.includes("plank") || mat.includes("chest")) return [162, 130, 78];
  if (mat.includes("brick")) return [150, 74, 62];
  if (mat.includes("glass")) return [175, 215, 225];
  if (mat.includes("water")) return [48, 96, 195];
  if (mat.includes("lava")) return [230, 95, 25];
  if (mat.includes("wool_red")) return [170, 44, 40];
  if (mat.includes("leaves")) return [54, 128, 44];
  if (mat.includes("sand")) return [218, 206, 158];
  let h = 2166136261;
  for (let i = 0; i < mat.length; i++) h = Math.imul(h ^ mat.charCodeAt(i), 16777619);
  return [90 + ((h >>> 0) % 120), 90 + ((h >>> 8) % 120), 90 + ((h >>> 16) % 120)];
}

export function loadBspSceneForVisualDiff(bspPath) {
  if (!bspPath || !existsSync(bspPath)) {
    throw new VmfError("VISUAL_DIFF_BSP_MISSING", "BSP not found: " + String(bspPath));
  }
  const buf = readFileSync(bspPath);
  if (buf.length < 1036 || buf.toString("ascii", 0, 4) !== "VBSP") {
    throw new VmfError("VISUAL_DIFF_BSP_MAGIC", "Not a valid VBSP binary: " + bspPath);
  }

  const sd = lumpOf(buf, 43);
  const st = lumpOf(buf, 44);
  const td = lumpOf(buf, 2);
  const ti = lumpOf(buf, 6);
  const vx = lumpOf(buf, 3);
  const ed = lumpOf(buf, 12);
  const se = lumpOf(buf, 13);
  const pl = lumpOf(buf, 1);
  const md = lumpOf(buf, 14);
  const fc = lumpOf(buf, 58).len > 0 ? lumpOf(buf, 58) : lumpOf(buf, 7);
  const lg = lumpOf(buf, 53).len > 0 ? lumpOf(buf, 53) : lumpOf(buf, 8);

  const sBytes = buf.subarray(sd.off, sd.off + sd.len);
  const strings = [];
  for (let i = 0; i < Math.floor(st.len / 4); i++) {
    const o = buf.readInt32LE(st.off + i * 4);
    let e = o;
    while (e < sBytes.length && sBytes[e] !== 0) e++;
    strings.push(sBytes.toString("utf8", o, e).toLowerCase());
  }
  const texdata = [];
  for (let i = 0; i < Math.floor(td.len / 32); i++) {
    const o = td.off + i * 32;
    texdata.push({
      mat: strings[buf.readInt32LE(o + 12)] || "",
      width: Math.max(1, buf.readInt32LE(o + 16)),
      height: Math.max(1, buf.readInt32LE(o + 20)),
    });
  }
  const texinfo = [];
  for (let i = 0; i < Math.floor(ti.len / 72); i++) {
    const o = ti.off + i * 72;
    const tdRow = texdata[buf.readInt32LE(o + 68)] || { mat: "", width: 64, height: 64 };
    texinfo.push({
      s: [buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8), buf.readFloatLE(o + 12)],
      t: [buf.readFloatLE(o + 16), buf.readFloatLE(o + 20), buf.readFloatLE(o + 24), buf.readFloatLE(o + 28)],
      ls: [buf.readFloatLE(o + 32), buf.readFloatLE(o + 36), buf.readFloatLE(o + 40), buf.readFloatLE(o + 44)],
      lt: [buf.readFloatLE(o + 48), buf.readFloatLE(o + 52), buf.readFloatLE(o + 56), buf.readFloatLE(o + 60)],
      flags: buf.readInt32LE(o + 64),
      mat: tdRow.mat,
      texW: tdRow.width,
      texH: tdRow.height,
    });
  }

  const pakMap = parsePakfileMap(buf);
  const textureCache = new Map();
  const resolveTexture = (mat) => {
    if (textureCache.has(mat)) return textureCache.get(mat);
    let tex = null;
    const vmtBuf = pakMap.get(`materials/${mat}.vmt`);
    let baseTex = mat;
    let isTranslucent = false;
    if (vmtBuf) {
      const vmt = vmtBuf.toString("utf8");
      const bm = /"\$basetexture"\s+"([^"]+)"/i.exec(vmt) || /\$basetexture\s+"?([^"\s]+)"?/i.exec(vmt);
      if (bm) baseTex = bm[1].replaceAll("\\", "/").toLowerCase();
      if (/"\$(?:translucent|alphatest)"\s+"?1"?/i.test(vmt)) isTranslucent = true;
    }
    const vtfBuf = pakMap.get(`materials/${baseTex}.vtf`);
    if (vtfBuf) {
      try {
        const dec = decodeVtfTopMip(vtfBuf);
        if (dec && dec.width > 0 && dec.height > 0 && dec.rgba) {
          tex = { width: dec.width, height: dec.height, rgba: dec.rgba, isTranslucent };
        }
      } catch {
        tex = null;
      }
    }
    if (!tex) {
      const rgb = fallbackColorForMaterial(mat);
      tex = { width: 1, height: 1, rgba: new Uint8Array([rgb[0], rgb[1], rgb[2], 255]), isTranslucent };
    }
    textureCache.set(mat, tex);
    return tex;
  };

  const ents = parseEntities(buf);
  const modelEntMap = new Map();
  const spawns = [];
  const ioEntities = [];
  for (const ent of ents) {
    const cls = (ent.keys.classname || "").toLowerCase();
    const origin = parseVec3(ent.keys.origin);
    if (cls.startsWith("info_player_")) spawns.push({ cls, origin, angles: parseVec3(ent.keys.angles) });
    if (ent.ioCount >= 3 && (origin[0] !== 0 || origin[1] !== 0 || origin[2] !== 0)) {
      ioEntities.push({ cls, origin, ioCount: ent.ioCount, targetname: ent.keys.targetname || "" });
    }
    const mm = /^\*(\d+)$/.exec(ent.keys.model || "");
    if (mm) {
      modelEntMap.set(Number(mm[1]), {
        cls,
        origin,
        startDisabled: ent.keys.startdisabled === "1",
        rendermode: Number(ent.keys.rendermode || 0),
        targetname: ent.keys.targetname || "",
      });
    }
  }

  const nModels = Math.floor(md.len / 48);
  const triangles = [];
  const brushModelsInfo = [];
  const faceDiagnostics = [];

  for (let m = 0; m < nModels; m++) {
    const entInfo = m === 0 ? { cls: "worldspawn", origin: [0, 0, 0], startDisabled: false, rendermode: 0 } : modelEntMap.get(m);
    if (m > 0) {
      if (!entInfo) continue;
      if (SKIP_RENDER_CLASSES.has(entInfo.cls) || entInfo.startDisabled || entInfo.rendermode === 10) continue;
    }
    const mo = md.off + m * 48;
    const firstFace = buf.readInt32LE(mo + 40);
    const numFaces = buf.readInt32LE(mo + 44);
    const ox = entInfo.origin[0], oy = entInfo.origin[1], oz = entInfo.origin[2];

    if (m > 0 && numFaces >= 16) {
      const mins = [buf.readFloatLE(mo) + ox, buf.readFloatLE(mo + 4) + oy, buf.readFloatLE(mo + 8) + oz];
      const maxs = [buf.readFloatLE(mo + 12) + ox, buf.readFloatLE(mo + 16) + oy, buf.readFloatLE(mo + 20) + oz];
      brushModelsInfo.push({
        modelIndex: m,
        cls: entInfo.cls,
        targetname: entInfo.targetname,
        numFaces,
        center: [(mins[0] + maxs[0]) * 0.5, (mins[1] + maxs[1]) * 0.5, (mins[2] + maxs[2]) * 0.5],
        size: [maxs[0] - mins[0], maxs[1] - mins[1], maxs[2] - mins[2]],
      });
    }

    for (let fi = firstFace; fi < firstFace + numFaces; fi++) {
      const fo = fc.off + fi * 56;
      const tiIdx = buf.readInt16LE(fo + 10);
      if (tiIdx < 0 || tiIdx >= texinfo.length) continue;
      const tinfo = texinfo[tiIdx];
      if (!tinfo.mat || tinfo.mat.startsWith("tools/")) continue;
      if (tinfo.flags & 0x0080) continue; // SURF_NODRAW
      if (tinfo.flags & 0x0004) continue; // SURF_SKY

      const firstEdge = buf.readInt32LE(fo + 4);
      const numEdges = buf.readInt16LE(fo + 8);
      if (numEdges < 3) continue;

      const pnum = buf.readUInt16LE(fo);
      const side = buf.readUInt8(fo + 2);
      const po = pl.off + pnum * 20;
      let nx = buf.readFloatLE(po), ny = buf.readFloatLE(po + 4), nz = buf.readFloatLE(po + 8);
      if (side) { nx = -nx; ny = -ny; nz = -nz; }

      const lightofs = buf.readInt32LE(fo + 20);
      const area = buf.readFloatLE(fo + 24);
      const lmMinU = buf.readInt32LE(fo + 28);
      const lmMinV = buf.readInt32LE(fo + 32);
      const lw = buf.readInt32LE(fo + 36) + 1;
      const lh = buf.readInt32LE(fo + 40) + 1;
      const hasLightmap = lightofs >= 0 && lw > 0 && lh > 0 && lightofs + lw * lh * 4 <= lg.len;

      const verts = [];
      let cx = 0, cy = 0, cz = 0;
      for (let k = 0; k < numEdges; k++) {
        const eIdx = buf.readInt32LE(se.off + (firstEdge + k) * 4);
        const vIdx = eIdx >= 0 ? buf.readUInt16LE(ed.off + eIdx * 4) : buf.readUInt16LE(ed.off + (-eIdx) * 4 + 2);
        const vo = vx.off + vIdx * 12;
        const x = buf.readFloatLE(vo) + ox;
        const y = buf.readFloatLE(vo + 4) + oy;
        const z = buf.readFloatLE(vo + 8) + oz;
        verts.push([x, y, z]);
        cx += x; cy += y; cz += z;
      }
      cx /= numEdges; cy /= numEdges; cz /= numEdges;

      // Average face lightmap RGB for fast lighting & black-face diagnostics
      let avgR = 0.85, avgG = 0.85, avgB = 0.85;
      if (hasLightmap) {
        let sr = 0, sg = 0, sb = 0;
        const total = lw * lh;
        for (let s = 0; s < total; s++) {
          const so = lg.off + lightofs + s * 4;
          const sc = Math.pow(2, buf.readInt8(so + 3)) / 255;
          sr += buf[so] * sc;
          sg += buf[so + 1] * sc;
          sb += buf[so + 2] * sc;
        }
        avgR = sr / total;
        avgG = sg / total;
        avgB = sb / total;
      }
      const avgLum = Math.max(avgR, avgG, avgB);
      if (area >= 64) {
        faceDiagnostics.push({
          fi,
          modelIndex: m,
          mat: tinfo.mat,
          area,
          center: [cx, cy, cz],
          normal: [nx, ny, nz],
          avgLum,
          hasLightmap,
        });
      }

      const tex = resolveTexture(tinfo.mat);
      const faceRec = {
        tinfo,
        tex,
        normal: [nx, ny, nz],
        originOffset: [ox, oy, oz],
        hasLightmap,
        lgBuf: hasLightmap ? buf : null,
        lgBase: hasLightmap ? lg.off + lightofs : 0,
        lmMinU,
        lmMinV,
        lw,
        lh,
        avgLight: [avgR, avgG, avgB],
      };

      for (let k = 1; k + 1 < verts.length; k++) {
        triangles.push({ v0: verts[0], v1: verts[k], v2: verts[k + 1], face: faceRec });
      }
    }
  }

  return {
    bspPath,
    triangles,
    brushModelsInfo,
    faceDiagnostics,
    spawns,
    ioEntities,
  };
}

function tonemapChannel(linear) {
  // Source-like gamma 2.2 with gentle highlight rolloff
  const mapped = linear / (1 + linear * 0.18);
  return Math.max(0, Math.min(255, Math.round(Math.pow(Math.max(0, mapped), 1 / 2.2) * 255)));
}

function renderSceneFromCamera(scene, camera, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  const zbuf = new Float32Array(width * height);
  zbuf.fill(1e30);

  // Sky-blue vertical gradient background so missing geometry / skybox holes stand out
  for (let y = 0; y < height; y++) {
    const t = y / Math.max(1, height - 1);
    const r = Math.round(115 + t * 55);
    const g = Math.round(168 + t * 42);
    const b = Math.round(238 - t * 18);
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = 255;
    }
  }

  const eye = camera.eye;
  const target = camera.target;
  let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2];
  const fLen = Math.hypot(fx, fy, fz) || 1;
  fx /= fLen; fy /= fLen; fz /= fLen;

  // right = normalize(forward x up)
  let rx = fy * 1 - fz * 0, ry = fz * 0 - fx * 1, rz = fx * 0 - fy * 0;
  let rLen = Math.hypot(rx, ry, rz);
  if (rLen < 1e-4) { rx = 1; ry = 0; rz = 0; rLen = 1; }
  rx /= rLen; ry /= rLen; rz /= rLen;
  // true up = right x forward
  const ux = ry * fz - rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy - ry * fx;

  const fovRad = ((camera.fov || 75) * Math.PI) / 180;
  const focal = (height * 0.5) / Math.tan(fovRad * 0.5);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const nearZ = 4.0;
  const farZ = 4500.0;

  const toCam = (v) => {
    const dx = v[0] - eye[0], dy = v[1] - eye[1], dz = v[2] - eye[2];
    return [
      dx * rx + dy * ry + dz * rz,
      dx * ux + dy * uy + dz * uz,
      dx * fx + dy * fy + dz * fz,
    ];
  };

  for (const tri of scene.triangles) {
    // Quick backface cull in world space
    const fn = tri.face.normal;
    const vx = tri.v0[0] - eye[0], vy = tri.v0[1] - eye[1], vz = tri.v0[2] - eye[2];
    if (fn[0] * vx + fn[1] * vy + fn[2] * vz > 0) continue;

    const c0 = toCam(tri.v0);
    const c1 = toCam(tri.v1);
    const c2 = toCam(tri.v2);
    if (c0[2] < nearZ || c1[2] < nearZ || c2[2] < nearZ) continue;
    if (c0[2] > farZ && c1[2] > farZ && c2[2] > farZ) continue;

    const iz0 = 1 / c0[2], iz1 = 1 / c1[2], iz2 = 1 / c2[2];
    const sx0 = cx + c0[0] * focal * iz0, sy0 = cy - c0[1] * focal * iz0;
    const sx1 = cx + c1[0] * focal * iz1, sy1 = cy - c1[1] * focal * iz1;
    const sx2 = cx + c2[0] * focal * iz2, sy2 = cy - c2[1] * focal * iz2;

    const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
    const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
    if (minX > maxX || minY > maxY) continue;

    const denom = (sy1 - sy2) * (sx0 - sx2) + (sx2 - sx1) * (sy0 - sy2);
    if (Math.abs(denom) < 1e-4) continue;
    const invDenom = 1 / denom;

    const face = tri.face;
    const ti = face.tinfo;
    const tex = face.tex;
    const tw = tex.width, th = tex.height, texRgba = tex.rgba;
    const ox = face.originOffset[0], oy = face.originOffset[1], oz = face.originOffset[2];
    const p0x = tri.v0[0] - ox, p0y = tri.v0[1] - oy, p0z = tri.v0[2] - oz;
    const p1x = tri.v1[0] - ox, p1y = tri.v1[1] - oy, p1z = tri.v1[2] - oz;
    const p2x = tri.v2[0] - ox, p2y = tri.v2[1] - oy, p2z = tri.v2[2] - oz;

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const w0 = ((sy1 - sy2) * (px - sx2) + (sx2 - sx1) * (py - sy2)) * invDenom;
        const w1 = ((sy2 - sy0) * (px - sx2) + (sx0 - sx2) * (py - sy2)) * invDenom;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

        const invZ = w0 * iz0 + w1 * iz1 + w2 * iz2;
        const z = 1 / invZ;
        const idx = y * width + x;
        if (z >= zbuf[idx]) continue;

        // Perspective-correct local world position
        const a0 = w0 * iz0 * z, a1 = w1 * iz1 * z, a2 = w2 * iz2 * z;
        const wx = a0 * p0x + a1 * p1x + a2 * p2x;
        const wy = a0 * p0y + a1 * p1y + a2 * p2y;
        const wz = a0 * p0z + a1 * p1z + a2 * p2z;

        const uPix = wx * ti.s[0] + wy * ti.s[1] + wz * ti.s[2] + ti.s[3];
        const vPix = wx * ti.t[0] + wy * ti.t[1] + wz * ti.t[2] + ti.t[3];
        const tx = (((Math.floor((uPix / ti.texW) * tw) % tw) + tw) % tw);
        const ty = (((Math.floor((vPix / ti.texH) * th) % th) + th) % th);
        const tIdx = (ty * tw + tx) * 4;
        const alpha = texRgba[tIdx + 3];
        if (tex.isTranslucent && alpha < 96) continue;

        let lr = face.avgLight[0], lg = face.avgLight[1], lb = face.avgLight[2];
        if (face.hasLightmap) {
          const lu = Math.round(wx * ti.ls[0] + wy * ti.ls[1] + wz * ti.ls[2] + ti.ls[3] - face.lmMinU);
          const lv = Math.round(wx * ti.lt[0] + wy * ti.lt[1] + wz * ti.lt[2] + ti.lt[3] - face.lmMinV);
          const clu = Math.max(0, Math.min(face.lw - 1, lu));
          const clv = Math.max(0, Math.min(face.lh - 1, lv));
          const so = face.lgBase + (clv * face.lw + clu) * 4;
          const sc = Math.pow(2, face.lgBuf.readInt8(so + 3)) / 255;
          lr = face.lgBuf[so] * sc;
          lg = face.lgBuf[so + 1] * sc;
          lb = face.lgBuf[so + 2] * sc;
        }

        zbuf[idx] = z;
        const p = idx * 4;
        rgba[p] = tonemapChannel((texRgba[tIdx] / 255) * lr * 2.0);
        rgba[p + 1] = tonemapChannel((texRgba[tIdx + 1] / 255) * lg * 2.0);
        rgba[p + 2] = tonemapChannel((texRgba[tIdx + 2] / 255) * lb * 2.0);
        rgba[p + 3] = 255;
      }
    }
  }
  return rgba;
}

export function selectHighRiskCameras(srcScene, dstScene) {
  const cams = [];
  const sortedModels = [...srcScene.brushModelsInfo].sort((a, b) => b.numFaces - a.numFaces);

  // 1. Largest decorative/brush entity (e.g. Minecraft fences model *151)
  if (sortedModels[0]) {
    const m = sortedModels[0];
    cams.push({
      id: "cam1_largest_brush_entity",
      label: `Largest brush entity (*${m.modelIndex} ${m.cls}, ${m.numFaces} faces)`,
      eye: [m.center[0] + 150, m.center[1] + 150, m.center[2] + 55],
      target: [m.center[0], m.center[1], m.center[2] - 8],
      fov: 75,
    });
  }

  // 2. Second largest brush entity
  if (sortedModels[1]) {
    const m = sortedModels[1];
    cams.push({
      id: "cam2_second_brush_entity",
      label: `Second brush entity (*${m.modelIndex} ${m.cls}, ${m.numFaces} faces)`,
      eye: [m.center[0] - 140, m.center[1] + 140, m.center[2] + 55],
      target: [m.center[0], m.center[1], m.center[2] - 8],
      fov: 75,
    });
  }

  // 3. Darkest regressed face (bright in src, dark/missing in dst)
  let worstDark = null;
  for (const df of dstScene.faceDiagnostics) {
    if (df.hasLightmap && df.avgLum < 0.04 && df.area >= 256) {
      if (!worstDark || df.area > worstDark.area) worstDark = df;
    }
  }
  if (worstDark) {
    const n = worstDark.normal;
    cams.push({
      id: "cam3_darkest_face",
      label: `Darkest compiled face (${worstDark.mat}, area=${Math.round(worstDark.area)})`,
      eye: [
        worstDark.center[0] + n[0] * 140 + 40,
        worstDark.center[1] + n[1] * 140 + 40,
        worstDark.center[2] + n[2] * 140 + 32,
      ],
      target: worstDark.center,
      fov: 75,
    });
  }

  // 4. Player spawn POV
  if (srcScene.spawns.length > 0) {
    const sp = srcScene.spawns[0];
    const yaw = ((sp.angles[1] || 0) * Math.PI) / 180;
    const eye = [sp.origin[0], sp.origin[1], sp.origin[2] + 64];
    cams.push({
      id: "cam4_spawn_pov",
      label: `Player spawn (${sp.cls})`,
      eye,
      target: [eye[0] + Math.cos(yaw) * 200, eye[1] + Math.sin(yaw) * 200, eye[2] - 12],
      fov: 80,
    });
  }

  // 5. Minigame IO hub
  if (srcScene.ioEntities.length > 0) {
    const hub = [...srcScene.ioEntities].sort((a, b) => b.ioCount - a.ioCount)[0];
    cams.push({
      id: "cam5_minigame_hub",
      label: `Minigame IO hub (${hub.targetname || hub.cls}, ${hub.ioCount} outputs)`,
      eye: [hub.origin[0] + 160, hub.origin[1] + 160, hub.origin[2] + 72],
      target: hub.origin,
      fov: 75,
    });
  }

  if (cams.length === 0) {
    cams.push({
      id: "cam0_origin_overview",
      label: "Origin overview",
      eye: [256, 256, 192],
      target: [0, 0, 64],
      fov: 75,
    });
  }
  return cams;
}

function buildTriptychAndMetrics(srcRgba, dstRgba, width, height) {
  const tripW = width * 3;
  const out = Buffer.alloc(tripW * height * 4);
  let diffSum = 0;
  let anomalyPixels = 0;
  let srcLumaSum = 0;
  let dstLumaSum = 0;
  const totalPixels = width * height;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const sr = srcRgba[i], sg = srcRgba[i + 1], sb = srcRgba[i + 2];
      const dr = dstRgba[i], dg = dstRgba[i + 1], db = dstRgba[i + 2];

      srcLumaSum += 0.299 * sr + 0.587 * sg + 0.114 * sb;
      dstLumaSum += 0.299 * dr + 0.587 * dg + 0.114 * db;

      const delta = (Math.abs(sr - dr) + Math.abs(sg - dg) + Math.abs(sb - db)) / (3 * 255);
      diffSum += delta;
      if (delta > 0.35) anomalyPixels++;

      // Left: SRC
      const pL = (y * tripW + x) * 4;
      out[pL] = sr; out[pL + 1] = sg; out[pL + 2] = sb; out[pL + 3] = 255;

      // Middle: DST
      const pM = (y * tripW + width + x) * 4;
      out[pM] = dr; out[pM + 1] = dg; out[pM + 2] = db; out[pM + 3] = 255;

      // Right: Heatmap (dark blue = identical, yellow = moderate, bright red = anomaly > 35%)
      const pR = (y * tripW + width * 2 + x) * 4;
      if (delta > 0.35) {
        out[pR] = 255; out[pR + 1] = 28; out[pR + 2] = 28; out[pR + 3] = 255;
      } else {
        const v = Math.min(1, delta / 0.35);
        out[pR] = Math.round(v * 255);
        out[pR + 1] = Math.round(v * 210);
        out[pR + 2] = Math.round((1 - v) * 90);
        out[pR + 3] = 255;
      }
    }
  }

  return {
    triptychRgba: out,
    triptychWidth: tripW,
    triptychHeight: height,
    meanDiffPct: Number(((diffSum / totalPixels) * 100).toFixed(2)),
    anomalyPct: Number(((anomalyPixels / totalPixels) * 100).toFixed(2)),
    srcAvgLuma: Number((srcLumaSum / totalPixels).toFixed(1)),
    dstAvgLuma: Number((dstLumaSum / totalPixels).toFixed(1)),
  };
}

/**
 * L1 Offline Side-by-Side Visual Self-Inspection Renderer & Pixel Diff Gate.
 *
 * Renders [Source BSP | Compiled BSP | Diff Heatmap] PNG triptychs for auto-selected
 * high-risk cameras and evaluates the balanced pixel diff gate (meanDiffPct <= 12%,
 * anomalyPct <= 2.0%) so missing fences, black faces, holes, and lighting regressions
 * are caught BEFORE deploying to GMod.
 */
export function renderBspVisualDiff({
  sourceBspPath,
  compiledBspPath,
  outDir = null,
  width = 360,
  height = 225,
  maxMeanDiffPct = 12.0,
  maxAnomalyPct = 2.0,
  cameras = null,
} = {}) {
  const srcScene = loadBspSceneForVisualDiff(sourceBspPath);
  const dstScene = loadBspSceneForVisualDiff(compiledBspPath);
  const chosenCameras = Array.isArray(cameras) && cameras.length > 0
    ? cameras
    : selectHighRiskCameras(srcScene, dstScene);

  const mapStem = basename(compiledBspPath, ".bsp").replace(/[^a-zA-Z0-9_-]/g, "_");
  const targetDir = outDir
    ? resolve(outDir)
    : resolve(process.cwd(), "reports", "visual-diff", mapStem);
  mkdirSync(targetDir, { recursive: true });

  const results = [];
  const failedCameras = [];

  for (const cam of chosenCameras) {
    const srcRgba = renderSceneFromCamera(srcScene, cam, width, height);
    const dstRgba = renderSceneFromCamera(dstScene, cam, width, height);
    const metrics = buildTriptychAndMetrics(srcRgba, dstRgba, width, height);
    const pngBuf = encodeRgbaPng(metrics.triptychRgba, metrics.triptychWidth, metrics.triptychHeight);
    const pngPath = join(targetDir, `${cam.id}.png`);
    writeFileSync(pngPath, pngBuf);

    const pass = metrics.meanDiffPct <= maxMeanDiffPct && metrics.anomalyPct <= maxAnomalyPct;
    if (!pass) failedCameras.push(cam.id);

    results.push({
      id: cam.id,
      label: cam.label,
      pass,
      meanDiffPct: metrics.meanDiffPct,
      anomalyPct: metrics.anomalyPct,
      srcAvgLuma: metrics.srcAvgLuma,
      dstAvgLuma: metrics.dstAvgLuma,
      pngPath,
    });
  }

  const report = {
    schema: BSP_VISUAL_DIFF_SCHEMA,
    ok: failedCameras.length === 0,
    thresholds: { maxMeanDiffPct, maxAnomalyPct },
    outDir: targetDir,
    cameraCount: results.length,
    failedCameras,
    cameras: results,
  };
  writeFileSync(join(targetDir, "visual-diff-report.json"), JSON.stringify(report, null, 2), "utf8");
  return report;
}
