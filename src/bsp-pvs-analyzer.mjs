/**
 * P1 General-Purpose 5-Dimensional Orthogonal BSP/PVS & Multiplayer Containment Analyzer
 * (`bsp-pvs-analyzer.mjs`).
 *
 * Strictly grounded in Garry's Mod (Source 2013 x86-64) engine architecture:
 *   Dim 1 — Pass Multipliers: per-leafWaterData PVS contamination & multi-water conflicts
 *   Dim 2 — Multiplayer Entity Containment: cross-Area PVS leaks, >6000u/>10000u clusters,
 *           deduplicated dynamic entities (env_sprite, prop_dynamic, prop_physics, doors) in PVS,
 *           and street over-roofline PVS leak rate
 *   Dim 3 — Static Render Load: deduplicated renderable BSP faces, unique brush texdata materials,
 *           deduplicated static props (and >3000u/>6000u/noFade/castsShadow), LDR+HDR Lightmap MB
 *   Dim 4 — Engine Hard Limits: vertexes (65,536 uint16 hard cap), texdatas (2,048), brushsides,
 *           brushes (8,192 stock / 16,384 GMod), dispinfos, models, physCollideMB
 *   Dim 5 — Building Door Cluster Classifier: spatial door clustering & nearby prop density
 *
 * Pure read-only analysis; never modifies BSP or VMF files on disk.
 */
import { existsSync, readFileSync } from "node:fs";
import { VmfError, parseVmf } from "./vmf-lossless.mjs";

export const BSP_PVS_REPORT_SCHEMA = "source1-bsp-pvs-5dim-v1";
export const BSP_PVS_DIFF_SCHEMA = "source1-bsp-pvs-diff-v1";

const COMPILE_ONLY_ENTITIES = new Set([
  "prop_static",
  "func_detail",
  "light",
  "light_spot",
  "light_environment",
  "info_overlay",
  "infodecal",
  "func_viscluster",
  "env_cubemap",
]);

function readLumpHeader(buf, id) {
  const off = 8 + id * 16;
  return {
    id,
    offset: buf.readInt32LE(off),
    length: buf.readInt32LE(off + 4),
    version: buf.readInt32LE(off + 8),
  };
}

function decompressPvsRow(buf, visOffset, visLength, clusterIdx, rowBytes) {
  const row = new Uint8Array(rowBytes);
  const pvsOffset = buf.readInt32LE(visOffset + 4 + clusterIdx * 8);
  if (pvsOffset <= 0 || visOffset + pvsOffset >= visOffset + visLength) return row;
  let src = visOffset + pvsOffset;
  const end = visOffset + visLength;
  let dst = 0;
  while (dst < rowBytes && src < end) {
    const b = buf[src++];
    if (b !== 0) {
      row[dst++] = b;
    } else if (src < end) {
      dst += buf[src++];
    }
  }
  return row;
}

function parseOrigin(str) {
  if (typeof str !== "string") return null;
  const p = str.trim().split(/\s+/).map(Number);
  return p.length === 3 && p.every(Number.isFinite) ? p : null;
}

/**
 * Analyze a compiled Source 1 VBSP v20 file (and optionally its paired VMF for
 * dynamic-entity-in-PVS attribution and building door clustering) across 5 orthogonal dimensions.
 */
