import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { packListIntoBsp } from "../src/core/compiler.mjs";
import { boxPlanes, buildSolidFromPlanes } from "../src/core/geometry.mjs";
import {
  isCsgoDeadPakAsset,
  packAndCompressBsp,
  validateDemoteSidecarForVmf,
} from "../src/source-porting-pipeline.mjs";
import {
  bindInfoOverlaySidesInVmf,
  extractBspPakfile,
  repairShiftedBspLumpOffsets,
} from "../src/source-bsp-decompile.mjs";
import { migrateVmfCompatibility, normalizeCsgoGrenadeClipBrushes } from "../src/source-compat-migrator.mjs";
import {
  auditAndRepairAudioDirectory,
  auditSoundscapesParticlesAndModels,
  repairSkyVmtMissingBaseTextures,
} from "../src/source-porting-extensions.mjs";
import { inspectMp3Header } from "../src/formats/audio.mjs";
import {
  auditEmbeddedModelsIntegrity,
  inspectMdlHeader,
  isMultiBoneV49Mdl,
} from "../src/formats/mdl.mjs";
import {
  enforceStrictAssetGate,
  recoverAndPortCsgoModels,
} from "../src/source-porting-extensions.mjs";
import { repairEmptyBrushEntities } from "../src/porting/empty-brush-repair.mjs";
import {
  decodeVisRow,
  encodeVisRow,
  reprojectBspVisibilityConservative,
} from "../src/porting/bsp-vis-reproject.mjs";
import {
  auditAndPruneOversizedVisclusters,
  demoteTranslucentWorldBrushesToFuncDetail,
} from "../src/porting/vvis-geometry-optimizer.mjs";
import {
  applyVmfEntityTranslations,
  extractVmfEntityTexts,
} from "../src/source-map-localization.mjs";
import {
  discoverArtifactsAndAnchors,
  generateRuntimeMapConfigLua,
} from "../src/source-artifact-runtime.mjs";
import { buildMapIoGraph, reconcileIoCoverage } from "../src/source-io-coverage.mjs";
import { evaluateLocalizedSign } from "../src/optional/decision-quality-gate.mjs";
import { auditLogicAutoStartupTriggers } from "../scripts/triage-map-integrity.mjs";

function makeTempDir(prefix = "ai-hammer-gen-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildMinimalBsp({ version = 20, lumps = {}, leafVersion = 1 } = {}) {
  // Header: 4B magic + 4B version + 64 * 16B lump dir + 4B mapRevision = 1036B
  const header = Buffer.alloc(1036, 0);
  header.write("VBSP", 0, "ascii");
  header.writeInt32LE(version, 4);

  const chunks = [header];
  let cursor = header.length;

  for (let i = 0; i < 64; i++) {
    const data = lumps[i];
    if (!data || data.length === 0) continue;
    const pad = (4 - (cursor % 4)) % 4;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0));
      cursor += pad;
    }
    const dirBase = 8 + i * 16;
    header.writeInt32LE(cursor, dirBase);
    header.writeInt32LE(data.length, dirBase + 4);
    header.writeInt32LE(i === 10 ? leafVersion : 0, dirBase + 8);
    chunks.push(data);
    cursor += data.length;
  }

  return Buffer.concat(chunks);
}

function buildLeafLumpV1(leafSpecs) {
  // stride = 32B (version >= 1)
  const buf = Buffer.alloc(leafSpecs.length * 32, 0);
  for (let i = 0; i < leafSpecs.length; i++) {
    const off = i * 32;
    const lf = leafSpecs[i];
    buf.writeInt16LE(lf.cluster, off + 4);
    buf.writeInt16LE(lf.mins[0], off + 8);
    buf.writeInt16LE(lf.mins[1], off + 10);
    buf.writeInt16LE(lf.mins[2], off + 12);
    buf.writeInt16LE(lf.maxs[0], off + 14);
    buf.writeInt16LE(lf.maxs[1], off + 16);
    buf.writeInt16LE(lf.maxs[2], off + 18);
  }
  return buf;
}

function buildVisLump(pvsRows, pasRows) {
  const numClusters = pvsRows.length;
  const header = Buffer.alloc(4 + numClusters * 8, 0);
  header.writeInt32LE(numClusters, 0);
  const chunks = [header];
  let cursor = header.length;
  for (let c = 0; c < numClusters; c++) {
    const pvs = encodeVisRow(pvsRows[c]);
    header.writeInt32LE(cursor, 4 + c * 8);
    chunks.push(pvs);
    cursor += pvs.length;

    const pas = encodeVisRow(pasRows[c]);
    header.writeInt32LE(cursor, 4 + c * 8 + 4);
    chunks.push(pas);
    cursor += pas.length;
  }
  return Buffer.concat(chunks);
}

function buildSyntheticMdl({ version = 48, numBones = 1, numBodyparts = 1, truncate = false } = {}) {
  const totalLen = 408;
  const buf = Buffer.alloc(truncate ? 250 : totalLen, 0);
  buf.write("IDST", 0, "ascii");
  buf.writeInt32LE(version, 4);
  buf.writeInt32LE(totalLen, 76);
  buf.writeInt32LE(numBones, 156);
  buf.writeInt32LE(numBodyparts, 232);
  buf.writeInt32LE(numBodyparts > 0 ? 240 : 0, 236);
  return buf;
}

function buildSyncsafe32(n) {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}

