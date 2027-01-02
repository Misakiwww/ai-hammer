/**
 * Unified CS:GO -> GMod compile, lighting-integrity gate, entity telemetry,
 * dead-file pakfile pruning, and LZMA bspzip -repack -compress pipeline.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { packListIntoBsp } from "./core/compiler.mjs";
import { extractBspPakfile } from "./source-bsp-decompile.mjs";

export const CSGO_DEAD_PAK_EXTENSIONS = Object.freeze(new Set([
  ".vhv",
  ".dds",
  ".nut",
  ".kv",
  ".nav",
  ".ain",
  ".mint",
  ".ppl",
  ".xbox.vtx",
  ".ztmp",
  ".vmf",
  ".vmx",
  ".prt",
  ".lin",
  ".psd",
  ".tga",
  ".vbsp",
]));

export const CSGO_DEAD_PAK_PREFIXES = Object.freeze([
  "materials/overviews/",
  "resource/overviews/",
  "scripts/vscripts/",
  "materials/panorama/",
]);

const NON_NETWORKED_ENTITY_PREFIXES = [
  "light",
  "info_node",
  "info_hint",
  "logic_",
  "math_",
  "point_template",
  "env_cubemap",
  "env_soundscape",
  "path_track",
  "path_corner",
  "filter_",
];

export const DEFAULT_COMPILER_CPU_CAP_RATIO = 0.9;

/**
 * Compute a safe worker thread limit for Source 1 compilers (`vvis.exe`, `vrad.exe`)
 * so heavy compiles never saturate 100% of host CPU and freeze the desktop.
 * Defaults to 90% of logical CPUs (and leaves at least 1 logical CPU free when >= 2 cores).
 */
export function resolveCompilerThreadLimit({
  cpuCapRatio = DEFAULT_COMPILER_CPU_CAP_RATIO,
  logicalCpus = Math.max(1, os.cpus()?.length || 1),
  explicitThreads = null,
} = {}) {
  const cpus = Math.max(1, Math.floor(Number(logicalCpus) || 1));
  if (explicitThreads !== null && explicitThreads !== undefined && explicitThreads !== "") {
    const parsed = Math.floor(Number(explicitThreads));
    if (Number.isFinite(parsed) && parsed >= 1) {
      return {
        threads: Math.min(cpus, parsed),
        logicalCpus: cpus,
        cpuCapRatio: null,
        source: "explicit",
      };
    }
  }
  const rawRatio = Number(cpuCapRatio);
  const ratio = Number.isFinite(rawRatio) ? Math.min(1, Math.max(0.1, rawRatio)) : DEFAULT_COMPILER_CPU_CAP_RATIO;
  const threads = cpus <= 1
    ? 1
    : ratio >= 1
      ? cpus
      : Math.max(1, Math.min(cpus - 1, Math.floor(cpus * ratio)));
  return {
    threads,
    logicalCpus: cpus,
    cpuCapRatio: ratio,
    source: "cpu_cap",
  };
}

/**
 * Inject `-threads <N>` (and optional `-low` priority) into Source compiler argv
 * without overriding caller-supplied `-threads` or priority flags.
 */
export function appendCompilerThreadArgs(stageArgs, threadLimit, { lowPriority = true } = {}) {
  const args = Array.isArray(stageArgs) ? [...stageArgs] : [];
  const lower = new Set(args.map((a) => String(a).toLowerCase()));
  const prefix = [];
  if (threadLimit && Number.isInteger(threadLimit.threads) && threadLimit.threads >= 1 && !lower.has("-threads")) {
    prefix.push("-threads", String(threadLimit.threads));
  }
  if (lowPriority && !lower.has("-low") && !lower.has("-high")) {
    prefix.push("-low");
  }
  return [...prefix, ...args];
}

/**
 * Returns true if a relative asset path inside `assets/` is a CS:GO-only dead file
 * that GMod never reads (old .vhv vertex lighting cache, radar .dds, .nut, .nav, etc.).
 */
