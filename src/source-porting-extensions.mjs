import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync, unlinkSync, openSync, readSync, closeSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { decompressSourceLzma } from "./formats/lzma.mjs";
import {
  analyzeVtfAlphaDistribution,
  downgradeVtf75Buffer,
  downgradeVtf75Directory,
  dxtLevelBytes,
  getVtfImageDataRange,
  isVtf75IncompatibleForGmod,
} from "./formats/vtf.mjs";
import {
  inspectMp3Header,
  inspectWavHeader,
  resolveTargetMp3BitrateKbps,
  VALID_SOURCE_AUDIO_RATES,
} from "./formats/audio.mjs";
import {
  auditEmbeddedModelsIntegrity,
  inspectMdlHeader,
  isMultiBoneV49Mdl,
} from "./formats/mdl.mjs";

export {
  decompressSourceLzma,
  analyzeVtfAlphaDistribution,
  downgradeVtf75Buffer,
  downgradeVtf75Directory,
  dxtLevelBytes,
  getVtfImageDataRange,
  isVtf75IncompatibleForGmod,
  inspectMp3Header,
  inspectWavHeader,
  resolveTargetMp3BitrateKbps,
  auditEmbeddedModelsIntegrity,
  inspectMdlHeader,
  isMultiBoneV49Mdl,
};

export const PORTING_EXTENSIONS_SCHEMA = "source1-porting-extensions-v1";

/* -------------------------------------------------------------------------- */
/* 1. Displacement (LUMP_DISPINFO 26) -> VMF `dispinfo { ... }` serializer    */
/* -------------------------------------------------------------------------- */

const fmtNum = (n) => {
  const v = Number((Number.isFinite(n) ? n : 0).toFixed(6));
  return v === 0 ? "0" : String(v);
};

/**
 * Serialize a restored displacement grid into a standard Hammer VMF `dispinfo {}`
 * block that `vbsp.exe` compiles directly into LUMP_DISPINFO / LUMP_DISP_VERTS.
 */
export function buildDisplacementVmfBlock({
  power = 2,
  startPosition = [0, 0, 0],
  elevation = 0,
  subdiv = 0,
  normals = [],
  distances = [],
  offsets = [],
  offsetNormals = [],
  alphas = [],
  triangleTags = [],
  indent = "\t\t\t",
} = {}) {
  const p = Math.max(2, Math.min(4, Number(power) || 2));
  const rowCount = (1 << p) + 1;
  const lines = [];
  const i0 = indent;
  const i1 = indent + "\t";
  const i2 = indent + "\t\t";

  lines.push(`${i0}dispinfo`);
  lines.push(`${i0}{`);
  lines.push(`${i1}"power" "${p}"`);
  lines.push(`${i1}"startposition" "[${fmtNum(startPosition[0])} ${fmtNum(startPosition[1])} ${fmtNum(startPosition[2])}]"`);
  lines.push(`${i1}"elevation" "${fmtNum(elevation)}"`);
  lines.push(`${i1}"subdiv" "${subdiv ? 1 : 0}"`);

  const emitVecGrid = (blockName, grid, defVec) => {
    lines.push(`${i1}${blockName}`);
    lines.push(`${i1}{`);
    for (let r = 0; r < rowCount; r++) {
      const vals = [];
      for (let c = 0; c < rowCount; c++) {
        const idx = r * rowCount + c;
        const v = grid[idx] || defVec;
        vals.push(`${fmtNum(v[0])} ${fmtNum(v[1])} ${fmtNum(v[2])}`);
      }
      lines.push(`${i2}"row${r}" "${vals.join(" ")}"`);
    }
    lines.push(`${i1}}`);
  };

  const emitScalarGrid = (blockName, grid, defVal) => {
    lines.push(`${i1}${blockName}`);
    lines.push(`${i1}{`);
    for (let r = 0; r < rowCount; r++) {
      const vals = [];
      for (let c = 0; c < rowCount; c++) {
        const idx = r * rowCount + c;
        vals.push(fmtNum(grid[idx] !== undefined ? grid[idx] : defVal));
      }
      lines.push(`${i2}"row${r}" "${vals.join(" ")}"`);
    }
    lines.push(`${i1}}`);
  };

  emitVecGrid("normals", normals, [0, 0, 1]);
  emitScalarGrid("distances", distances, 0);
  emitVecGrid("offsets", offsets, [0, 0, 0]);
  emitVecGrid("offset_normals", offsetNormals, [0, 0, 1]);
  emitScalarGrid("alphas", alphas, 0);

  if (triangleTags.length > 0) {
    const triRows = rowCount - 1;
    lines.push(`${i1}triangle_tags`);
    lines.push(`${i1}{`);
    for (let r = 0; r < triRows; r++) {
      const vals = [];
      for (let c = 0; c < triRows * 2; c++) {
        vals.push(String(triangleTags[r * triRows * 2 + c] ?? 0));
      }
      lines.push(`${i2}"row${r}" "${vals.join(" ")}"`);
    }
    lines.push(`${i1}}`);
  }

  lines.push(`${i1}allowed_verts`);
  lines.push(`${i1}{`);
  lines.push(`${i2}"10" "-1 -1 -1 -1 -1 -1 -1 -1 -1 -1"`);
  lines.push(`${i1}}`);
  lines.push(`${i0}}`);
  return lines.join("\n");
}

/* -------------------------------------------------------------------------- */
/* 2. Source 1 LZMA `sprp` decompression (delegated to ./formats/lzma.mjs)    */
/*    + non-1.0 uniform scale handling                                        */
/* -------------------------------------------------------------------------- */

/**
 * Inspect CS:GO `sprp` v10/v11 uniform scale values. Source 2013 / GMod `prop_static`
 * ignores non-1.0 uniform scale unless converted to `prop_dynamic_override` with `modelscale`.
 */
export function normalizeStaticPropScale(prop, { convertScaledToDynamic = false } = {}) {
  const scale = Number.isFinite(prop?.uniformScale) ? prop.uniformScale : 1.0;
  const isScaled = Math.abs(scale - 1.0) > 1e-3;
  if (!isScaled) {
    return { classname: "prop_static", scaled: false, scale: 1.0, warning: null };
  }
  if (convertScaledToDynamic) {
    return {
      classname: "prop_dynamic_override",
      scaled: true,
      scale: Number(scale.toFixed(4)),
      extraKeyvalues: { modelscale: String(Number(scale.toFixed(4))), solid: String(prop.solid ?? 6) },
      warning: `Scaled static prop (${prop.model}, scale=${scale.toFixed(3)}) converted to prop_dynamic_override`,
    };
  }
  return {
    classname: "prop_static",
    scaled: true,
    scale: Number(scale.toFixed(4)),
    extraKeyvalues: {},
    warning: `Non-1.0 static prop scale (${prop.model}, scale=${scale.toFixed(3)}) is unsupported by stock Source 2013 prop_static`,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Audio (Stereo MP3 / Sample Rate -> FFmpeg) + Soundscape + PCF + MDL49   */
/* -------------------------------------------------------------------------- */

const VALID_SOURCE_RATES = VALID_SOURCE_AUDIO_RATES;

function probeMp3BitrateKbps(filePath, ffprobePath) {
  const r = spawnSync(
    ffprobePath,
    ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=bit_rate:format=bit_rate", "-of", "json", filePath],
    { encoding: "utf8" }
  );
  if (r.error || r.status !== 0 || !r.stdout) return 0;
  try {
    const parsed = JSON.parse(r.stdout);
    const streamBps = Number(parsed?.streams?.[0]?.bit_rate);
    if (Number.isFinite(streamBps) && streamBps > 0) return streamBps / 1000;
    const formatBps = Number(parsed?.format?.bit_rate);
    if (Number.isFinite(formatBps) && formatBps > 0) return formatBps / 1000;
  } catch {}
  return 0;
}

/**
 * Audit all audio files under `assetDir/sound/` for GMod-hostile stereo MP3s,
 * non-standard sample rates, excess bitrates, or embedded album-art covers,
 * and optionally repair them in-place via `ffmpeg`.
 */
export function auditAndRepairAudioDirectory(
  assetDir,
  { dryRun = true, ffmpegPath = "ffmpeg", ffprobePath = null, maxMp3BitrateKbps = 128, spawnSyncImpl = spawnSync } = {}
) {
  const soundRoot = join(resolve(assetDir), "sound");
  const resolvedFfprobe = ffprobePath || (ffmpegPath === "ffmpeg" ? "ffprobe" : ffmpegPath.replace(/ffmpeg(\.exe)?$/i, "ffprobe$1"));
  const issues = [];
  const transcoded = [];
  const failed = [];
  let scanned = 0;

  if (!existsSync(soundRoot)) {
    return { schema: PORTING_EXTENSIONS_SCHEMA, scanned: 0, issues: [], transcoded: [], failed: [], dryRun };
  }

  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      const lower = ent.name.toLowerCase();
      if (!lower.endsWith(".mp3") && !lower.endsWith(".wav")) continue;
      scanned++;
      const rel = relative(resolve(assetDir), full).replaceAll("\\", "/");
      const buf = readFileSync(full);

      if (lower.endsWith(".mp3")) {
        const info = inspectMp3Header(buf);
        const badRate = info.valid && !VALID_SOURCE_RATES.has(info.sampleRate);
        const sourceBitrateKbps = info.valid
          ? ((!dryRun ? probeMp3BitrateKbps(full, resolvedFfprobe) : 0) || info.bitrateKbps || 0)
          : 0;
        const overBitrate = info.valid && sourceBitrateKbps > maxMp3BitrateKbps + 1;
        const hasCover = info.valid && Boolean(info.hasEmbeddedCover);
        const needsTranscode = info.valid && (info.isStereo || badRate || overBitrate);
        if (needsTranscode || hasCover) {
          const targetBitrateKbps = resolveTargetMp3BitrateKbps(sourceBitrateKbps, { maxBitrateKbps: maxMp3BitrateKbps });
          const issue = {
            file: rel,
            type: "mp3",
            isStereo: info.isStereo,
            sampleRate: info.sampleRate,
            targetBitrateKbps,
            hasEmbeddedCover: hasCover,
          };
          if (sourceBitrateKbps > 0) issue.sourceBitrateKbps = Math.round(sourceBitrateKbps);
          issues.push(issue);
          if (!dryRun) {
            const tmpOut = full + ".gmodtmp.mp3";
            try {
              let ok = false;
              let lastErr = null;
              if (!needsTranscode && hasCover) {
                // Already mono + valid rate + within bitrate cap: try lossless stream-copy cover strip first.
                const copyRes = spawnSyncImpl(
                  ffmpegPath,
                  ["-y", "-i", full, "-map", "0:a:0", "-vn", "-map_metadata", "-1", "-c:a", "copy", tmpOut],
                  { encoding: "utf8" }
                );
                if (!copyRes.error && copyRes.status === 0 && existsSync(tmpOut)) {
                  const strippedInfo = inspectMp3Header(readFileSync(tmpOut));
                  if (strippedInfo.valid && !strippedInfo.hasEmbeddedCover) {
                    ok = true;
                  }
                } else {
                  lastErr = copyRes.error?.message || (copyRes.stderr || "").trim().slice(-200) || `exit_${copyRes.status}`;
                }
              }
              if (!ok) {
                // Transcode branch (or fallback when stream-copy failed / left embedded cover behind)
                const r = spawnSyncImpl(
                  ffmpegPath,
                  ["-y", "-i", full, "-vn", "-map_metadata", "-1", "-ac", "1", "-ar", "44100", "-b:a", `${targetBitrateKbps}k`, tmpOut],
                  { encoding: "utf8" }
                );
                if (!r.error && r.status === 0 && existsSync(tmpOut)) {
                  ok = true;
                } else {
                  lastErr = r.error?.message || (r.stderr || "").trim().slice(-200) || `exit_${r.status}`;
                }
              }
              if (ok) {
                copyFileSync(tmpOut, full);
                transcoded.push(rel);
              } else {
                failed.push({ file: rel, type: "mp3", error: lastErr || "ffmpeg_failed" });
              }
            } finally {
              if (existsSync(tmpOut)) try { unlinkSync(tmpOut); } catch {}
            }
          }
        }
      } else if (lower.endsWith(".wav")) {
        const info = inspectWavHeader(buf);
        const badRate = info.valid && !VALID_SOURCE_RATES.has(info.sampleRate);
        const badBits = info.valid && info.bitsPerSample !== 16;
        if (info.valid && (badRate || badBits)) {
          issues.push({ file: rel, type: "wav", sampleRate: info.sampleRate, bitsPerSample: info.bitsPerSample });
          if (!dryRun) {
            const tmpOut = full + ".gmodtmp.wav";
            try {
              const r = spawnSync(ffmpegPath, ["-y", "-i", full, "-acodec", "pcm_s16le", "-ar", "44100", tmpOut], { encoding: "utf8" });
              if (!r.error && r.status === 0 && existsSync(tmpOut)) {
                copyFileSync(tmpOut, full);
                transcoded.push(rel);
              } else {
                failed.push({
                  file: rel,
                  type: "wav",
                  error: r.error?.message || (r.stderr || "").trim().slice(-200) || `exit_${r.status}`,
                });
              }
            } finally {
              if (existsSync(tmpOut)) try { unlinkSync(tmpOut); } catch {}
            }
          }
        }
      }
    }
  };
  walk(soundRoot);
  return { schema: PORTING_EXTENSIONS_SCHEMA, scanned, issues, transcoded, failed, dryRun };
}