function buildSyntheticMp3({ isStereo = false, sampleRateBits = 0, bitrateIdx = 9, withApic = false, withPicV22 = false } = {}) {
  // MPEG1 Layer III frame header: 0xFF 0xFB (ver=3, layer=1, no crc)
  const b2 = ((bitrateIdx & 0xf) << 4) | ((sampleRateBits & 0x3) << 2);
  const b3 = isStereo ? 0x00 : 0xc0; // chMode 0 = stereo, 3 = mono
  const frame = Buffer.concat([Buffer.from([0xff, 0xfb, b2, b3]), Buffer.alloc(64, 0xaa)]);

  if (withApic) {
    // ID3v2.3 header + APIC frame
    const apicBody = Buffer.from("image/jpeg\0\x03cover\0\xff\xd8\xff\xe0", "latin1");
    const frameHdr = Buffer.alloc(10, 0);
    frameHdr.write("APIC", 0, "ascii");
    frameHdr.writeUInt32BE(apicBody.length, 4);
    const id3Payload = Buffer.concat([frameHdr, apicBody]);
    const id3Hdr = Buffer.concat([Buffer.from("ID3"), Buffer.from([3, 0, 0]), buildSyncsafe32(id3Payload.length)]);
    return Buffer.concat([id3Hdr, id3Payload, frame]);
  }
  if (withPicV22) {
    const picBody = Buffer.from("JPG\x03\0\xff\xd8", "latin1");
    const frameHdr = Buffer.from([0x50, 0x49, 0x43, 0, 0, picBody.length]); // "PIC"
    const id3Payload = Buffer.concat([frameHdr, picBody]);
    const id3Hdr = Buffer.concat([Buffer.from("ID3"), Buffer.from([2, 0, 0]), buildSyncsafe32(id3Payload.length)]);
    return Buffer.concat([id3Hdr, id3Payload, frame]);
  }
  return frame;
}

function makeBoxSolidVmf(id, min, max, mat = "BRICK/BRICKWALL001A") {
  const built = buildSolidFromPlanes(boxPlanes(min, max), { material: mat });
  const sideBlocks = built.sides
    .map(
      (s, idx) => `\t\tside
\t\t{
\t\t\t"id" "${id * 10 + idx + 1}"
\t\t\t"plane" "${s.plane}"
\t\t\t"material" "${s.material}"
\t\t\t"uaxis" "${s.uaxis}"
\t\t\t"vaxis" "${s.vaxis}"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}`
    )
    .join("\n");
  return `\tsolid
\t{
\t\t"id" "${id}"
${sideBlocks}
\t}`;
}

