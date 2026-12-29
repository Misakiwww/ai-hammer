import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decompileBspToVmf,
  extractBspPakfile,
  stripBspCubemapPatchMaterial,
  SOURCE1_BSP_VERSIONS,
} from "../src/source-bsp-decompile.mjs";
import {
  auditBranchCompatibility,
  migrateVmfCompatibility,
} from "../src/source-compat-migrator.mjs";
import {
  downgradeVtf75To74,
  fixSubBlockDxtVtf,
  repairCompatVmtText,
  repairCompatAssetDirectory,
} from "../src/asset-vmt-vtf-lod.mjs";
import { packAssetDirectoryIntoBsp, verifyBspPortFidelity } from "../src/core/compiler.mjs";
import {
  buildDisplacementVmfBlock,
  decompressSourceLzma,
  normalizeStaticPropScale,
  inspectMp3Header,
  resolveTargetMp3BitrateKbps,
  auditAndRepairAudioDirectory,
  auditSoundscapesParticlesAndModels,
  downgradeAdvancedCsgoVmt,
  discoverLocalSteamVpks,
  ensureSkyboxAssets,
  classifySemanticSkybox,
  sealLeakingVmfWithSkyboxShell,
  demoteDecorativeWorldSolidsToFuncDetail,
  findSolidIdsNearPointfile,
  auditAndRecoverMissingMapMaterials,
  enforceStrictAssetGate,
  recoverMdlMaterials,
} from "../src/source-porting-extensions.mjs";
import { HammerSession } from "../src/app/hammer-session.mjs";
import { AI_COMMANDS } from "../src/app/ai-commands.mjs";
import { decompressBspBuffer, decompressZipLzmaEntry } from "../src/formats/lzma.mjs";
import { VmfError } from "../src/vmf-lossless.mjs";
import { analyzeMapMechanisms, discoverMinigameComponents, generateArchetypeE2eScenarios, generateGmodLuaBridge, generateGmodMinigameProbeLua } from "../src/source-minigame-engine.mjs";
import { discoverArtifactsAndAnchors, generateRuntimeMapConfigLua } from "../src/source-artifact-runtime.mjs";
import {
  extractVmfEntityTexts,
  applyVmfEntityTranslations,
  discoverSignVtfCandidates,
  buildVtf74FromRgba,
} from "../src/source-map-localization.mjs";
import { recompressUncompressedVtfToDxt } from "../src/asset-vmt-vtf-lod.mjs";

function buildSyntheticV21BspWithSprp({ modelName = "models/props/cs_office/crate.mdl", materialName = "CONCRETE/WALL01", brushContents = 1 } = {}) {
  // Minimal valid v21 BSP with 1 worldspawn entity, 1 CS:GO weapon, 1 sprp v11 static prop
  const entText = [
    '{',
    '"classname" "worldspawn"',
    '"skyname" "sky_cs15_daylight01_hdr"',
    '}',
    '{',
    '"classname" "weapon_hkp2000"',
    '"origin" "0 0 16"',
    '}',
    '{',
    '"classname" "env_instructor_hint"',
    '"targetname" "hint1"',
    '"origin" "16 0 16"',
    '}',
    '{',
    '"classname" "point_viewcontrol_multiplayer"',
    '"targetname" "cam1"',
    '"allowct" "1"',
    '"origin" "32 0 16"',
    '}',
    '',
  ].join("\n") + "\0";
  const entBuf = Buffer.from(entText, "utf8");

  // Single 128x128x128 brush (6 planes)
  const planes = [
    [1, 0, 0, 64], [-1, 0, 0, 64],
    [0, 1, 0, 64], [0, -1, 0, 64],
    [0, 0, 1, 64], [0, 0, -1, 64],
  ];
  const planeBuf = Buffer.alloc(planes.length * 20);
  planes.forEach((p, i) => {
    planeBuf.writeFloatLE(p[0], i * 20);
    planeBuf.writeFloatLE(p[1], i * 20 + 4);
    planeBuf.writeFloatLE(p[2], i * 20 + 8);
    planeBuf.writeFloatLE(p[3], i * 20 + 12);
    planeBuf.writeInt32LE(0, i * 20 + 16);
  });

  const texStrData = Buffer.from(`${materialName}\0`, "utf8");
  const texStrTable = Buffer.alloc(4);
  texStrTable.writeInt32LE(0, 0);

  const texDataBuf = Buffer.alloc(32);
  texDataBuf.writeInt32LE(0, 12);
  texDataBuf.writeInt32LE(256, 16);
  texDataBuf.writeInt32LE(256, 20);

  const texInfoBuf = Buffer.alloc(72);
  texInfoBuf.writeFloatLE(1, 0);
  texInfoBuf.writeFloatLE(1, 20);
  texInfoBuf.writeInt32LE(0, 68);

  const brushBuf = Buffer.alloc(12);
  brushBuf.writeInt32LE(0, 0);
  brushBuf.writeInt32LE(6, 4);
  brushBuf.writeUInt32LE(brushContents >>> 0, 8);

  const brushSideBuf = Buffer.alloc(6 * 8);
  for (let i = 0; i < 6; i++) {
    brushSideBuf.writeUInt16LE(i, i * 8);
    brushSideBuf.writeInt16LE(0, i * 8 + 2);
    brushSideBuf.writeInt16LE(-1, i * 8 + 4);
  }

  const leafBrushBuf = Buffer.alloc(2);
  leafBrushBuf.writeUInt16LE(0, 0);

  const leafBuf = Buffer.alloc(32);
  leafBuf.writeUInt16LE(0, 24);
  leafBuf.writeUInt16LE(1, 26);

  const modelBuf = Buffer.alloc(48);
  modelBuf.writeInt32LE(-1, 36); // leaf 0

  // Build Game Lump 35 (sprp v11, 76-byte prop record)
  const dictBuf = Buffer.alloc(4 + 128, 0);
  dictBuf.writeInt32LE(1, 0);
  dictBuf.write(modelName, 4, "ascii");
  const leafListBuf = Buffer.alloc(4, 0);
  const propCountBuf = Buffer.alloc(4, 0);
  propCountBuf.writeInt32LE(1, 0);
  const propRec = Buffer.alloc(76, 0);
  propRec.writeFloatLE(128, 0); // origin X
  propRec.writeFloatLE(256, 4); // origin Y
  propRec.writeFloatLE(32, 8);  // origin Z
  propRec.writeFloatLE(0, 12);  // pitch
  propRec.writeFloatLE(90, 16); // yaw
  propRec.writeFloatLE(0, 20);  // roll
  propRec.writeUInt16LE(0, 24); // propType = 0
  propRec.writeUInt8(6, 30);    // solid = 6 (VPhysics)
  propRec.writeUInt8(0x10, 31); // disableshadows flag
  propRec.writeInt32LE(2, 32);  // skin = 2
  propRec.writeFloatLE(-1, 36);
  propRec.writeFloatLE(1500, 40);
  propRec.writeFloatLE(1, 56);
  const sprpBody = Buffer.concat([dictBuf, leafListBuf, propCountBuf, propRec]);

  // Assemble lumps after 1036-byte header
  const lumpPayloads = new Map([
    [0, entBuf],
    [1, planeBuf],
    [2, texDataBuf],
    [6, texInfoBuf],
    [10, leafBuf],
    [14, modelBuf],
    [17, leafBrushBuf],
    [18, brushBuf],
    [19, brushSideBuf],
    [43, texStrData],
    [44, texStrTable],
  ]);

  const hdr = Buffer.alloc(1036, 0);
  hdr.write("VBSP", 0, "ascii");
  hdr.writeInt32LE(21, 4); // BSP v21 (CS:GO)

  const parts = [hdr];
  let cursor = 1036;
  for (const [idx, buf] of lumpPayloads) {
    hdr.writeInt32LE(cursor, 8 + idx * 16);
    hdr.writeInt32LE(buf.length, 12 + idx * 16);
    parts.push(buf);
    cursor += buf.length;
  }

  // Game Lump 35 header (4 + 16 = 20 bytes) + sprpBody at absolute offset cursor+20
  const glHeader = Buffer.alloc(20, 0);
  glHeader.writeInt32LE(1, 0);
  glHeader.writeInt32LE(0x73707270, 4); // 'sprp'
  glHeader.writeUInt16LE(0, 8);         // flags = 0 (uncompressed)
  glHeader.writeUInt16LE(11, 10);       // version = 11 (CS:GO)
  glHeader.writeInt32LE(cursor + 20, 12);
  glHeader.writeInt32LE(sprpBody.length, 16);
  hdr.writeInt32LE(cursor, 8 + 35 * 16);
  hdr.writeInt32LE(glHeader.length + sprpBody.length, 12 + 35 * 16);
  parts.push(glHeader, sprpBody);

  return Buffer.concat(parts);
}

test("BSP v21 decompiler restores world brushes, entities, and sprp v11 static props", () => {
  assert.deepEqual([...SOURCE1_BSP_VERSIONS], [19, 20, 21]);
  const bsp = buildSyntheticV21BspWithSprp();
  const res = decompileBspToVmf(bsp, { sourceName: "synthetic_csgo_v21.bsp" });
  assert.equal(res.report.source.version, 21);
  assert.equal(res.report.counts.worldSolids, 1);
  assert.equal(res.report.counts.staticProps, 1);
  assert.equal(res.report.counts.staticPropVersion, 11);
  const vmfText = res.vmf.toString("utf8");
  assert.ok(vmfText.includes('"classname" "prop_static"'));
  assert.ok(vmfText.includes('"model" "models/props/cs_office/crate.mdl"'));
  assert.ok(vmfText.includes('"origin" "128 256 32"'));
  assert.ok(vmfText.includes('"angles" "0 90 0"'));
  assert.ok(vmfText.includes('"skin" "2"'));
  assert.ok(vmfText.includes('"disableshadows" "1"'));
});