/**
 * Audit soundscapes (`scripts/soundscapes*.txt`), particle files (`particles/*.pcf`),
 * and StudioMDL binary integrity (`models/*.mdl` >= v49, corrupted headers, missing companions).
 */
export function auditSoundscapesParticlesAndModels(assetDir) {
  const root = resolve(assetDir);
  const soundscapeIssues = [];
  const particleIssues = [];
  let pcfScanned = 0, soundscapeScanned = 0;

  if (!existsSync(root)) {
    return {
      schema: PORTING_EXTENSIONS_SCHEMA,
      mdlScanned: 0,
      mdlV49Count: 0,
      mdlV49List: [],
      preservedMultiBoneV49Count: 0,
      preservedMultiBoneV49List: [],
      corruptedModels: [],
      missingModelCompanions: [],
      pcfScanned: 0,
      particleIssues: [],
      soundscapeScanned: 0,
      soundscapeIssues: [],
    };
  }

  const mdlAudit = auditEmbeddedModelsIntegrity(root);

  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
        continue;
      }
      const lower = ent.name.toLowerCase();
      const rel = relative(root, full).replaceAll("\\", "/");

      if (lower.endsWith(".pcf")) {
        pcfScanned++;
        const head = readFileSync(full).subarray(0, 128).toString("ascii");
        const m = /encoding\s+binary\s+(\d+)\s+format\s+pcf\s+(\d+)/i.exec(head);
        const binVer = m ? Number(m[1]) : null;
        const pcfVer = m ? Number(m[2]) : null;
        if (binVer !== null && (binVer >= 5 || (pcfVer !== null && pcfVer >= 2))) {
          particleIssues.push({ file: rel, binaryVersion: binVer, pcfVersion: pcfVer, reason: "CS:GO high-version PCF incompatible with stock GMod" });
        }
      } else if (lower.startsWith("soundscapes") && lower.endsWith(".txt")) {
        soundscapeScanned++;
        const txt = readFileSync(full, "utf8");
        if (/soundentry_version|operator_stacks|mixgroups/i.test(txt)) {
          soundscapeIssues.push({ file: rel, reason: "Contains CS:GO soundentry/operator_stacks syntax unsupported in Source 2013" });
        }
      }
    }
  };
  walk(root);
  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    mdlScanned: mdlAudit.mdlScanned,
    mdlV49Count: mdlAudit.mdlV49List.length,
    mdlV49List: mdlAudit.mdlV49List,
    preservedMultiBoneV49Count: mdlAudit.preservedMultiBoneV49List.length,
    preservedMultiBoneV49List: mdlAudit.preservedMultiBoneV49List,
    corruptedModels: mdlAudit.corruptedModels,
    missingModelCompanions: mdlAudit.missingModelCompanions,
    pcfScanned,
    particleIssues,
    soundscapeScanned,
    soundscapeIssues,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Advanced CS:GO VMT Shader Downgrade + Local SteamLibrary VPK Recovery   */
/* -------------------------------------------------------------------------- */

export function downgradeAdvancedCsgoVmt(vmtText) {
  let out = String(vmtText);
  const actions = [];

  if (/^\s*"?Lightmapped_4WayBlend"?/im.test(out)) {
    out = out.replace(/^\s*"?Lightmapped_4WayBlend"?/im, '"WorldVertexTransition"');
    out = out.replace(/^\s*"?\$(?:basetexture[34]|texture[34]_.*|blendsoftness|uvscale[1-4]|detail[34]|bumpmap[34])"?\s+[^\r\n]*[\r\n]*/gim, "");
    actions.push("Lightmapped_4WayBlend->WorldVertexTransition");
  }
  if (/^\s*"?(?:Character|CustomWeapon|WeaponDecal|CS_WeaponDecal)"?/im.test(out)) {
    out = out.replace(/^\s*"?(?:Character|CustomWeapon|WeaponDecal|CS_WeaponDecal)"?/im, '"VertexLitGeneric"');
    actions.push("CSGO_ModelShader->VertexLitGeneric");
  }
  const stripped = out.replace(/^\s*"?\$(?:roughness|tintmasktexture|envmaplightscale|envmaplightscaleminmax|shadowsaturation|shadowsaturationbounds|basealphaenvmapmaskminmaxexp|phongalbedoboost)"?\s+[^\r\n]*[\r\n]*/gim, "");
  if (stripped !== out) {
    out = stripped;
    actions.push("stripped_csgo_shader_params");
  }
  const noWaterLod = out.replace(/"WaterLOD"\s*\{\s*\}/gi, "");
  if (noWaterLod !== out && /"LightmappedGeneric"/i.test(out)) {
    out = noWaterLod;
    actions.push("removed_invalid_WaterLOD_proxy");
  }
  const fixedEnvmap = out.replace(/^(\s*"?\$envmap"?\s+)"?environment maps[\\/][^"\r\n]+"?/gim, '$1"env_cubemap"');
  if (fixedEnvmap !== out) {
    out = fixedEnvmap;
    actions.push("csgo_envmap_to_cubemap");
  }
  // Deduplicate repeated "$envmap" keys within the same VMT block scope (prevents vbsp multiply defined error)
  const blockSeenEnvmap = [false];
  const dedupedLines = [];
  let dedupedAny = false;
  for (const rawLine of out.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/\/\/.*$/, "").trim();
    if (/^"?\$envmap"?\s+/i.test(trimmed)) {
      const top = blockSeenEnvmap.length - 1;
      if (blockSeenEnvmap[top]) {
        dedupedAny = true;
        continue;
      }
      blockSeenEnvmap[top] = true;
    }
    dedupedLines.push(rawLine);
    let inQuotes = false;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === '"' && trimmed[i - 1] !== "\\") inQuotes = !inQuotes;
      else if (!inQuotes) {
        if (ch === "{") blockSeenEnvmap.push(false);
        else if (ch === "}" && blockSeenEnvmap.length > 1) blockSeenEnvmap.pop();
      }
    }
  }
  if (dedupedAny) {
    out = dedupedLines.join("\n");
    actions.push("deduplicated_envmap");
  }
  return { changed: actions.length > 0, actions, vmtText: out };
}

/**
 * Scan standard local SteamLibrary folders for Source 1 `*_dir.vpk` archives
 * (CS:GO, CS:S, HL2, Garry's Mod) and recover any missing asset paths into `outAssetDir`.
 */
export function discoverLocalSteamVpks(extraDirs = []) {
  const candidates = [...extraDirs];
  for (const drive of ["C:", "D:", "E:", "F:"]) {
    const common = `${drive}\\SteamLibrary\\steamapps\\common`;
    if (!existsSync(common)) continue;
    for (const game of ["csgo legacy", "Counter-Strike Global Offensive", "Counter-Strike Source", "GarrysMod", "Half-Life 2"]) {
      const gDir = join(common, game);
      if (existsSync(gDir)) candidates.push(gDir);
    }
  }
  const vpks = new Set();
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    const scanShallow = (d, depth) => {
      if (depth > 2) return;
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, ent.name);
        if (ent.isFile() && ent.name.toLowerCase().endsWith("_dir.vpk")) vpks.add(full);
        else if (ent.isDirectory() && !ent.name.startsWith(".")) scanShallow(full, depth + 1);
      }
    };
    scanShallow(dir, 0);
  }
  return [...vpks];
}

function readCString(buf, pos) {
  let end = pos;
  while (end < buf.length && buf[end] !== 0) end++;
  return { str: buf.toString("utf8", pos, end), next: end + 1 };
}

function extractPathsFromVpk(dirVpkPath, wantedSet, outAssetDir, dryRun) {
  const recovered = [];
  const buf = readFileSync(dirVpkPath);
  if (buf.length < 12 || buf.readUInt32LE(0) !== 0x55aa1234) return recovered;
  const ver = buf.readUInt32LE(4);
  const treeSize = buf.readUInt32LE(8);
  const headerSize = ver === 1 ? 12 : ver === 2 ? 28 : 0;
  if (!headerSize || headerSize + treeSize > buf.length) return recovered;

  const basePrefix = dirVpkPath.slice(0, -"_dir.vpk".length);
  let pos = headerSize;
  const treeEnd = headerSize + treeSize;

  while (pos < treeEnd) {
    const extR = readCString(buf, pos);
    pos = extR.next;
    if (!extR.str) break;
    while (pos < treeEnd) {
      const dirR = readCString(buf, pos);
      pos = dirR.next;
      if (!dirR.str) break;
      while (pos < treeEnd) {
        const fileR = readCString(buf, pos);
        pos = fileR.next;
        if (!fileR.str) break;
        if (pos + 18 > treeEnd) break;
        const preloadBytes = buf.readUInt16LE(pos + 4);
        const archiveIdx = buf.readUInt16LE(pos + 6);
        const entryOff = buf.readUInt32LE(pos + 8);
        const entryLen = buf.readUInt32LE(pos + 12);
        const preloadStart = pos + 18;
        pos = preloadStart + preloadBytes;

        const normDir = dirR.str === " " ? "" : `${dirR.str}/`;
        const fullRel = `${normDir}${fileR.str}.${extR.str}`.replaceAll("\\", "/").toLowerCase();
        if (!wantedSet.has(fullRel)) continue;

        if (!dryRun) {
          const chunks = [];
          if (preloadBytes > 0) chunks.push(buf.subarray(preloadStart, preloadStart + preloadBytes));
          if (entryLen > 0) {
            if (archiveIdx === 0x7fff) {
              const absOff = headerSize + treeSize + entryOff;
              chunks.push(buf.subarray(absOff, absOff + entryLen));
            } else {
              const archPath = `${basePrefix}_${String(archiveIdx).padStart(3, "0")}.vpk`;
              if (!existsSync(archPath)) continue;
              const archBuf = readFileSync(archPath);
              chunks.push(archBuf.subarray(entryOff, entryOff + entryLen));
            }
          }
          const dest = join(resolve(outAssetDir), fullRel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, Buffer.concat(chunks));
        }
        wantedSet.delete(fullRel);
        recovered.push({ path: fullRel, sourceVpk: dirVpkPath });
      }
    }
  }
  return recovered;
}

export function recoverMissingAssetsFromLocalVpks({
  missingPaths = [],
  extraVpkDirs = [],
  outAssetDir,
  dryRun = false,
} = {}) {
  const wanted = new Set(missingPaths.map((p) => String(p).replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase()).filter(Boolean));
  const vpks = discoverLocalSteamVpks(extraVpkDirs);
  const recovered = [];
  for (const vpk of vpks) {
    if (wanted.size === 0) break;
    try {
      recovered.push(...extractPathsFromVpk(vpk, wanted, outAssetDir, dryRun));
    } catch {
      // ignore unreadable archive
    }
  }
  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    searchedVpkCount: vpks.length,
    recoveredCount: recovered.length,
    recovered,
    stillMissing: [...wanted].sort(),
  };
}