test("WS-A.1: pure-JS packListIntoBsp preserves lump offsets, .mint dead pak filtered, and packAndCompressBsp fallback works", () => {
  const tmp = makeTempDir();
  try {
    const entData = Buffer.from('{\n"classname" "worldspawn"\n}\n\0', "utf8");
    const gameLumpSentinel = Buffer.from("GAME_LUMP_SENTINEL_DATA_12345678", "utf8");
    const bsp = buildMinimalBsp({ lumps: { 0: entData, 35: gameLumpSentinel } });
    const rawBspPath = path.join(tmp, "raw.bsp");
    const outBspPath = path.join(tmp, "out.bsp");
    fs.writeFileSync(rawBspPath, bsp);

    const sampleAsset = path.join(tmp, "test.vmt");
    fs.writeFileSync(sampleAsset, '"LightmappedGeneric" { "$basetexture" "test" }\n', "utf8");
    const packListPath = path.join(tmp, "pack_list.txt");
    fs.writeFileSync(packListPath, `materials/custom/test.vmt\n${sampleAsset}\n`, "utf8");

    const origLump35Ofs = bsp.readInt32LE(8 + 35 * 16);
    const origLump35Len = bsp.readInt32LE(8 + 35 * 16 + 4);

    const res = packListIntoBsp({
      bspPath: rawBspPath,
      packListPath,
      outBspPath,
      existingEntries: [{ name: "materials/maps/raw/c0_0_0.vtf", data: Buffer.from("CUBEMAP_PATCH") }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.entryCount, 2);

    const packedBuf = fs.readFileSync(outBspPath);
    // Lump 35 offset & payload must be completely untouched
    assert.equal(packedBuf.readInt32LE(8 + 35 * 16), origLump35Ofs);
    assert.equal(packedBuf.readInt32LE(8 + 35 * 16 + 4), origLump35Len);
    assert.equal(
      packedBuf.subarray(origLump35Ofs, origLump35Ofs + origLump35Len).toString("utf8"),
      "GAME_LUMP_SENTINEL_DATA_12345678"
    );

    // Extracted pakfile must contain both new entry and preserved cubemap patch
    const extractDir = path.join(tmp, "extracted");
    extractBspPakfile(packedBuf, extractDir);
    assert.equal(fs.existsSync(path.join(extractDir, "materials", "custom", "test.vmt")), true);
    assert.equal(fs.existsSync(path.join(extractDir, "materials", "maps", "raw", "c0_0_0.vtf")), true);

    // .mint dead pak extension check
    assert.equal(isCsgoDeadPakAsset("materials/custom/foo.mint"), true);
    assert.equal(isCsgoDeadPakAsset("materials/custom/foo.vmt"), false);

    // packAndCompressBsp fallback when bspzipExe does not exist / fails
    const fallbackOut = path.join(tmp, "fallback.bsp");
    const fb = packAndCompressBsp({
      bspzipExe: path.join(tmp, "nonexistent_bspzip.exe"),
      rawBspPath,
      packListPath,
      outputBspPath: fallbackOut,
      assetsDir: tmp,
      compress: false,
    });
    assert.equal(fb.usedPureJsFallback, true);
    assert.equal(fs.existsSync(fallbackOut), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-A.2: repairShiftedBspLumpOffsets fixes Lump 1..63 and LUMP_GAME_LUMP internal absolute offsets", () => {
  // Build a BSP where Lump 0 grew by +32 bytes after compilation (shifting all subsequent lumps by +32)
  const entData = Buffer.from('{\n"classname" "worldspawn"\n}\n\0', "utf8");
  const sprpPayload = Buffer.from("SPRP_PAYLOAD_TEST_1234", "utf8");
  const fakeZipPak = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(24, 0)]);
  const gameLumpHeaderSize = 4 + 16;
  const baseBsp = buildMinimalBsp({
    lumps: {
      0: entData,
      35: Buffer.concat([Buffer.alloc(gameLumpHeaderSize, 0), sprpPayload]),
      40: fakeZipPak,
    },
  });
  const glOfs = baseBsp.readInt32LE(8 + 35 * 16);
  // Write valid dgamelump_t pointing to glOfs + 20
  baseBsp.writeInt32LE(1, glOfs); // count = 1
  baseBsp.write("prps", glOfs + 4, "ascii"); // 'sprp' LE
  baseBsp.writeUInt16LE(0, glOfs + 8);
  baseBsp.writeUInt16LE(10, glOfs + 10);
  baseBsp.writeInt32LE(glOfs + gameLumpHeaderSize, glOfs + 12);
  baseBsp.writeInt32LE(sprpPayload.length, glOfs + 16);

  // Simulate external entity editor inserting 32 bytes after Lump 0 without updating Lump 1..63 or dgamelump_t
  const shift = 32;
  const shiftedBuf = Buffer.concat([
    baseBsp.subarray(0, glOfs),
    Buffer.alloc(shift, 0x20),
    baseBsp.subarray(glOfs),
  ]);

  // Before repair: Lump 35 still points to glOfs (which now holds 0x20 padding instead of count=1)
  assert.notEqual(shiftedBuf.readInt32LE(shiftedBuf.readInt32LE(8 + 35 * 16)), 1);

  const repaired = repairShiftedBspLumpOffsets(shiftedBuf);
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.delta, shift);
  const newGlOfs = repaired.buffer.readInt32LE(8 + 35 * 16);
  assert.equal(newGlOfs, glOfs + shift);
  assert.equal(repaired.buffer.readInt32LE(newGlOfs), 1);
  const newSprpOfs = repaired.buffer.readInt32LE(newGlOfs + 12);
  assert.equal(newSprpOfs, glOfs + shift + gameLumpHeaderSize);
  assert.equal(
    repaired.buffer.subarray(newSprpOfs, newSprpOfs + sprpPayload.length).toString("utf8"),
    "SPRP_PAYLOAD_TEST_1234"
  );
});

test("WS-A.2b: TOOLSBLOCKBULLETS_CS, func_button tool textures, and bindInfoOverlaySidesInVmf Pass 2 fallback", () => {
  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
${makeBoxSolidVmf(2, [0, 0, 0], [128, 128, 16], "TOOLS/TOOLSBLOCKBULLETS_CS")}
}
entity
{
\t"id" "3"
\t"classname" "func_button"
\t"targetname" "btn_clip"
${makeBoxSolidVmf(4, [0, 0, 16], [16, 16, 32], "TOOLS/TOOLSBLOCKLIGHT")}
}
entity
{
\t"id" "6"
\t"classname" "func_rot_button"
\t"targetname" "rot_btn_clip"
${makeBoxSolidVmf(7, [32, 0, 16], [48, 16, 32], "TOOLS\\TOOLSCLIP")}
}
entity
{
\t"id" "5"
\t"classname" "info_overlay"
\t"material" "custom/sign_test"
\t"BasisOrigin" "64 64 32"
\t"BasisNormal" "0 0 1"
\t"BasisU" "1 0 0"
\t"BasisV" "0 1 0"
\t"uv0" "-16 -16 0"
\t"uv1" "-16 16 0"
\t"uv2" "16 16 0"
\t"uv3" "16 -16 0"
\t"sides" ""
}
`;
  const clipNorm = normalizeCsgoGrenadeClipBrushes(vmf);
  assert.equal(clipNorm.blockbulletsNodraw, 6);
  assert.equal(clipNorm.vmfText.includes("TOOLS/TOOLSBLOCKBULLETS_CS"), false);

  const mig = migrateVmfCompatibility(clipNorm.vmfText, { dryRun: false });
  const migText = Buffer.from(mig.bytes).toString("utf8");
  assert.equal(migText.includes("TOOLS/TOOLSBLOCKLIGHT"), false);
  assert.equal(migText.includes("TOOLS\\TOOLSCLIP"), false);
  assert.equal(mig.stats.nonSolidButtonFixed, 2);
  assert.equal(migText.includes("TOOLS/TOOLSNODRAW"), true);

  // Overlay is at Z=32, 16u above world top face Z=16 -> Pass 1 (<4u) misses, Pass 2 (<=32u) binds!
  const bound = bindInfoOverlaySidesInVmf(vmf);
  assert.equal(bound.boundOverlays, 1);
  assert.match(bound.vmfText, /"sides"\s+"\d+"/);
});

test("WS-A.3: repairSkyVmtMissingBaseTextures and ID3v2 APIC/PIC cover detection", () => {
  const tmp = makeTempDir();
  try {
    const skyDir = path.join(tmp, "materials", "skybox");
    fs.mkdirSync(skyDir, { recursive: true });
    const hdrOnlyVmt = path.join(skyDir, "testskyup.vmt");
    const completeVmt = path.join(skyDir, "testskydn.vmt");
    // HDR-only skybox: $basetexture points to missing LDR VTF while $hdrbasetexture VTF exists
    fs.writeFileSync(hdrOnlyVmt, '"sky"\n{\n\t"$basetexture" "skybox/testskyup_missing"\n\t"$hdrbasetexture" "skybox/testskyup_hdr"\n\t"$nofog" "1"\n}\n', "utf8");
    fs.writeFileSync(path.join(skyDir, "testskyup_hdr.vtf"), Buffer.alloc(64, 1));
    fs.writeFileSync(completeVmt, '"sky"\n{\n\t"$basetexture" "skybox/testskydn"\n\t"$hdrbasetexture" "skybox/testskydn"\n}\n', "utf8");
    fs.writeFileSync(path.join(skyDir, "testskydn.vtf"), Buffer.alloc(64, 1));

    const rep = repairSkyVmtMissingBaseTextures(tmp, "testsky");
    assert.equal(rep.redirectedBaseToHdr, 1);
    assert.match(fs.readFileSync(hdrOnlyVmt, "utf8"), /"\$basetexture"\s+"skybox\/testskyup_hdr"/);

    // MP3 ID3v2.3 APIC & ID3v2.2 PIC detection
    const cleanMp3 = buildSyntheticMp3({ isStereo: false, bitrateIdx: 9, withApic: false });
    const apicMp3 = buildSyntheticMp3({ isStereo: false, bitrateIdx: 9, withApic: true });
    const picMp3 = buildSyntheticMp3({ isStereo: false, bitrateIdx: 9, withPicV22: true });

    assert.equal(inspectMp3Header(cleanMp3).hasEmbeddedCover, false);
    assert.equal(inspectMp3Header(apicMp3).hasEmbeddedCover, true);
    assert.equal(inspectMp3Header(picMp3).hasEmbeddedCover, true);

    const soundDir = path.join(tmp, "sound");
    fs.mkdirSync(soundDir, { recursive: true });
    fs.writeFileSync(path.join(soundDir, "clean.mp3"), cleanMp3);
    fs.writeFileSync(path.join(soundDir, "with_cover.mp3"), apicMp3);

    const aud = auditAndRepairAudioDirectory(tmp, { dryRun: true, maxMp3BitrateKbps: 128 });
    assert.equal(aud.scanned, 2);
    assert.equal(aud.issues.length, 1);
    assert.equal(aud.issues[0].file, "sound/with_cover.mp3");
    assert.equal(aud.issues[0].hasEmbeddedCover, true);

    // dryRun=false test via injected spawnSyncImpl: fail stream-copy (-c:a copy) to force fallback re-encode
    const invocations = [];
    const repAud = auditAndRepairAudioDirectory(tmp, {
      dryRun: false,
      ffmpegPath: "mock-ffmpeg",
      ffprobePath: path.join(tmp, "missing_ffprobe"),
      maxMp3BitrateKbps: 128,
      spawnSyncImpl: (_cmd, args) => {
        invocations.push(args);
        if (args.includes("copy")) {
          return { status: 1, stderr: "simulated stream copy failure" };
        }
        const outPath = args[args.length - 1];
        fs.writeFileSync(outPath, buildSyntheticMp3({ isStereo: false, bitrateIdx: 9, withApic: false }));
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.deepEqual(repAud.transcoded, ["sound/with_cover.mp3"]);
    assert.equal(repAud.failed.length, 0);
    assert.equal(invocations.length, 2);
    assert.equal(invocations[0].includes("copy"), true);
    assert.equal(invocations[0].includes("-vn"), true);
    assert.equal(invocations[1].includes("-vn"), true);
    assert.equal(invocations[1].includes("-map_metadata"), true);
    assert.equal(invocations[1].includes("-ac"), true);
    assert.equal(inspectMp3Header(fs.readFileSync(path.join(soundDir, "with_cover.mp3"))).hasEmbeddedCover, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-A.4: validateDemoteSidecarForVmf verifies SHA-256, filters solid IDs after edit, and fails closed on stale IDs", () => {
  const vmf = `world\n{\n\t"id" "1"\n\tsolid\n\t{\n\t\t"id" "101"\n\t}\n\tsolid\n\t{\n\t\t"id" "102"\n\t}\n}\n`;
  const reused = validateDemoteSidecarForVmf(
    { map: "test_map", vmfSha256: "old_hash", demotedSolidIds: ["101", "999"] },
    vmf,
    "test_map"
  );
  assert.equal(reused.active, true);
  assert.equal(reused.status, "reused_after_vmf_edit");
  assert.deepEqual(reused.solidIds, ["101"]);
  assert.deepEqual(reused.missingSolidIds, ["999"]);

  const stale = validateDemoteSidecarForVmf(
    { map: "test_map", vmfSha256: "old_hash", demotedSolidIds: ["888", "999"] },
    vmf,
    "test_map"
  );
  assert.equal(stale.active, false);
  assert.equal(stale.status, "stale_ids_ignored");
});

test("WS-A.5: source-io-coverage isHealTrigger consumes player_heal and blocks false breach from guarded touch attempt", () => {
  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "10"
\t"classname" "filter_activator_team"
\t"targetname" "filt_ct"
\t"filterteam" "3"
\t"Negated" "0"
}
entity
{
\t"id" "11"
\t"classname" "trigger_hurt"
\t"targetname" "medic_zone"
\t"damage" "-25"
\t"spawnflags" "1"
\t"filtername" "filt_ct"
${makeBoxSolidVmf(12, [0, 0, 0], [64, 64, 64], "TOOLS/TOOLSTRIGGER")}
}
`;
  const graph = buildMapIoGraph(Buffer.from(vmf, "utf8"), { mapName: "heal_test" });
  const events = [
    // Rejected team (team=2) touches guarded heal trigger: must NOT falsely trigger guard breach!
    { seq: 1, ts: 1.0, kind: "trigger_touch_attempt", ent_name: "medic_zone", ent_class: "trigger_hurt", ent_pos: [32, 32, 32], activator_team: 2 },
    // Allowed team (team=3) touches and receives real player_heal event!
    { seq: 2, ts: 2.0, kind: "trigger_touch_attempt", ent_name: "medic_zone", ent_class: "trigger_hurt", ent_pos: [32, 32, 32], activator_team: 3 },
    { seq: 3, ts: 2.05, kind: "player_heal", ent_name: "medic_zone", ent_class: "trigger_hurt", ent_pos: [32, 32, 32], activator_team: 3, delta: 25 },
  ];
  const cov = reconcileIoCoverage(graph, events);
  assert.equal(cov.ok, true);
  assert.equal(cov.uncoveredGuards.length, 0);
  assert.equal(cov.summary.sinkGroupsCovered, cov.summary.sinkGroupsTotal);
});