export function analyzeBspPvs5Dim({
  bspBytes = null,
  bspPath = null,
  vmfBytes = null,
  vmfPath = null,
  probes = null,
  skyboxZThreshold = -3000,
  highSkyZThreshold = 1200,
} = {}) {
  const bBuf = bspBytes ?? (bspPath && existsSync(bspPath) ? readFileSync(bspPath) : null);
  if (!bBuf || bBuf.length < 1036 || bBuf.toString("ascii", 0, 4) !== "VBSP") {
    throw new VmfError("PVS_BSP_INPUT", "analyzeBspPvs5Dim requires a valid VBSP v20 buffer or path");
  }
  const b = Buffer.from(bBuf.buffer, bBuf.byteOffset, bBuf.byteLength);
  const vBuf = vmfBytes ?? (vmfPath && existsSync(vmfPath) ? readFileSync(vmfPath) : null);

  const L = Array.from({ length: 64 }, (_, i) => readLumpHeader(b, i));

  // Hard Limits & Lump Census (Dim 4)
  const limits = {
    bspBytes: b.length,
    bspMB: +(b.length / 1048576).toFixed(2),
    brushes: { used: Math.floor(L[18].length / 12), stockLimit: 8192, gmodLimit: 16384 },
    vertexes: { used: Math.floor(L[3].length / 12), hardLimit: 65536, pct: +((Math.floor(L[3].length / 12) / 65536) * 100).toFixed(1) },
    texdatas: { used: Math.floor(L[2].length / 32), limit: 2048, pct: +((Math.floor(L[2].length / 32) / 2048) * 100).toFixed(1) },
    brushsides: { used: Math.floor(L[19].length / 8), limit: 65536, pct: +((Math.floor(L[19].length / 8) / 65536) * 100).toFixed(1) },
    texinfos: { used: Math.floor(L[6].length / 72), limit: 12288, pct: +((Math.floor(L[6].length / 72) / 12288) * 100).toFixed(1) },
    facesLdr: { used: Math.floor(L[7].length / 56), limit: 65536 },
    dispinfos: { used: Math.floor(L[26].length / 176), limit: 2048 },
    models: { used: Math.floor(L[14].length / 48), limit: 1024 },
    areas: Math.floor(L[20].length / 8),
    areaportals: Math.floor(L[21].length / 12),
    occlusionBytes: L[9].length,
    lightmapLdrMB: +(L[8].length / 1048576).toFixed(2),
    lightmapHdrMB: +(L[53].length / 1048576).toFixed(2),
    lightmapTotalMB: +((L[8].length + L[53].length) / 1048576).toFixed(2),
    physCollideMB: +(L[29].length / 1048576).toFixed(2),
    physDispKB: +(L[28].length / 1024).toFixed(1),
    pakfileMB: +(L[40].length / 1048576).toFixed(2),
  };

  // Texdata string table
  const strCount = Math.floor(L[44].length / 4);
  const texStrings = new Array(strCount);
  for (let i = 0; i < strCount; i++) {
    const rel = b.readInt32LE(L[44].offset + i * 4);
    let end = L[43].offset + rel;
    const maxEnd = L[43].offset + L[43].length;
    while (end < maxEnd && b[end] !== 0) end++;
    texStrings[i] = b.toString("utf8", L[43].offset + rel, end).toLowerCase();
  }
  const texdataCount = Math.floor(L[2].length / 32);
  const texdataNames = Array.from({ length: texdataCount }, (_, i) => texStrings[b.readInt32LE(L[2].offset + i * 32 + 12)] ?? "");
  const texinfoCount = Math.floor(L[6].length / 72);
  const texinfoFlags = Int32Array.from({ length: texinfoCount }, (_, i) => b.readInt32LE(L[6].offset + i * 72 + 64));
  const texinfoTexdata = Int32Array.from({ length: texinfoCount }, (_, i) => b.readInt32LE(L[6].offset + i * 72 + 68));

  // Faces
  const faceCount = Math.floor(L[7].length / 56);
  const faceTexdata = new Int32Array(faceCount);
  const faceRenderable = new Uint8Array(faceCount);
  let renderableFaceCount = 0;
  for (let i = 0; i < faceCount; i++) {
    const o = L[7].offset + i * 56;
    const ti = b.readInt16LE(o + 10);
    if (ti >= 0 && ti < texinfoCount) {
      const fl = texinfoFlags[ti];
      const td = texinfoTexdata[ti];
      const mat = texdataNames[td] ?? "";
      faceTexdata[i] = td;
      if (!(fl & 0x86) && !mat.includes("toolsskybox") && !mat.includes("toolsnodraw")) {
        faceRenderable[i] = 1;
        renderableFaceCount++;
      }
    }
  }

  // Water planes (Lump 36)
  const waterPlanes = Array.from({ length: Math.floor(L[36].length / 12) }, (_, i) => {
    const o = L[36].offset + i * 12;
    const ti = b.readInt16LE(o + 8);
    return {
      id: i,
      surfaceZ: Math.round(b.readFloatLE(o)),
      minZ: Math.round(b.readFloatLE(o + 4)),
      material: ti >= 0 && ti < texinfoCount ? texdataNames[texinfoTexdata[ti]] : "",
      ownClusters: 0,
      visibleFromPlayableClusters: 0,
    };
  });

  // Visibility clusters & leaves
  const numClusters = L[4].length >= 4 ? b.readInt32LE(L[4].offset) : 0;
  const rowBytes = (numClusters + 7) >> 3;
  const leafStride = L[10].version === 0 ? 56 : 32;
  const leafCount = Math.floor(L[10].length / leafStride);
  const leafFaces = Uint16Array.from({ length: Math.floor(L[16].length / 2) }, (_, i) => b.readUInt16LE(L[16].offset + i * 2));

  const leafCluster = new Int16Array(leafCount);
  const cMin = Array.from({ length: numClusters }, () => [1e9, 1e9, 1e9]);
  const cMax = Array.from({ length: numClusters }, () => [-1e9, -1e9, -1e9]);
  const cLeafCnt = new Int32Array(numClusters);
  const cArea = new Int16Array(numClusters).fill(-1);
  const cWaterMask = new Uint32Array(numClusters);
  const cFaces = Array.from({ length: numClusters }, () => []);
  const areaLeafCounts = {};

  for (let lf = 0; lf < leafCount; lf++) {
    const o = L[10].offset + lf * leafStride;
    const c = b.readInt16LE(o + 4);
    const area = b.readUInt16LE(o + 6) & 0x1ff;
    leafCluster[lf] = c;
    if (c < 0 || c >= numClusters) continue;
    cLeafCnt[c]++;
    areaLeafCounts[area] = (areaLeafCounts[area] || 0) + 1;
    if (cArea[c] < 0) cArea[c] = area;
    const x0 = b.readInt16LE(o + 8), y0 = b.readInt16LE(o + 10), z0 = b.readInt16LE(o + 12);
    const x1 = b.readInt16LE(o + 14), y1 = b.readInt16LE(o + 16), z1 = b.readInt16LE(o + 18);
    if (x0 < cMin[c][0]) cMin[c][0] = x0; if (y0 < cMin[c][1]) cMin[c][1] = y0; if (z0 < cMin[c][2]) cMin[c][2] = z0;
    if (x1 > cMax[c][0]) cMax[c][0] = x1; if (y1 > cMax[c][1]) cMax[c][1] = y1; if (z1 > cMax[c][2]) cMax[c][2] = z1;
    const wid = b.readInt16LE(o + 28);
    if (wid >= 0 && wid < waterPlanes.length) {
      if ((cWaterMask[c] & (1 << wid)) === 0) waterPlanes[wid].ownClusters++;
      cWaterMask[c] |= 1 << wid;
    }
    const ff = b.readUInt16LE(o + 20), nf = b.readUInt16LE(o + 22);
    for (let j = 0; j < nf && ff + j < leafFaces.length; j++) {
      const fi = leafFaces[ff + j];
      if (fi < faceCount && faceRenderable[fi]) cFaces[c].push(fi);
    }
  }

  // Static props from Game Lump ('sprp')
  const cProps = Array.from({ length: numClusters }, () => []);
  const propMeta = [];
  let staticPropSummary = { total: 0, dictEntries: 0, noFade: 0, castsShadows: 0, solidVPhysics: 0 };
  if (L[35].length >= 4) {
    const glCount = b.readInt32LE(L[35].offset);
    for (let i = 0; i < glCount; i++) {
      const o = L[35].offset + 4 + i * 16;
      if (b.readInt32LE(o) !== 0x73707270) continue;
      let p = b.readInt32LE(o + 8);
      const fileOfs = p;
      const fileLen = b.readInt32LE(o + 12);
      if (fileOfs <= 0 || fileOfs + fileLen > b.length) continue;
      const dictN = b.readInt32LE(p); p += 4;
      const dict = [];
      for (let d = 0; d < dictN; d++) {
        dict.push(b.toString("utf8", p, p + 128).split("\0")[0].toLowerCase());
        p += 128;
      }
      const plN = b.readInt32LE(p); p += 4;
      const pl = Uint16Array.from({ length: plN }, (_, k) => b.readUInt16LE(p + k * 2));
      p += plN * 2;
      const propN = b.readInt32LE(p); p += 4;
      const stride = propN > 0 ? Math.floor((fileOfs + fileLen - p) / propN) : 0;
      staticPropSummary.total = propN;
      staticPropSummary.dictEntries = dictN;
      if (stride >= 44) {
        for (let k = 0; k < propN; k++) {
          const po = p + k * stride;
          const ox = b.readFloatLE(po), oy = b.readFloatLE(po + 4), oz = b.readFloatLE(po + 8);
          const type = b.readUInt16LE(po + 24);
          const fl = b.readUInt16LE(po + 26), nl = b.readUInt16LE(po + 28);
          const solid = b.readUInt8(po + 30);
          const flags = b.readUInt8(po + 31);
          const fadeMax = b.readFloatLE(po + 40);
          const noFade = fadeMax <= 0;
          const castsShadow = !(flags & 0x10);
          if (noFade) staticPropSummary.noFade++;
          if (castsShadow) staticPropSummary.castsShadows++;
          if (solid === 6) staticPropSummary.solidVPhysics++;
          propMeta.push({ id: k, model: dict[type] ?? "", ox, oy, oz, fadeMax, castsShadow });
          const seen = new Set();
          for (let li = 0; li < nl && fl + li < plN; li++) {
            const lf = pl[fl + li];
            if (lf < leafCount) {
              const cl = leafCluster[lf];
              if (cl >= 0 && cl < numClusters && !seen.has(cl)) {
                seen.add(cl);
                cProps[cl].push(k);
              }
            }
          }
        }
      }
    }
  }

  // Optional VMF dynamic entity mapping into clusters
  const cDynEnts = Array.from({ length: numClusters }, () => ({ total: 0, sprites: 0, doors: 0, propDyn: 0, phys: 0 }));
  let buildingClusters = null;
  if (vBuf) {
    const parsedVmf = parseVmf(vBuf);
    const findCluster = (x, y, z) => {
      for (let c = 0; c < numClusters; c++) {
        if (cLeafCnt[c] === 0) continue;
        if (x >= cMin[c][0] && x <= cMax[c][0] && y >= cMin[c][1] && y <= cMax[c][1] && z >= cMin[c][2] && z <= cMax[c][2]) {
          return c;
        }
      }
      return -1;
    };
    for (const ent of parsedVmf.entities) {
      let cls = "", oriVal = "";
      for (const ch of ent.children) {
        if (ch.kind === "pair") {
          const k = ch.key.toLowerCase();
          if (k === "classname") cls = ch.value.toLowerCase();
          else if (k === "origin") oriVal = ch.value;
        }
      }
      if (!cls || COMPILE_ONLY_ENTITIES.has(cls)) continue;
      const ori = parseOrigin(oriVal);
      if (!ori) continue;
      const cl = findCluster(ori[0], ori[1], ori[2]);
      if (cl >= 0) {
        cDynEnts[cl].total++;
        if (cls.startsWith("env_sprite")) cDynEnts[cl].sprites++;
        else if (cls.includes("door")) cDynEnts[cl].doors++;
        else if (cls.startsWith("prop_dynamic")) cDynEnts[cl].propDyn++;
        else if (cls.startsWith("prop_physics")) cDynEnts[cl].phys++;
      }
    }
    buildingClusters = classifyBuildingDoorClusters(vBuf);
  }

  // Full playable cluster PVS scan
  let playableClusters = 0;
  let visClusterSum = 0, visClusterMax = 0;
  let playableSeesAnyWater = 0, playableSeesMultiWater = 0;
  let streetClustersTotal = 0, streetClustersSeeingOverRoof = 0;
  const clusterPvsCount = new Int32Array(numClusters);

  if (numClusters > 0 && L[4].length > 4) {
    for (let c = 0; c < numClusters; c++) {
      if (cLeafCnt[c] === 0) continue;
      const cz = (cMin[c][2] + cMax[c][2]) * 0.5;
      if (cz < skyboxZThreshold) continue;
      playableClusters++;
      const isStreet = cMax[c][2] < 600 && cz > -300 && cz < 450;
      if (isStreet) streetClustersTotal++;

      const row = decompressPvsRow(b, L[4].offset, L[4].length, c, rowBytes);
      let visCnt = 0;
      let seenWaterMask = 0;
      let seesHighSky = false;

      for (let bi = 0; bi < rowBytes; bi++) {
        const v = row[bi];
        if (!v) continue;
        const base = bi << 3;
        for (let bit = 0; bit < 8; bit++) {
          if (v & (1 << bit)) {
            const t = base + bit;
            if (t >= numClusters) break;
            visCnt++;
            seenWaterMask |= cWaterMask[t];
            if (cMin[t][2] > highSkyZThreshold) seesHighSky = true;
          }
        }
      }

      clusterPvsCount[c] = visCnt;
      visClusterSum += visCnt;
      if (visCnt > visClusterMax) visClusterMax = visCnt;
      if (isStreet && seesHighSky) streetClustersSeeingOverRoof++;
      if (seenWaterMask !== 0) {
        playableSeesAnyWater++;
        let bits = 0;
        for (let wi = 0; wi < waterPlanes.length; wi++) {
          if (seenWaterMask & (1 << wi)) {
            bits++;
            waterPlanes[wi].visibleFromPlayableClusters++;
          }
        }
        if (bits >= 2) playableSeesMultiWater++;
      }
    }
  }

  // Deduplicated Hotspot Analysis
  const probeList = Array.isArray(probes) && probes.length > 0
    ? probes
    : [{ name: "map_worst_playable_cluster", box: [-32768, -32768, skyboxZThreshold, 32768, 32768, 32768] }];

  const hotspots = [];
  for (const pr of probeList) {
    let bestC = -1, bestPvs = -1;
    for (let c = 0; c < numClusters; c++) {
      if (cLeafCnt[c] === 0) continue;
      const cx = (cMin[c][0] + cMax[c][0]) * 0.5;
      const cy = (cMin[c][1] + cMax[c][1]) * 0.5;
      const cz = (cMin[c][2] + cMax[c][2]) * 0.5;
      if (cx >= pr.box[0] && cx <= pr.box[3] && cy >= pr.box[1] && cy <= pr.box[4] && cz >= pr.box[2] && cz <= pr.box[5]) {
        if (clusterPvsCount[c] > bestPvs) { bestPvs = clusterPvsCount[c]; bestC = c; }
      }
    }
    if (bestC < 0) continue;
    const cx = Math.round((cMin[bestC][0] + cMax[bestC][0]) * 0.5);
    const cy = Math.round((cMin[bestC][1] + cMax[bestC][1]) * 0.5);
    const cz = Math.round((cMin[bestC][2] + cMax[bestC][2]) * 0.5);
    const row = decompressPvsRow(b, L[4].offset, L[4].length, bestC, rowBytes);

    const uFaces = new Set(), uTexdatas = new Set(), uProps = new Set(), uAreas = new Set();
    let pvsClusters = 0, crossAreaClusters = 0, clustersGt6000 = 0, clustersGt10000 = 0;
    let propsGt3000 = 0, propsGt6000 = 0, propsNoFade = 0, propsCastShadow = 0;
    let dynTotal = 0, dynSprites = 0, dynDoors = 0, dynPropDyn = 0, dynPhys = 0;
    let seenWaterMask = 0;

    for (let bi = 0; bi < rowBytes; bi++) {
      const v = row[bi];
      if (!v) continue;
      const base = bi << 3;
      for (let bit = 0; bit < 8; bit++) {
        if (v & (1 << bit)) {
          const t = base + bit;
          if (t >= numClusters) break;
          pvsClusters++;
          uAreas.add(cArea[t]);
          if (cArea[t] !== cArea[bestC]) crossAreaClusters++;
          const tx = (cMin[t][0] + cMax[t][0]) * 0.5;
          const ty = (cMin[t][1] + cMax[t][1]) * 0.5;
          const tz = (cMin[t][2] + cMax[t][2]) * 0.5;
          const dist = Math.hypot(tx - cx, ty - cy, tz - cz);
          if (dist > 6000) clustersGt6000++;
          if (dist > 10000) clustersGt10000++;
          seenWaterMask |= cWaterMask[t];
          for (const fi of cFaces[t]) {
            if (!uFaces.has(fi)) { uFaces.add(fi); uTexdatas.add(faceTexdata[fi]); }
          }
          for (const pi of cProps[t]) {
            if (!uProps.has(pi)) {
              uProps.add(pi);
              const pm = propMeta[pi];
              const pd = Math.hypot(pm.ox - cx, pm.oy - cy, pm.oz - cz);
              if (pd > 3000) propsGt3000++;
              if (pd > 6000) propsGt6000++;
              if (pm.fadeMax <= 0) propsNoFade++;
              if (pm.castsShadow) propsCastShadow++;
            }
          }
          dynTotal += cDynEnts[t].total;
          dynSprites += cDynEnts[t].sprites;
          dynDoors += cDynEnts[t].doors;
          dynPropDyn += cDynEnts[t].propDyn;
          dynPhys += cDynEnts[t].phys;
        }
      }
    }

    const visibleWaterIds = [];
    for (let wi = 0; wi < waterPlanes.length; wi++) {
      if (seenWaterMask & (1 << wi)) visibleWaterIds.push(wi);
    }

    hotspots.push({
      probe: pr.name,
      cluster: bestC,
      area: cArea[bestC],
      pos: [cx, cy, cz],
      pvsClusters,
      seenAreasCount: uAreas.size,
      crossAreaClusters,
      clustersGt6000,
      clustersGt10000,
      uniqueRenderFaces: uFaces.size,
      uniqueBrushMaterials: uTexdatas.size,
      uniqueStaticProps: uProps.size,
      propsGt3000,
      propsGt6000,
      propsNoFade,
      propsCastShadow,
      visibleDynamicEntities: { total: dynTotal, sprites: dynSprites, doors: dynDoors, propDyn: dynPropDyn, phys: dynPhys },
      visibleWaterIds,
    });
  }

  return {
    schema: BSP_PVS_REPORT_SCHEMA,
    dim1_passMultipliers: {
      waterPlanes,
      playableSeesAnyWaterPct: +((playableSeesAnyWater / Math.max(1, playableClusters)) * 100).toFixed(1),
      playableSeesMultiWaterClusters: playableSeesMultiWater,
    },
    dim2_multiplayerContainment: {
      numClusters,
      playableClusters,
      avgVisClusters: +(visClusterSum / Math.max(1, playableClusters)).toFixed(1),
      avgVisPctOfMap: +(((visClusterSum / Math.max(1, playableClusters)) / Math.max(1, numClusters)) * 100).toFixed(1),
      maxVisClusters: visClusterMax,
      distinctAreasWithLeaves: Object.keys(areaLeafCounts).length,
      streetClustersTotal,
      streetOverRoofPct: +((streetClustersSeeingOverRoof / Math.max(1, streetClustersTotal)) * 100).toFixed(1),
    },
    dim3_staticRenderLoad: {
      renderableFaceCount,
      staticProps: staticPropSummary,
      lightmapTotalMB: limits.lightmapTotalMB,
    },
    dim4_engineLimits: limits,
    dim5_hotspots: hotspots,
    buildingClustersSummary: buildingClusters ? {
      totalDoors: buildingClusters.totalDoors,
      totalBuildings: buildingClusters.buildings.length,
      top15Buildings: buildingClusters.buildings.slice(0, 15),
    } : null,
  };
}