const SKYBOX_FACES = ["up", "dn", "lf", "rt", "ft", "bk"];

/**
 * Build a minimal valid uncompressed RGBA8888 VTF v7.2 (4x4, 1 mipmap) filled
 * with a solid RGB color. Used as a deterministic fallback when a map references
 * a CS:GO-only skybox (e.g. `black`) unavailable in the target game's VPKs.
 */
function buildSolidVtf72(r = 0, g = 0, b = 0) {
  const width = 4;
  const height = 4;
  const headerSize = 80;
  const pixelBytes = width * height * 4;
  const buf = Buffer.alloc(headerSize + pixelBytes, 0);
  buf.write("VTF\0", 0, "ascii");
  buf.writeUInt32LE(7, 4);        // version major
  buf.writeUInt32LE(2, 8);        // version minor (7.2 universal Source 1)
  buf.writeUInt32LE(headerSize, 12);
  buf.writeUInt16LE(width, 16);
  buf.writeUInt16LE(height, 18);
  buf.writeUInt32LE(0x0000000C, 20); // CLAMPS | CLAMPT (prevent skybox seams)
  buf.writeUInt16LE(1, 24);       // frames
  buf.writeUInt16LE(0, 26);       // firstFrame
  // reflectivity (32..44)
  buf.writeFloatLE(r / 255, 32);
  buf.writeFloatLE(g / 255, 36);
  buf.writeFloatLE(b / 255, 40);
  buf.writeFloatLE(1.0, 48);      // bumpmapScale
  buf.writeUInt32LE(0, 52);       // IMAGE_FORMAT_RGBA8888 = 0
  buf.writeUInt8(1, 56);          // mipmapCount = 1
  buf.writeUInt32LE(0xFFFFFFFF, 57); // lowResImageFormat = NONE
  buf.writeUInt8(0, 61);          // lowResWidth
  buf.writeUInt8(0, 62);          // lowResHeight
  buf.writeUInt16LE(1, 63);       // depth = 1
  for (let i = 0; i < width * height; i++) {
    const off = headerSize + i * 4;
    buf[off] = r;
    buf[off + 1] = g;
    buf[off + 2] = b;
    buf[off + 3] = 255;
  }
  return buf;
}

const SEMANTIC_SKYBOX_CANDIDATES = {
  night: ["sky_borealis01", "sky_day03_06", "sky_day01_09"],
  sunset: ["sky_day02_06", "sky_day01_08", "sky_wasteland02"],
  desert: ["sky_dust", "sky_wasteland02", "sky_day02_02"],
  overcast: ["sky_day01_04", "sky_day01_05", "sky_day02_01"],
  day: ["sky_day01_01", "sky_day01_06", "sky_day02_03"],
};

export function classifySemanticSkybox(skyname) {
  const lower = String(skyname || "").trim().toLowerCase();
  if (!lower || lower === "black" || lower === "sky_blank" || lower === "white") {
    return { category: "solid", candidates: [] };
  }
  if (lower === "nukeblank") {
    // CS:GO nukeblank relies on CS:GO-only 3D skydome models; in CS:S/GMod map to a real daylight skybox
    return { category: "day", candidates: SEMANTIC_SKYBOX_CANDIDATES.day };
  }
  if (/night|moon|dark|space|star|lunar|midnight|black/.test(lower)) {
    return { category: "night", candidates: SEMANTIC_SKYBOX_CANDIDATES.night };
  }
  if (/sunset|dusk|evening|dawn|orange|red|fire|hell|nether|inferno/.test(lower)) {
    return { category: "sunset", candidates: SEMANTIC_SKYBOX_CANDIDATES.sunset };
  }
  if (/dust|sand|desert|canyon|arid|mirage|anubis/.test(lower)) {
    return { category: "desert", candidates: SEMANTIC_SKYBOX_CANDIDATES.desert };
  }
  if (/fog|mist|rain|storm|overcast|cloud|gray|grey|snow|winter|ice|train|nuke|baggage/.test(lower)) {
    return { category: "overcast", candidates: SEMANTIC_SKYBOX_CANDIDATES.overcast };
  }
  return { category: "day", candidates: SEMANTIC_SKYBOX_CANDIDATES.day };
}

/**
 * Ensure all 6 skybox faces referenced by a VMF's `world.skyname` exist in
 * `assetDir` (or are recovered from local Steam VPKs). When a CS:GO-only skybox
 * is absent from local VPKs:
 *   1. For real skyboxes, maps semantically (day/sunset/night/desert/overcast) to
 *      the closest real 6-face HD skybox available in local CSS/HL2/GMod VPKs and
 *      emits clean alias VMTs referencing its real textures.
 *   2. For explicitly blank/solid skyboxes (`black`, `nukeblank`) or environments
 *      without local Steam VPKs, synthesizes clean 6-face VMTs + VTF v7.2.
 */
function normalizeSkyVtfRel(rawVal) {
  const clean = String(rawVal || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/^materials\//i, "")
    .replace(/\.vtf$/i, "")
    .toLowerCase();
  return clean ? `materials/${clean}.vtf` : null;
}

export function repairSkyVmtMissingBaseTextures(absDir, skyname, extraVpkDirs = [], dryRun = false) {
  const faceEntries = [];
  const missingVtfSet = new Set();

  for (const face of SKYBOX_FACES) {
    const vmtFull = join(absDir, "materials", "skybox", `${skyname}${face}.vmt`);
    if (!existsSync(vmtFull)) continue;
    let raw = "";
    try {
      raw = readFileSync(vmtFull, "utf8");
    } catch {
      continue;
    }
    const stripped = raw.replace(/\/\/[^\r\n]*/g, "");
    const baseM = stripped.match(/"?\$basetexture"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
    const hdrM = stripped.match(/"?\$(?:hdrbasetexture|hdrcompressedtexture)"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
    const baseVal = baseM ? (baseM[1] ?? baseM[2] ?? "").trim() : "";
    const hdrVal = hdrM ? (hdrM[1] ?? hdrM[2] ?? "").trim() : "";
    const baseRel = normalizeSkyVtfRel(baseVal);
    const hdrRel = normalizeSkyVtfRel(hdrVal);
    if (baseRel && !existsSync(join(absDir, baseRel))) {
      missingVtfSet.add(baseRel);
    }
    if (hdrRel && !existsSync(join(absDir, hdrRel))) {
      missingVtfSet.add(hdrRel);
    }
    faceEntries.push({ vmtFull, raw, baseVal, baseRel, hdrVal, hdrRel });
  }

  let recoveredReferencedVtfs = 0;
  if (missingVtfSet.size > 0) {
    const rec = recoverMissingAssetsFromLocalVpks({
      missingPaths: [...missingVtfSet],
      extraVpkDirs,
      outAssetDir: absDir,
      dryRun,
    });
    recoveredReferencedVtfs = rec.recoveredCount || 0;
  }

  let redirectedBaseToHdr = 0;
  for (const entry of faceEntries) {
    if (!entry.baseRel || !entry.hdrVal || !entry.hdrRel) continue;
    if (existsSync(join(absDir, entry.baseRel))) continue;
    if (!existsSync(join(absDir, entry.hdrRel))) continue;
    // Orphan LDR $basetexture in HDR-only CS:GO skybox (e.g. vertigoblue_hdr):
    // redirect $basetexture to the existing HDR texture so GMod never falls back to purple/black.
    const next = entry.raw.replace(
      /^([ \t]*"?\$basetexture"?\s+)(?:"[^"\r\n]+"|[^\s"}]+)/gim,
      `$1"${entry.hdrVal}"`
    );
    if (next !== entry.raw) {
      if (!dryRun) writeFileSync(entry.vmtFull, next, "utf8");
      redirectedBaseToHdr++;
    }
  }

  return { recoveredReferencedVtfs, redirectedBaseToHdr };
}

/**
 * Ensure skybox VMT/VTF assets exist for the VMF's skyname.
 *   1. Exact original skybox from local Steam VPKs (excluding CS:GO nukeblank).
 *   2. Semantic HD fallback skybox from local Steam VPKs.
 *   3. Synthesized clean 6-face VMTs + VTF v7.2 when VPKs are unavailable.
 */
export function ensureSkyboxAssets({
  vmfText,
  assetDir,
  extraVpkDirs = [],
  dryRun = false,
} = {}) {
  const m = String(vmfText || "").match(/"skyname"\s+"([^"]+)"/i);
  const skyname = m ? m[1].trim() : null;
  if (!skyname) {
    return { schema: PORTING_EXTENSIONS_SCHEMA, skyname: null, status: "NO_SKYNAME", recoveredCount: 0, synthesizedFaces: 0 };
  }
  const absDir = resolve(assetDir);
  const missingVmtPaths = [];
  const wantedVpkPaths = [];
  const semanticCheck = classifySemanticSkybox(skyname);
  const isCsgoBlankDome = skyname.toLowerCase() === "nukeblank";
  for (const face of SKYBOX_FACES) {
    const vmtRel = `materials/skybox/${skyname}${face}.vmt`;
    const vmtFull = join(absDir, vmtRel);
    let needsFix = isCsgoBlankDome || !existsSync(vmtFull);
    if (!needsFix && semanticCheck.category !== "solid") {
      try {
        const existingTxt = readFileSync(vmtFull, "utf8");
        if (/_fallback["'\s]/i.test(existingTxt)) needsFix = true;
      } catch { /* ignore */ }
    }
    if (needsFix) {
      missingVmtPaths.push(vmtRel);
      wantedVpkPaths.push(vmtRel, `materials/skybox/${skyname}${face}.vtf`);
    }
  }
  if (missingVmtPaths.length === 0) {
    const repair = repairSkyVmtMissingBaseTextures(absDir, skyname, extraVpkDirs, dryRun);
    return {
      schema: PORTING_EXTENSIONS_SCHEMA,
      skyname,
      status: "ALREADY_PRESENT",
      recoveredCount: repair.recoveredReferencedVtfs,
      redirectedBaseToHdr: repair.redirectedBaseToHdr,
      synthesizedFaces: 0,
    };
  }

  // First try recovering exact original skybox from local Steam VPKs (skip CS:GO nukeblank blank dome)
  const vpkRes = isCsgoBlankDome
    ? { recovered: [], recoveredCount: 0, stillMissing: wantedVpkPaths }
    : recoverMissingAssetsFromLocalVpks({
        missingPaths: wantedVpkPaths,
        extraVpkDirs,
        outAssetDir: absDir,
        dryRun,
      });

  // Check which faces are still missing after exact VPK recovery
  const stillMissingFaces = isCsgoBlankDome
    ? [...SKYBOX_FACES]
    : SKYBOX_FACES.filter((face) => {
        const vmtRel = `materials/skybox/${skyname}${face}.vmt`;
        return !existsSync(join(absDir, vmtRel)) && !vpkRes.recovered.some((r) => r.path === vmtRel.toLowerCase());
      });

  if (stillMissingFaces.length === 0) {
    const repair = repairSkyVmtMissingBaseTextures(absDir, skyname, extraVpkDirs, dryRun);
    return {
      schema: PORTING_EXTENSIONS_SCHEMA,
      skyname,
      status: "RECOVERED_FROM_VPK",
      recoveredCount: vpkRes.recoveredCount + repair.recoveredReferencedVtfs,
      redirectedBaseToHdr: repair.redirectedBaseToHdr,
      synthesizedFaces: 0,
    };
  }

  // Try semantic mapping to a real HD 6-face skybox in local VPKs before falling back to solid color
  const semantic = classifySemanticSkybox(skyname);
  if (semantic.category !== "solid") {
    for (const candidate of semantic.candidates) {
      const candPaths = SKYBOX_FACES.flatMap((face) => [
        `materials/skybox/${candidate}${face}.vmt`,
        `materials/skybox/${candidate}${face}.vtf`,
      ]);
      const probe = recoverMissingAssetsFromLocalVpks({
        missingPaths: candPaths,
        extraVpkDirs,
        outAssetDir: absDir,
        dryRun: true,
      });
      const hasAllVtf = SKYBOX_FACES.every((face) =>
        probe.recovered.some((r) => r.path === `materials/skybox/${candidate}${face}.vtf`)
      );
      if (hasAllVtf) {
        if (!dryRun) {
          recoverMissingAssetsFromLocalVpks({
            missingPaths: candPaths,
            extraVpkDirs,
            outAssetDir: absDir,
            dryRun: false,
          });
          for (const face of stillMissingFaces) {
            const vmtPath = join(absDir, "materials", "skybox", `${skyname}${face}.vmt`);
            mkdirSync(dirname(vmtPath), { recursive: true });
            writeFileSync(
              vmtPath,
              `"UnlitGeneric"\n{\n\t"$basetexture" "skybox/${candidate}${face}"\n\t"$nofog" "1"\n\t"$ignorez" "1"\n}\n`,
              "utf8"
            );
          }
        }
        return {
          schema: PORTING_EXTENSIONS_SCHEMA,
          skyname,
          status: "SEMANTIC_HD_FALLBACK",
          semanticCategory: semantic.category,
          mappedSkybox: candidate,
          recoveredCount: vpkRes.recoveredCount,
          synthesizedFaces: stillMissingFaces.length,
        };
      }
    }
  }

  // Synthesize solid fallback skybox faces for explicitly solid skyboxes or VPK-less environments
  const lower = skyname.toLowerCase();
  const isDark = lower === "black" || lower.includes("black") || lower.includes("night") || lower.includes("dark") || lower.includes("space");
  const rgb = isDark ? [4, 4, 6] : [132, 168, 212];
  const baseTexRel = `skybox/${skyname}_fallback`;
  if (!dryRun) {
    const vtfPath = join(absDir, "materials", `${baseTexRel}.vtf`);
    mkdirSync(dirname(vtfPath), { recursive: true });
    writeFileSync(vtfPath, buildSolidVtf72(rgb[0], rgb[1], rgb[2]));
    for (const face of stillMissingFaces) {
      const vmtPath = join(absDir, "materials", "skybox", `${skyname}${face}.vmt`);
      mkdirSync(dirname(vmtPath), { recursive: true });
      writeFileSync(
        vmtPath,
        `"UnlitGeneric"\n{\n\t"$basetexture" "${baseTexRel}"\n\t"$nofog" "1"\n\t"$ignorez" "1"\n}\n`,
        "utf8"
      );
    }
  }

  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    skyname,
    status: "SYNTHESIZED_FALLBACK",
    recoveredCount: vpkRes.recoveredCount,
    synthesizedFaces: stillMissingFaces.length,
    rgb,
  };
}