export function isCsgoDeadPakAsset(relPath) {
  const norm = String(relPath || "").replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
  if (!norm) return true;
  if (norm === "stale.txt" || /\.bak($|\.)/i.test(norm) || norm.endsWith(".xbox.vtx")) return true;
  const ext = path.extname(norm);
  if (CSGO_DEAD_PAK_EXTENSIONS.has(ext)) return true;
  return CSGO_DEAD_PAK_PREFIXES.some((p) => norm.startsWith(p));
}

/**
 * Walk `assetsDir`, filter out CS:GO dead pakfile assets (plus obsolete `.dx80.vtx`/`.sw.vtx`
 * when a matching same-directory `.dx90.vtx` exists), and return packable entries
 * plus exact pruned file/byte telemetry.
 */
export function collectCleanPackEntries(assetsDir) {
  const kept = [];
  const pruned = [];
  let keptBytes = 0;
  let prunedBytes = 0;

  function hasMatchingSameDirDx90(absVtxPath) {
    const stem = absVtxPath.replace(/\.(dx80|sw)\.vtx$/i, "");
    const dx90Path = `${stem}.dx90.vtx`;
    if (!fs.existsSync(dx90Path)) return false;
    try {
      const dx90 = fs.readFileSync(dx90Path);
      if (dx90.length < 36 || dx90.readInt32LE(0) !== 7) return false;
      const mdlPath = `${stem}.mdl`;
      if (fs.existsSync(mdlPath)) {
        const mdl = fs.readFileSync(mdlPath);
        if (mdl.length < 16 || mdl.readInt32LE(8) !== dx90.readInt32LE(16)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else {
        const rel = path.relative(assetsDir, abs).replaceAll("\\", "/");
        const size = fs.statSync(abs).size;
        const isObsoleteVtx = /\.(dx80|sw)\.vtx$/i.test(rel) && hasMatchingSameDirDx90(abs);
        if (isCsgoDeadPakAsset(rel) || isObsoleteVtx) {
          pruned.push({ rel, abs, size });
          prunedBytes += size;
        } else {
          kept.push({ rel, abs, size });
          keptBytes += size;
        }
      }
    }
  }
  walk(assetsDir);
  kept.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    kept,
    pruned,
    keptBytes,
    prunedBytes,
    keptMB: Number((keptBytes / 1048576).toFixed(2)),
    prunedMB: Number((prunedBytes / 1048576).toFixed(2)),
  };
}

/**
 * Write a `bspzip -addlist` pack list file from cleaned entries.
 */
export function writePackListFile(packListPath, keptEntries) {
  const lines = [];
  for (const e of keptEntries) {
    lines.push(e.rel);
    lines.push(e.abs.replaceAll("/", "\\"));
  }
  fs.writeFileSync(packListPath, lines.join("\r\n") + "\r\n", "utf8");
  return { count: keptEntries.length, packListPath };
}

/**
 * Prepare a GMod compile directory so `vbsp.exe` & `vrad.exe` resolve 100% of custom materials:
 * - Creates directory junctions `<compileDir>/materials -> <assetsDir>/materials` and `models -> <assetsDir>/models`
 *   (GMod vbsp ignores gameinfo.txt SearchPaths and only reads `<gameDir>/materials` + `cfg/mount.cfg`).
 * - Copies `<gmodRoot>/garrysmod/cfg/mount.cfg` into `<compileDir>/cfg/mount.cfg`.
 * - Writes a full GMod-compatible `gameinfo.txt`.
 */
export function prepareGmodCompileDir({ compileDir, assetsDir, gmodRoot, cssRoot = null }) {
  fs.mkdirSync(compileDir, { recursive: true });
  const actions = [];

  for (const sub of ["materials", "models"]) {
    const src = path.join(assetsDir, sub);
    const dst = path.join(compileDir, sub);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      if (process.platform === "win32") {
        execFileSync("cmd.exe", ["/c", "mklink", "/J", dst, src], { stdio: "pipe" });
      } else {
        fs.symlinkSync(src, dst, "dir");
      }
      actions.push(`junction:${sub}`);
    }
  }

  const mountSrc = path.join(gmodRoot, "garrysmod", "cfg", "mount.cfg");
  const cfgDir = path.join(compileDir, "cfg");
  if (fs.existsSync(mountSrc)) {
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.copyFileSync(mountSrc, path.join(cfgDir, "mount.cfg"));
    actions.push("mount.cfg");
  }

  const gmodFwd = gmodRoot.replaceAll("\\", "/");
  const cssLines = cssRoot
    ? [
        `\t\t\tgame+mod\t\t\t${cssRoot.replaceAll("\\", "/")}/cstrike`,
        `\t\t\tgame+mod\t\t\t${cssRoot.replaceAll("\\", "/")}/cstrike/cstrike_pak.vpk`,
      ].join("\n")
    : "";

  const gameinfo = [
    '"GameInfo"',
    "{",
    '\tgame\t"Garry\'s Mod"',
    '\ttitle\t""',
    '\ttitle2\t""',
    "\ttype\tmultiplayer_only",
    '\t"GameData"\t\t"garrysmod.fgd"',
    '\t"InstancePath"\t"maps/instances/"',
    "\tFileSystem",
    "\t{",
    "\t\tSteamAppId\t\t\t\t4000",
    "\t\tToolsAppId\t\t\t\t211",
    "\t\tSearchPaths",
    "\t\t{",
    "\t\t\tgame+mod\t\t\t|gameinfo_path|.",
    cssLines,
    `\t\t\tgame+mod\t\t\t${gmodFwd}/garrysmod`,
    `\t\t\tgame+mod\t\t\t${gmodFwd}/garrysmod/garrysmod.vpk`,
    `\t\t\tgame\t\t\t\t${gmodFwd}/sourceengine/hl2_textures.vpk`,
    `\t\t\tgame\t\t\t\t${gmodFwd}/sourceengine/hl2_sound_vo_english.vpk`,
    `\t\t\tgame\t\t\t\t${gmodFwd}/sourceengine/hl2_sound_misc.vpk`,
    `\t\t\tgame\t\t\t\t${gmodFwd}/sourceengine/hl2_misc.vpk`,
    `\t\t\tplatform\t\t\t${gmodFwd}/platform/platform_misc.vpk`,
    "\t\t\tmod+mod_write+default_write_path\t\t|gameinfo_path|.",
    `\t\t\tgame+game_write\t\t${gmodFwd}/garrysmod`,
    `\t\t\tgamebin\t\t\t\t${gmodFwd}/garrysmod/bin`,
    `\t\t\tgame\t\t\t\t${gmodFwd}/sourceengine`,
    `\t\t\tplatform\t\t\t${gmodFwd}/platform`,
    `\t\t\tgame+download\t\t${gmodFwd}/garrysmod/download`,
    "\t\t}",
    "\t}",
    "}",
    "",
  ].filter(Boolean).join("\n");

  fs.writeFileSync(path.join(compileDir, "gameinfo.txt"), gameinfo, "utf8");
  actions.push("gameinfo.txt");
  return { compileDir, actions };
}

