import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripMp3MetadataLossless } from "../src/formats/audio.mjs";
import { convertOpaqueDxtToDxt1Lossless } from "../src/formats/vtf.mjs";
import {
  applyFiveTierStaticPropPolicy,
  buildMdlBboxMapFromDirs,
  downgradeSafeDynamicProps,
} from "../src/map-root-optimizer.mjs";
import {
  PAK_LOSSLESS_OPT_RECEIPT_SCHEMA,
  buildStoredPakZip,
  computeBspNonPak63DecodedDigest,
  rebuildBspWithStoredPak,
  sha256Hex,
} from "../src/porting/bsp-pak-lossless-optimizer.mjs";

const FLOW_GATE_URL = new URL("../../../Ported-Maps/verify-flow-gate.mjs", import.meta.url);
let findVisualSheets = null;
let verifyFlowGate = null;
if (fs.existsSync(FLOW_GATE_URL)) {
  const mod = await import(FLOW_GATE_URL.href);
  findVisualSheets = mod.findVisualSheets;
  verifyFlowGate = mod.verifyFlowGate;
}

function makeMpegLayer3Frame({ verBits = 3, brIdx = 9, srBits = 0, padBit = 0, fill = 0x55 } = {}) {
  // verBits=3 (MPEG1), layerBits=1 (Layer III), no CRC (1) -> 0xFB
  const b1 = 0xe0 | (verBits << 3) | (1 << 1) | 1;
  const b2 = (brIdx << 4) | (srBits << 2) | (padBit << 1);
  const sr = verBits === 3 ? 44100 : 22050;
  const kbps = verBits === 3
    ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320][brIdx]
    : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160][brIdx];
  const coeff = verBits === 3 ? 144000 : 72000;
  const len = Math.floor((coeff * kbps) / sr) + padBit;
  const buf = Buffer.alloc(len, fill);
  buf[0] = 0xff;
  buf[1] = b1;
  buf[2] = b2;
  buf[3] = 0xc0; // mono
  return buf;
}

function writeSyncsafe32(buf, off, val) {
  buf[off] = (val >>> 21) & 0x7f;
  buf[off + 1] = (val >>> 14) & 0x7f;
  buf[off + 2] = (val >>> 7) & 0x7f;
  buf[off + 3] = val & 0x7f;
}

test("stripMp3MetadataLossless: fast-returns on raw tagless MP3 and preserves VBR Xing + MPEG-2 frames", () => {
  // 1. Tagless MP3 must return unchanged (RS2)
  const rawAudio = Buffer.concat([
    makeMpegLayer3Frame({ verBits: 3, brIdx: 3, fill: 0x11 }), // VBR Xing 48kbps header frame
    makeMpegLayer3Frame({ verBits: 3, brIdx: 9, fill: 0x22 }), // 128kbps audio frame
    makeMpegLayer3Frame({ verBits: 3, brIdx: 11, fill: 0x33 }),
  ]);
  const taglessRes = stripMp3MetadataLossless(rawAudio);
  assert.equal(taglessRes.changed, false);
  assert.equal(taglessRes.bytesSaved, 0);

  // 2. ID3v2.4 with APIC frame + 0x10 Footer (+10B) + fake 0xFF 0xFB inside cover + zero padding + VBR frames
  const apicData = Buffer.alloc(2048, 0xaa);
  apicData[100] = 0xff;
  apicData[101] = 0xfb; // fake single sync byte inside JPEG cover
  const apicFrame = Buffer.alloc(10 + apicData.length);
  apicFrame.write("APIC", 0, "ascii");
  writeSyncsafe32(apicFrame, 4, apicData.length);
  apicData.copy(apicFrame, 10);

  const id3Hdr = Buffer.alloc(10);
  id3Hdr.write("ID3", 0, "ascii");
  id3Hdr[3] = 4; // v2.4
  id3Hdr[4] = 0;
  id3Hdr[5] = 0x10; // Footer present!
  writeSyncsafe32(id3Hdr, 6, apicFrame.length);
  const footer = Buffer.from("3DI\x04\x00\x10\x00\x00\x00\x00", "binary");
  const zeroPad = Buffer.alloc(64, 0x00);

  const taggedVbr = Buffer.concat([id3Hdr, apicFrame, footer, zeroPad, rawAudio]);
  const stripped = stripMp3MetadataLossless(taggedVbr);
  assert.equal(stripped.changed, true);
  assert.equal(stripped.hasEmbeddedCover, true);
  assert.equal(stripped.buffer.equals(rawAudio), true, "Must preserve VBR first frame + all MPEG bytes bit-for-bit");

  // 3. MPEG-2 22050 Hz (72000 coeff) dual-frame lock
  const mpeg2Audio = Buffer.concat([
    makeMpegLayer3Frame({ verBits: 2, brIdx: 8, srBits: 0, fill: 0x44 }),
    makeMpegLayer3Frame({ verBits: 2, brIdx: 8, srBits: 0, fill: 0x55 }),
  ]);
  const bigPadTag = Buffer.alloc(10 + 5000, 0);
  bigPadTag.write("ID3", 0, "ascii");
  bigPadTag[3] = 3;
  writeSyncsafe32(bigPadTag, 6, 5000);
  const mpeg2Res = stripMp3MetadataLossless(Buffer.concat([bigPadTag, mpeg2Audio]));
  assert.equal(mpeg2Res.changed, true);
  assert.equal(mpeg2Res.sampleRate, 22050);
  assert.equal(mpeg2Res.buffer.equals(mpeg2Audio), true);
});