/**
 * @deprecated Prefer pointfile-guided in-place leak self-healing (`findSolidIdsNearPointfile` +
 * `promoteFuncDetailSolidsToWorld` / `convertWorldClipSolidsToNodraw`) over wrapping the entire
 * map in a giant skybox shell (which destroys VIS optimization and bloats lightmaps).
 * Kept exported strictly for backward compatibility with existing callers/tests.
 */
export function sealLeakingVmfWithSkyboxShell(vmfText, {
  padding = 128,
  wallThickness = 32,
  material = "TOOLS/TOOLSSKYBOX",
} = {}) {
  const text = String(vmfText || "");
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const m of text.matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)) {
    const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  for (const m of text.matchAll(/"origin"\s+"(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)"/g)) {
    const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    throw new Error("SEAL_VMF_NO_BOUNDS: Cannot determine VMF bounds for skybox shell");
  }

  let maxId = 100000;
  for (const m of text.matchAll(/"id"\s+"(\d+)"/g)) {
    const id = Number(m[1]);
    if (id > maxId) maxId = id;
  }
  const nextId = () => String(++maxId);

  const clamp = (v) => Math.max(-16000, Math.min(16000, Math.round(v)));
  const x0 = clamp(minX - padding), x1 = clamp(maxX + padding);
  const y0 = clamp(minY - padding), y1 = clamp(maxY + padding);
  const z0 = clamp(minZ - padding), z1 = clamp(maxZ + padding);
  const t = Math.max(16, Math.round(wallThickness));

  const boxSolid = (ax, ay, az, bx, by, bz) => {
    const sid = nextId();
    const faces = [
      // top (+Z)
      [`(${ax} ${by} ${bz}) (${bx} ${by} ${bz}) (${bx} ${ay} ${bz})`, "[1 0 0 0] 0.25", "[0 -1 0 0] 0.25"],
      // bottom (-Z)
      [`(${ax} ${ay} ${az}) (${bx} ${ay} ${az}) (${bx} ${by} ${az})`, "[1 0 0 0] 0.25", "[0 -1 0 0] 0.25"],
      // west (-X)
      [`(${ax} ${by} ${bz}) (${ax} ${ay} ${bz}) (${ax} ${ay} ${az})`, "[0 1 0 0] 0.25", "[0 0 -1 0] 0.25"],
      // east (+X)
      [`(${bx} ${by} ${az}) (${bx} ${ay} ${az}) (${bx} ${ay} ${bz})`, "[0 1 0 0] 0.25", "[0 0 -1 0] 0.25"],
      // north (+Y)
      [`(${bx} ${by} ${bz}) (${ax} ${by} ${bz}) (${ax} ${by} ${az})`, "[1 0 0 0] 0.25", "[0 0 -1 0] 0.25"],
      // south (-Y)
      [`(${bx} ${ay} ${az}) (${ax} ${ay} ${az}) (${ax} ${ay} ${bz})`, "[1 0 0 0] 0.25", "[0 0 -1 0] 0.25"],
    ];
    const sideBlocks = faces.map(([plane, u, v]) => [
      `\t\tside`,
      `\t\t{`,
      `\t\t\t"id" "${nextId()}"`,
      `\t\t\t"plane" "${plane}"`,
      `\t\t\t"material" "${material}"`,
      `\t\t\t"uaxis" "${u}"`,
      `\t\t\t"vaxis" "${v}"`,
      `\t\t\t"rotation" "0"`,
      `\t\t\t"lightmapscale" "16"`,
      `\t\t\t"smoothing_groups" "0"`,
      `\t\t}`,
    ].join("\n")).join("\n");
    return `\tsolid\n\t{\n\t\t"id" "${sid}"\n${sideBlocks}\n\t}`;
  };

  const walls = [
    boxSolid(x0 - t, y0 - t, z0 - t, x1 + t, y1 + t, z0), // floor
    boxSolid(x0 - t, y0 - t, z1, x1 + t, y1 + t, z1 + t), // ceiling
    boxSolid(x0 - t, y0 - t, z0, x0, y1 + t, z1),         // west
    boxSolid(x1, y0 - t, z0, x1 + t, y1 + t, z1),         // east
    boxSolid(x0, y0 - t, z0, x1, y0, z1),                 // south
    boxSolid(x0, y1, z0, x1, y1 + t, z1),                 // north
  ].join("\n");

  // Locate closing brace of top-level `world { ... }` block (ignoring braces inside quoted values)
  const worldMatch = text.match(/(?:^|\r?\n)world\s*\{/);
  if (!worldMatch) {
    throw new Error("SEAL_VMF_NO_WORLD: Cannot locate world block in VMF");
  }
  let depth = 0;
  let inQuotes = false;
  let worldCloseIdx = -1;
  for (let i = text.indexOf("{", worldMatch.index); i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (text[i - 1] !== "\\") inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        worldCloseIdx = i;
        break;
      }
    }
  }
  if (worldCloseIdx < 0) {
    throw new Error("SEAL_VMF_UNCLOSED_WORLD: Malformed world block in VMF");
  }

  const outText = text.slice(0, worldCloseIdx) + "\n" + walls + "\n" + text.slice(worldCloseIdx);
  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    addedSolids: 6,
    bounds: { x0, x1, y0, y1, z0, z1, wallThickness: t },
    vmfText: outText,
  };
}

const NEVER_DETAIL_MAT_RE = /(?:skybox|areaportal|toolshint|toolsskip|occluder|water|lava|slime|invisibleladder|playerclip|toolsclip|trigger)/i;

/**
 * Demote strictly-interior, small/slender decorative `world` solids into a
 * `func_detail` entity so `vvis` runs full default-range PortalFlow quickly
 * without ever needing short-range `-radius_override` sightline truncation.
 *
 * Strictly preserves:
 *   - outer-hull sealing solids (within `outerMargin` of global world AABB)
 *   - displacement solids (`dispinfo`)
 *   - skybox, areaportal, hint/skip, occluder, water/lava, ladder, and clip brushes
 *   - large structural walls/floors/ceilings
 */
export function demoteDecorativeWorldSolidsToFuncDetail(vmfText, {
  maxCubeDim = 128,
  slenderMinorDim = 64,
  slenderMajorDim = 256,
  outerMargin = 64,
  skipNodrawFacing = true,
  excludeSolidIds = [],
} = {}) {
  const excludeSet = new Set((excludeSolidIds || []).map((id) => String(id)));
  const text = String(vmfText || "");
  const worldMatch = text.match(/(?:^|\r?\n)world\s*\{/);
  if (!worldMatch) {
    throw new Error("DETAIL_DEMOTE_NO_WORLD: Cannot locate world block in VMF");
  }
  const worldOpenIdx = text.indexOf("{", worldMatch.index);

  // Scan top-level children of `world { ... }` (quote-aware) to locate every `solid { ... }` span
  let depth = 0;
  let inQuotes = false;
  let worldCloseIdx = -1;
  const solidSpans = [];
  let pendingSolidStart = -1;

  for (let i = worldOpenIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (text[i - 1] !== "\\") inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "{") {
      if (depth === 1) {
        // Check if keyword immediately preceding `{` is `solid`
        const prefix = text.slice(Math.max(worldOpenIdx, i - 24), i);
        const sm = /(?:^|\r?\n)([ \t]*solid)\s*$/.exec(prefix);
        if (sm) {
          pendingSolidStart = Math.max(worldOpenIdx, i - 24) + sm.index + (sm[0].startsWith("\r") || sm[0].startsWith("\n") ? (sm[0].startsWith("\r\n") ? 2 : 1) : 0);
        }
      }
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 1 && pendingSolidStart >= 0) {
        let end = i + 1;
        if (text[end] === "\r" && text[end + 1] === "\n") end += 2;
        else if (text[end] === "\n") end += 1;
        solidSpans.push({ start: pendingSolidStart, end });
        pendingSolidStart = -1;
      } else if (depth === 0) {
        worldCloseIdx = i;
        break;
      }
    }
  }
  if (worldCloseIdx < 0) {
    throw new Error("DETAIL_DEMOTE_UNCLOSED_WORLD: Malformed world block in VMF");
  }

  // Measure each solid's AABB and global world hull
  let gMinX = Infinity, gMinY = Infinity, gMinZ = Infinity;
  let gMaxX = -Infinity, gMaxY = -Infinity, gMaxZ = -Infinity;
  const analyzed = solidSpans.map((sp) => {
    const raw = text.slice(sp.start, sp.end);
    const idMatch = raw.match(/"id"\s+"(\d+)"/);
    const solidId = idMatch ? idMatch[1] : "";
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const hasDisp = /\bdispinfo\b/i.test(raw);
    let hasProtectedMat = false;
    let hasNodrawMat = false;
    for (const mm of raw.matchAll(/"material"\s+"([^"]+)"/gi)) {
      if (NEVER_DETAIL_MAT_RE.test(mm[1])) {
        hasProtectedMat = true;
        break;
      }
      if (mm[1].toUpperCase() === "TOOLS/TOOLSNODRAW") {
        hasNodrawMat = true;
      }
    }
    for (const pm of raw.matchAll(/"plane"\s+"([^"]+)"/gi)) {
      for (const pt of pm[1].matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)) {
        const x = Number(pt[1]), y = Number(pt[2]), z = Number(pt[3]);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
    if (Number.isFinite(minX)) {
      if (minX < gMinX) gMinX = minX; if (maxX > gMaxX) gMaxX = maxX;
      if (minY < gMinY) gMinY = minY; if (maxY > gMaxY) gMaxY = maxY;
      if (minZ < gMinZ) gMinZ = minZ; if (maxZ > gMaxZ) gMaxZ = maxZ;
    }
    return { ...sp, solidId, raw, minX, minY, minZ, maxX, maxY, maxZ, hasDisp, hasProtectedMat, hasNodrawMat };
  });

  const demoted = [];
  for (const s of analyzed) {
    if (s.hasDisp || s.hasProtectedMat || !Number.isFinite(s.minX)) continue;
    if (skipNodrawFacing && s.hasNodrawMat) continue;
    if (s.solidId && excludeSet.has(s.solidId)) continue;
    const touchesOuterHull =
      s.minX <= gMinX + outerMargin || s.maxX >= gMaxX - outerMargin ||
      s.minY <= gMinY + outerMargin || s.maxY >= gMaxY - outerMargin ||
      s.minZ <= gMinZ + outerMargin || s.maxZ >= gMaxZ - outerMargin;
    if (touchesOuterHull) continue;

    const dims = [s.maxX - s.minX, s.maxY - s.minY, s.maxZ - s.minZ].sort((a, b) => a - b);
    const isSmallCube = dims[2] <= maxCubeDim;
    const isSlenderDecor = dims[1] <= slenderMinorDim && dims[2] <= slenderMajorDim;
    if (isSmallCube || isSlenderDecor) {
      demoted.push(s);
    }
  }

  if (demoted.length === 0) {
    return {
      schema: PORTING_EXTENSIONS_SCHEMA,
      totalWorldSolids: analyzed.length,
      demotedCount: 0,
      demotedSolidIds: [],
      remainingWorldSolids: analyzed.length,
      vmfText: text,
    };
  }

  // Find max VMF id for the new func_detail entity
  let maxId = 100000;
  for (const m of text.matchAll(/"id"\s+"(\d+)"/g)) {
    const id = Number(m[1]);
    if (id > maxId) maxId = id;
  }

  // Remove demoted solids from `world` (reverse order to keep offsets valid)
  let out = text;
  for (let i = demoted.length - 1; i >= 0; i--) {
    out = out.slice(0, demoted[i].start) + out.slice(demoted[i].end);
  }

  const funcDetailBlock = [
    `entity`,
    `{`,
    `\t"id" "${++maxId}"`,
    `\t"classname" "func_detail"`,
    demoted.map((s) => s.raw.trimEnd()).join("\n"),
    `}`,
    ``,
  ].join("\n");

  out = out.trimEnd() + "\n" + funcDetailBlock;

  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    totalWorldSolids: analyzed.length,
    demotedCount: demoted.length,
    demotedSolidIds: demoted.map((s) => s.solidId).filter(Boolean),
    remainingWorldSolids: analyzed.length - demoted.length,
    vmfText: out,
  };
}