/**
 * Inspect an uncompressed Source BSP buffer BEFORE `-repack -compress` to verify:
 * 1. Lighting integrity gate: fails if any non-`TOOLS/` material has `SURF_NOLIGHT (0x400)` AND `w === 0 && h === 0`
 *    (which proves `vbsp.exe` failed to find the VMT and silently dropped lightmaps!).
 * 2. Factual entity telemetry: total entities, estimated networked edicts, and top-N `prop_dynamic` models.
 */
export function auditUncompressedBspLightingAndEntities(bspBuf) {
  if (!Buffer.isBuffer(bspBuf) || bspBuf.length < 1036 || bspBuf.toString("ascii", 0, 4) !== "VBSP") {
    throw new Error("Invalid uncompressed VBSP buffer");
  }
  const lump = (i) => ({ off: bspBuf.readInt32LE(8 + i * 16), len: bspBuf.readInt32LE(8 + i * 16 + 4) });
  const entsLump = lump(0);
  const texdata = lump(2);
  const texinfo = lump(6);
  const faces = lump(7);
  const ldrLump = lump(8);
  const hdrLump = lump(53);
  const strData = lump(43);
  const strTable = lump(44);

  function getTexName(tdIdx) {
    const strId = bspBuf.readInt32LE(texdata.off + tdIdx * 32 + 12);
    const sOff = bspBuf.readInt32LE(strTable.off + strId * 4);
    let end = strData.off + sOff;
    while (end < bspBuf.length && bspBuf[end] !== 0) end++;
    return bspBuf.toString("ascii", strData.off + sOff, end);
  }

  // Lighting integrity check
  let litFaces = 0;
  let unlitFaces = 0;
  const missingVmtUnlitMaterials = new Map();
  const nFaces = Math.floor(faces.len / 56);
  for (let i = 0; i < nFaces; i++) {
    const o = faces.off + i * 56;
    const ti = bspBuf.readInt16LE(o + 10);
    const lightofs = bspBuf.readInt32LE(o + 20);
    if (lightofs === -1) {
      unlitFaces++;
      if (ti >= 0) {
        const tiFlags = bspBuf.readInt32LE(texinfo.off + ti * 72 + 64);
        const tdIdx = bspBuf.readInt32LE(texinfo.off + ti * 72 + 68);
        const w = bspBuf.readInt32LE(texdata.off + tdIdx * 32 + 16);
        const h = bspBuf.readInt32LE(texdata.off + tdIdx * 32 + 20);
        const name = getTexName(tdIdx);
        if ((tiFlags & 0x0400) !== 0 && w === 0 && h === 0 && !/^TOOLS\//i.test(name)) {
          missingVmtUnlitMaterials.set(name, (missingVmtUnlitMaterials.get(name) || 0) + 1);
        }
      }
    } else {
      litFaces++;
    }
  }

  // Factual entity telemetry
  const entsText = bspBuf.toString("utf8", entsLump.off, entsLump.off + entsLump.len);
  let totalEntities = 0;
  let estimatedNetworkedEdicts = 0;
  const propDynamicByModel = new Map();
  for (const m of entsText.matchAll(/\{[\s\S]*?\}/g)) {
    totalEntities++;
    const cls = (m[0].match(/"classname"\s+"([^"]+)"/i)?.[1] || "").toLowerCase();
    const isNonNet = cls === "worldspawn" || NON_NETWORKED_ENTITY_PREFIXES.some((p) => cls.startsWith(p));
    if (!isNonNet) estimatedNetworkedEdicts++;
    if (cls.startsWith("prop_dynamic")) {
      const mdl = (m[0].match(/"model"\s+"([^"]+)"/i)?.[1] || "").toLowerCase();
      if (mdl) propDynamicByModel.set(mdl, (propDynamicByModel.get(mdl) || 0) + 1);
    }
  }

  const topPropDynamic = [...propDynamicByModel.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([model, count]) => ({ model, count }));

  const missingVmtUnlit = [...missingVmtUnlitMaterials.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([material, faceCount]) => ({ material, faceCount }));

  const lightingOk = ldrLump.len > 0 && missingVmtUnlit.length === 0;

  return {
    ok: lightingOk,
    lighting: {
      litFaces,
      unlitFaces,
      ldrBytes: ldrLump.len,
      hdrBytes: hdrLump.len,
      ldrMB: Number((ldrLump.len / 1048576).toFixed(2)),
      hdrMB: Number((hdrLump.len / 1048576).toFixed(2)),
      missingVmtUnlitCount: missingVmtUnlit.length,
      missingVmtUnlit,
    },
    entities: {
      totalEntities,
      estimatedNetworkedEdicts,
      propDynamicTotal: [...propDynamicByModel.values()].reduce((a, b) => a + b, 0),
      topPropDynamic,
    },
  };
}