function buildVtf74Dxt5Fixture({
  w = 8,
  h = 8,
  mips = 2,
  flags = 0x2020, // EIGHTBITALPHA | HINT_DXT5
  includeCrc = true,
  includeSheet = true,
  mutateBlock = null,
} = {}) {
  // Resources: [0x01 thumb], [0x30 image], optional [CRC 0x435243 flags=2], optional [SHEET 0x100000]
  const resList = [
    { tag: [0x01, 0x00, 0x00], rFlags: 0, off: 104 },
    { tag: [0x30, 0x00, 0x00], rFlags: 0, off: 112 },
  ];
  if (includeCrc) resList.push({ tag: [0x43, 0x52, 0x43], rFlags: 0x02, off: 0xdeadbeef });
  const headerSize = 112; // 80 + 4*8 = 112 padded
  const lowResBytes = Buffer.from([0xff, 0xff, 0x00, 0x00, 0xaa, 0xaa, 0xaa, 0xaa]); // 4x4 DXT1 thumb at 112..120
  const imgOff = headerSize + lowResBytes.length;

  let totalBlocks = 0;
  for (let m = mips - 1; m >= 0; m--) {
    const mw = Math.max(1, w >> m);
    const mh = Math.max(1, h >> m);
    totalBlocks += Math.max(1, (mw + 3) >> 2) * Math.max(1, (mh + 3) >> 2);
  }
  const imgBuf = Buffer.alloc(totalBlocks * 16);
  for (let bi = 0; bi < totalBlocks; bi++) {
    const o = bi * 16;
    imgBuf[o] = 255;     // a0
    imgBuf[o + 1] = 255; // a1 (note: a0<=a1 -> pal[6]=0, pal[7]=255, indices=0 -> pal[0]=255!)
    // bytes 2..7 = 0 (all 16 texels use index 0 -> alpha 255)
    imgBuf.writeUInt16LE(0xf800, o + 8);  // c0 > c1
    imgBuf.writeUInt16LE(0x07e0, o + 10); // c1
    imgBuf.writeUInt32LE(0x1b1b1b1b, o + 12);
    if (mutateBlock) mutateBlock(imgBuf, bi, o);
  }

  const alignGap = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const sheetPayload = Buffer.from("SHEET_PARTICLE_DATA_PAYLOAD", "ascii");
  const sheetOff = imgOff + imgBuf.length + alignGap.length;
  if (includeSheet) resList.push({ tag: [0x10, 0x00, 0x00], rFlags: 0, off: sheetOff });

  resList[0].off = headerSize;
  resList[1].off = imgOff;

  const hdr = Buffer.alloc(headerSize, 0);
  hdr.write("VTF\0", 0, "ascii");
  hdr.writeUInt32LE(7, 4);
  hdr.writeUInt32LE(4, 8);
  hdr.writeUInt32LE(headerSize, 12);
  hdr.writeUInt16LE(w, 16);
  hdr.writeUInt16LE(h, 18);
  hdr.writeUInt32LE(flags, 20);
  hdr.writeUInt16LE(1, 24); // frames
  hdr.writeInt32LE(15, 52); // DXT5
  hdr.writeUInt8(mips, 56);
  hdr.writeInt32LE(13, 57); // lowRes DXT1
  hdr.writeUInt8(4, 61);
  hdr.writeUInt8(4, 62);
  hdr.writeUInt16LE(1, 63); // depth
  hdr.writeUInt32LE(resList.length, 68);
  for (let i = 0; i < resList.length; i++) {
    const ro = 80 + i * 8;
    hdr[ro] = resList[i].tag[0];
    hdr[ro + 1] = resList[i].tag[1];
    hdr[ro + 2] = resList[i].tag[2];
    hdr[ro + 3] = resList[i].rFlags;
    hdr.writeUInt32LE(resList[i].off >>> 0, ro + 4);
  }

  return {
    vtf: Buffer.concat([hdr, lowResBytes, imgBuf, ...(includeSheet ? [alignGap, sheetPayload] : [])]),
    totalBlocks,
    headerSize,
    imgOff,
    sheetPayload,
  };
}