function segmentIntersectsAabb(ax, ay, az, bx, by, bz, minX, minY, minZ, maxX, maxY, maxZ) {
  let tmin = 0;
  let tmax = 1;
  const axes = [
    [ax, bx - ax, minX, maxX],
    [ay, by - ay, minY, maxY],
    [az, bz - az, minZ, maxZ],
  ];
  for (const [p0, d, lo, hi] of axes) {
    if (Math.abs(d) < 1e-8) {
      if (p0 < lo || p0 > hi) return false;
    } else {
      let t1 = (lo - p0) / d;
      let t2 = (hi - p0) / d;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      if (t1 > tmin) tmin = t1;
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return false;
    }
  }
  return true;
}

function scanMatchingBraceEnd(text, openBraceIdx) {
  let depth = 0;
  let inQuotes = false;
  for (let i = openBraceIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' && text[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
  }
  return -1;
}

function scanVmfBlockSpans(text, blockName, startOffset = 0, endOffset = text.length) {
  const blocks = [];
  const re = new RegExp(`(?:^|\\r?\\n)([ \\t]*)${blockName}\\r?\\n[ \\t]*\\{`, "g");
  re.lastIndex = startOffset;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index >= endOffset) break;
    const leadNl = text[m.index] === "\r" ? 2 : text[m.index] === "\n" ? 1 : 0;
    const start = m.index + leadNl;
    const openIdx = text.indexOf("{", start);
    if (openIdx < 0 || openIdx >= endOffset) break;
    const end = scanMatchingBraceEnd(text, openIdx);
    if (end > openIdx && end <= endOffset) {
      blocks.push({ start, openIdx, end, raw: text.slice(start, end) });
      re.lastIndex = end;
    }
  }
  return blocks;
}

/**
 * Given a VMF and a VBSP `.lin` leak pointfile, locate candidate solid IDs whose
 * AABB (expanded by `radius`) intersects any leak polyline segment.
 * Uses quote-aware brace-depth scanning (immune to nested `dispinfo`/`editor` blocks).
 */
export function findSolidIdsNearPointfile(vmfText, pointfileText, {
  candidateSolidIds = null,
  radius = 24,
} = {}) {
  const pts = [];
  for (const line of String(pointfileText || "").split(/\r?\n/)) {
    const m = line.trim().match(/^(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)$/);
    if (m) pts.push([Number(m[1]), Number(m[2]), Number(m[3])]);
  }
  if (pts.length < 2) return [];
  const candSet = candidateSolidIds ? new Set(candidateSolidIds.map(String)) : null;

  const hits = [];
  const text = String(vmfText || "");
  const solidBlocks = scanVmfBlockSpans(text, "solid");
  for (const sb of solidBlocks) {
    const body = sb.raw;
    const idm = body.match(/"id"\s+"(\d+)"/);
    const sid = idm ? idm[1] : "";
    if (!sid || (candSet && !candSet.has(sid))) continue;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const pm of body.matchAll(/"plane"\s+"([^"]+)"/g)) {
      for (const pt of pm[1].matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)) {
        const x = Number(pt[1]), y = Number(pt[2]), z = Number(pt[3]);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
    if (!Number.isFinite(minX)) continue;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      if (segmentIntersectsAabb(
        a[0], a[1], a[2], b[0], b[1], b[2],
        minX - radius, minY - radius, minZ - radius,
        maxX + radius, maxY + radius, maxZ + radius
      )) {
        hits.push(sid);
        break;
      }
    }
  }
  return hits;
}

/**
 * In-place promote specific `solid` blocks from `func_detail` entities back into
 * `world {}` without re-running demotion (preserves downstream VMF optimizations
 * such as `mergeStaticFuncIllusionaries`).
 */
export function promoteFuncDetailSolidsToWorld(vmfText, solidIds = []) {
  const text = String(vmfText || "");
  const targetSet = new Set(solidIds.map(String));
  if (targetSet.size === 0) {
    return { vmfText: text, promotedIds: [], removedEmptyEntities: 0 };
  }
  const worldBlocks = scanVmfBlockSpans(text, "world");
  if (worldBlocks.length === 0) {
    return { vmfText: text, promotedIds: [], removedEmptyEntities: 0 };
  }
  const worldBlock = worldBlocks[0];
  const entities = scanVmfBlockSpans(text, "entity");
  const promotedSolids = [];
  const promotedIds = [];
  const edits = [];
  let removedEmptyEntities = 0;

  for (const ent of entities) {
    if (!/"classname"\s+"func_detail"/i.test(ent.raw)) continue;
    const solids = scanVmfBlockSpans(text, "solid", ent.openIdx + 1, ent.end - 1);
    const matched = [];
    for (const s of solids) {
      const idm = s.raw.match(/"id"\s+"(\d+)"/);
      const sid = idm ? idm[1] : "";
      if (sid && targetSet.has(sid)) {
        matched.push({ ...s, sid });
      }
    }
    if (matched.length === 0) continue;
    for (const m of matched) {
      promotedIds.push(m.sid);
      promotedSolids.push(m.raw.trimEnd());
    }
    if (matched.length === solids.length) {
      edits.push({ start: ent.start, end: ent.end, replacement: "" });
      removedEmptyEntities++;
    } else {
      for (const m of matched) {
        let rmStart = m.start;
        if (rmStart > 0 && text[rmStart - 1] === "\n") rmStart--;
        if (rmStart > 0 && text[rmStart - 1] === "\r") rmStart--;
        edits.push({ start: rmStart, end: m.end, replacement: "" });
      }
    }
  }

  if (promotedIds.length === 0) {
    return { vmfText: text, promotedIds: [], removedEmptyEntities: 0 };
  }

  const insertPos = worldBlock.end - 1;
  edits.push({
    start: insertPos,
    end: insertPos,
    replacement: "\n" + promotedSolids.join("\n") + "\n",
  });
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return { vmfText: out, promotedIds, removedEmptyEntities };
}

/**
 * In-place convert world-owned (non-entity) pure `TOOLS/*CLIP*` solids touching
 * a VBSP leak pointfile into `TOOLS/TOOLSNODRAW` so they seal the world hull
 * without affecting brush entities or triggers.
 */
export function convertWorldClipSolidsToNodraw(vmfText, solidIds = []) {
  const text = String(vmfText || "");
  const targetSet = new Set(solidIds.map(String));
  if (targetSet.size === 0) {
    return { vmfText: text, convertedIds: [] };
  }
  const worldBlocks = scanVmfBlockSpans(text, "world");
  if (worldBlocks.length === 0) {
    return { vmfText: text, convertedIds: [] };
  }
  const worldBlock = worldBlocks[0];
  const worldSolids = scanVmfBlockSpans(text, "solid", worldBlock.openIdx + 1, worldBlock.end - 1);
  const edits = [];
  const convertedIds = [];

  for (const s of worldSolids) {
    const idm = s.raw.match(/"id"\s+"(\d+)"/);
    const sid = idm ? idm[1] : "";
    if (!sid || !targetSet.has(sid)) continue;
    const mats = [...s.raw.matchAll(/"material"\s+"([^"]+)"/gi)].map((m) => m[1].trim().toUpperCase());
    if (mats.length === 0) continue;
    const allPureClip = mats.every((mat) => /^TOOLS\/TOOLS(?:PLAYER|NPC|GRENADE)?CLIP$/i.test(mat));
    if (!allPureClip) continue;
    const replaced = s.raw.replace(/"material"\s+"TOOLS\/TOOLS(?:PLAYER|NPC|GRENADE)?CLIP"/gi, '"material" "TOOLS/TOOLSNODRAW"');
    if (replaced !== s.raw) {
      edits.push({ start: s.start, end: s.end, replacement: replaced });
      convertedIds.push(sid);
    }
  }

  if (edits.length === 0) {
    return { vmfText: text, convertedIds: [] };
  }
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return { vmfText: out, convertedIds };
}

const VMT_TEX_KEY_RE = /^\s*"?\$(?:basetexture2?|texture2|bumpmap2?|envmapmask|detail|normalmap|selfillummask|blendmodulatetexture|refracttinttexture|phongexponenttexture|lightwarptexture|ambientoccltexture|masks1|masks2)"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gim;
const VMT_INCLUDE_KEY_RE = /^\s*"?(?:include|\$fallbackmaterial|\$bottommaterial)"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/gim;

function listVpkEntrySet(dirVpkPath) {
  const entries = new Set();
  const buf = readFileSync(dirVpkPath);
  if (buf.length < 12 || buf.readUInt32LE(0) !== 0x55aa1234) return entries;
  const ver = buf.readUInt32LE(4);
  const treeSize = buf.readUInt32LE(8);
  const headerSize = ver === 1 ? 12 : ver === 2 ? 28 : 0;
  if (!headerSize || headerSize + treeSize > buf.length) return entries;
  let pos = headerSize;
  const treeEnd = headerSize + treeSize;
  while (pos < treeEnd) {
    const extR = readCString(buf, pos);
    pos = extR.next;
    if (!extR.str) break;
    const ext = extR.str.trim();
    while (pos < treeEnd) {
      const dirR = readCString(buf, pos);
      pos = dirR.next;
      if (!dirR.str) break;
      const dir = dirR.str.trim();
      while (pos < treeEnd) {
        const fileR = readCString(buf, pos);
        pos = fileR.next;
        if (!fileR.str) break;
        if (pos + 18 > treeEnd) break;
        const preloadBytes = buf.readUInt16LE(pos + 4);
        pos += 18 + preloadBytes;
        const rel = (dir && dir !== " " ? `${dir}/` : "") + fileR.str + (ext && ext !== " " ? `.${ext}` : "");
        entries.add(rel.replaceAll("\\", "/").toLowerCase());
      }
    }
  }
  return entries;
}