test("WS-B.1: repairEmptyBrushEntities strips empty portals/unnamed breakables, rebuilds named physbox in world space, and fails closed on 0 0 0", () => {
  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
${makeBoxSolidVmf(2, [-256, -256, -64], [256, 256, 0])}
}
entity
{
\t"id" "10"
\t"classname" "func_areaportalwindow"
}
entity
{
\t"id" "11"
\t"classname" "func_breakable"
}
entity
{
\t"id" "12"
\t"classname" "func_physbox_multiplayer"
\t"targetname" "soccer_ball"
\t"origin" "100 200 64"
}
entity
{
\t"id" "13"
\t"classname" "func_physbox"
\t"targetname" "bad_zero_ball"
\t"origin" "0 0 0"
}
`;
  const res = repairEmptyBrushEntities(vmf, { defaultRadius: 16 });
  assert.deepEqual(res.strippedIds.sort(), ["10", "11"]);
  assert.deepEqual(res.rebuiltIds, ["12"]);
  assert.deepEqual(res.skippedOriginIds, ["13"]);
  assert.deepEqual(res.remainingEmptyIds, ["13"]);

  // Verify rebuilt solid exists, has 14 sides, uses non-nodraw material, and is centered around (100, 200, 64) in world space
  assert.equal(res.vmfText.includes("func_areaportalwindow"), false);
  assert.match(res.vmfText, /"targetname"\s+"soccer_ball"[\s\S]*?"material"\s+"DEV\/DEV_MEASUREGENERIC01B"/);
  const ballSection = res.vmfText.slice(res.vmfText.indexOf('"soccer_ball"'), res.vmfText.indexOf('"bad_zero_ball"'));
  const sideCount = (ballSection.match(/\bside\s*\{/g) || []).length;
  assert.equal(sideCount, 14);
  // Check that plane coordinates are near world (100, 200, 64), NOT near (0, 0, 0)
  assert.match(ballSection, /\(116\s+200\s+/);
  assert.match(ballSection, /\(100\s+216\s+/);
});

test("WS-B.2: auditEmbeddedModelsIntegrity catches corrupted/v49/missing-companion MDLs and exempts animation-only *_anm.mdl", () => {
  const tmp = makeTempDir();
  try {
    const modelsDir = path.join(tmp, "models", "custom");
    fs.mkdirSync(modelsDir, { recursive: true });

    // 1. Valid v48 model with companions
    fs.writeFileSync(path.join(modelsDir, "good_prop.mdl"), buildSyntheticMdl({ version: 48, numBodyparts: 1 }));
    fs.writeFileSync(path.join(modelsDir, "good_prop.vvd"), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(modelsDir, "good_prop.dx90.vtx"), Buffer.alloc(64, 1));

    // 2. v48 model missing .vvd and .dx90.vtx
    fs.writeFileSync(path.join(modelsDir, "broken_no_vvd.mdl"), buildSyntheticMdl({ version: 48, numBodyparts: 1 }));

    // 3. Corrupted truncated MDL
    fs.writeFileSync(path.join(modelsDir, "truncated.mdl"), buildSyntheticMdl({ version: 48, numBodyparts: 1, truncate: true }));

    // 4. CS:GO v49 MDL
    fs.writeFileSync(path.join(modelsDir, "csgo_v49.mdl"), buildSyntheticMdl({ version: 49, numBodyparts: 1 }));
    fs.writeFileSync(path.join(modelsDir, "csgo_v49.vvd"), Buffer.alloc(32, 1));
    fs.writeFileSync(path.join(modelsDir, "csgo_v49.dx90.vtx"), Buffer.alloc(32, 1));

    // 5. Animation-only routing model (no .vvd expected -> must be exempted!)
    fs.writeFileSync(path.join(modelsDir, "m_anm.mdl"), buildSyntheticMdl({ version: 48, numBodyparts: 0 }));

    assert.equal(inspectMdlHeader(Buffer.from("NOPE")).valid, false);

    const direct = auditEmbeddedModelsIntegrity(tmp);
    assert.equal(direct.mdlScanned, 5);
    assert.equal(direct.mdlV49List.length, 1);
    assert.equal(direct.corruptedModels.length, 1);
    assert.equal(direct.corruptedModels[0].reason, "truncated_payload");
    assert.equal(direct.missingModelCompanions.length, 1);
    assert.equal(direct.missingModelCompanions[0].file, "models/custom/broken_no_vvd.mdl");

    // Verify auditSoundscapesParticlesAndModels preserves legacy fields + exposes new fields
    const combined = auditSoundscapesParticlesAndModels(tmp);
    assert.equal(combined.mdlScanned, 5);
    assert.equal(combined.mdlV49Count, 1);
    assert.equal(combined.corruptedModels.length, 1);
    assert.equal(combined.missingModelCompanions.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-B.2b: multi-bone v49 MDLs stay v49 while single-bone v49 MDLs downgrade to v48 and pass asset gates", () => {
  const tmp = makeTempDir();
  try {
    const modelsDir = path.join(tmp, "models", "scp");
    fs.mkdirSync(modelsDir, { recursive: true });

    const singleBoneV49 = buildSyntheticMdl({ version: 49, numBones: 1, numBodyparts: 1 });
    const multiBoneV49 = buildSyntheticMdl({ version: 49, numBones: 32, numBodyparts: 1 });

    assert.equal(inspectMdlHeader(singleBoneV49).numBones, 1);
    assert.equal(inspectMdlHeader(multiBoneV49).numBones, 32);
    assert.equal(isMultiBoneV49Mdl(singleBoneV49), false);
    assert.equal(isMultiBoneV49Mdl(multiBoneV49), true);

    const staticPath = path.join(modelsDir, "static_prop.mdl");
    const animatedPath = path.join(modelsDir, "scp_096.mdl");
    fs.writeFileSync(staticPath, singleBoneV49);
    fs.writeFileSync(path.join(modelsDir, "static_prop.vvd"), Buffer.alloc(32, 1));
    fs.writeFileSync(path.join(modelsDir, "static_prop.dx90.vtx"), Buffer.alloc(32, 1));
    fs.writeFileSync(animatedPath, multiBoneV49);
    fs.writeFileSync(path.join(modelsDir, "scp_096.vvd"), Buffer.alloc(32, 1));
    fs.writeFileSync(path.join(modelsDir, "scp_096.dx90.vtx"), Buffer.alloc(32, 1));

    const vmf = `world\n{\n}\nentity\n{\n\t"classname" "prop_static"\n\t"model" "models/scp/static_prop.mdl"\n}\nentity\n{\n\t"classname" "prop_dynamic"\n\t"model" "models/scp/scp_096.mdl"\n}\n`;

    // Before recoverAndPortCsgoModels: audit & strict gate flag single-bone v49 but preserve multi-bone v49
    const auditBefore = auditEmbeddedModelsIntegrity(tmp);
    assert.equal(auditBefore.mdlV49List.length, 1);
    assert.equal(auditBefore.mdlV49List[0].file, "models/scp/static_prop.mdl");
    assert.equal(auditBefore.preservedMultiBoneV49List.length, 1);
    assert.equal(auditBefore.preservedMultiBoneV49List[0].file, "models/scp/scp_096.mdl");
    assert.equal(auditBefore.preservedMultiBoneV49List[0].numBones, 32);

    // recoverAndPortCsgoModels downgrades only single-bone v49 -> v48 and leaves multi-bone v49 untouched
    const portRes = recoverAndPortCsgoModels({
      vmfText: vmf,
      assetDir: tmp,
      targetVpks: [],
      sourceVpks: [],
    });
    assert.equal(portRes.downgradedExistingModels.length, 1);
    assert.equal(portRes.downgradedExistingModels[0].path, "models/scp/static_prop.mdl");
    assert.equal(portRes.preservedMultiBoneV49Models.length, 1);
    assert.equal(portRes.preservedMultiBoneV49Models[0].path, "models/scp/scp_096.mdl");
    assert.equal(portRes.preservedMultiBoneV49Models[0].numBones, 32);

    assert.equal(fs.readFileSync(staticPath).readInt32LE(4), 48);
    assert.equal(fs.readFileSync(animatedPath).readInt32LE(4), 49);

    // After recoverAndPortCsgoModels: audit & strict gate pass with zero blockers
    const auditAfter = auditEmbeddedModelsIntegrity(tmp);
    assert.equal(auditAfter.mdlV49List.length, 0);
    assert.equal(auditAfter.preservedMultiBoneV49List.length, 1);

    const gateAfter = enforceStrictAssetGate({
      vmfText: vmf,
      resolveAsset: (rel) => {
        const abs = path.join(tmp, rel);
        return fs.existsSync(abs) ? { found: true, content: fs.readFileSync(abs) } : { found: false };
      },
    });
    assert.equal(gateAfter.ok, true);
    assert.equal(gateAfter.v49Models.length, 0);
    assert.equal(gateAfter.preservedMultiBoneV49Models.length, 1);
    assert.equal(gateAfter.preservedMultiBoneV49Models[0].path, "models/scp/scp_096.mdl");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-B.3: demoteTranslucentWorldBrushesToFuncDetail (VMT-proven only), auditAndPruneOversizedVisclusters, and reprojectBspVisibilityConservative", () => {
  const tmp = makeTempDir();
  try {
    // Write real VMTs: glass_real is $translucent 1; glass_fake_name is opaque!
    const matDir = path.join(tmp, "materials", "custom");
    fs.mkdirSync(matDir, { recursive: true });
    fs.writeFileSync(path.join(matDir, "glass_real.vmt"), '"LightmappedGeneric" { "$basetexture" "a" "$translucent" "1" }\n');
    fs.writeFileSync(path.join(matDir, "glass_fake_name.vmt"), '"LightmappedGeneric" { "$basetexture" "b" }\n');

    const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
${makeBoxSolidVmf(2, [0, 0, 0], [1000, 1000, 16], "custom/glass_fake_name")}
${makeBoxSolidVmf(3, [0, 0, 16], [16, 1000, 500], "custom/glass_real")}
${makeBoxSolidVmf(4, [200, 200, 100], [300, 300, 200], "custom/glass_real")}
${makeBoxSolidVmf(5, [400, 400, 100], [500, 500, 200], "custom/glass_fake_name")}
${makeBoxSolidVmf(6, [600, 600, 100], [700, 700, 200], "custom/unknown_mat")}
}
entity
{
\t"id" "20"
\t"classname" "func_viscluster"
${makeBoxSolidVmf(21, [10, 10, 10], [990, 990, 490], "TOOLS/TOOLSTRIGGER")}
}
entity
{
\t"id" "30"
\t"classname" "func_viscluster"
${makeBoxSolidVmf(31, [100, 100, 100], [200, 200, 200], "TOOLS/TOOLSTRIGGER")}
}
`;
    const dem = demoteTranslucentWorldBrushesToFuncDetail(vmf, { assetsDir: tmp });
    // Solid 4 (interior VMT-proven translucent) -> demoted!
    // Solid 3 (touches outer hull X=0) -> skippedSealingIds!
    // Solid 5 (opaque despite "glass" in name) -> untouched!
    // Solid 6 (missing VMT) -> skippedUnresolvedIds (Fail-Closed)!
    assert.deepEqual(dem.demotedSolidIds, ["4"]);
    assert.deepEqual(dem.skippedSealingIds, ["3"]);
    assert.deepEqual(dem.skippedUnresolvedIds, ["6"]);
    assert.match(dem.vmfText, /"classname"\s+"func_detail"/);

    const vc = auditAndPruneOversizedVisclusters(vmf);
    assert.equal(vc.totalVisclusters, 2);
    assert.deepEqual(vc.prunedIds, ["20"]);
    assert.equal(vc.vmfText.includes('"id" "20"'), false);
    assert.equal(vc.vmfText.includes('"id" "30"'), true);

    // Conservative BSP visibility reprojection (3 clusters: 0 sees 0,1; 1 sees 0,1,2; 2 sees 1,2)
    const leafs = [
      { cluster: 0, mins: [0, 0, 0], maxs: [100, 100, 100] },
      { cluster: 1, mins: [100, 0, 0], maxs: [200, 100, 100] },
      { cluster: 2, mins: [200, 0, 0], maxs: [300, 100, 100] },
    ];
    const srcPvs = [new Uint8Array([0b011]), new Uint8Array([0b111]), new Uint8Array([0b110])];
    const srcPas = [new Uint8Array([0b111]), new Uint8Array([0b111]), new Uint8Array([0b111])];
    const srcBsp = buildMinimalBsp({
      lumps: {
        4: buildVisLump(srcPvs, srcPas),
        10: buildLeafLumpV1(leafs),
      },
    });
    // Target BSP has collapsed empty Lump 4 + a Lump 35 sentinel that MUST remain untouched
    const gameLumpSentinel = Buffer.from("LUMP35_MUST_NOT_SHIFT_0123456789", "utf8");
    const dstBsp = buildMinimalBsp({
      lumps: {
        4: Buffer.alloc(4, 0),
        10: buildLeafLumpV1(leafs),
        35: gameLumpSentinel,
      },
    });
    const origLump35Ofs = dstBsp.readInt32LE(8 + 35 * 16);
    const origLump35Len = dstBsp.readInt32LE(8 + 35 * 16 + 4);

    const reproj = reprojectBspVisibilityConservative({ sourceBspBuf: srcBsp, targetBspBuf: dstBsp });
    assert.equal(reproj.ok, true);
    assert.equal(reproj.sourceClusters, 3);
    assert.equal(reproj.targetClusters, 3);
    assert.equal(reproj.writeMode, "eof_append");
    assert.equal(reproj.unmappedTargetClusters, 0);

    // Verify Lump 35 was NOT shifted or corrupted
    assert.equal(reproj.outputBspBuf.readInt32LE(8 + 35 * 16), origLump35Ofs);
    assert.equal(reproj.outputBspBuf.readInt32LE(8 + 35 * 16 + 4), origLump35Len);
    assert.equal(
      reproj.outputBspBuf.subarray(origLump35Ofs, origLump35Ofs + origLump35Len).toString("utf8"),
      "LUMP35_MUST_NOT_SHIFT_0123456789"
    );

    // Verify PVS cluster 0 sees cluster 1 but NOT cluster 2, while PAS cluster 0 sees all 3
    const visOfs = reproj.outputBspBuf.readInt32LE(8 + 4 * 16);
    const visLen = reproj.outputBspBuf.readInt32LE(8 + 4 * 16 + 4);
    const visSlice = reproj.outputBspBuf.subarray(visOfs, visOfs + visLen);
    assert.equal(visSlice.readInt32LE(0), 3);
    const c0Pvs = decodeVisRow(visSlice, visSlice.readInt32LE(4), 3);
    const c0Pas = decodeVisRow(visSlice, visSlice.readInt32LE(8), 3);
    assert.equal(c0Pvs[0] & 0b111, 0b011);
    assert.equal(c0Pas[0] & 0b111, 0b111);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-B.4: point_worldtext nonAsciiRisk flag and skipPointWorldtextNonAscii guard", () => {
  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "2"
\t"classname" "point_worldtext"
\t"targetname" "wt_sign"
\t"message" "ARMORY"
}
entity
{
\t"id" "3"
\t"classname" "game_text"
\t"targetname" "gt_msg"
\t"message" "ROUND START"
}
`;
  const extracted = extractVmfEntityTexts(vmf);
  const wt = extracted.entries.find((e) => e.classname === "point_worldtext");
  const gt = extracted.entries.find((e) => e.classname === "game_text");
  assert.equal(wt.nonAsciiRisk, true);
  assert.equal(gt.nonAsciiRisk, false);

  const guarded = applyVmfEntityTranslations(
    vmf,
    { ARMORY: "武器库", "ROUND START": "回合开始" },
    { skipPointWorldtextNonAscii: true }
  );
  assert.equal(guarded.replacedCount, 1);
  assert.equal(guarded.skippedPointWorldtextNonAscii, 1);
  assert.equal(guarded.vmfText.includes('"ARMORY"'), true);
  assert.equal(guarded.vmfText.includes('"回合开始"'), true);
  assert.equal(guarded.warnings[0].code, "POINT_WORLDTEXT_NON_ASCII_SKIPPED");
});

test("WS-B.5: source-artifact-runtime auto-discovers lockBranchName, strafe forward/back/seatTarget, laserDamageBridges, and VScript ops", () => {
  const tmp = makeTempDir();
  try {
    const vscriptDir = path.join(tmp, "scripts", "vscripts");
    fs.mkdirSync(vscriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscriptDir, "demo.nut"),
      `function TurnChicken() { activator.SetModel("models/chicken/chicken.mdl"); }