/**
 * Pack clean assets with `bspzip -addlist`, then losslessly LZMA-compress with `bspzip -repack -compress`.
 */
export function packAndCompressBsp({ bspzipExe, repackBspzipExe = null, repackCandidates = [], rawBspPath, packListPath, outputBspPath, compress = true }) {
  const r1 = spawnSync(bspzipExe, ["-addlist", rawBspPath, packListPath, outputBspPath], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  let usedPureJsFallback = false;
  if (r1.status !== 0) {
    // 32-bit bspzip.exe can crash (exit=1) on large maps with >1300 pakfile entries.
    // Fall back to lump-offset-safe pure-JS STORED ZIP packer preserving existing pakfile entries.
    let existingEntries = [];
    try {
      const rawBuf = fs.readFileSync(rawBspPath);
      const ex = extractBspPakfile(rawBuf, null, { includeData: true });
      if (ex && Array.isArray(ex.entries)) {
        existingEntries = ex.entries.filter((e) => Buffer.isBuffer(e.data)).map((e) => ({ name: e.path, data: e.data }));
      }
    } catch {
      existingEntries = [];
    }
    packListIntoBsp({ bspPath: rawBspPath, packListPath, outBspPath: outputBspPath, existingEntries });
    usedPureJsFallback = true;
  }
  const packedBytes = fs.statSync(outputBspPath).size;
  let finalBytes = packedBytes;
  let compressed = false;
  if (compress) {
    const rawCandidates = [
      ...(Array.isArray(repackCandidates) ? repackCandidates : []),
      repackBspzipExe,
      bspzipExe,
    ];
    const candidates = [...new Set(rawCandidates.filter((p) => p && fs.existsSync(p)))];
    let ok = false;
    let lastErr = "";
    for (const exe of candidates) {
      const env = { ...process.env };
      if (/Counter-Strike Source/i.test(exe)) {
        const cssRoot = exe.replace(/[\\/]bin(?:[\\/]x64)?[\\/]bspzip\.exe$/i, "");
        const cstrikeDir = path.join(cssRoot, "cstrike");
        if (fs.existsSync(path.join(cstrikeDir, "gameinfo.txt"))) {
          env.VPROJECT = cstrikeDir;
        }
      }
      const r2 = spawnSync(exe, ["-repack", "-compress", outputBspPath], {
        encoding: "utf8",
        windowsHide: true,
        env,
        maxBuffer: 64 * 1024 * 1024,
      });
      if (r2.status === 0) {
        ok = true;
        compressed = true;
        finalBytes = fs.statSync(outputBspPath).size;
        break;
      }
      lastErr = `${exe} exit=${r2.status} ${r2.stderr || r2.stdout}`.trim();
    }
    if (!ok) {
      throw new Error(`bspzip -repack -compress failed: ${lastErr}`);
    }
  }
  return {
    packedMB: Number((packedBytes / 1048576).toFixed(2)),
    finalMB: Number((finalBytes / 1048576).toFixed(2)),
    savedMB: Number(((packedBytes - finalBytes) / 1048576).toFixed(2)),
    compressed,
    usedPureJsFallback,
  };
}

/**
 * Validate a `demote_sidecar_<map>.json` against the current VMF text.
 * - Exact SHA-256 match -> `verified`
 * - After minor VMF edits (same `map` name) -> verifies each solid ID actually exists inside
 *   `solid { "id" "<id>" ... }` blocks in the current VMF; Fail-Closed if zero IDs match.
 */
export function validateDemoteSidecarForVmf(sidecar, vmfText, mapName) {
  if (!sidecar || !Array.isArray(sidecar.demotedSolidIds) || sidecar.demotedSolidIds.length === 0) {
    return { active: false, status: "stale_hash_ignored", solidIds: [], missingSolidIds: [] };
  }
  const text = String(vmfText || "");
  const curHash = createHash("sha256").update(text, "utf8").digest("hex");
  const allIds = sidecar.demotedSolidIds.map(String);
  if (sidecar.vmfSha256 && sidecar.vmfSha256 === curHash) {
    return { active: true, status: "verified", solidIds: allIds, missingSolidIds: [] };
  }
  if (sidecar.map && mapName && sidecar.map === mapName) {
    const presentIds = new Set();
    const solidRe = /\bsolid\s*\{\s*"id"\s*"(\d+)"/g;
    let m;
    while ((m = solidRe.exec(text)) !== null) {
      presentIds.add(m[1]);
    }
    const matched = allIds.filter((id) => presentIds.has(id));
    const missing = allIds.filter((id) => !presentIds.has(id));
    if (matched.length > 0) {
      return { active: true, status: "reused_after_vmf_edit", solidIds: matched, missingSolidIds: missing };
    }
    return { active: false, status: "stale_ids_ignored", solidIds: [], missingSolidIds: missing };
  }
  return { active: false, status: "stale_hash_ignored", solidIds: [], missingSolidIds: allIds };
}