test("convertOpaqueDxtToDxt1Lossless: preserves RGB bit-for-bit, strips 0x435243 CRC, shifts VTF_RSRC_SHEET, and rejects subtle alpha/BC1 traps", () => {
  // 1. Valid opaque VTF 7.4 with CRC + trailing SHEET + c0===c1 block containing 0b11 index
  const fix = buildVtf74Dxt5Fixture({
    mutateBlock: (buf, bi, o) => {
      if (bi === 0) {
        buf.writeUInt16LE(0x1234, o + 8);
        buf.writeUInt16LE(0x1234, o + 10); // c0 === c1
        buf.writeUInt32LE(0xffffffff, o + 12); // all 0b11 indices -> must normalize to 0x00000000!
      }
    },
  });
  const res = convertOpaqueDxtToDxt1Lossless(fix.vtf);
  assert.equal(res.changed, true);
  assert.equal(res.bytesSaved, fix.totalBlocks * 8);
  assert.equal(res.buffer.readUInt32LE(12), fix.headerSize, "headerSize must stay unchanged");
  assert.equal(res.buffer.readInt32LE(52), 13, "format must become DXT1 (13)");
  assert.equal(res.buffer.readUInt32LE(20) & (0x1000 | 0x2000 | 0x0020), 0, "alpha & HINT_DXT5 flags cleared");
  assert.equal(res.buffer.readUInt32LE(68), 3, "CRC resource removed (4 -> 3)");
  // Block 0 (c0===c1) indices normalized to 0
  assert.equal(res.buffer.readUInt32LE(fix.imgOff + 4), 0x00000000);
  // Block 1 (c0>c1) color sub-block preserved verbatim
  assert.equal(res.buffer.readUInt16LE(fix.imgOff + 8), 0xf800);
  assert.equal(res.buffer.readUInt32LE(fix.imgOff + 12), 0x1b1b1b1b);
  // Trailing VTF_RSRC_SHEET offset shifted accurately and payload intact
  const newSheetOff = res.buffer.readUInt32LE(80 + 2 * 8 + 4);
  assert.equal(
    res.buffer.subarray(newSheetOff, newSheetOff + fix.sheetPayload.length).equals(fix.sheetPayload),
    true,
  );

  // 2. Negative: a0=255, a1=255 with texel 15 using index 6 (pal[6] === 0 transparent!) -> MUST REJECT (B3)
  const trapIdx6 = buildVtf74Dxt5Fixture({
    mutateBlock: (buf, bi, o) => {
      if (bi === 1) buf[o + 7] = 6 << 5; // last texel index = 6
    },
  });
  assert.equal(convertOpaqueDxtToDxt1Lossless(trapIdx6.vtf).changed, false);

  // 3. Negative: a0=255, a1=254 with index 2 -> Math.floor((6*255+254)/7) = 254 != 255 -> MUST REJECT (RS1)
  const trap254 = buildVtf74Dxt5Fixture({
    mutateBlock: (buf, bi, o) => {
      if (bi === 0) {
        buf[o] = 255;
        buf[o + 1] = 254;
        buf[o + 2] = 2; // texel 0 uses pal[2] = 254
      }
    },
  });
  assert.equal(convertOpaqueDxtToDxt1Lossless(trap254.vtf).changed, false);

  // 4. Negative: c0 < c1 -> MUST REJECT (B3)
  const trapC0LtC1 = buildVtf74Dxt5Fixture({
    mutateBlock: (buf, bi, o) => {
      if (bi === 0) {
        buf.writeUInt16LE(0x0010, o + 8);
        buf.writeUInt16LE(0xf800, o + 10);
      }
    },
  });
  assert.equal(convertOpaqueDxtToDxt1Lossless(trapC0LtC1.vtf).changed, false);

  // 5. Negative: < 4x4 or SSBUMP (RS1)
  assert.equal(convertOpaqueDxtToDxt1Lossless(buildVtf74Dxt5Fixture({ w: 2, h: 4, mips: 1 }).vtf).changed, false);
  assert.equal(convertOpaqueDxtToDxt1Lossless(buildVtf74Dxt5Fixture({ flags: 0x08000000 }).vtf).changed, false);
});