test("Cross-branch compatibility auditor & lossless VMF migrator handle CS:GO -> CS:S/GMod entities, weapons, IO, VScript, and templates", () => {
  const vmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world
{
\t"id" "1"
\t"classname" "worldspawn"
\t"skyname" "sky_csgo"
}
entity
{
\t"id" "10"
\t"classname" "weapon_hkp2000"
\t"origin" "0 0 16"
}
entity
{
\t"id" "11"
\t"classname" "weapon_taser"
\t"origin" "16 0 16"
}
entity
{
\t"id" "12"
\t"classname" "env_instructor_hint"
\t"targetname" "h1"
\t"origin" "32 0 16"
}
entity
{
\t"id" "13"
\t"classname" "point_viewcontrol_multiplayer"
\t"targetname" "cam1"
\t"allowct" "1"
\t"origin" "48 0 16"
}
entity
{
\t"id" "14"
\t"classname" "game_player_equip"
\t"weapon_galilar" "1"
\t"weapon_decoy" "1"
\t"origin" "64 0 16"
}
entity
{
\t"id" "15"
\t"classname" "logic_relay"
\t"targetname" "r1"
\t"vscripts" "sample_minigame.nut"
\tconnections
\t{
\t\t"OnTrigger" "h1,ShowHint,,0,-1"
\t\t"OnTrigger" "!activator,SetHealth,100,0,-1"
\t\t"OnTrigger" "ghost_missing_ent,FireUser1,,0,-1"
\t}
}
entity
{
\t"id" "16"
\t"classname" "func_rotating"
\t"targetname" "spin_brush"
}
entity
{
\t"id" "17"
\t"classname" "point_template"
\t"targetname" "tpl_spin"
\t"Template01" "spin_brush"
}
`;
  const auditBefore = auditBranchCompatibility(vmf);
  assert.equal(auditBefore.ok, false);
  assert.equal(auditBefore.summary.csgoOnlyEntities, 1);
  assert.equal(auditBefore.summary.remappableClasses, 1);
  assert.equal(auditBefore.summary.weaponRemaps, 2); // weapon_hkp2000 + game_player_equip weapon_galilar
  assert.equal(auditBefore.summary.unsupportedWeapons, 2); // weapon_taser + weapon_decoy
  assert.equal(auditBefore.summary.unsupportedKeyvalues, 1); // allowct
  assert.equal(auditBefore.summary.deadCsgoIoInputs, 1); // ShowHint
  assert.equal(auditBefore.summary.brokenIoTargets, 1); // ghost_missing_ent (!activator must NOT be flagged)
  assert.equal(auditBefore.summary.vscriptEntities, 1);
  assert.equal(auditBefore.summary.templateBrushRisks, 1);

  const migrated = migrateVmfCompatibility(vmf);
  assert.equal(migrated.changed, true);
  assert.equal(migrated.stats.entitiesRemoved, 1);
  assert.equal(migrated.stats.classesRemapped, 1);
  assert.equal(migrated.stats.weaponsRemapped, 2);
  assert.equal(migrated.stats.weaponsRemoved, 2);
  assert.equal(migrated.stats.keyvaluesStripped, 1);
  assert.equal(migrated.stats.ioInputsStripped, 1);

  const outText = migrated.bytes.toString("utf8");
  assert.ok(outText.includes('"classname" "weapon_usp"'));
  assert.ok(outText.includes('"classname" "point_viewcontrol"'));
  assert.ok(outText.includes('"weapon_galil" "1"'));
  assert.ok(!outText.includes("weapon_taser"));
  assert.ok(!outText.includes("env_instructor_hint"));
  assert.ok(!outText.includes("allowct"));
  assert.ok(!outText.includes("ShowHint"));

  const auditAfter = auditBranchCompatibility(migrated.bytes);
  assert.equal(auditAfter.summary.csgoOnlyEntities, 0);
  assert.equal(auditAfter.summary.remappableClasses, 0);
  assert.equal(auditAfter.summary.weaponRemaps, 0);
  assert.equal(auditAfter.summary.unsupportedWeapons, 0);
  assert.equal(auditAfter.summary.unsupportedKeyvalues, 0);
  assert.equal(auditAfter.summary.deadCsgoIoInputs, 0);
});

test("Binary VTF 7.5->7.4 downgrade, VMT compat repair, orphan cleanup, and lump-safe BSP pakfile round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-csgo-assets-"));
  try {
    const assetDir = join(dir, "assets");
    mkdirSync(join(assetDir, "materials", "custom"), { recursive: true });
    mkdirSync(join(assetDir, "models", "orphan"), { recursive: true });

    // Synthetic VTF 7.5 header (80 bytes) + 16 bytes payload
    const vtf75 = Buffer.alloc(96, 0);
    vtf75.write("VTF\0", 0, "ascii");
    vtf75.writeUInt32LE(7, 4);
    vtf75.writeUInt32LE(5, 8);
    vtf75.writeUInt32LE(80, 12);
    const vtfPath = join(assetDir, "materials", "custom", "wall.vtf");
    writeFileSync(vtfPath, vtf75);

    const vmtRaw = [
      '"Lightmapped_4WayBlend"',
      '{',
      '\t"$basetexture" "custom/wall.vtf"',
      '\t"$envmaptint" "0.5"',
      '\t"$phongalbedoboost" "2"',
      '\t"$disablecsmlookup" "1"',
      '\t"$treeSway" "1"',
      '\t"$envmap" "materials/maps/old_csgo_map/c0_0_64"',
      '}',
    ].join("\n");
    const vmtPath = join(assetDir, "materials", "custom", "wall.vmt");
    writeFileSync(vmtPath, vmtRaw, "utf8");

    // Orphan .vvd without .mdl
    const orphanPath = join(assetDir, "models", "orphan", "ghost.vvd");
    writeFileSync(orphanPath, Buffer.from("IDSV0000"));

    const repair = repairCompatAssetDirectory(assetDir, { targetMapName: "ported_css_map" });
    assert.equal(repair.stats.vtfDowngraded, 1);
    assert.equal(repair.stats.vmtRepaired, 1);
    assert.equal(repair.stats.orphanModelFragmentsRemoved, 1);
    assert.equal(existsSync(orphanPath), false);

    const fixedVtf = readFileSync(vtfPath);
    assert.equal(fixedVtf.readUInt32LE(4), 7);
    assert.equal(fixedVtf.readUInt32LE(8), 4);
    assert.equal(downgradeVtf75To74(fixedVtf).changed, false);

    const fixedVmt = readFileSync(vmtPath, "utf8");
    assert.ok(fixedVmt.includes('"LightmappedGeneric"'));
    assert.ok(fixedVmt.includes('"$basetexture" "custom/wall"'));
    assert.ok(fixedVmt.includes('"$envmaptint"\t"[0.5 0.5 0.5]"'));
    assert.ok(fixedVmt.includes("materials/maps/ported_css_map/c0_0_64"));
    assert.ok(!fixedVmt.includes("$phongalbedoboost"));
    assert.ok(!fixedVmt.includes("$disablecsmlookup"));
    assert.ok(!fixedVmt.includes("$treeSway"));

    // Pack repaired assets into BSP LUMP_PAKFILE and extract back cleanly
    const bspPath = join(dir, "ported_css_map.bsp");
    writeFileSync(bspPath, buildSyntheticV21BspWithSprp());
    const packed = packAssetDirectoryIntoBsp({ bspPath, assetDir });
    assert.equal(packed.ok, true);
    assert.equal(packed.entryCount, 2); // wall.vtf + wall.vmt

    const extractDir = join(dir, "extracted");
    const extracted = extractBspPakfile(readFileSync(bspPath), extractDir);
    assert.equal(extracted.entryCount, 2);
    assert.equal(extracted.writtenCount, 2);
    assert.equal(readFileSync(join(extractDir, "materials", "custom", "wall.vtf")).readUInt32LE(8), 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("18-command HammerSession end-to-end CS:GO porting pipeline + honest failure paths", () => {
  assert.equal(AI_COMMANDS.length, 18, "Top-level command count must remain strictly 18");

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-csgo-e2e-"));
  try {
    const assetSrc = join(dir, "src_assets");
    mkdirSync(join(assetSrc, "materials", "custom"), { recursive: true });
    const vtf75 = Buffer.alloc(96, 0);
    vtf75.write("VTF\0", 0, "ascii");
    vtf75.writeUInt32LE(7, 4);
    vtf75.writeUInt32LE(5, 8);
    vtf75.writeUInt32LE(80, 12);
    writeFileSync(join(assetSrc, "materials", "custom", "tex.vtf"), vtf75);

    const bspPath = join(dir, "input_csgo.bsp");
    writeFileSync(bspPath, buildSyntheticV21BspWithSprp());
    packAssetDirectoryIntoBsp({ bspPath, assetDir: assetSrc });

    const session = HammerSession.create({ workDir: dir, allowNativeCompiler: false });

    // Failure path: missing BSP
    const missingBsp = session.exec("org.structure", { op: "decompile_bsp", bspPath: join(dir, "nope.bsp") });
    assert.equal(missingBsp.ok, false);
    assert.equal(missingBsp.code, "BSP_MISSING");

    // 1. Decompile v21 BSP + extract pakfile into live session
    const pakOut = join(dir, "pak_out");
    const dec = session.exec("org.structure", {
      op: "decompile_bsp",
      bspPath,
      extractPakDir: pakOut,
    });
    assert.equal(dec.ok, true, JSON.stringify(dec));
    assert.equal(dec.result.decompile.source.version, 21);
    assert.equal(dec.result.decompile.counts.staticProps, 1);
    assert.equal(dec.result.decompile.pakfile.writtenCount, 1);

    // 2. Audit compatibility
    const audit1 = session.exec("inspect.check", { op: "compat_audit", contentDirs: [pakOut] });
    assert.equal(audit1.ok, true);
    assert.equal(audit1.result.compatAudit.summary.csgoOnlyEntities, 1);
    assert.equal(audit1.result.compatAudit.summary.weaponRemaps, 1);

    // 3. Migrate VMF compatibility in-session
    const mig = session.exec("inspect.check", { op: "compat_migrate" });
    assert.equal(mig.ok, true);
    assert.equal(mig.result.compatMigration.stats.weaponsRemapped, 1);
    assert.equal(mig.result.compatMigration.stats.entitiesRemoved, 1);
    assert.ok(session.docText().includes('"classname" "weapon_usp"'));

    // 4. Repair extracted assets (VTF 7.5 -> 7.4)
    const rep = session.exec("assets.materials", { op: "repair_compat_assets", assetDir: pakOut });
    assert.equal(rep.ok, true);
    assert.equal(rep.result.compatAssetRepair.stats.vtfDowngraded, 1);

    // Failure path: missing assetDir
    const badDir = session.exec("assets.materials", { op: "repair_compat_assets", assetDir: join(dir, "missing_dir") });
    assert.equal(badDir.ok, false);
    assert.equal(badDir.code, "ASSET_DIR_MISSING");

    // 5. Re-audit confirms zero CS:GO static compatibility issues
    const audit2 = session.exec("inspect.check", { op: "compat_audit" });
    assert.equal(audit2.ok, true);
    assert.equal(audit2.result.compatAudit.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Axiom 5: minigame_audit, minigame_repair, and GMod Lua bridge generation via 18 commands", () => {
  assert.equal(AI_COMMANDS.length, 18);
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-minigame-"));
  try {
    const vscriptDir = join(dir, "pak");
    mkdirSync(join(vscriptDir, "scripts", "vscripts"), { recursive: true });
    writeFileSync(
      join(vscriptDir, "scripts", "vscripts", "lava_game.nut"),
      "function StartLavaRound() {\n  printl(\"start\");\n}\n",
      "utf8"
    );

    const vmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" }
entity
{
\t"id" "10"
\t"classname" "func_button"
\t"targetname" "lava_btn"
\tconnections
\t{
\t\t"OnPressed" "lava_hurt,Enable,,0,-1"
\t\t"OnPressed" "lava_script,RunScriptCode,StartLavaRound(),0,-1"
\t\t"OnPressed" "removed_hint,ShowHint,,0,-1"
\t\t"OnPressed" "missing_relay,Trigger,,0,-1"
\t}
}
entity
{
\t"id" "11"
\t"classname" "trigger_hurt"
\t"targetname" "lava_hurt"
\t"StartDisabled" "1"
\t"damage" "100"
}
entity
{
\t"id" "12"
\t"classname" "logic_script"
\t"targetname" "lava_script"
\t"vscripts" "lava_game.nut"
}
entity
{
\t"id" "13"
\t"classname" "func_rotating"
\t"targetname" "cake_spinner"
}
entity
{
\t"id" "14"
\t"classname" "point_template"
\t"targetname" "cake_tpl"
\t"Template01" "cake_spinner"
}
entity
{
\t"id" "15"
\t"classname" "env_entity_maker"
\t"targetname" "cake_maker"
\t"EntityTemplate" "cake_tpl"
}
entity
{
\t"id" "16"
\t"classname" "trigger_teleport"
\t"targetname" "lava_tp"
\t"target" "nonexistent_dest"
}
`;
    const vmfPath = join(dir, "minigame_map.vmf");
    writeFileSync(vmfPath, vmf, "utf8");
    const session = HammerSession.open(vmfPath, { workDir: dir, allowNativeCompiler: false });

    const audit = session.exec("inspect.check", { op: "minigame_audit" });
    assert.equal(audit.ok, true);
    assert.equal(audit.result.minigameAudit.readiness, "NEEDS_VMF_REPAIR");
    assert.equal(audit.result.minigameAudit.summary.brokenIoTargets, 2); // removed_hint + missing_relay
    assert.equal(audit.result.minigameAudit.summary.deadCsgoIoInputs, 1); // ShowHint
    assert.equal(audit.result.minigameAudit.summary.missingTeleportDests, 1);
    assert.equal(audit.result.minigameAudit.summary.triggerHurtEnableTraps, 1);
    assert.equal(audit.result.minigameAudit.summary.envEntityMakerBrushTraps, 1);
    assert.equal(audit.result.minigameAudit.summary.vscriptCarriers, 1);
    assert.equal(audit.result.minigameAudit.summary.vscriptCalls, 1);

    const luaOut = join(dir, "minigame_map.lua");
    const rep = session.exec("inspect.check", {
      op: "minigame_repair",
      mapName: "minigame_map",
      vscriptDir,
      luaOutPath: luaOut,
    });
    assert.equal(rep.ok, true, JSON.stringify(rep));
    assert.equal(
      rep.result.minigameRepair.stats.deadCsgoInputsRemoved + rep.result.minigameRepair.stats.compatMigration.ioInputsStripped,
      1
    );
    assert.equal(rep.result.minigameRepair.stats.brokenIoRemoved, 1);
    assert.equal(rep.result.luaBridge.needed, true);
    assert.equal(rep.result.luaBridge.counts.triggerHurtHooks, 1);
    assert.equal(rep.result.luaBridge.counts.vscriptFunctions, 1);
    assert.equal(rep.result.luaBridge.counts.brushTemplateWarnings, 1);
    assert.equal(existsSync(luaOut), true);

    const luaText = readFileSync(luaOut, "utf8");
    assert.ok(luaText.includes('["lava_hurt"] = true'));
    assert.ok(luaText.includes('["StartLavaRound"] = function'));
    assert.ok(luaText.includes("function StartLavaRound()")); // embedded .nut source comment
    assert.ok(luaText.includes("cake_spinner (func_rotating)"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Universal 6-gate BSP port fidelity verifier catches unlit HDR, VIS inflation, and missing IO honestly", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-fidelity-gate-"));
  try {
    const baseBsp = buildSyntheticV21BspWithSprp();
    const srcPath = join(dir, "src.bsp");
    const badPath = join(dir, "bad.bsp");
    writeFileSync(srcPath, baseBsp);
    writeFileSync(badPath, baseBsp);

    // Synthetic BSP has 0 VIS, 0 lighting, empty pakfile -> verifier MUST fail those gates honestly
    const res = verifyBspPortFidelity({ sourceBspPath: srcPath, compiledBspPath: badPath });
    assert.equal(res.schema, "source1-bsp-port-fidelity-v1");
    assert.equal(res.ok, false);
    assert.ok(res.failedGates.includes("visPortalInflation"));
    assert.ok(res.failedGates.includes("lightingIntegrity"));
    assert.ok(res.failedGates.includes("pakfileHygiene"));
    assert.equal(res.gates.brushEntityOriginDrift.pass, true);
    assert.equal(res.gates.entityIoCompleteness.pass, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 porting extensions: Displacement VMF block, LZMA sprp decompression, FFmpeg stereo MP3 transcode, 4WayBlend VMT downgrade, and MDL v49/PCF audit", async () => {
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-stage2-ext-"));
  try {
    // 1. Displacement VMF serialization (power 2 -> 5x5 grid)
    const dispVmf = buildDisplacementVmfBlock({
      power: 2,
      startPosition: [0, 0, 64],
      elevation: 12,
      normals: Array(25).fill([0, 0, 1]),
      distances: Array(25).fill(8),
      alphas: Array(25).fill(128),
    });
    assert.ok(dispVmf.includes('"power" "2"'));
    assert.ok(dispVmf.includes('"startposition" "[0 0 64]"'));
    assert.ok(dispVmf.includes('"row4"'));
    assert.ok(dispVmf.includes("allowed_verts"));

    // 2. Real Source 1 LZMA decompression round-trip via python lzma
    const rawPayload = Buffer.from("SPRP_DECOMPRESSED_PAYLOAD_TEST_1234567890", "utf8");
    const pyComp = spawnSync(
      "python",
      ["-c", "import sys, lzma; d = lzma.compress(sys.stdin.buffer.read(), format=lzma.FORMAT_ALONE); sys.stdout.buffer.write(d)"],
      { input: rawPayload }
    );
    if (pyComp.status === 0 && pyComp.stdout.length > 13) {
      const stdLzma = pyComp.stdout;
      const valveHeader = Buffer.alloc(17);
      valveHeader.write("LZMA", 0, "ascii");
      valveHeader.writeUInt32LE(rawPayload.length, 4);
      valveHeader.writeUInt32LE(stdLzma.length - 13, 8);
      stdLzma.copy(valveHeader, 12, 0, 5);
      const valveBuf = Buffer.concat([valveHeader, stdLzma.subarray(13)]);
      const dec = decompressSourceLzma(valveBuf);
      assert.equal(dec.ok, true, dec.error);
      assert.equal(dec.data.toString("utf8"), rawPayload.toString("utf8"));
    }

    // 2b. Non-1.0 static prop scale normalization
    const scaled = normalizeStaticPropScale({ model: "models/rock.mdl", uniformScale: 1.5, solid: 6 }, { convertScaledToDynamic: true });
    assert.equal(scaled.classname, "prop_dynamic_override");
    assert.equal(scaled.extraKeyvalues.modelscale, "1.5");

    // 3. Advanced CS:GO VMT Shader downgrade (Lightmapped_4WayBlend -> WorldVertexTransition)
    const vmt4 = `"Lightmapped_4WayBlend"\n{\n\t"$basetexture" "ground/a"\n\t"$basetexture2" "ground/b"\n\t"$basetexture3" "ground/c"\n\t"$roughness" "0.4"\n}`;
    const downgraded = downgradeAdvancedCsgoVmt(vmt4);
    assert.equal(downgraded.changed, true);
    assert.ok(downgraded.vmtText.includes('"WorldVertexTransition"'));
    assert.ok(!downgraded.vmtText.includes("$basetexture3"));
    assert.ok(!downgraded.vmtText.includes("$roughness"));

    // 4. MDL v49 + high-version PCF + CS:GO soundscape audit
    mkdirSync(join(dir, "models"), { recursive: true });
    mkdirSync(join(dir, "particles"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const mdl49 = Buffer.alloc(16, 0);
    mdl49.write("IDST", 0, "ascii");
    mdl49.writeInt32LE(49, 4);
    writeFileSync(join(dir, "models", "csgo_prop.mdl"), mdl49);
    writeFileSync(join(dir, "particles", "fx.pcf"), "<!-- dmx encoding binary 5 format pcf 2 -->\n");
    writeFileSync(join(dir, "scripts", "soundscapes_map.txt"), '"map.env" { "soundentry_version" "2" }');
    const audit = auditSoundscapesParticlesAndModels(dir);
    assert.equal(audit.mdlV49Count, 1);
    assert.equal(audit.particleIssues.length, 1);
    assert.equal(audit.soundscapeIssues.length, 1);

    // 5. Real FFmpeg stereo MP3 -> mono 44100Hz transcode without bitrate inflation (if ffmpeg available)
    assert.equal(resolveTargetMp3BitrateKbps(64), 64);
    assert.equal(resolveTargetMp3BitrateKbps(63.8), 64);
    assert.equal(resolveTargetMp3BitrateKbps(48), 48);
    assert.equal(resolveTargetMp3BitrateKbps(72), 64);
    assert.equal(resolveTargetMp3BitrateKbps(16), 32);
    assert.equal(resolveTargetMp3BitrateKbps(192), 128);
    assert.equal(resolveTargetMp3BitrateKbps(0), 128);

    const ffCheck = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
    if (ffCheck.status === 0) {
      mkdirSync(join(dir, "sound"), { recursive: true });
      const mp3Path = join(dir, "sound", "click_stereo.mp3");
      const lowBrPath = join(dir, "sound", "bgm_low_stereo.mp3");
      const highBrPath = join(dir, "sound", "bgm_high_stereo.mp3");
      spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-ac", "2", "-ar", "48000", mp3Path]);
      spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ac", "2", "-ar", "48000", "-b:a", "64k", lowBrPath]);
      spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-ac", "2", "-ar", "48000", "-b:a", "192k", highBrPath]);
      const lowBeforeBytes = readFileSync(lowBrPath).length;
      const highBeforeBytes = readFileSync(highBrPath).length;
      assert.equal(inspectMp3Header(readFileSync(mp3Path)).isStereo, true);
      assert.equal(inspectMp3Header(readFileSync(lowBrPath)).bitrateKbps, 64);
      const rep = auditAndRepairAudioDirectory(dir, { dryRun: false });
      assert.equal(rep.issues.length, 3);
      assert.equal(rep.transcoded.length, 3);
      const after = inspectMp3Header(readFileSync(mp3Path));
      assert.equal(after.isStereo, false);
      assert.equal(after.sampleRate, 44100);
      const lowAfterBuf = readFileSync(lowBrPath);
      const lowAfter = inspectMp3Header(lowAfterBuf);
      assert.equal(lowAfter.isStereo, false);
      assert.equal(lowAfter.sampleRate, 44100);
      assert.ok(lowAfter.bitrateKbps > 0 && lowAfter.bitrateKbps <= 64, `expected <=64k, got ${lowAfter.bitrateKbps}k`);
      assert.ok(lowAfterBuf.length <= Math.ceil(lowBeforeBytes * 1.15), `low-bitrate MP3 inflated: ${lowBeforeBytes} -> ${lowAfterBuf.length}`);
      const highAfterBuf = readFileSync(highBrPath);
      const highAfter = inspectMp3Header(highAfterBuf);
      assert.equal(highAfter.isStereo, false);
      assert.equal(highAfter.sampleRate, 44100);
      assert.equal(highAfter.bitrateKbps, 128);
      assert.ok(highAfterBuf.length < highBeforeBytes, `high-bitrate MP3 should shrink: ${highBeforeBytes} -> ${highAfterBuf.length}`);
      const lowIssue = rep.issues.find((x) => x.file.endsWith("bgm_low_stereo.mp3"));
      const highIssue = rep.issues.find((x) => x.file.endsWith("bgm_high_stereo.mp3"));
      assert.equal(lowIssue?.targetBitrateKbps, 64);
      assert.equal(highIssue?.targetBitrateKbps, 128);
    }

    // 6. Local Steam VPK discovery returns array without throwing
    assert.ok(Array.isArray(discoverLocalSteamVpks()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Universal GMod minigame runtime probe generator extracts drivers and fails closed on invalid input", () => {
  const sampleVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    'entity { "id" "2" "classname" "func_button" "targetname" "mg_btn_start" connections { "OnPressed" "mg_relay_go,Trigger,,0,-1" } }',
    'entity { "id" "3" "classname" "logic_relay" "targetname" "mg_relay_go" connections { "OnTrigger" "mg_hurt_floor,Enable,,0,-1" } }',
    'entity { "id" "4" "classname" "trigger_hurt" "targetname" "mg_hurt_floor" "damage" "100" }',
  ].join("\n");

  const analysis = analyzeMapMechanisms(sampleVmf);
  assert.ok(analysis.mechanisms.length >= 1);

  const probe = generateGmodMinigameProbeLua(analysis, {
    mapName: "demo_minigame_map.bsp",
    maxDrivers: 8,
  });
  assert.equal(probe.schema, "ai-hammer-gmod-probe-v1");
  assert.equal(probe.mapName, "demo_minigame_map");
  assert.equal(probe.reportFileName, "ai_hammer_probe_demo_minigame_map.json");
  assert.ok(probe.sampledDriverCount >= 2);
  assert.ok(probe.luaText.includes('if string.lower(game.GetMap()) ~= "demo_minigame_map" then return end'));
  assert.ok(probe.luaText.includes("mg_btn_start"));
  assert.ok(probe.luaText.includes("mg_relay_go"));
  assert.ok(!probe.luaText.includes('RunConsoleCommand("quit")'));

  assert.throws(() => generateGmodMinigameProbeLua(null), /analyzeMapMechanisms/);
  assert.throws(() => generateGmodMinigameProbeLua({}), /analyzeMapMechanisms/);
});

test("compileMap forwards custom stageTimeouts and maxBuffer to launcher", async () => {
  const { compileMap } = await import("../src/core/compiler.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-timeouts-"));
  try {
    const vmfPath = join(dir, "sample.vmf");
    writeFileSync(vmfPath, 'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }\nworld { "id" "1" "classname" "worldspawn" }\n');
    let seen = null;
    const res = compileMap({
      vmfPath,
      preset: "standard",
      stageTimeouts: { vbsp: 400000, vvis: 900000, vrad: 1200000 },
      maxBuffer: 32 * 1024 * 1024,
      launcher: (ctx) => {
        seen = ctx;
        return {
          stages: [
            { name: "vbsp", exitCode: 0, timedOut: false, log: "vbsp ok\n" },
            { name: "vvis", exitCode: 0, timedOut: false, log: "vvis ok\n" },
            { name: "vrad", exitCode: 0, timedOut: false, log: "vrad ok\n" },
          ],
          review: { issues: [] },
        };
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(seen.stageTimeouts, { vbsp: 400000, vvis: 900000, vrad: 1200000 });
    assert.equal(seen.maxBuffer, 32 * 1024 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureSkyboxAssets handles solid fallback and semantic HD fallback cleanly when a CS:GO skybox is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-skybox-"));
  try {
    // 1. Explicitly solid skybox ("black") synthesizes 6-face VMT + valid VTF v7.2
    const solidVmf = 'world { "id" "1" "classname" "worldspawn" "skyname" "black" }';
    const solidRes = ensureSkyboxAssets({ vmfText: solidVmf, assetDir: dir, extraVpkDirs: [] });
    assert.equal(solidRes.skyname, "black");
    assert.equal(solidRes.status, "SYNTHESIZED_FALLBACK");
    assert.equal(solidRes.synthesizedFaces, 6);
    for (const face of ["up", "dn", "lf", "rt", "ft", "bk"]) {
      assert.equal(existsSync(join(dir, "materials", "skybox", `black${face}.vmt`)), true);
    }
    const vtfBuf = readFileSync(join(dir, "materials", "skybox", "black_fallback.vtf"));
    assert.equal(vtfBuf.toString("ascii", 0, 4), "VTF\0");
    assert.equal(vtfBuf.readUInt32LE(4), 7);
    assert.equal(vtfBuf.readUInt32LE(8), 2);

    // Calling again is a no-op (ALREADY_PRESENT)
    const second = ensureSkyboxAssets({ vmfText: solidVmf, assetDir: dir, extraVpkDirs: [] });
    assert.equal(second.status, "ALREADY_PRESENT");
    assert.equal(second.synthesizedFaces, 0);

    // 2. Real missing CS:GO skybox maps semantically to local HD VPK skybox (or falls back in VPK-less CI)
    const hdVmf = 'world { "id" "1" "classname" "worldspawn" "skyname" "nonexistent_dark_sky_test" }';
    const hdRes = ensureSkyboxAssets({ vmfText: hdVmf, assetDir: dir, extraVpkDirs: [] });
    assert.equal(hdRes.skyname, "nonexistent_dark_sky_test");
    assert.ok(hdRes.status === "SEMANTIC_HD_FALLBACK" || hdRes.status === "SYNTHESIZED_FALLBACK");
    assert.equal(hdRes.synthesizedFaces, 6);
    for (const face of ["up", "dn", "lf", "rt", "ft", "bk"]) {
      assert.equal(existsSync(join(dir, "materials", "skybox", `nonexistent_dark_sky_test${face}.vmt`)), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createCompilerGameOverlay links asset subdirs into |gameinfo_path|. for reliable vbsp/vrad mounting", async () => {
  const { createCompilerGameOverlay } = await import("../src/core/compiler.mjs");
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-overlay-"));
  try {
    const baseGame = join(dir, "basegame");
    const assetDir = join(dir, "assets");
    const outDir = join(dir, "overlay");
    mkdirSync(baseGame, { recursive: true });
    mkdirSync(join(assetDir, "materials", "custom"), { recursive: true });
    writeFileSync(join(assetDir, "materials", "custom", "wall.vmt"), '"LightmappedGeneric" { "$basetexture" "custom/wall" }\n');
    writeFileSync(join(baseGame, "gameinfo.txt"), '"GameInfo"\n{\n\tFileSystem\n\t{\n\t\tSearchPaths\n\t\t{\n\t\t\tgame\t|gameinfo_path|.\n\t\t}\n\t}\n}\n');

    const res = createCompilerGameOverlay({
      baseGameDirectory: baseGame,
      assetDirs: [assetDir],
      outDir,
    });
    assert.ok(res.linkedSubdirs.includes("materials"));
    assert.equal(existsSync(join(outDir, "materials", "custom", "wall.vmt")), true);
    const gi = readFileSync(res.gameinfoPath, "utf8");
    assert.ok(gi.includes("|gameinfo_path|."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Compat fixes: strip WaterLOD from non-Water VMT, repair sub-4x4 DXT VTF, remap CS:GO models, exclude materials/*.txt from pakfile", () => {
  // 1. WaterLOD proxy stripped from non-Water shader
  const vmt = '"UnlitGeneric"\n{\n\t"$basetexture" "test/lava"\n\t"Proxies"\n\t{\n\t\t"WaterLOD"\n\t\t{\n\t\t}\n\t}\n}\n';
  const vmtRes = repairCompatVmtText("materials/test/lava.vmt", vmt);
  assert.equal(vmtRes.changed, true);
  assert.ok(vmtRes.actions.includes("strip_invalid_waterlod_proxy"));
  assert.ok(!/waterlod/i.test(vmtRes.text));

  // 2. 1x1 DXT1 VTF upgraded to valid 4x4 RGBA8888 VTF 7.2
  const badVtf = Buffer.alloc(96, 0);
  badVtf.write("VTF\0", 0, "ascii");
  badVtf.writeUInt32LE(7, 4);
  badVtf.writeUInt32LE(2, 8);
  badVtf.writeUInt32LE(80, 12);
  badVtf.writeUInt16LE(1, 16);
  badVtf.writeUInt16LE(1, 18);
  badVtf.writeUInt32LE(13, 52); // DXT1
  badVtf.writeUInt8(1, 56);
  const vtfRes = fixSubBlockDxtVtf(badVtf);
  assert.equal(vtfRes.changed, true);
  assert.equal(vtfRes.buffer.readUInt16LE(16), 4);
  assert.equal(vtfRes.buffer.readUInt16LE(18), 4);
  assert.equal(vtfRes.buffer.readUInt32LE(52), 0);

  // 3. CS:GO-only model path remapped & env_hudhint stripped
  const vmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    'entity { "id" "2" "classname" "prop_dynamic" "model" "models/props/de_tvstation/studio_spotlight_small.mdl" }',
    'entity { "id" "3" "classname" "env_hudhint" "message" "hi" }',
  ].join("\n");
  const mig = migrateVmfCompatibility(vmf);
  assert.equal(mig.stats.modelsRemapped, 1);
  assert.equal(mig.stats.entitiesRemoved, 1);
  const outText = mig.bytes.toString("utf8");
  assert.ok(outText.includes("models/props_wasteland/light_spotlight01_lamp.mdl"));
  assert.ok(!outText.includes("env_hudhint"));

  // 4. Strip VBSP cubemap patch material wrapper to avoid >128-char recompile crash
  assert.equal(
    stripBspCubemapPatchMaterial("maps/demo_map/de_nuke/nukwater_movingplane2_-3888_1332_-404"),
    "de_nuke/nukwater_movingplane2"
  );
  assert.equal(
    stripBspCubemapPatchMaterial("maps/outer/maps/inner/plaster/wall01_10_-20_30_40_50_60"),
    "plaster/wall01"
  );
  assert.equal(stripBspCubemapPatchMaterial("concrete/wall_01"), "concrete/wall_01");

  // 5. sealLeakingVmfWithSkyboxShell wraps leaking VMF in 6 TOOLS/TOOLSSKYBOX walls
  const leakVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    'entity { "id" "2" "classname" "info_player_start" "origin" "100 200 64" }',
  ].join("\n");
  const sealed = sealLeakingVmfWithSkyboxShell(leakVmf, { padding: 64, wallThickness: 32 });
  assert.equal(sealed.addedSolids, 6);
  assert.equal((sealed.vmfText.match(/TOOLS\/TOOLSSKYBOX/g) || []).length, 36);
  assert.equal(sealed.bounds.x0, 36);
  assert.equal(sealed.bounds.x1, 164);
});

test("BSP decompile restores TOOLS/TOOLSINVISIBLELADDER when CONTENTS_LADDER brush carries TOOLS/TOOLSNODRAW texinfo", () => {
  const bsp = buildSyntheticV21BspWithSprp({
    materialName: "TOOLS/TOOLSNODRAW",
    brushContents: 0x30000008, // CONTENTS_LADDER | CONTENTS_TRANSLUCENT | CONTENTS_GRATE
  });

  const dec = decompileBspToVmf(bsp);
  assert.ok(
    dec.vmf.includes('"material" "TOOLS/TOOLSINVISIBLELADDER"'),
    "CONTENTS_LADDER brush with TOOLS/TOOLSNODRAW texinfo must emit TOOLS/TOOLSINVISIBLELADDER to prevent VBSP CSG wall carving"
  );
  assert.ok(
    !dec.vmf.includes('"material" "TOOLS/TOOLSNODRAW"'),
    "No face on an invisible ladder brush should remain TOOLS/TOOLSNODRAW"
  );
});

test("BSP decompile restores TOOLS/TOOLSINVISIBLELADDER for CS:GO clip-shared ladder brushes (PLAYERCLIP/GRENADECLIP) without touching visible brushes", () => {
  for (const clipMat of ["TOOLS/TOOLSPLAYERCLIP", "TOOLS/TOOLSGRENADECLIP"]) {
    const bsp = buildSyntheticV21BspWithSprp({
      materialName: clipMat,
      brushContents: 0x30000008, // CONTENTS_LADDER | CONTENTS_TRANSLUCENT | CONTENTS_GRATE
    });
    const dec = decompileBspToVmf(bsp);
    assert.ok(
      dec.vmf.includes('"material" "TOOLS/TOOLSINVISIBLELADDER"'),
      `CONTENTS_LADDER brush carrying ${clipMat} must restore TOOLS/TOOLSINVISIBLELADDER`
    );
    assert.ok(
      !dec.vmf.includes(`"material" "${clipMat}"`),
      `No face on pure-invisible ladder brush should remain ${clipMat}`
    );
  }
  const visibleBsp = buildSyntheticV21BspWithSprp({
    materialName: "METAL/HR_METAL/HR_METAL_WALL_C_TINTDARK",
    brushContents: 0x30000008,
  });
  const decVis = decompileBspToVmf(visibleBsp);
  assert.ok(
    !decVis.vmf.includes('"material" "TOOLS/TOOLSINVISIBLELADDER"'),
    "Visible brush carrying CONTENTS_LADDER bit must not be turned into TOOLS/TOOLSINVISIBLELADDER"
  );
});

test("discoverMinigameComponents groups anonymous buttons and cuts global bus nodes", () => {
  const vmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    // Global broadcast bus shared by both unrelated minigames
    'entity { "id" "10" "classname" "point_servercommand" "targetname" "global_cmd" }',
    // Minigame A: anonymous button -> differently named motor + hurt + global bus
    'entity { "id" "20" "classname" "func_button" "origin" "100 100 64" connections { "OnPressed" "spinner_x,Start,,0,-1" "OnPressed" "zap_zone,Enable,,0,-1" "OnPressed" "global_cmd,Command,say Go,0,-1" } }',
    'entity { "id" "21" "classname" "func_rotating" "targetname" "spinner_x" "origin" "200 100 64" }',
    'entity { "id" "22" "classname" "trigger_hurt" "targetname" "zap_zone" "damage" "50" "startdisabled" "1" "origin" "200 100 64" }',
    // Minigame B: anonymous button -> door + global bus (must NOT merge with Minigame A!)
    'entity { "id" "30" "classname" "func_button" "origin" "-500 500 64" connections { "OnPressed" "cell_gate_alpha,Open,,0,-1" "OnPressed" "global_cmd,Command,say Open,0,-1" } }',
    'entity { "id" "31" "classname" "func_door" "targetname" "cell_gate_alpha" "origin" "-520 500 64" }',
  ].join("\n");

  const res = discoverMinigameComponents(vmf);
  assert.equal(res.schema, "source1-minigame-components-v1");
  assert.equal(res.cutBusNodes, 1);
  assert.equal(res.componentCount, 2, "Global point_servercommand must not merge unrelated minigames");

  const spin = res.components.find((c) => c.archetype === "SPINNING_HAZARD");
  const door = res.components.find((c) => c.archetype === "DOOR_OR_GATE_CTRL");
  assert.ok(spin, "Expected SPINNING_HAZARD component");
  assert.ok(door, "Expected DOOR_OR_GATE_CTRL component");
  assert.equal(spin.counts.anonymousButtons, 1);
  assert.equal(spin.counts.motors, 1);
  assert.equal(spin.counts.hurts, 1);
  assert.equal(door.counts.anonymousButtons, 1);
  assert.equal(door.counts.doors, 1);
});

test("discoverMinigameComponents recognizes func_tanktrain as RIDEABLE_PLATFORM with motor count", () => {
  const vmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    'entity { "id" "40" "classname" "func_button" "targetname" "cart_go_btn" "origin" "0 0 64" connections { "OnPressed" "dojo_cart,StartForward,,0,-1" } }',
    'entity { "id" "41" "classname" "func_tanktrain" "targetname" "dojo_cart" "origin" "64 0 64" }',
  ].join("\n");

  const res = discoverMinigameComponents(vmf);
  assert.equal(res.componentCount, 1);
  assert.equal(res.components[0].archetype, "RIDEABLE_PLATFORM");
  assert.equal(res.components[0].counts.motors, 1);
});

test("decompressBspBuffer and decompressZipLzmaEntry handle LZMA BSP lumps, game_lump relocation, and ZIP method 14", () => {
  // 1. Uncompressed VBSP returns original buffer with zero copy
  const plain = Buffer.alloc(1036 + 16, 0);
  plain.write("VBSP", 0, "ascii");
  plain.writeInt32LE(20, 4);
  plain.writeInt32LE(1036, 8); // lump 0 offset
  plain.writeInt32LE(16, 12);  // lump 0 length
  const passthrough = decompressBspBuffer(plain);
  assert.equal(passthrough.ok, true);
  assert.equal(passthrough.decompressedLumps, 0);
  assert.strictEqual(passthrough.buffer, plain);

  // 2. Reject malformed PKWARE ZIP LZMA header
  const badZip = decompressZipLzmaEntry(Buffer.from([0x09, 0x26, 0x04, 0x00, 0, 0, 0, 0, 0]), 10);
  assert.equal(badZip.ok, false);

  // 3. Real LZMA stream (valid for both Python lzma and 7z): compress via python or 7z, else skip live codec assertion
  const rawEnt = Buffer.from('{\n"classname" "worldspawn"\n"skyname" "sky_day01_01"\n}\n', "utf8");
  let stdLzma = null;
  const pyComp = spawnSync(
    "python",
    ["-c", "import sys, lzma; sys.stdout.buffer.write(lzma.compress(sys.stdin.buffer.read(), format=lzma.FORMAT_ALONE))"],
    { input: rawEnt, windowsHide: true }
  );
  if (!pyComp.error && pyComp.status === 0 && pyComp.stdout.length > 13) {
    stdLzma = pyComp.stdout;
  } else {
    const tmpLz = mkdtempSync(join(tmpdir(), "ai-hammer-lztest-"));
    try {
      const inPath = join(tmpLz, "in.bin");
      const outPath = join(tmpLz, "in.lzma");
      writeFileSync(inPath, rawEnt);
      const sz = spawnSync("7z", ["a", "-tlzma", outPath, inPath], { windowsHide: true });
      if (!sz.error && sz.status === 0 && existsSync(outPath)) {
        stdLzma = readFileSync(outPath);
      }
    } finally {
      rmSync(tmpLz, { recursive: true, force: true });
    }
  }
  if (stdLzma) {
    // 3a. PKWARE ZIP method 14 entry round-trip
    const zipHdr = Buffer.alloc(9);
    zipHdr.writeUInt8(9, 0);
    zipHdr.writeUInt8(38, 1);
    zipHdr.writeUInt16LE(5, 2);
    stdLzma.copy(zipHdr, 4, 0, 5);
    const zipEntry = Buffer.concat([zipHdr, stdLzma.subarray(13)]);
    const decZip = decompressZipLzmaEntry(zipEntry, rawEnt.length);
    assert.equal(decZip.ok, true, decZip.error);
    assert.equal(decZip.data.toString("utf8"), rawEnt.toString("utf8"));

    // 3b. LZMA-compressed BSP lump 0 + relocated LUMP_GAME_LUMP (lump 35) sub-lump fileofs
    const valveHdr = Buffer.alloc(17);
    valveHdr.write("LZMA", 0, "ascii");
    valveHdr.writeUInt32LE(rawEnt.length, 4);
    valveHdr.writeUInt32LE(stdLzma.length - 13, 8);
    stdLzma.copy(valveHdr, 12, 0, 5);
    const valveLump0 = Buffer.concat([valveHdr, stdLzma.subarray(13)]);
    const oldLump0Ofs = 1036;
    const oldGlOfs = (oldLump0Ofs + valveLump0.length + 3) & ~3;
    const glBuf = Buffer.alloc(4 + 16 + 8, 0);
    glBuf.writeInt32LE(1, 0);
    glBuf.writeInt32LE(0x73707270, 4);
    glBuf.writeInt32LE(oldGlOfs + 20, 4 + 8); // absolute fileofs inside game lump
    glBuf.writeInt32LE(8, 4 + 12);
    glBuf.write("SPRPTEST", 20, "ascii");

    const bsp = Buffer.alloc(oldGlOfs + glBuf.length, 0);
    bsp.write("VBSP", 0, "ascii");
    bsp.writeInt32LE(20, 4);
    bsp.writeInt32LE(oldLump0Ofs, 8);
    bsp.writeInt32LE(valveLump0.length, 12);
    bsp.writeInt32LE(rawEnt.length, 20); // fourCC = uncompressed size
    bsp.writeInt32LE(oldGlOfs, 8 + 35 * 16);
    bsp.writeInt32LE(glBuf.length, 12 + 35 * 16);
    valveLump0.copy(bsp, oldLump0Ofs);
    glBuf.copy(bsp, oldGlOfs);

    const unpacked = decompressBspBuffer(bsp);
    assert.equal(unpacked.ok, true, unpacked.error);
    assert.equal(unpacked.decompressedLumps, 1);
    const outBsp = unpacked.buffer;
    const newEntOfs = outBsp.readInt32LE(8);
    const newEntLen = outBsp.readInt32LE(12);
    assert.equal(outBsp.readInt32LE(20), 0, "fourCC cleared after decompress");
    assert.equal(outBsp.toString("utf8", newEntOfs, newEntOfs + newEntLen), rawEnt.toString("utf8"));
    const newGlOfs = outBsp.readInt32LE(8 + 35 * 16);
    const relocatedSubOfs = outBsp.readInt32LE(newGlOfs + 4 + 8);
    assert.equal(outBsp.toString("ascii", relocatedSubOfs, relocatedSubOfs + 8), "SPRPTEST");
  }
});

test("D1/D2 & leak-seal: semantic skybox classification, quote-safe skybox seal, and decorative func_detail demotion", () => {
  // 1. Semantic skybox classifier distinguishes solid/night/sunset/desert/overcast/day
  assert.equal(classifySemanticSkybox("black").category, "solid");
  assert.equal(classifySemanticSkybox("sky_blank").category, "solid");
  assert.equal(classifySemanticSkybox("nukeblank").category, "day");
  assert.equal(classifySemanticSkybox("sky_csgo_night02").category, "night");
  assert.equal(classifySemanticSkybox("sky_cs15_sunset01").category, "sunset");
  assert.equal(classifySemanticSkybox("sky_mirage_dust_hdr").category, "desert");
  assert.equal(classifySemanticSkybox("cs_baggage_skybox_").category, "overcast");
  assert.equal(classifySemanticSkybox("vertigoblue_hdr").category, "day");

  // 2. sealLeakingVmfWithSkyboxShell ignores `{` / `}` inside quoted keyvalues
  const quotedBraceVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world',
    '{',
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    '\t"comment" "has { unbalanced brace inside quotes"',
    '}',
    'entity { "id" "2" "classname" "info_player_start" "origin" "0 0 64" }',
  ].join("\n");
  const sealed = sealLeakingVmfWithSkyboxShell(quotedBraceVmf, { padding: 64, wallThickness: 32 });
  assert.equal(sealed.addedSolids, 6);
  assert.ok(sealed.vmfText.includes("TOOLS/TOOLSSKYBOX"));

  // 3. demoteDecorativeWorldSolidsToFuncDetail demotes strictly-interior small blocks, keeps outer hull & skybox
  const makeBox = (id, ax, ay, az, bx, by, bz, mat) => [
    '\tsolid',
    '\t{',
    `\t\t"id" "${id}"`,
    `\t\tside { "id" "${id}1" "plane" "(${ax} ${by} ${bz}) (${bx} ${by} ${bz}) (${bx} ${ay} ${bz})" "material" "${mat}" }`,
    `\t\tside { "id" "${id}2" "plane" "(${ax} ${ay} ${az}) (${bx} ${ay} ${az}) (${bx} ${by} ${az})" "material" "${mat}" }`,
    '\t}',
  ].join("\n");

  const vmfWithDecor = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world',
    '{',
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    makeBox(10, -1024, -1024, 0, 1024, 1024, 32, "CONCRETE/FLOOR01"),         // outer floor (must stay world)
    makeBox(20, -1024, -1024, 512, 1024, 1024, 544, "TOOLS/TOOLSSKYBOX"),     // skybox ceiling (must stay world)
    makeBox(30, -16, -16, 128, 16, 16, 160, "WOOD/PLANK01"),                  // interior 32u cube (demote!)
    makeBox(40, 200, 200, 128, 216, 216, 240, "WOOD/POST01"),                 // interior slender 16x16x112 post (demote!)
    makeBox(45, 300, 300, 128, 364, 364, 192, "TOOLS/TOOLSNODRAW"),           // void-facing nodraw wall block (must stay world!)
    makeBox(50, -16, -16, 128, 16, 16, 160, "NATURE/WATER_01"),               // interior water (must stay world!)
    '}',
  ].join("\n");

  const dem = demoteDecorativeWorldSolidsToFuncDetail(vmfWithDecor);
  assert.equal(dem.totalWorldSolids, 6);
  assert.equal(dem.demotedCount, 2);
  assert.equal(dem.remainingWorldSolids, 4);
  assert.deepEqual(dem.demotedSolidIds.sort(), ["30", "40"]);
  assert.ok(dem.vmfText.includes('"classname" "func_detail"'));
  assert.ok(dem.vmfText.includes("WOOD/PLANK01"));
  assert.ok(dem.vmfText.includes("WOOD/POST01"));

  // 4. Pointfile-guided leak self-healing locates the exact demoted solid hit by the .lin segment
  const lin = "0 -100 144\n0 100 144\n";
  const leakHits = findSolidIdsNearPointfile(vmfWithDecor, lin, { candidateSolidIds: dem.demotedSolidIds });
  assert.deepEqual(leakHits, ["30"]);
  const healed = demoteDecorativeWorldSolidsToFuncDetail(vmfWithDecor, { excludeSolidIds: leakHits });
  assert.equal(healed.demotedCount, 1);
  assert.deepEqual(healed.demotedSolidIds, ["40"]);
});

test("W3/W4: dual-layer localization (entity text + VTF 7.4 sign builder) and archetype E2E scenario generation", () => {
  // 1. Entity text extraction & lossless translation (game_text + io_say)
  const vmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world { "id" "1" "classname" "worldspawn" }',
    'entity { "id" "10" "classname" "game_text" "targetname" "hud1" "message" "Death Crate Rules" }',
    'entity { "id" "11" "classname" "logic_relay" "targetname" "r1" connections { "OnTrigger" "cmd,Command,say Level 1,0,-1" } }',
    'entity { "id" "20" "classname" "func_button" "origin" "100 100 64" connections { "OnPressed" "spin1,Start,,0,-1" "OnPressed" "hurt1,Enable,,0,-1" } }',
    'entity { "id" "21" "classname" "func_rotating" "targetname" "spin1" "origin" "200 100 64" }',
    'entity { "id" "22" "classname" "trigger_hurt" "targetname" "hurt1" "damage" "60" "startdisabled" "1" "origin" "200 100 64" }',
  ].join("\n");

  const ex = extractVmfEntityTexts(vmf);
  assert.equal(ex.count, 2);
  assert.deepEqual(ex.uniqueTexts.sort(), ["Death Crate Rules", "Level 1"]);

  const tr = applyVmfEntityTranslations(vmf, {
    "Death Crate Rules": "死亡木箱规则",
    "Level 1": "第 1 关",
  });
  assert.equal(tr.replacedCount, 2);
  assert.ok(tr.vmfText.includes('"message" "死亡木箱规则"'));
  assert.ok(tr.vmfText.includes("cmd,Command,say 第 1 关,0,-1"));

  // 2. VTF 7.4 RGBA8888 builder + DXT1 recompression + sign discovery
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-loc-"));
  try {
    const rgba = Buffer.alloc(64 * 64 * 4, 200);
    const vtf74 = buildVtf74FromRgba(rgba, 64, 64, { generateMipmaps: true });
    assert.equal(vtf74.toString("ascii", 0, 4), "VTF\0");
    assert.equal(vtf74.readUInt32LE(4), 7);
    assert.equal(vtf74.readUInt32LE(8), 4);
    assert.equal(vtf74.readUInt8(56), 7); // 64..1 = 7 mip levels
    const dxt = recompressUncompressedVtfToDxt(vtf74, { targetFormat: "DXT1" });
    assert.equal(dxt.changed, true);
    assert.ok(Buffer.isBuffer(dxt.buffer) && dxt.buffer.length > 80);

    const signDir = join(dir, "materials", "custom", "signs");
    mkdirSync(signDir, { recursive: true });
    writeFileSync(join(signDir, "death_crate.vtf"), dxt.buffer);
    const found = discoverSignVtfCandidates(dir);
    assert.equal(found.candidateCount, 1);
    assert.equal(found.candidates[0].width, 64);
    assert.match(found.candidates[0].version, /^7\.[234]$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. Auto E2E scenario generation from graph topology (zero map hardcoding)
  const suite = generateArchetypeE2eScenarios(vmf, { mapName: "test_map" });
  assert.equal(suite.schema, "source1-minigame-e2e-suite-v1");
  assert.equal(suite.scenarioCount, 1);
  assert.equal(suite.scenarios[0].archetype, "SPINNING_HAZARD");
  assert.ok(suite.scenarios[0].steps.some((s) => s.action === "ent_use" && s.near));
  assert.ok(suite.scenarios[0].steps.some((s) => s.action === "assert_ent_changed"));
});

test("auditAndRecoverMissingMapMaterials detects missing non-tool materials and ignores numeric func_breakable material ids", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-mataudit-"));
  try {
    mkdirSync(join(dir, "materials", "custom"), { recursive: true });
    writeFileSync(join(dir, "materials", "custom", "present_wall.vmt"), '"LightmappedGeneric" { "$basetexture" "custom/present_wall" }\n');
    const vmf = [
      'world { "id" "1" "classname" "worldspawn" solid { "id" "2" side { "id" "3" "material" "custom/present_wall" } side { "id" "4" "material" "TOOLS/TOOLSNODRAW" } side { "id" "5" "material" "missing/csgo_stock_glass" } } }',
      'entity { "id" "10" "classname" "func_breakable" "material" "8" }',
    ].join("\n");
    const res = auditAndRecoverMissingMapMaterials({
      vmfText: vmf,
      assetDir: dir,
      targetVpks: [],
      sourceVpks: [],
      dryRun: true,
    });
    assert.equal(res.totalReferenced, 2);
    assert.deepEqual(res.missingBefore, ["materials/missing/csgo_stock_glass.vmt"]);
    assert.equal(res.stillMissing.length, 1);
    assert.deepEqual(res.stillMissing, ["materials/missing/csgo_stock_glass.vmt"]);
    assert.equal(res.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("migrateVmfCompatibility remaps CS:GO game_player_equip ammo keys and v_rif_m4a1 viewmodel props", () => {
  const vmf = `world { "id" "1" "classname" "worldspawn" }
entity
{
\t"id" "10"
\t"classname" "game_player_equip"
\t"targetname" "m249_bullets"
\t"ammo_50AE" "1"
\t"ammo_50_AW" "1"
}
entity
{
\t"id" "11"
\t"classname" "prop_dynamic"
\t"targetname" "m4"
\t"model" "models/weapons/v_rif_m4a1.mdl"
}
`;
  const res = migrateVmfCompatibility(vmf);
  assert.equal(res.changed, true);
  assert.equal(res.stats.ammoRemapped, 1);
  assert.equal(res.stats.modelsRemapped, 1);
  const out = res.bytes.toString("utf8");
  assert.ok(out.includes('"ammo_556mm_box" "1"'));
  assert.ok(!out.includes('"ammo_50_AW"'));
  assert.ok(out.includes('"models/weapons/w_rif_m4a1.mdl"'));
});

test("migrateVmfCompatibility strips high-count ammo_* from unnamed auto game_player_equip to prevent srcds deadlock", () => {
  const vmf = `world { "id" "1" "classname" "worldspawn" }
entity
{
\t"id" "35551"
\t"classname" "game_player_equip"
\t"spawnflags" "0"
\t"weapon_knife" "1"
\t"ammo_50AE" "50"
\t"ammo_762mm" "50"
\t"ammo_9mm" "1"
}
entity
{
\t"id" "35552"
\t"classname" "game_player_equip"
\t"targetname" "manual_ammo"
\t"spawnflags" "0"
\t"ammo_50AE" "50"
}
entity
{
\t"id" "35553"
\t"classname" "game_player_equip"
\t"spawnflags" "1"
\t"ammo_50AE" "50"
}
`;
  const res = migrateVmfCompatibility(vmf);
  assert.equal(res.changed, true);
  assert.equal(res.stats.autoEquipAmmoStripped, 2);
  const out = res.bytes.toString("utf8");
  assert.ok(out.includes('"weapon_knife" "1"'));
  assert.ok(out.includes('"ammo_9mm" "1"'));
  assert.equal((out.match(/"ammo_50AE"\s+"50"/g) || []).length, 2);
  assert.ok(!out.includes('"ammo_762mm" "50"'));
});

test("generateGmodLuaBridge respects filter_activator_team and excludes weapon-parented trigger_hurt auras", () => {
  const vmf = `world { "id" "1" "classname" "worldspawn" }
entity { "id" "2" "classname" "filter_activator_team" "targetname" "onlyct" "filterteam" "3" }
entity { "id" "3" "classname" "weapon_knife" "targetname" "sq_deathround" }
entity { "id" "4" "classname" "trigger_hurt" "targetname" "hurt_sq" "parentname" "sq_deathround" "filtername" "onlyct" }
entity { "id" "5" "classname" "trigger_hurt" "targetname" "ct_zone_hurt" "filtername" "onlyct" }
entity
{
\t"id" "6"
\t"classname" "trigger_once"
\t"targetname" "tr_go"
\tconnections
\t{
\t\t"OnStartTouch" "hurt_sq,Enable,,0,-1"
\t\t"OnStartTouch" "ct_zone_hurt,Enable,,0,-1"
\t}
}
`;
  const analysis = analyzeMapMechanisms(vmf);
  const { luaText: lua } = generateGmodLuaBridge(analysis, { mapName: "test_filter_map" });
  assert.ok(!lua.includes('["hurt_sq"]'), "weapon-parented aura trigger_hurt must be excluded from instant tick");
  assert.ok(lua.includes('["ct_zone_hurt"] = { team = 3, negated = false }'), "team filter metadata must be preserved");
  assert.ok(lua.includes("ply:Team() == spec.team"), "generated bridge must enforce team filter");
});

test("discoverArtifactsAndAnchors finds sink anchors, implicit tag edges, VScript classes, and emits pure-data runtime config", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-artifact-"));
  try {
    mkdirSync(join(dir, "scripts", "vscripts"), { recursive: true });
    writeFileSync(join(dir, "scripts", "vscripts", "simple.nut"), 'function addhp(amount) { activator.SetHealth(activator.GetHealth() + amount); activator.SetMaxHealth(activator.GetHealth()); }\n');
    writeFileSync(join(dir, "scripts", "vscripts", "complex.nut"), 'function spawn_bomb() { local e = Entities.CreateByClassname("env_explosion"); }\n');

    const vmf = `world { "id" "1" "classname" "worldspawn" }
entity { "id" "2" "classname" "filter_activator_team" "targetname" "onlyct" "filterteam" "3" }
entity { "id" "3" "classname" "filter_activator_name" "targetname" "is_c4" "filtername" "c4holder" }
entity { "id" "4" "classname" "player_speedmod" "targetname" "speedmod" }
entity { "id" "5" "classname" "player_weaponstrip" "targetname" "killweapon" }
entity {
\t"id" "6" "classname" "weapon_c4" "targetname" "hidden_c4" "origin" "5000 0 0"
\tconnections { "OnPlayerPickup" "!activator,AddOutput,targetname c4holder,0,-1" }
}
entity {
\t"id" "7" "classname" "trigger_once" "targetname" "c4_zone" "filtername" "is_c4"
\tconnections { "OnStartTouch" "exp_hidden,Explode,,0,-1" }
}
entity { "id" "8" "classname" "env_explosion" "targetname" "exp_hidden" "iMagnitude" "512" "iRadiusOverride" "384" }
entity {
\t"id" "9" "classname" "weapon_knife" "targetname" "sq02" "origin" "0 0 0"
\tconnections { "OnPlayerPickup" "speedmod,ModifySpeed,1.2,0,-1" "OnPlayerPickup" "!activator,AddOutput,health 199,0,-1" }
}
entity {
\t"id" "10" "classname" "trigger_once" "origin" "4 0 0"
\tconnections { "OnStartTouch" "sb_ui,Activate,,0,-1" "OnStartTouch" "killweapon,Strip,,0,-1" }
}
entity {
\t"id" "11" "classname" "game_ui" "targetname" "sb_ui"
\tconnections { "PressedAttack2" "suicide_bomb,Explode,,0,-1" "PressedAttack2" "sb_ui,Deactivate,,0,-1" }
}
entity { "id" "12" "classname" "env_explosion" "targetname" "suicide_bomb" "parentname" "sq02" "iMagnitude" "512" "iRadiusOverride" "384" }
entity { "id" "13" "classname" "weapon_knife" "targetname" "sq_death" "origin" "200 0 0" }
entity { "id" "14" "classname" "trigger_hurt" "targetname" "hurt_sq" "parentname" "sq_death" "filtername" "onlyct" "damage" "9999" }
entity { "id" "15" "classname" "logic_script" "targetname" "sc1" "vscripts" "simple.nut complex.nut" }
`;
    const audit = discoverArtifactsAndAnchors(vmf, { vscriptDir: dir });
    assert.equal(audit.summary.explosionCount, 2);
    assert.equal(audit.summary.implicitTagEdgeCount, 1);
    assert.equal(audit.implicitTagEdges[0].tag, "c4holder");
    assert.equal(audit.summary.vscriptNeedsManualPort, 1);
    assert.equal(audit.runtimeConfig.vscripts.addhp.op, "add_health");
    assert.ok(audit.runtimeConfig.weaponPickups.sq02);
    assert.ok(audit.runtimeConfig.weaponPickups.hidden_c4);
    assert.ok(audit.runtimeConfig.gameUiAttack2.sq02);
    assert.equal(audit.runtimeConfig.gameUiAttack2.sq02.once, true);
    assert.ok(audit.runtimeConfig.weaponAuras.sq_death);
    assert.equal(audit.runtimeConfig.weaponAuras.sq_death.filterTeam, 3);

    const cfg = generateRuntimeMapConfigLua(audit, { mapName: "test_runtime_map" });
    assert.ok(cfg.luaText.includes('AIHammerRuntime.RegisterMap("test_runtime_map", CONFIG)'));
    assert.ok(cfg.luaText.includes("NEEDS_MANUAL_PORT"));
    assert.deepEqual(cfg.manualPortScripts, ["complex.nut"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Compat deduplicates repeated $envmap, handles {fence texture prefix, and strips mixed PLAYERCLIP on TOOLSSKYBOX", () => {
  const vmt = '"LightmappedGeneric"\n{\n\t"$basetexture" "cs_havana/{fence3"\n\t"$envmap" "env_cubemap"\n\t"$envmap" "env_cubemap"\n}\n';
  const dg = downgradeAdvancedCsgoVmt(vmt);
  assert.equal(dg.changed, true);
  assert.ok(dg.actions.includes("deduplicated_envmap"));
  assert.equal(dg.vmtText.match(/\$envmap/gi)?.length, 1);

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-curly-"));
  try {
    mkdirSync(join(dir, "materials", "cs_havana"), { recursive: true });
    writeFileSync(join(dir, "materials", "cs_havana", "{fence3.vmt"), dg.vmtText, "utf8");
    const gateFail = enforceStrictAssetGate({
      vmfText: 'world { "id" "1" "classname" "worldspawn" solid { "id" "2" side { "id" "3" "material" "cs_havana/{fence3" } side { "id" "4" "material" "0" } } }',
      resolveAsset: (rel) => {
        const abs = join(dir, rel);
        return existsSync(abs) ? { found: true, content: readFileSync(abs) } : { found: false };
      },
    });
    assert.equal(gateFail.missingVmts.length, 0);
    assert.equal(gateFail.missingVtfs.length, 1);
    assert.equal(gateFail.missingVtfs[0].path, "materials/cs_havana/{fence3.vtf");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const mixedSkyVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world',
    '{',
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    '\tsolid',
    '\t{',
    '\t\t"id" "10"',
    '\t\tside { "id" "11" "material" "TOOLS/TOOLSSKYBOX" }',
    '\t\tside { "id" "12" "material" "TOOLS/TOOLSPLAYERCLIP" }',
    '\t}',
    '\tsolid',
    '\t{',
    '\t\t"id" "20"',
    '\t\tside { "id" "21" "material" "TOOLS/TOOLSPLAYERCLIP" }',
    '\t}',
    '}',
  ].join("\n");
  const mig = migrateVmfCompatibility(mixedSkyVmf, { targetBranch: "gmod-css" });
  const out = Buffer.from(mig.bytes).toString("utf8");
  assert.equal(mig.stats.skyboxClipFixed, 1);
  assert.ok(!out.includes('"id" "12" "material" "TOOLS/TOOLSPLAYERCLIP"'));
  assert.ok(out.includes('"id" "21" "material" "TOOLS/TOOLSPLAYERCLIP"'));
});

test("Compat replaces nukeblank/nuke_skydome even when ported, and recoverMdlMaterials handles empty cdDirs and $texture2", () => {
  const skySemi = classifySemanticSkybox("nukeblank");
  assert.equal(skySemi.category, "day");
  assert.ok(skySemi.candidates.includes("sky_day01_01"));

  const skydomeVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world',
    '{',
    '\t"id" "1"',
    '\t"classname" "worldspawn"',
    '\t"skyname" "nukeblank"',
    '}',
    'entity',
    '{',
    '\t"id" "2"',
    '\t"classname" "prop_dynamic"',
    '\t"model" "models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_001.mdl"',
    '}',
  ].join("\n");
  const mig = migrateVmfCompatibility(skydomeVmf, {
    targetBranch: "gmod-css",
    portedModels: ["models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_001.mdl"],
  });
  const outVmf = Buffer.from(mig.bytes).toString("utf8");
  assert.equal(mig.stats.skyboxUpgraded, 1);
  assert.equal(mig.stats.skyboxPropsRemoved, 1);
  assert.ok(outVmf.includes('"skyname" "sky_day01_01"'));
  assert.ok(!outVmf.includes("nuke_skydome_001"));

  // Build synthetic minimal v48 MDL buffer with cdCount=0 and 1 texture name containing leading slash
  const texStr = "/models/props_urban/bench001\0";
  const texEntryOff = 408;
  const texStrOff = texEntryOff + 64;
  const mdlBuf = Buffer.alloc(texStrOff + texStr.length);
  mdlBuf.write("IDST", 0, "ascii");
  mdlBuf.writeInt32LE(48, 4);
  mdlBuf.writeInt32LE(1, 204); // texture_count
  mdlBuf.writeInt32LE(texEntryOff, 208); // texture_offset
  mdlBuf.writeInt32LE(0, 212); // cdtexture_count
  mdlBuf.writeInt32LE(0, 216); // cdtexture_offset
  mdlBuf.writeInt32LE(texStrOff - texEntryOff, texEntryOff); // relative name offset
  mdlBuf.write(texStr, texStrOff, "latin1");

  const vtfHeader = Buffer.alloc(64);
  vtfHeader.write("VTF\0", 0, "ascii");
  vtfHeader.writeUInt32LE(7, 4);
  vtfHeader.writeUInt32LE(4, 8);
  const vmtTwoTex = '"UnlitTwoTexture"\n{\n\t"$basetexture" "models/props_urban/bench001"\n\t"$texture2" "effects/cloud_overlay"\n}\n';
  const assets = new Map([
    ["materials/models/props_urban/bench001.vmt", Buffer.from(vmtTwoTex, "utf8")],
    ["materials/models/props_urban/bench001.vtf", vtfHeader],
    ["materials/effects/cloud_overlay.vtf", vtfHeader],
  ]);

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-mdl-mat-"));
  try {
    const res = recoverMdlMaterials(mdlBuf, {
      resolveCsgoAsset: (rel) => assets.has(rel) ? { found: true, content: assets.get(rel) } : { found: false },
      outAssetDir: dir,
    });
    assert.deepEqual(res.missingMats, []);
    assert.deepEqual(res.extractedMats, ["materials/models/props_urban/bench001.vmt"]);
    assert.ok(res.written.includes("materials/effects/cloud_overlay.vtf"));
    assert.ok(existsSync(join(dir, "materials/models/props_urban/bench001.vmt")));
    assert.ok(existsSync(join(dir, "materials/models/props_urban/bench001.vtf")));
    assert.ok(existsSync(join(dir, "materials/effects/cloud_overlay.vtf")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hardening: brace-balanced skybox clip fix, scoped $envmap dedup, and onDisk VMT ref recovery", () => {
  // 1. Space-indented & inline solid blocks must not mis-match across solids
  const spaceVmf = [
    'versioninfo { "editorversion" "400" "mapversion" "1" "formatversion" "100" "prefab" "0" }',
    'world {',
    '  "id" "1"',
    '  "classname" "worldspawn"',
    '  solid { "id" "10" side { "id" "11" "material" "TOOLS/TOOLSSKYBOX" } side { "id" "12" "material" "TOOLS/TOOLSPLAYERCLIP" } }',
    '  solid {',
    '    "id" "20"',
    '    side { "id" "21" "material" "TOOLS/TOOLSPLAYERCLIP" }',
    '  }',
    '}',
    'entity {',
    '  "id" "30"',
    '  "classname" "func_physbox"',
    '  "targetname" "TankPhysbox_1"',
    '  solid { "id" "31" side { "id" "32" "material" "METAL/HR_METAL/HR_METAL_WALL_C" } side { "id" "33" "material" "TOOLS/TOOLSPLAYERCLIP" } }',
    '}',
  ].join("\n");
  const mig = migrateVmfCompatibility(spaceVmf, { targetBranch: "gmod-css" });
  const out = Buffer.from(mig.bytes).toString("utf8");
  assert.equal(mig.stats.skyboxClipFixed, 1);
  assert.equal(mig.stats.mixedPlayerClipFixed, 1);
  assert.ok(!out.includes('"id" "12" "material" "TOOLS/TOOLSPLAYERCLIP"'));
  assert.ok(out.includes('"id" "21" "material" "TOOLS/TOOLSPLAYERCLIP"'));
  assert.ok(out.includes('"id" "33" "material" "TOOLS/TOOLSNODRAW"'));

  // 2. Scoped $envmap dedup keeps sub-block $envmap intact while deduplicating same-block duplicates
  const scopedVmt = [
    '"Patch"',
    '{',
    '  "insert"',
    '  {',
    '    "$envmap" "env_cubemap"',
    '    "$envmap" "env_cubemap"',
    '  }',
    '  "replace"',
    '  {',
    '    "$envmap" "env_cubemap"',
    '  }',
    '}',
  ].join("\n");
  const dg = downgradeAdvancedCsgoVmt(scopedVmt);
  assert.equal(dg.changed, true);
  assert.equal(dg.vmtText.match(/\$envmap/gi)?.length, 2);

  // 3. recoverMdlMaterials recovers missing VTFs for an already-on-disk VMT without overwriting existing/target VTFs
  const texStr = "models/props_urban/bench002\0";
  const texEntryOff = 408;
  const texStrOff = texEntryOff + 64;
  const mdlBuf = Buffer.alloc(texStrOff + texStr.length);
  mdlBuf.write("IDST", 0, "ascii");
  mdlBuf.writeInt32LE(48, 4);
  mdlBuf.writeInt32LE(1, 204);
  mdlBuf.writeInt32LE(texEntryOff, 208);
  mdlBuf.writeInt32LE(0, 212);
  mdlBuf.writeInt32LE(0, 216);
  mdlBuf.writeInt32LE(texStrOff - texEntryOff, texEntryOff);
  mdlBuf.write(texStr, texStrOff, "latin1");

  const vtfHeader = Buffer.alloc(64);
  vtfHeader.write("VTF\0", 0, "ascii");
  vtfHeader.writeUInt32LE(7, 4);
  vtfHeader.writeUInt32LE(4, 8);
  const customVtf = Buffer.from(vtfHeader);
  customVtf[63] = 0x7f;

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-mdl-ondisk-"));
  try {
    mkdirSync(join(dir, "materials", "models", "props_urban"), { recursive: true });
    writeFileSync(
      join(dir, "materials", "models", "props_urban", "bench002.vmt"),
      '"VertexLitGeneric"\n{\n\t"$basetexture" "models/props_urban/bench002"\n\t"$bumpmap" "models/props_urban/bench002_n"\n\t"$detail" "shared/target_detail"\n}\n',
      "utf8"
    );
    writeFileSync(join(dir, "materials", "models", "props_urban", "bench002.vtf"), customVtf);

    const csgoAssets = new Map([
      ["materials/models/props_urban/bench002.vtf", vtfHeader],
      ["materials/models/props_urban/bench002_n.vtf", vtfHeader],
      ["materials/shared/target_detail.vtf", vtfHeader],
    ]);
    const res = recoverMdlMaterials(mdlBuf, {
      resolveCsgoAsset: (rel) => csgoAssets.has(rel) ? { found: true, content: csgoAssets.get(rel) } : { found: false },
      resolveTargetAsset: (rel) => rel === "materials/shared/target_detail.vtf" ? { found: true } : { found: false },
      outAssetDir: dir,
    });
    assert.deepEqual(res.missingMats, []);
    assert.ok(res.written.includes("materials/models/props_urban/bench002_n.vtf"));
    assert.ok(!res.written.includes("materials/models/props_urban/bench002.vtf"));
    assert.ok(!res.written.includes("materials/shared/target_detail.vtf"));
    assert.equal(readFileSync(join(dir, "materials/models/props_urban/bench002.vtf"))[63], 0x7f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgradeCutoutVmtsToAlphaTest uses real VTF pixel alpha histogram (upgrades binary cutout even if named glass, protects semi-transparent even if named fence, fail-closed without VTF)", async () => {
  const { upgradeCutoutVmtsToAlphaTest, analyzeVtfAlphaDistribution } = await import("../src/source-porting-extensions.mjs");
  const { resolveDecompiledToolTexture } = await import("../src/source-bsp-decompile.mjs");

  // Helper: build minimal valid VTF 7.2 RGBA8888 (format=0) 4x4 buffer with given 16 alpha values
  function makeRgbaVtf(alphas) {
    const hdr = Buffer.alloc(64);
    hdr.write("VTF\0", 0, "ascii");
    hdr.writeUInt32LE(7, 4);
    hdr.writeUInt32LE(2, 8);
    hdr.writeUInt32LE(64, 12);
    hdr.writeUInt16LE(4, 16);
    hdr.writeUInt16LE(4, 18);
    hdr.writeUInt16LE(1, 24); // frames
    hdr.writeInt32LE(0, 52);  // RGBA8888
    hdr.writeUInt8(1, 56);    // mipCount
    const px = Buffer.alloc(16 * 4);
    for (let i = 0; i < 16; i++) {
      px[i * 4 + 0] = 200;
      px[i * 4 + 1] = 200;
      px[i * 4 + 2] = 200;
      px[i * 4 + 3] = alphas[i];
    }
    return Buffer.concat([hdr, px]);
  }

  const binaryCutoutVtf = makeRgbaVtf([0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 0, 0, 0]);
  const translucentVtf = makeRgbaVtf(new Array(16).fill(128));
  assert.equal(analyzeVtfAlphaDistribution(binaryCutoutVtf).isBinaryCutout, true);
  assert.equal(analyzeVtfAlphaDistribution(translucentVtf).isBinaryCutout, false);

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-cutout-pixel-"));
  try {
    mkdirSync(join(dir, "materials", "glass"), { recursive: true });
    mkdirSync(join(dir, "materials", "props"), { recursive: true });
    // 1. Pixel-cutout glass (like Minecraft glass): 0/255 alpha -> safe lossless $alphatest 1
    writeFileSync(join(dir, "materials", "glass", "pixel_glass.vmt"), '"LightmappedGeneric"\n{\n\t"$basetexture" "glass/pixel_glass"\n\t"$translucent" "1"\n}\n', "utf8");
    writeFileSync(join(dir, "materials", "glass", "pixel_glass.vtf"), binaryCutoutVtf);
    // 2. Semi-transparent tinted glass: alpha=128 -> MUST preserve $translucent 1
    writeFileSync(join(dir, "materials", "glass", "combineglass001a.vmt"), '"LightmappedGeneric"\n{\n\t"$basetexture" "glass/combineglass001a"\n\t"$translucent" "1"\n}\n', "utf8");
    writeFileSync(join(dir, "materials", "glass", "combineglass001a.vtf"), translucentVtf);
    // 3. Semi-transparent texture named "fence_glow": alpha=128 -> MUST preserve $translucent 1 (no regex mistake!)
    writeFileSync(join(dir, "materials", "props", "fence_glow.vmt"), '"LightmappedGeneric"\n{\n\t"$basetexture" "props/fence_glow"\n\t"$translucent" "1"\n}\n', "utf8");
    writeFileSync(join(dir, "materials", "props", "fence_glow.vtf"), translucentVtf);
    // 4. VMT without local VTF -> fail-closed, MUST NOT guess
    writeFileSync(join(dir, "materials", "props", "fence_missing_vtf.vmt"), '"LightmappedGeneric"\n{\n\t"$basetexture" "props/fence_missing_vtf"\n\t"$translucent" "1"\n}\n', "utf8");

    const res = upgradeCutoutVmtsToAlphaTest(dir, { dryRun: false });
    assert.equal(res.upgraded, 1);
    assert.equal(res.skippedTranslucent, 2);
    assert.equal(res.skippedNoVtf, 1);
    assert.ok(readFileSync(join(dir, "materials/glass/pixel_glass.vmt"), "utf8").includes('"$alphatest" "1"'));
    assert.ok(readFileSync(join(dir, "materials/glass/combineglass001a.vmt"), "utf8").includes('"$translucent" "1"'));
    assert.ok(readFileSync(join(dir, "materials/props/fence_glow.vmt"), "utf8").includes('"$translucent" "1"'));
    assert.ok(readFileSync(join(dir, "materials/props/fence_missing_vtf.vmt"), "utf8").includes('"$translucent" "1"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Declarative BSPSource-aligned tool texture table verification
  assert.equal(resolveDecompiledToolTexture(0x30000008, 0, "TOOLS/TOOLSPLAYERCLIP", true), "TOOLS/TOOLSINVISIBLELADDER");
  assert.equal(resolveDecompiledToolTexture(0x30000008, 0, "TOOLS/TOOLSGRENADECLIP", true), "TOOLS/TOOLSINVISIBLELADDER");
  assert.equal(resolveDecompiledToolTexture(0x8000, 0, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSAREAPORTAL");
  assert.equal(resolveDecompiledToolTexture(0x30000, 0, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSCLIP");
  assert.equal(resolveDecompiledToolTexture(0x10000, 0, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSPLAYERCLIP");
  assert.equal(resolveDecompiledToolTexture(0x20000, 0, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSNPCCLIP");
  assert.equal(resolveDecompiledToolTexture(0x40, 0, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSBLOCK_LOS");
  assert.equal(resolveDecompiledToolTexture(0x1, 0x0004, "TOOLS/TOOLSNODRAW", false), "TOOLS/TOOLSSKYBOX");
  assert.equal(resolveDecompiledToolTexture(0x1, 0x0002, "TOOLS/TOOLSNODRAW", false), "TOOLS/TOOLSSKYBOX2D");
  assert.equal(resolveDecompiledToolTexture(0x1, 0x0100, "TOOLS/TOOLSNODRAW", true), "TOOLS/TOOLSHINT");
  assert.equal(resolveDecompiledToolTexture(0x30000008, 0, "", false), "TOOLS/TOOLSNODRAW");
});

test("extractBspPakfile skips drive-letter absolute paths and traversal entries safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-pak-safe-"));
  try {
    const buildStoredZip = (files) => {
      const locals = [];
      const centrals = [];
      let offset = 0;
      for (const { name, data } of files) {
        const nameBuf = Buffer.from(name, "utf8");
        const local = Buffer.alloc(30 + nameBuf.length + data.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 8);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);
        data.copy(local, 30 + nameBuf.length);
        locals.push(local);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 10);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centrals.push(central);
        offset += local.length;
      }
      const cdBuf = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(files.length, 8);
      eocd.writeUInt16LE(files.length, 10);
      eocd.writeUInt32LE(cdBuf.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cdBuf, eocd]);
    };

    const zip = buildStoredZip([
      { name: "C:\\Users\\author\\Desktop\\map\\maps\\bad.nav", data: Buffer.from("nav") },
      { name: "materials/../../escape.txt", data: Buffer.from("evil") },
      { name: "materials/custom/ok.vmt", data: Buffer.from('"UnlitGeneric" {}') },
    ]);
    const bsp = Buffer.alloc(1036 + zip.length, 0);
    bsp.write("VBSP", 0, "ascii");
    bsp.writeInt32LE(20, 4);
    bsp.writeInt32LE(1036, 8 + 40 * 16);
    bsp.writeInt32LE(zip.length, 12 + 40 * 16);
    zip.copy(bsp, 1036);

    const outDir = join(dir, "out");
    const res = extractBspPakfile(bsp, outDir);
    assert.equal(res.entryCount, 1);
    assert.equal(res.writtenCount, 1);
    assert.equal(res.entries[0].path, "materials/custom/ok.vmt");
    assert.equal(res.warnings.filter((w) => w.code === "BSP_PAK_UNSAFE_PATH").length, 2);
    assert.equal(readFileSync(join(outDir, "materials", "custom", "ok.vmt"), "utf8"), '"UnlitGeneric" {}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