/**
 * Spatial clustering of all doors in a VMF to identify distinct buildings and
 * estimate interior prop density for AreaPortal planning.
 */
export function classifyBuildingDoorClusters(vmfBytes, { clusterRadiusXY = 750, clusterRadiusZ = 450 } = {}) {
  const buf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(buf);
  const doors = [];
  const staticProps = [];

  for (const ent of parsed.entities) {
    let cls = "", oriVal = "", id = "", tn = "";
    for (const ch of ent.children) {
      if (ch.kind === "pair") {
        const k = ch.key.toLowerCase();
        if (k === "classname") cls = ch.value.toLowerCase();
        else if (k === "origin") oriVal = ch.value;
        else if (k === "id") id = ch.value;
        else if (k === "targetname") tn = ch.value;
      }
    }
    const ori = parseOrigin(oriVal);
    if (!ori) continue;
    if (cls === "prop_door_rotating" || cls === "func_door" || cls === "func_door_rotating") {
      doors.push({ id, cls, targetname: tn || null, x: ori[0], y: ori[1], z: ori[2] });
    } else if (cls === "prop_static") {
      staticProps.push({ x: ori[0], y: ori[1], z: ori[2] });
    }
  }

  const visited = new Uint8Array(doors.length);
  const buildings = [];
  for (let i = 0; i < doors.length; i++) {
    if (visited[i]) continue;
    const stack = [i];
    visited[i] = 1;
    const grp = [];
    while (stack.length) {
      const cur = stack.pop();
      grp.push(doors[cur]);
      for (let j = 0; j < doors.length; j++) {
        if (visited[j]) continue;
        if (Math.hypot(doors[cur].x - doors[j].x, doors[cur].y - doors[j].y) <= clusterRadiusXY &&
            Math.abs(doors[cur].z - doors[j].z) <= clusterRadiusZ) {
          visited[j] = 1;
          stack.push(j);
        }
      }
    }
    const minX = Math.min(...grp.map((d) => d.x)) - 256;
    const maxX = Math.max(...grp.map((d) => d.x)) + 256;
    const minY = Math.min(...grp.map((d) => d.y)) - 256;
    const maxY = Math.max(...grp.map((d) => d.y)) + 256;
    const minZ = Math.min(...grp.map((d) => d.z)) - 128;
    const maxZ = Math.max(...grp.map((d) => d.z)) + 256;
    let nearbyProps = 0;
    for (const p of staticProps) {
      if (p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY && p.z >= minZ && p.z <= maxZ) nearbyProps++;
    }
    buildings.push({
      doorCount: grp.length,
      nearbyStaticProps: nearbyProps,
      center: [
        Math.round(grp.reduce((a, d) => a + d.x, 0) / grp.length),
        Math.round(grp.reduce((a, d) => a + d.y, 0) / grp.length),
        Math.round(grp.reduce((a, d) => a + d.z, 0) / grp.length),
      ],
      bounds: { min: [Math.round(minX), Math.round(minY), Math.round(minZ)], max: [Math.round(maxX), Math.round(maxY), Math.round(maxZ)] },
      doorIds: grp.map((d) => d.id),
    });
  }

  buildings.sort((a, b) => (b.nearbyStaticProps + b.doorCount * 8) - (a.nearbyStaticProps + a.doorCount * 8));
  return { totalDoors: doors.length, buildings };
}