function OpenGate() { EntFire("gate_main", "Open", "", 0.5); }
function ComplexLoop() { for (local i = 0; i < 5; i++) { } }
`,
      "utf8"
    );

    const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "10"
\t"classname" "func_physbox"
\t"targetname" "kart_body"
}
entity
{
\t"id" "11"
\t"classname" "logic_branch"
\t"targetname" "kart_lock"
}
entity
{
\t"id" "12"
\t"classname" "func_button"
\t"targetname" "kart_btn"
\t"parentname" "kart_body"
\tconnections
\t{
\t\t"OnPressed" "kart_ui,Activate,,0,-1"
\t\t"OnPressed" "!activator,SetParent,kart_body,0,-1"
\t\t"OnPressed" "kart_lock,SetValue,1,0,-1"
\t}
}
entity
{
\t"id" "13"
\t"classname" "game_ui"
\t"targetname" "kart_ui"
\t"parentname" "kart_seat"
\tconnections
\t{
\t\t"PressedMoveLeft" "th_l,Activate,,0,-1"
\t\t"PressedMoveRight" "th_r,Activate,,0,-1"
\t\t"PressedForward" "th_f,Activate,,0,-1"
\t\t"PressedBack" "th_b,Activate,,0,-1"
\t}
}
entity
{
\t"id" "14"
\t"classname" "env_laser"
\t"targetname" "trap_laser"
\t"LaserTarget" "trap_laser_end"
\t"damage" "50000"
}
entity
{
\t"id" "15"
\t"classname" "logic_script"
\t"targetname" "script_runner"
\t"vscripts" "demo.nut"
}
`;
    const audit = discoverArtifactsAndAnchors(Buffer.from(vmf, "utf8"), { vscriptDir: tmp });
    assert.equal(audit.runtimeConfig.gameUiVehicles["kart_body"].lockBranchName, "kart_lock");
    assert.equal(audit.runtimeConfig.gameUiStrafeBridges["kart_ui"].seatTarget, "kart_seat");
    assert.equal(audit.runtimeConfig.gameUiStrafeBridges["kart_ui"].forwardActions.length, 1);
    assert.equal(audit.runtimeConfig.gameUiStrafeBridges["kart_ui"].backActions.length, 1);
    assert.equal(audit.runtimeConfig.laserDamageBridges.length, 1);
    assert.equal(audit.runtimeConfig.laserDamageBridges[0].laserName, "trap_laser");
    assert.deepEqual(audit.runtimeConfig.scriptedFunctions.TurnChicken, {
      op: "activator_model_swap",
      model: "models/chicken/chicken.mdl",
    });
    assert.deepEqual(audit.runtimeConfig.scriptedFunctions.OpenGate, {
      op: "ent_fire",
      target: "gate_main",
      input: "Open",
      param: "",
      delay: 0.5,
    });
    assert.deepEqual(audit.unresolvedVscriptFunctions, [{ script: "demo.nut", functionName: "ComplexLoop" }]);

    const gen = generateRuntimeMapConfigLua(audit, { mapName: "test_generic_map" });
    assert.match(gen.luaText, /\["laserDamageBridges"\]/);
    assert.match(gen.luaText, /\["lockBranchName"\] = "kart_lock"/);
    assert.match(gen.luaText, /\["scriptedFunctions"\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("WS-D: decision-quality-gate defaults to generic theme and auditLogicAutoStartupTriggers catches auto door triggers", async () => {
  let capturedBody = null;
  await evaluateLocalizedSign({
    originalText: "EXIT",
    localizedText: "出口",
    apiBase: "http://127.0.0.1:9999",
    apiKey: "dummy-test-key",
    fetchImpl: async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          answers: {
            natural_chinese: { value: true, confidence: 0.95 },
            readable_no_clip: { value: true, confidence: 0.95 },
            style_fit: { value: 3 },
          },
        }),
      };
    },
  });
  assert.equal(capturedBody.input[0].text.includes("Map theme: generic"), true);
  assert.equal(/jailbreak/i.test(capturedBody.questions.natural_chinese.instructions), false);

  const vmf = `world\n{\n\t"id" "1"\n\t"classname" "worldspawn"\n}\nentity\n{\n\t"id" "2"\n\t"classname" "logic_auto"\n\tconnections\n\t{\n\t\t"OnMapSpawn" "main_door,Open,,30,-1"\n\t}\n}\nentity\n{\n\t"id" "3"\n\t"classname" "func_door"\n\t"targetname" "main_door"\n}\n`;
  const la = auditLogicAutoStartupTriggers(vmf);
  assert.equal(la.logicAutoCount, 1);
  assert.equal(la.startupMechanismTriggers.length, 1);
  assert.equal(la.startupMechanismTriggers[0].target, "main_door");
});