function extractVmtReferencedAssets(vmtText) {
  const vmts = [];
  const vtfs = [];
  const text = String(vmtText || "");
  for (const m of text.matchAll(VMT_TEX_KEY_RE)) {
    const raw = (m[1] ?? m[2] ?? "").trim().replaceAll("\\", "/").replace(/^\/+/, "").replace(/^materials\//i, "").replace(/\.vtf$/i, "").toLowerCase();
    if (raw && !raw.startsWith("_rt_") && raw !== "env_cubemap") vtfs.push(`materials/${raw}.vtf`);
  }
  for (const m of text.matchAll(VMT_INCLUDE_KEY_RE)) {
    const raw = (m[1] ?? m[2] ?? "").trim().replaceAll("\\", "/").replace(/^\/+/, "").replace(/^materials\//i, "").replace(/\.vmt$/i, "").toLowerCase();
    if (raw) vmts.push(`materials/${raw}.vmt`);
  }
  return { vmts, vtfs };
}

/**
 * Audit every non-tool material referenced by a VMF against `assetDir` and the
 * target game's VPKs (GMod/HL2/CS:S), then recursively extract any missing
 * CS:GO stock `.vmt` and referenced `.vtf` textures from local source VPKs
 * (e.g. `csgo legacy/csgo/pak01_dir.vpk`) so no purple-black checkerboards ship.
 */
export function auditAndRecoverMissingMapMaterials({
  vmfText = "",
  assetDir,
  targetVpks = null,
  sourceVpks = null,
  extraVpkDirs = [],
  dryRun = false,
} = {}) {
  const allVpks = discoverLocalSteamVpks(extraVpkDirs);
  const tgtVpks = targetVpks ?? allVpks.filter((p) => /garrysmod|half-life 2|counter-strike source/i.test(p));
  const srcVpks = sourceVpks ?? allVpks.filter((p) => /csgo legacy|counter-strike global offensive|counter-strike source/i.test(p));

  const targetEntries = new Set();
  for (const vp of tgtVpks) {
    if (!existsSync(vp)) continue;
    try {
      for (const k of listVpkEntrySet(vp)) targetEntries.add(k);
    } catch { /* ignore unreadable vpk */ }
  }

  const mats = new Set();
  for (const m of String(vmfText || "").matchAll(/"material"\s+"([^"]+)"/gi)) {
    const mat = m[1].trim().replaceAll("\\", "/").toLowerCase();
    if (!mat || /^\d+$/.test(mat) || mat.startsWith("tools/")) continue;
    mats.add(mat);
  }

  const hasInAssetOrTarget = (rel) => {
    const norm = rel.replaceAll("\\", "/").toLowerCase();
    return (assetDir && existsSync(join(assetDir, norm))) || targetEntries.has(norm);
  };

  const missingVmts = new Set();
  for (const mat of mats) {
    const rel = `materials/${mat}.vmt`;
    if (!hasInAssetOrTarget(rel)) missingVmts.add(rel);
  }
  const missingBefore = [...missingVmts].sort();
  const recoveredFiles = [];
  const recoveredMaterials = new Set();
  const visitedVmts = new Set();

  // Also inspect already-existing VMTs in assetDir so missing referenced VTFs/includes get recovered
  const existingWantVtfs = new Set();
  const existingNextVmts = new Set();
  if (assetDir) {
    for (const mat of mats) {
      const rel = `materials/${mat}.vmt`;
      if (missingVmts.has(rel)) continue;
      const localVmt = join(assetDir, rel);
      if (!existsSync(localVmt)) continue;
      visitedVmts.add(rel);
      const refs = extractVmtReferencedAssets(readFileSync(localVmt, "utf8"));
      for (const iv of refs.vmts) if (!visitedVmts.has(iv) && !hasInAssetOrTarget(iv)) existingNextVmts.add(iv);
      for (const tf of refs.vtfs) if (!hasInAssetOrTarget(tf)) existingWantVtfs.add(tf);
    }
  }
  if (existingWantVtfs.size > 0) {
    for (const vp of srcVpks) {
      if (existingWantVtfs.size === 0 || !existsSync(vp)) break;
      try {
        recoveredFiles.push(...extractPathsFromVpk(vp, existingWantVtfs, assetDir, dryRun));
      } catch { /* ignore */ }
    }
  }

  let frontierVmts = new Set([...missingVmts, ...existingNextVmts]);
  for (let depth = 0; depth < 4 && frontierVmts.size > 0; depth++) {
    const wantVmts = new Set([...frontierVmts].filter((v) => !visitedVmts.has(v) && !hasInAssetOrTarget(v)));
    if (wantVmts.size === 0) break;
    for (const v of wantVmts) visitedVmts.add(v);

    const extractedNow = [];
    for (const vp of srcVpks) {
      if (wantVmts.size === 0 || !existsSync(vp)) break;
      try {
        extractedNow.push(...extractPathsFromVpk(vp, wantVmts, assetDir, dryRun));
      } catch { /* ignore */ }
    }
    for (const r of extractedNow) {
      recoveredFiles.push(r);
      recoveredMaterials.add(r.path);
    }

    const nextVmts = new Set();
    const wantVtfs = new Set();
    if (!dryRun && assetDir) {
      for (const r of extractedNow) {
        const full = join(assetDir, r.path);
        if (!existsSync(full)) continue;
        const refs = extractVmtReferencedAssets(readFileSync(full, "utf8"));
        for (const iv of refs.vmts) if (!visitedVmts.has(iv) && !hasInAssetOrTarget(iv)) nextVmts.add(iv);
        for (const tf of refs.vtfs) if (!hasInAssetOrTarget(tf)) wantVtfs.add(tf);
      }
    }
    if (wantVtfs.size > 0) {
      for (const vp of srcVpks) {
        if (wantVtfs.size === 0 || !existsSync(vp)) break;
        try {
          recoveredFiles.push(...extractPathsFromVpk(vp, wantVtfs, assetDir, dryRun));
        } catch { /* ignore */ }
      }
    }
    frontierVmts = nextVmts;
  }

  const stillMissing = missingBefore.filter((rel) => !recoveredMaterials.has(rel) && !hasInAssetOrTarget(rel));
  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    totalReferenced: mats.size,
    missingBefore,
    recoveredMaterials: [...recoveredMaterials].sort(),
    recoveredFileCount: recoveredFiles.length,
    stillMissing,
    ok: stillMissing.length === 0,
  };
}

/* -------------------------------------------------------------------------- */
/* 9. VTF v7.5 -> v7.4 Downgrade (delegated to ./formats/vtf.mjs)             */
/*    & Strict Zero-Missing Asset Gate (W2)                                   */
/* -------------------------------------------------------------------------- */

/**
 * Strict Zero-Missing Asset & Skybox Gate (W2).
 * Verifies skybox 6 faces, brush materials, referenced VTFs, models, MDL studio
 * versions (<49), and VTF versions (<=7.4) against an ordered asset resolver.
 * Returns `ok: false` if ANY missing or incompatible asset remains.
 */
export function enforceStrictAssetGate({
  vmfText,
  resolveAsset,
  vtfBuffers = [],
  downgradeLedger = [],
} = {}) {
  const text = String(vmfText || "");
  const skyMatch = text.match(/"skyname"\s+"([^"]+)"/i);
  const skyname = skyMatch ? skyMatch[1].trim() : "";

  const missingSkyFaces = [];
  const missingSkyVtfs = [];
  const missingVmts = [];
  const missingVtfs = [];
  const missingModels = [];
  const v49Models = [];
  const preservedMultiBoneV49Models = [];
  const incompatibleVtfs = [];

  const IGNORED_VTF = new Set([
    "materials/animatedtextureframenumvar.vtf",
    "materials/_rt_camera.vtf",
    "materials/_rt_waterreflection.vtf",
    "materials/_rt_waterrefraction.vtf",
  ]);

  if (skyname) {
    for (const face of SKYBOX_FACES) {
      const vmtPath = `materials/skybox/${skyname.toLowerCase()}${face}.vmt`;
      const hit = resolveAsset(vmtPath);
      if (!hit?.found) {
        missingSkyFaces.push(vmtPath);
      } else if (hit.content) {
        const refs = extractVmtReferencedAssets(Buffer.from(hit.content).toString("latin1"));
        for (const vtf of refs.vtfs) {
          if (IGNORED_VTF.has(vtf)) continue;
          const vHit = resolveAsset(vtf);
          if (!vHit?.found) missingSkyVtfs.push(vtf);
        }
      }
    }
  }

  const matSet = new Set();
  for (const m of text.matchAll(/"material"\s+"([^"]+)"/gi)) {
    const raw = m[1].trim().replaceAll("\\", "/").toLowerCase();
    if (!raw || /^\d+$/.test(raw) || raw.startsWith("tools/")) continue;
    matSet.add(raw);
  }
  const checkedVtf = new Set();
  for (const mat of matSet) {
    const vmtPath = `materials/${mat}.vmt`;
    const hit = resolveAsset(vmtPath);
    if (!hit?.found) {
      missingVmts.push(vmtPath);
      continue;
    }
    if (hit.content) {
      const refs = extractVmtReferencedAssets(Buffer.from(hit.content).toString("latin1"));
      for (const vtf of refs.vtfs) {
        if (IGNORED_VTF.has(vtf) || checkedVtf.has(vtf)) continue;
        checkedVtf.add(vtf);
        const vHit = resolveAsset(vtf);
        if (!vHit?.found) {
          missingVtfs.push({ path: vtf, fromVmt: vmtPath });
        } else if (vHit.content && isVtf75IncompatibleForGmod(vHit.content)) {
          const b = Buffer.from(vHit.content);
          const maj = b.readUInt32LE(4), min = b.readUInt32LE(8);
          incompatibleVtfs.push({ path: vtf, version: `${maj}.${min}` });
        }
      }
    }
  }

  const mdlSet = new Set();
  for (const m of text.matchAll(/"model"\s+"([^"]+\.mdl)"/gi)) {
    mdlSet.add(m[1].trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase());
  }
  for (const mdl of mdlSet) {
    const hit = resolveAsset(mdl);
    if (!hit?.found) {
      missingModels.push(mdl);
    } else if (hit.content && hit.content.length >= 8 && Buffer.from(hit.content).toString("ascii", 0, 4) === "IDST") {
      const mdlBuf = Buffer.from(hit.content);
      const ver = mdlBuf.readInt32LE(4);
      if (ver >= 49) {
        const hdr = inspectMdlHeader(mdlBuf);
        if (isMultiBoneV49Mdl(hdr)) {
          preservedMultiBoneV49Models.push({ path: mdl, version: ver, numBones: hdr.numBones });
        } else {
          v49Models.push({ path: mdl, version: ver, numBones: hdr.numBones });
        }
      }
    }
  }

  const seenIncompatible = new Set(incompatibleVtfs.map((x) => x.path.toLowerCase()));
  for (const item of vtfBuffers) {
    const b = Buffer.from(item.content || []);
    if (isVtf75IncompatibleForGmod(b)) {
      const pKey = String(item.path || "").toLowerCase();
      if (!seenIncompatible.has(pKey)) {
        seenIncompatible.add(pKey);
        const maj = b.readUInt32LE(4), min = b.readUInt32LE(8);
        incompatibleVtfs.push({ path: item.path, version: `${maj}.${min}` });
      }
    }
  }

  const blockerCount =
    missingSkyFaces.length +
    missingSkyVtfs.length +
    missingVmts.length +
    missingVtfs.length +
    missingModels.length +
    v49Models.length +
    incompatibleVtfs.length;

  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    ok: blockerCount === 0,
    blockerCount,
    skyname,
    missingSkyFaces,
    missingSkyVtfs,
    missingVmts,
    missingVtfs,
    missingModels,
    v49Models,
    preservedMultiBoneV49Models,
    incompatibleVtfs,
    downgradeLedger: [...downgradeLedger],
  };
}