test("buildMdlBboxMapFromDirs: diag <= 1 stays unknown for fade tiers while preserving isStaticProp for downgradeSafeDynamicProps (RS3)", () => {
  const zeroBoxMdl = Buffer.alloc(160, 0);
  zeroBoxMdl.write("IDST", 0, "ascii");
  zeroBoxMdl.writeInt32LE(48, 4);
  zeroBoxMdl.writeUInt32LE(0x10, 152); // STUDIOHDR_FLAGS_STATIC_PROP

  const map = buildMdlBboxMapFromDirs([], {
    referencedModels: ["models/test/zero_bbox.mdl"],
    resolveAssetHeader: () => zeroBoxMdl,
  });
  const entry = map.get("models/test/zero_bbox.mdl");
  assert.deepEqual(entry, { diag: null, isStaticProp: true });

  const vmf = [
    "entity",
    "{",
    '\t"id" "10"',
    '\t"classname" "prop_dynamic"',
    '\t"model" "models/test/zero_bbox.mdl"',
    '\t"origin" "0 0 64"',
    "}",
    "",
  ].join("\n");

  const down = downgradeSafeDynamicProps(vmf, { staticPropCapableModels: map });
  assert.equal(down.stats.converted, 1, "Must preserve isStaticProp=true for downgradeSafeDynamicProps");

  const fiveTier = applyFiveTierStaticPropPolicy(down.bytes, map);
  assert.equal(fiveTier.stats.byTier.unknown, 1, "diag===null must fall into unknown, NEVER T1!");
  assert.equal(fiveTier.stats.fadeAssigned, 0);
});