/**
 * Orthogonal Before-vs-After diff of two 5-dim BSP/PVS reports (no fake composite score!).
 */
export function diffBspProfiles(before, after) {
  const delta = (a, b) => +(b - a).toFixed(2);
  const pct = (a, b) => a === 0 ? 0 : +(((b - a) / a) * 100).toFixed(1);

  const hotspotDiffs = [];
  const afterByProbe = new Map((after.dim5_hotspots ?? []).map((h) => [h.probe, h]));
  for (const bh of before.dim5_hotspots ?? []) {
    const ah = afterByProbe.get(bh.probe);
    if (!ah) continue;
    hotspotDiffs.push({
      probe: bh.probe,
      pvsClusters: { before: bh.pvsClusters, after: ah.pvsClusters, pct: pct(bh.pvsClusters, ah.pvsClusters) },
      crossAreaClusters: { before: bh.crossAreaClusters, after: ah.crossAreaClusters, pct: pct(bh.crossAreaClusters, ah.crossAreaClusters) },
      uniqueRenderFaces: { before: bh.uniqueRenderFaces, after: ah.uniqueRenderFaces, pct: pct(bh.uniqueRenderFaces, ah.uniqueRenderFaces) },
      uniqueStaticProps: { before: bh.uniqueStaticProps, after: ah.uniqueStaticProps, pct: pct(bh.uniqueStaticProps, ah.uniqueStaticProps) },
      visibleDynamicEntities: {
        before: bh.visibleDynamicEntities.total,
        after: ah.visibleDynamicEntities.total,
        pct: pct(bh.visibleDynamicEntities.total, ah.visibleDynamicEntities.total),
      },
      visibleWaterIds: { before: bh.visibleWaterIds, after: ah.visibleWaterIds },
    });
  }

  return {
    schema: BSP_PVS_DIFF_SCHEMA,
    dim1_waterExposurePct: {
      before: before.dim1_passMultipliers.playableSeesAnyWaterPct,
      after: after.dim1_passMultipliers.playableSeesAnyWaterPct,
      delta: delta(before.dim1_passMultipliers.playableSeesAnyWaterPct, after.dim1_passMultipliers.playableSeesAnyWaterPct),
    },
    dim2_avgVisClusters: {
      before: before.dim2_multiplayerContainment.avgVisClusters,
      after: after.dim2_multiplayerContainment.avgVisClusters,
      pct: pct(before.dim2_multiplayerContainment.avgVisClusters, after.dim2_multiplayerContainment.avgVisClusters),
    },
    dim2_streetOverRoofPct: {
      before: before.dim2_multiplayerContainment.streetOverRoofPct,
      after: after.dim2_multiplayerContainment.streetOverRoofPct,
      delta: delta(before.dim2_multiplayerContainment.streetOverRoofPct, after.dim2_multiplayerContainment.streetOverRoofPct),
    },
    dim3_lightmapTotalMB: {
      before: before.dim3_staticRenderLoad.lightmapTotalMB,
      after: after.dim3_staticRenderLoad.lightmapTotalMB,
      pct: pct(before.dim3_staticRenderLoad.lightmapTotalMB, after.dim3_staticRenderLoad.lightmapTotalMB),
    },
    dim4_limits: {
      vertexes: { before: before.dim4_engineLimits.vertexes.used, after: after.dim4_engineLimits.vertexes.used, delta: after.dim4_engineLimits.vertexes.used - before.dim4_engineLimits.vertexes.used },
      brushes: { before: before.dim4_engineLimits.brushes.used, after: after.dim4_engineLimits.brushes.used, delta: after.dim4_engineLimits.brushes.used - before.dim4_engineLimits.brushes.used },
      texdatas: { before: before.dim4_engineLimits.texdatas.used, after: after.dim4_engineLimits.texdatas.used, delta: after.dim4_engineLimits.texdatas.used - before.dim4_engineLimits.texdatas.used },
      areas: { before: before.dim4_engineLimits.areas, after: after.dim4_engineLimits.areas, delta: after.dim4_engineLimits.areas - before.dim4_engineLimits.areas },
    },
    hotspotDiffs,
  };
}