/* -------------------------------------------------------------------------- */
/* 10. Original CS:GO v49 Static Model Direct Porting (v49 -> v48 + VMT/VTF)  */
/* -------------------------------------------------------------------------- */

function parseMdlMaterialsQuick(buf) {
  if (!buf || buf.length < 408 || buf.toString("ascii", 0, 4) !== "IDST") return { cdDirs: [], texNames: [] };
  const count = buf.readInt32LE(204), texIdx = buf.readInt32LE(208);
  const cdCount = buf.readInt32LE(212), cdIdx = buf.readInt32LE(216);
  const readStr = (at) => {
    if (at < 0 || at >= buf.length) return "";
    let end = at;
    while (end < buf.length && buf[end] !== 0) end++;
    return buf.toString("latin1", at, end);
  };
  const cdDirs = [];
  if (cdCount > 0 && cdCount <= 32 && cdIdx >= 408 && cdIdx + cdCount * 4 <= buf.length) {
    for (let i = 0; i < cdCount; i++) {
      const s = readStr(buf.readInt32LE(cdIdx + i * 4)).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
      if (s) cdDirs.push(s + "/");
    }
  }
  const texNames = [];
  if (count > 0 && count <= 256 && texIdx >= 408 && texIdx + count * 64 <= buf.length) {
    for (let i = 0; i < count; i++) {
      const base = texIdx + i * 64;
      const name = readStr(base + buf.readInt32LE(base)).replaceAll("\\", "/").replace(/^\/+/, "");
      if (name) texNames.push(name);
    }
  }
  return { cdDirs, texNames };
}

export function recoverMdlMaterials(mdlBuf, {
  resolveCsgoAsset,
  resolveTargetAsset = null,
  outAssetDir = null,
  dryRun = false,
} = {}) {
  const { cdDirs, texNames } = parseMdlMaterialsQuick(mdlBuf);
  const dirsToTry = [...new Set([...(cdDirs.includes("") ? cdDirs : [...cdDirs, ""]), "models/"])];
  const extractedMats = [];
  const missingMats = [];
  const written = [];
  const seenVmts = new Set();
  const seenVtfs = new Set();
  const absOut = outAssetDir ? resolve(outAssetDir) : null;

  const writeOut = (rel, data) => {
    if (!dryRun && absOut) {
      const dst = join(absOut, rel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, data);
    }
    written.push(rel);
  };

  const inspectVmtRefs = (vmtText, depth) => {
    const refs = extractVmtReferencedAssets(vmtText);
    for (const incVmt of refs.vmts) {
      const normInc = incVmt.replace(/\/+/g, "/").toLowerCase();
      if (seenVmts.has(normInc)) continue;
      const incOnDisk = absOut && existsSync(join(absOut, normInc));
      if (incOnDisk) {
        seenVmts.add(normInc);
        inspectVmtRefs(readFileSync(join(absOut, normInc), "utf8"), depth + 1);
      } else if (!resolveTargetAsset?.(normInc)?.found) {
        processVmtRel(normInc, depth + 1);
      }
    }
    for (const vtfRel of refs.vtfs) {
      const normVtf = vtfRel.replace(/\/+/g, "/").toLowerCase();
      if (seenVtfs.has(normVtf)) continue;
      seenVtfs.add(normVtf);
      if ((absOut && existsSync(join(absOut, normVtf))) || resolveTargetAsset?.(normVtf)?.found) {
        continue;
      }
      const th = resolveCsgoAsset(normVtf);
      if (th?.found && th.content) {
        const vtfDg = downgradeVtf75Buffer(th.content);
        writeOut(normVtf, vtfDg.buffer);
      }
    }
  };

  const processVmtRel = (vmtRel, depth = 0) => {
    const normVmt = vmtRel.replace(/\/+/g, "/").toLowerCase();
    if (depth > 4 || seenVmts.has(normVmt)) return true;
    const vh = resolveCsgoAsset(normVmt);
    if (!vh?.found || !vh.content) return false;
    seenVmts.add(normVmt);

    const rawText = Buffer.from(vh.content).toString("utf8");
    const dg = downgradeAdvancedCsgoVmt(rawText);
    const finalVmt = dg.changed ? dg.vmtText : rawText;
    writeOut(normVmt, Buffer.from(finalVmt, "utf8"));
    extractedMats.push(normVmt);

    inspectVmtRefs(finalVmt, depth);
    return true;
  };

  for (const name of texNames) {
    let found = false;
    for (const cd of dirsToTry) {
      const candidate = `materials/${cd}${name}.vmt`.replace(/\/+/g, "/").toLowerCase();
      const onDisk = absOut && existsSync(join(absOut, candidate));
      if (onDisk) {
        if (!seenVmts.has(candidate)) {
          seenVmts.add(candidate);
          inspectVmtRefs(readFileSync(join(absOut, candidate), "utf8"), 0);
        }
        found = true;
        break;
      }
      const inTarget = resolveTargetAsset?.(candidate)?.found;
      if (inTarget) {
        found = true;
        break;
      }
      if (processVmtRel(candidate, 0)) {
        found = true;
        break;
      }
    }
    if (!found) {
      missingMats.push(name);
    }
  }
  return { extractedMats, missingMats, written };
}

/**
 * Extract an original CS:GO model (.mdl/.vvd/.dx90.vtx/.phy) and all its referenced
 * VMT/VTF materials directly from local CS:GO Legacy sources, patch v49 -> v48 for
 * GMod/CS:S compatibility, downgrade CS:GO VMT shaders & VTF 7.5 -> 7.4, and write
 * into `outAssetDir`. Preserves 100% original geometry, scale, and orientation.
 */
export function extractAndPortCsgoModel(mdlRelPath, {
  resolveCsgoAsset,
  resolveTargetAsset = null,
  outAssetDir,
  dryRun = false,
} = {}) {
  const normMdl = String(mdlRelPath || "").trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  if (!normMdl.endsWith(".mdl")) return { ok: false, reason: "not_mdl", path: normMdl };
  const mdlHit = resolveCsgoAsset(normMdl);
  if (!mdlHit?.found || !mdlHit.content) return { ok: false, reason: "mdl_not_in_csgo", path: normMdl };

  const mdlBuf = Buffer.from(mdlHit.content);
  if (mdlBuf.length < 408 || mdlBuf.toString("ascii", 0, 4) !== "IDST") {
    return { ok: false, reason: "invalid_mdl_header", path: normMdl };
  }
  const origVer = mdlBuf.readInt32LE(4);
  const hdr = inspectMdlHeader(mdlBuf);
  const preservedMultiBoneV49 = origVer >= 49 && isMultiBoneV49Mdl(hdr);
  if (origVer >= 49 && !preservedMultiBoneV49) mdlBuf.writeInt32LE(48, 4);

  const written = [];
  const writeOut = (rel, data) => {
    if (!dryRun && outAssetDir) {
      const dst = join(resolve(outAssetDir), rel);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, data);
    }
    written.push(rel);
  };

  writeOut(normMdl, mdlBuf);
  const stem = normMdl.slice(0, -4);
  let hasDx90 = false;
  for (const ext of [".vvd", ".dx90.vtx", ".phy"]) {
    const h = resolveCsgoAsset(stem + ext);
    if (h?.found && h.content) {
      if (ext === ".dx90.vtx") hasDx90 = true;
      writeOut(stem + ext, Buffer.from(h.content));
    }
  }
  if (!hasDx90) {
    for (const fallbackExt of [".vtx", ".dx80.vtx"]) {
      const h = resolveCsgoAsset(stem + fallbackExt);
      if (h?.found && h.content) {
        writeOut(stem + fallbackExt, Buffer.from(h.content));
        break;
      }
    }
  }

  // Extract & downgrade all VMT + VTF textures referenced by this MDL (including Patch/include chains)
  const matRes = recoverMdlMaterials(mdlBuf, {
    resolveCsgoAsset,
    resolveTargetAsset,
    outAssetDir,
    dryRun,
  });

  return {
    ok: true,
    path: normMdl,
    fromVersion: origVer,
    toVersion: origVer >= 49 && !preservedMultiBoneV49 ? 48 : origVer,
    preservedMultiBoneV49,
    numBones: hdr.numBones,
    writtenCount: written.length + matRes.written.length,
    extractedMats: matRes.extractedMats,
    missingMats: matRes.missingMats,
  };
}

export function buildCachedVpkResolver(vpkPaths) {
  const index = new Map();
  for (const dirVpkPath of vpkPaths) {
    if (!existsSync(dirVpkPath)) continue;
    let buf;
    try {
      buf = readFileSync(dirVpkPath);
    } catch {
      continue;
    }
    if (buf.length < 12 || buf.readUInt32LE(0) !== 0x55aa1234) continue;
    const ver = buf.readUInt32LE(4);
    const treeSize = buf.readUInt32LE(8);
    const headerSize = ver === 1 ? 12 : ver === 2 ? 28 : 0;
    if (!headerSize || headerSize + treeSize > buf.length) continue;

    const basePrefix = dirVpkPath.slice(0, -"_dir.vpk".length);
    let pos = headerSize;
    const treeEnd = headerSize + treeSize;
    while (pos < treeEnd) {
      const extR = readCString(buf, pos);
      pos = extR.next;
      if (!extR.str) break;
      while (pos < treeEnd) {
        const dirR = readCString(buf, pos);
        pos = dirR.next;
        if (!dirR.str) break;
        while (pos < treeEnd) {
          const fileR = readCString(buf, pos);
          pos = fileR.next;
          if (!fileR.str) break;
          if (pos + 18 > treeEnd) break;
          const preloadBytes = buf.readUInt16LE(pos + 4);
          const archiveIdx = buf.readUInt16LE(pos + 6);
          const entryOff = buf.readUInt32LE(pos + 8);
          const entryLen = buf.readUInt32LE(pos + 12);
          const preloadStart = pos + 18;
          pos = preloadStart + preloadBytes;

          const normDir = dirR.str === " " ? "" : `${dirR.str}/`;
          const fullRel = `${normDir}${fileR.str}.${extR.str}`.replaceAll("\\", "/").toLowerCase();
          if (!index.has(fullRel)) {
            index.set(fullRel, {
              dirBuf: buf,
              headerSize,
              treeSize,
              basePrefix,
              preloadBytes,
              preloadStart,
              archiveIdx,
              entryOff,
              entryLen,
            });
          }
        }
      }
    }
  }

  return {
    has(relPath) {
      const norm = String(relPath || "").replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
      return index.has(norm);
    },
    resolve(relPath) {
      const norm = String(relPath || "").replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
      const rec = index.get(norm);
      if (!rec) return { found: false };
      const chunks = [];
      if (rec.preloadBytes > 0) {
        chunks.push(rec.dirBuf.subarray(rec.preloadStart, rec.preloadStart + rec.preloadBytes));
      }
      if (rec.entryLen > 0) {
        if (rec.archiveIdx === 0x7fff) {
          const absOff = rec.headerSize + rec.treeSize + rec.entryOff;
          chunks.push(rec.dirBuf.subarray(absOff, absOff + rec.entryLen));
        } else {
          const archPath = `${rec.basePrefix}_${String(rec.archiveIdx).padStart(3, "0")}.vpk`;
          if (!existsSync(archPath)) return { found: false };
          const sliceBuf = Buffer.allocUnsafe(rec.entryLen);
          const fd = openSync(archPath, "r");
          try {
            const bytesRead = readSync(fd, sliceBuf, 0, rec.entryLen, rec.entryOff);
            chunks.push(bytesRead === rec.entryLen ? sliceBuf : sliceBuf.subarray(0, bytesRead));
          } finally {
            closeSync(fd);
          }
        }
      }
      return { found: true, content: Buffer.concat(chunks) };
    },
  };
}