function buildMinimalValidBsp({ entityText = '{\n"classname" "worldspawn"\n}\n', pakEntries = [{ name: "a.txt", data: Buffer.from("hello") }] } = {}) {
  const hdr = Buffer.alloc(1036, 0);
  hdr.write("VBSP", 0, "ascii");
  hdr.writeInt32LE(20, 4);

  const entBuf = Buffer.from(entityText + "\0", "utf8");
  const entPad = Buffer.alloc((4 - (entBuf.length % 4)) % 4, 0);

  // Lump 35 with 1 uncompressed sprp sub-lump
  const sprpPayload = Buffer.alloc(12, 0); // 0 models, 0 leaves, 0 props
  const glDir = Buffer.alloc(4 + 16, 0);
  const entOff = 1036;
  const glOff = entOff + entBuf.length + entPad.length;
  glDir.writeInt32LE(1, 0);
  glDir.writeInt32LE(0x73707270, 4); // 'sprp'
  glDir.writeUInt16LE(0, 8); // flags = 0
  glDir.writeUInt16LE(10, 10); // v10
  glDir.writeInt32LE(glOff + 20, 12); // global fileofs
  glDir.writeInt32LE(sprpPayload.length, 16);
  const glBuf = Buffer.concat([glDir, sprpPayload]);

  const pakOff = glOff + glBuf.length;
  const pakBuf = buildStoredPakZip(pakEntries);

  hdr.writeInt32LE(entOff, 8 + 0 * 16);
  hdr.writeInt32LE(entBuf.length, 12 + 0 * 16);
  hdr.writeInt32LE(glOff, 8 + 35 * 16);
  hdr.writeInt32LE(glBuf.length, 12 + 35 * 16);
  hdr.writeInt32LE(pakOff, 8 + 40 * 16);
  hdr.writeInt32LE(pakBuf.length, 12 + 40 * 16);

  return Buffer.concat([hdr, entBuf, entPad, glBuf, pakBuf]);
}