/**
 * Scan VMF model references, downgrade any existing v49+ MDLs inside `assetDir`,
 * and extract + port any missing CS:GO models (.mdl/.vvd/.vtx/.phy + VMT/VTF) from
 * local CS:GO Legacy / CS:S VPKs so no `ERROR` models or v49 blockers remain.
 */
export function recoverAndPortCsgoModels({
  vmfText = "",
  assetDir,
  targetVpks = null,
  sourceVpks = null,
  extraVpkDirs = [],
  dryRun = false,
} = {}) {
  const allVpks = discoverLocalSteamVpks(extraVpkDirs);
  const tgtVpks = targetVpks ?? allVpks.filter((p) => /garrysmod|half-life 2|counter-strike source/i.test(p));
  const srcVpks = sourceVpks ?? allVpks.filter((p) => /csgo legacy|counter-strike global offensive/i.test(p));

  const targetResolver = buildCachedVpkResolver(tgtVpks);
  const csgoResolver = buildCachedVpkResolver(srcVpks);

  const mdlSet = new Set();
  for (const m of String(vmfText || "").matchAll(/"model"\s+"([^"]+\.mdl)"/gi)) {
    const norm = m[1].trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
    if (norm) mdlSet.add(norm);
  }

  const portedModels = [];
  const extractedModels = [];
  const downgradedExistingModels = [];
  const preservedMultiBoneV49Models = [];
  const missingModels = [];
  let writtenCount = 0;

  for (const mdlRel of [...mdlSet].sort()) {
    const localMdl = assetDir ? join(resolve(assetDir), mdlRel) : null;
    if (localMdl && existsSync(localMdl)) {
      const buf = Buffer.from(readFileSync(localMdl));
      if (buf.length >= 8 && buf.toString("ascii", 0, 4) === "IDST") {
        const ver = buf.readInt32LE(4);
        if (ver >= 49) {
          const hdr = inspectMdlHeader(buf);
          if (isMultiBoneV49Mdl(hdr)) {
            preservedMultiBoneV49Models.push({ path: mdlRel, version: ver, numBones: hdr.numBones });
          } else {
            buf.writeInt32LE(48, 4);
            if (!dryRun) writeFileSync(localMdl, buf);
            downgradedExistingModels.push({ path: mdlRel, fromVersion: ver, toVersion: 48 });
          }
        }
        const matRes = recoverMdlMaterials(buf, {
          resolveCsgoAsset: (rel) => csgoResolver.resolve(rel),
          resolveTargetAsset: (rel) => targetResolver.resolve(rel),
          outAssetDir: assetDir,
          dryRun,
        });
        writtenCount += matRes.written.length;
        portedModels.push(mdlRel);
        continue;
      }
    }

    if (targetResolver.has(mdlRel)) {
      continue;
    }

    const res = extractAndPortCsgoModel(mdlRel, {
      resolveCsgoAsset: (rel) => csgoResolver.resolve(rel),
      resolveTargetAsset: (rel) => targetResolver.resolve(rel),
      outAssetDir: assetDir,
      dryRun,
    });
    if (res.ok) {
      extractedModels.push(res);
      if (res.preservedMultiBoneV49) {
        preservedMultiBoneV49Models.push({ path: mdlRel, version: res.fromVersion, numBones: res.numBones });
      }
      portedModels.push(mdlRel);
      writtenCount += res.writtenCount;
    } else {
      missingModels.push({ path: mdlRel, reason: res.reason });
    }
  }

  return {
    schema: PORTING_EXTENSIONS_SCHEMA,
    totalReferenced: mdlSet.size,
    portedModels,
    extractedModels,
    downgradedExistingModels,
    preservedMultiBoneV49Models,
    missingModels,
    writtenCount,
    ok: missingModels.length === 0,
  };
}

/**
 * Spatial-grid batching of unnamed, static, IO-free `func_illusionary` brush entities.
 * Preserves 100% identical visuals, non-solid collision, and localized PVS culling while
 * eliminating hundreds of redundant networked edicts and per-frame draw calls.
 */
export function mergeStaticFuncIllusionaries(vmfText, { cellSize = 1024 } = {}) {
  const text = String(vmfText || "");
  const entRe = /(?:^|\r?\n)entity\r?\n\{/g;
  const blocks = [];
  let m;
  while ((m = entRe.exec(text)) !== null) {
    const start = m.index + (text[m.index] === "\r" ? 2 : text[m.index] === "\n" ? 1 : 0);
    const openIdx = text.indexOf("{", start);
    let depth = 0;
    let inQuotes = false;
    let end = -1;
    for (let i = openIdx; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"' && text[i - 1] !== "\\") inQuotes = !inQuotes;
      else if (!inQuotes) {
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    }
    if (end > openIdx) {
      blocks.push({ start, end, body: text.slice(start, end) });
    }
  }

  const extractSolids = (entBody) => {
    const solids = [];
    const sRe = /\r?\n\tsolid\r?\n\t\{/g;
    let sm;
    while ((sm = sRe.exec(entBody)) !== null) {
      const sStart = sm.index;
      const sOpen = entBody.indexOf("{", sStart);
      let depth = 0;
      let inQuotes = false;
      let sEnd = -1;
      for (let i = sOpen; i < entBody.length; i++) {
        const ch = entBody[i];
        if (ch === '"' && entBody[i - 1] !== "\\") inQuotes = !inQuotes;
        else if (!inQuotes) {
          if (ch === "{") depth++;
          else if (ch === "}") {
            depth--;
            if (depth === 0) {
              sEnd = i + 1;
              break;
            }
          }
        }
      }
      if (sEnd > sOpen) solids.push(entBody.slice(sStart, sEnd));
    }
    return solids;
  };

  const buckets = new Map();
  let scanned = 0;
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!/"classname"\s+"func_illusionary"/i.test(b.body)) continue;
    scanned++;
    if (/"targetname"\s+"[^"]+"/i.test(b.body)) continue;
    if (/"parentname"\s+"[^"]+"/i.test(b.body)) continue;
    if (/\bconnections\s*\{/i.test(b.body)) continue;
    const solids = extractSolids(b.body);
    if (solids.length === 0) continue;

    let cx = 0, cy = 0, cz = 0;
    const om = b.body.match(/"origin"\s+"(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)"/i);
    if (om) {
      cx = Number(om[1]); cy = Number(om[2]); cz = Number(om[3]);
    } else {
      const pts = [...b.body.matchAll(/\((-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\)/g)];
      if (pts.length > 0) {
        for (const p of pts) { cx += Number(p[1]); cy += Number(p[2]); cz += Number(p[3]); }
        cx /= pts.length; cy /= pts.length; cz /= pts.length;
      }
    }

    const kv = (k) => (b.body.match(new RegExp(`"${k}"\\s+"([^"]*)"`, "i")) || [])[1] || "";
    const gx = Math.floor(cx / cellSize);
    const gy = Math.floor(cy / cellSize);
    const gz = Math.floor(cz / cellSize);
    const bucketKey = [
      gx, gy, gz,
      kv("rendermode"), kv("renderfx"), kv("rendercolor"), kv("renderamt"),
      kv("disableshadows"), kv("disablereceiveshadows"),
      kv("spawnflags"), kv("fademindist"), kv("fademaxdist"),
      kv("StartDisabled"), kv("solidity"),
    ].join("|");

    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push({ idx, block: b, solids, cx, cy, cz });
  }

  const edits = [];
  let mergedGroups = 0;
  let entitiesRemoved = 0;
  for (const items of buckets.values()) {
    if (items.length < 2) continue;
    mergedGroups++;
    const keep = items[0];
    const extraSolids = [];
    for (let i = 1; i < items.length; i++) {
      extraSolids.push(...items[i].solids);
      edits.push({ start: items[i].block.start, end: items[i].block.end, replacement: "" });
      entitiesRemoved++;
    }
    // Preserve the seed entity's original interior origin rather than averaging
    // centroids across rooms (an averaged midpoint can fall into void and trigger
    // a vbsp leak).
    let mergedBody = keep.block.body;
    const lastBrace = mergedBody.lastIndexOf("}");
    mergedBody = mergedBody.slice(0, lastBrace) + extraSolids.join("") + "\n" + mergedBody.slice(lastBrace);
    edits.push({ start: keep.block.start, end: keep.block.end, replacement: mergedBody });
  }

  if (edits.length === 0) {
    return { vmfText: text, scanned, mergedGroups: 0, entitiesRemoved: 0 };
  }
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return { vmfText: out, scanned, mergedGroups, entitiesRemoved };
}

/**
 * Upgrade hard-edge cutout VMTs from expensive `$translucent 1` (disables Early-Z
 * + forces per-frame CPU sorting) to `$alphatest 1` + `$alphatestreference 0.5`.
 *
 * Uses **real VTF binary pixel alpha-histogram proof** instead of filename regex
 * guesswork: a VMT is upgraded if and only if its resolved `.vtf` texture exists,
 * decodes cleanly, contains cutout holes (`transparent > 0`), and has negligible
 * intermediate semi-transparent pixels (`midAlphaRatio <= maxMidAlphaRatio`).
 * Semi-transparent glass, windows, holograms, and decals are mathematically protected
 * regardless of filename.
 */
export function upgradeCutoutVmtsToAlphaTest(
  assetsDir,
  { dryRun = false, maxMidAlphaRatio = 0.02 } = {},
) {
  const matsRoot = join(assetsDir, "materials");
  if (!existsSync(matsRoot)) {
    return { scanned: 0, upgraded: 0, skippedTranslucent: 0, skippedNoVtf: 0, files: [] };
  }
  const upgradedFiles = [];
  let scanned = 0;
  let skippedTranslucent = 0;
  let skippedNoVtf = 0;

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.name.toLowerCase().endsWith(".vmt")) {
        scanned++;
        const rel = relative(assetsDir, abs).replaceAll("\\", "/");
        const raw = readFileSync(abs, "utf8");
        const stripped = raw.replace(/\/\/[^\r\n]*/g, "");
        if (!/^\s*"?(LightmappedGeneric|VertexLitGeneric)"?/im.test(stripped)) continue;
        if (/%compilewater|\$additive|\$alpha\b|\$decal\b|\bWater\b|\bRefract\b/i.test(stripped)) continue;
        if (!/"?\$translucent"?\s+"?1"?/i.test(stripped)) continue;
        if (/"?\$alphatest"?\s+"?1"?/i.test(stripped)) continue;

        const baseMatch = stripped.match(/"?\$basetexture"?\s+(?:"([^"\r\n]+)"|([^\s"}]+))/i);
        if (!baseMatch) {
          skippedNoVtf++;
          continue;
        }
        const texRel = (baseMatch[1] ?? baseMatch[2] ?? "").trim().replaceAll("\\", "/").replace(/^\/+/, "").replace(/\.vtf$/i, "");
        const vtfPath = join(matsRoot, `${texRel}.vtf`);
        if (!existsSync(vtfPath)) {
          skippedNoVtf++;
          continue;
        }

        const analysis = analyzeVtfAlphaDistribution(readFileSync(vtfPath), { maxMidAlphaRatio });
        if (!analysis.ok) {
          skippedNoVtf++;
          continue;
        }
        if (!analysis.isBinaryCutout) {
          skippedTranslucent++;
          continue;
        }

        const next = raw.replace(
          /("?\$translucent"?\s+"?1"?)/i,
          '"$alphatest" "1"\n\t"$alphatestreference" "0.5"',
        );
        if (next !== raw) {
          if (!dryRun) writeFileSync(abs, next, "utf8");
          upgradedFiles.push(rel);
        }
      }
    }
  }
  walk(matsRoot);
  return {
    scanned,
    upgraded: upgradedFiles.length,
    skippedTranslucent,
    skippedNoVtf,
    files: upgradedFiles,
  };
}