test("verify-flow-gate cryptographic pak-lossless-opt-receipt bridge passes on pure pak repack and FAILS CLOSED on 1-byte entity mutation + RS4 containment", (t) => {
  if (!verifyFlowGate || !findVisualSheets) {
    t.skip("external Ported-Maps/verify-flow-gate.mjs not present in standalone checkout");
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-gate-pakopt-"));
  try {
    const mapName = "jb_test_pakopt";
    const mapDir = path.join(tmpRoot, mapName);
    fs.mkdirSync(mapDir, { recursive: true });

    const preBsp = buildMinimalValidBsp({
      entityText: '{\n"classname" "worldspawn"\n}\n{\n"classname" "func_button"\n"targetname" "btn1"\n}\n',
      pakEntries: [
        { name: "materials/foo.vmt", data: Buffer.from('"LightmappedGeneric" { "$basetexture" "foo" }') },
        { name: "stale.txt", data: Buffer.from("dead") },
      ],
    });
    const preSha = sha256Hex(preBsp);
    const preDigest = computeBspNonPak63DecodedDigest(preBsp);

    // Repack only Lump 40 (removing stale.txt)
    const pakOff = preBsp.readInt32LE(8 + 40 * 16);
    const postBsp = rebuildBspWithStoredPak(preBsp, pakOff, [
      { name: "materials/foo.vmt", data: Buffer.from('"LightmappedGeneric" { "$basetexture" "foo" }') },
    ]);
    const postSha = sha256Hex(postBsp);
    const postDigest = computeBspNonPak63DecodedDigest(postBsp);
    assert.NotEqual?.(preSha, postSha);
    assert.notEqual(preSha, postSha);
    assert.equal(postDigest.nonPak63DecodedDigestSha256, preDigest.nonPak63DecodedDigestSha256);

    fs.writeFileSync(path.join(mapDir, `${mapName}.bsp`), postBsp);
    fs.writeFileSync(path.join(tmpRoot, `run-${mapName}-e2e.mjs`), "// canonical v2 script\n");
    fs.writeFileSync(path.join(mapDir, "e2e-report.json"), JSON.stringify({
      schema: "ai-hammer-e2e-playbook-report-v2",
      map: mapName,
      target: "testserver",
      bspSha256: preSha,
      phase0: { gm: "Normal", hpBefore: 100, hpAfter: 85, svLuaErrs: 0 },
      totalSvLuaErrs: 0,
      totalComponents: 1,
      coveredComponents: 1,
      uncoveredComponents: [],
      total: 1,
      passed: 1,
      yellowCount: 0,
      failCount: 0,
      results: [
        {
          id: "pb1",
          verdict: "PASS",
          svLuaErrs: 0,
          componentIds: ["comp_1"],
          steps: [{ action: "press", componentId: "comp_1", ok: true }],
        },
      ],
      ioCoverage: {
        schema: "source1-io-coverage-v1",
        ok: true,
        uncoveredEntries: [],
        uncoveredGuards: [],
        uncoveredSinks: [],
        waivedEntries: [],
        summary: {
          liveEntriesTotal: 1,
          liveEntriesActive: 1,
          liveEntriesCovered: 1,
          liveEntriesWaived: 0,
          guardsTotal: 0,
          guardsCovered: 0,
          entriesReachingAnySink: 1,
          runtimeEventCount: 3,
        },
      },
    }, null, 2));

    // Without receipt -> must FAIL with stale E2E report
    const failNoReceipt = verifyFlowGate({ gate: "real_play_e2e", map: mapName, portedRoot: tmpRoot });
    assert.equal(failNoReceipt.passed, false);
    assert.equal(failNoReceipt.failures.some((f) => f.includes("stale E2E report")), true);

    // With valid receipt -> must PASS!
    fs.writeFileSync(path.join(mapDir, "pak-lossless-opt-receipt.json"), JSON.stringify({
      schema: PAK_LOSSLESS_OPT_RECEIPT_SCHEMA,
      map: mapName,
      preOptBspSha256: preSha,
      postOptBspSha256: postSha,
      nonPak63DecodedDigestSha256: preDigest.nonPak63DecodedDigestSha256,
      all63NonPakLumpsIdentical: true,
    }, null, 2));
    const passWithReceipt = verifyFlowGate({ gate: "real_play_e2e", map: mapName, portedRoot: tmpRoot });
    assert.equal(passWithReceipt.passed, true, `Expected PASS, got failures: ${JSON.stringify(passWithReceipt.failures)}`);

    // Mutation Falsifiability Test (r2-test-falsifiability): mutate 1 byte of entity targetname btn1 -> btn2 AND forge postOptBspSha256!
    const mutatedBsp = buildMinimalValidBsp({
      entityText: '{\n"classname" "worldspawn"\n}\n{\n"classname" "func_button"\n"targetname" "btn2"\n}\n',
      pakEntries: [
        { name: "materials/foo.vmt", data: Buffer.from('"LightmappedGeneric" { "$basetexture" "foo" }') },
      ],
    });
    const mutatedSha = sha256Hex(mutatedBsp);
    fs.writeFileSync(path.join(mapDir, `${mapName}.bsp`), mutatedBsp);
    fs.writeFileSync(path.join(mapDir, "pak-lossless-opt-receipt.json"), JSON.stringify({
      schema: PAK_LOSSLESS_OPT_RECEIPT_SCHEMA,
      map: mapName,
      preOptBspSha256: preSha,
      postOptBspSha256: mutatedSha,
      nonPak63DecodedDigestSha256: preDigest.nonPak63DecodedDigestSha256,
      all63NonPakLumpsIdentical: true,
    }, null, 2));
    const failOnMutatedEntity = verifyFlowGate({ gate: "real_play_e2e", map: mapName, portedRoot: tmpRoot });
    assert.equal(failOnMutatedEntity.passed, false, "1-byte entity mutation MUST fail closed!");

    // RS4: findVisualSheets handles object entries and contains foreign absolute / traversal paths inside visualDir
    const visDir = path.join(mapDir, "visual_audit_final");
    fs.mkdirSync(visDir, { recursive: true });
    for (const s of ["sheet_1.png", "sheet_2.png", "sheet_3.png"]) {
      fs.writeFileSync(path.join(visDir, s), Buffer.alloc(12000, 1));
    }
    fs.writeFileSync(path.join(mapDir, "outside.png"), Buffer.alloc(12000, 1));
    const sheets = findVisualSheets(visDir, {
      sheets: [
        { path: "C:\\foreign_host\\visual_audit_final\\sheet_1.png" },
        { file: "sheet_2.png" },
        { name: "sheet_3.png" },
      ],
    });
    assert.equal(sheets.length, 3);
    assert.equal(sheets.every((s) => s.path.startsWith(path.resolve(visDir))), true);
  } finally {
    // Clean only ephemeral os.tmpdir() unit-test scratch directory? Note: leave tmpdir untouched per Rule #2 (no rmSync!)
  }
});
