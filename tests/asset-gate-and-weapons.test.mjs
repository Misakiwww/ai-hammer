import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifySemanticSkybox,
  downgradeVtf75Buffer,
  downgradeVtf75Directory,
  enforceStrictAssetGate,
} from "../src/source-porting-extensions.mjs";
import {
  calibrateCsgoLightingForGmod,
  computeBboxAlignedPlacement,
  computeWeaponPlacementCompensation,
  migrateVmfCompatibility,
  normalizeCsgoGrenadeClipBrushes,
  normalizeCsgoSubTickIoWindows,
  rotateSourceEuler,
} from "../src/source-compat-migrator.mjs";

function makeFakeVtf(major, minor) {
  const b = Buffer.alloc(64, 0);
  b.write("VTF\0", 0, "ascii");
  b.writeUInt32LE(major, 4);
  b.writeUInt32LE(minor, 8);
  return b;
}

test("W2: classifySemanticSkybox maps nukeblank to daylight HD skybox (not solid)", () => {
  const res = classifySemanticSkybox("nukeblank");
  assert.equal(res.category, "day");
  assert.ok(res.candidates.includes("sky_day01_01"));
  assert.equal(classifySemanticSkybox("black").category, "solid");
});

test("W2: downgradeVtf75Buffer and downgradeVtf75Directory downgrade 7.5 -> 7.4 and leave 7.4 untouched", () => {
  const v75 = makeFakeVtf(7, 5);
  const res75 = downgradeVtf75Buffer(v75);
  assert.equal(res75.changed, true);
  assert.equal(res75.fromVersion, "7.5");
  assert.equal(res75.toVersion, "7.4");
  assert.equal(res75.buffer.readUInt32LE(8), 4);

  const v74 = makeFakeVtf(7, 4);
  assert.equal(downgradeVtf75Buffer(v74).changed, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-vtf75-"));
  try {
    fs.writeFileSync(path.join(tmp, "a.vtf"), v75);
    fs.writeFileSync(path.join(tmp, "b.vtf"), v74);
    const dirRes = downgradeVtf75Directory(tmp);
    assert.equal(dirRes.downgraded.length, 1);
    assert.equal(dirRes.scanned.totalVtf, 2);
    assert.equal(fs.readFileSync(path.join(tmp, "a.vtf")).readUInt32LE(8), 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("W2: enforceStrictAssetGate blocks missing skybox, missing VMT/VTF, v7.5 VTF, and v49 MDL", () => {
  const vmf = `world\n{\n\t"skyname" "nukeblank"\n\tsolid\n\t{\n\t\tside\n\t\t{\n\t\t\t"material" "concrete/wall01"\n\t\t}\n\t}\n}\nentity\n{\n\t"classname" "prop_static"\n\t"model" "models/props/test_v49.mdl"\n}\n`;
  const fakeMdl49 = Buffer.alloc(64, 0);
  fakeMdl49.write("IDST", 0, "ascii");
  fakeMdl49.writeInt32LE(49, 4);

  const failGate = enforceStrictAssetGate({
    vmfText: vmf,
    resolveAsset: (p) => {
      if (p === "materials/concrete/wall01.vmt") {
        return { found: true, content: Buffer.from('"LightmappedGeneric"\n{\n\t"$basetexture" "concrete/wall01"\n}\n') };
      }
      if (p === "materials/concrete/wall01.vtf") {
        return { found: true, content: makeFakeVtf(7, 5) };
      }
      if (p === "models/props/test_v49.mdl") {
        return { found: true, content: fakeMdl49 };
      }
      return { found: false };
    },
    downgradeLedger: [{ kind: "model_remapped", from: "a.mdl", to: "b.mdl" }],
  });
  assert.equal(failGate.ok, false);
  assert.equal(failGate.missingSkyFaces.length, 6);
  assert.equal(failGate.incompatibleVtfs.length, 1);
  assert.equal(failGate.v49Models.length, 1);
  assert.equal(failGate.downgradeLedger.length, 1);

  const fakeMdl48 = Buffer.alloc(64, 0);
  fakeMdl48.write("IDST", 0, "ascii");
  fakeMdl48.writeInt32LE(48, 4);

  const passGate = enforceStrictAssetGate({
    vmfText: vmf,
    resolveAsset: (p) => {
      if (p.startsWith("materials/skybox/nukeblank") && p.endsWith(".vmt")) {
        return { found: true, content: Buffer.from('"UnlitGeneric"\n{\n\t"$basetexture" "skybox/sky_day01_01up"\n}\n') };
      }
      if (p === "materials/skybox/sky_day01_01up.vtf") {
        return { found: true, content: makeFakeVtf(7, 4) };
      }
      if (p === "materials/concrete/wall01.vmt") {
        return { found: true, content: Buffer.from('"LightmappedGeneric"\n{\n\t"$basetexture" "concrete/wall01"\n}\n') };
      }
      if (p === "materials/concrete/wall01.vtf") {
        return { found: true, content: makeFakeVtf(7, 4) };
      }
      if (p === "models/props/test_v49.mdl") {
        return { found: true, content: fakeMdl48 };
      }
      return { found: false };
    },
  });
  assert.equal(passGate.ok, true);
  assert.equal(passGate.blockerCount, 0);
});

test("W3: migrateVmfCompatibility restores all 3 weapon categories (display v_*->w_*, armory entities, outdoor angled weapons) & strips skydome props", () => {
  const comp = computeWeaponPlacementCompensation("models/weapons/v_rif_ak47.mdl", "2 90 -3", "-1164 -144 71.173");
  assert.equal(comp.compensated, true);
  assert.equal(comp.angles, "0 90 0");
  assert.equal(comp.origin, "-1164 -144 65.173");

  const vmf = [
    'versioninfo { "editorversion" "400" }',
    'world { "id" "1" "classname" "worldspawn" "skyname" "nukeblank" }',
    'entity',
    '{',
    '\t"id" "10"',
    '\t"classname" "prop_dynamic"',
    '\t"targetname" "ak"',
    '\t"model" "models/weapons/v_rif_ak47.mdl"',
    '\t"angles" "0 90 0"',
    '\t"origin" "-1164 -144 71.173"',
    '}',
    'entity',
    '{',
    '\t"id" "11"',
    '\t"classname" "weapon_ssg08"',
    '\t"angles" "0 90 0"',
    '\t"origin" "2272 -380 256"',
    '\t"spawnflags" "1"',
    '}',
    'entity',
    '{',
    '\t"id" "12"',
    '\t"classname" "weapon_deagle"',
    '\t"angles" "0 0 -30"',
    '\t"origin" "231 -2496 -464"',
    '}',
    'entity',
    '{',
    '\t"id" "13"',
    '\t"classname" "prop_static"',
    '\t"model" "models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_001.mdl"',
    '\t"origin" "0 0 0"',
    '}',
    'entity',
    '{',
    '\t"id" "14"',
    '\t"classname" "prop_static"',
    '\t"model" "./models/props/de_nuke/hr_nuke/metal_ladder_001/metal_ladder_001_128.mdl"',
    '\t"origin" "10 20 30"',
    '}',
  ].join("\n") + "\n";

  const res = migrateVmfCompatibility(vmf);
  const out = res.bytes.toString("utf8");
  assert.equal(res.stats.skyboxPropsRemoved, 1);
  assert.equal(res.stats.modelsRemapped, 2);
  assert.equal(res.stats.weaponPlacementsCompensated, 1);
  assert.equal(res.stats.constrainedWeaponsRecorded, 2);
  assert.match(out, /"model"\s+"models\/weapons\/w_rif_ak47\.mdl"/);
  assert.match(out, /"origin"\s+"-1164 -144 65\.173"/);
  assert.match(out, /"classname"\s+"weapon_scout"/);
  assert.match(out, /"model"\s+"models\/props_c17\/metalladder002\.mdl"/);
  assert.doesNotMatch(out, /nuke_skydome_001/);
  assert.equal(res.luaBridgeHints.constrainedWeapons.length, 2);
  assert.equal(res.luaBridgeHints.constrainedWeapons[0].classname, "weapon_scout");
  assert.equal(res.luaBridgeHints.constrainedWeapons[1].classname, "weapon_deagle");
  assert.ok(res.downgradeLedger.length >= 2);
});

test("W3/W6: normalizeCsgoGrenadeClipBrushes turns overhead horizontal slabs into TOOLSSKYBOX and underground/mixed into TOOLSNODRAW", () => {
  const vmf = [
    "world",
    "{",
    "\tsolid",
    "\t{",
    '\t\t"id" "291"',
    "\t\tside",
    "\t\t{",
    '\t\t\t"plane" "(-512 -512 512) (512 -512 512) (512 512 576)"',
    '\t\t\t"material" "TOOLS/TOOLSGRENADECLIP"',
    "\t\t}",
    "\t}",
    "\tsolid",
    "\t{",
    '\t\t"id" "292"',
    "\t\tside",
    "\t\t{",
    '\t\t\t"plane" "(-512 -512 -512) (512 -512 -512) (512 512 -448)"',
    '\t\t\t"material" "TOOLS/TOOLSGRENADECLIP"',
    "\t\t}",
    "\t}",
    "\tsolid",
    "\t{",
    '\t\t"id" "293"',
    "\t\tside",
    "\t\t{",
    '\t\t\t"plane" "(0 0 0) (64 0 0) (64 64 64)"',
    '\t\t\t"material" "TOOLS/TOOLSGRENADECLIP"',
    "\t\t}",
    "\t\tside",
    "\t\t{",
    '\t\t\t"plane" "(0 0 0) (64 0 0) (64 64 64)"',
    '\t\t\t"material" "CONCRETE/WALL01"',
    "\t\t}",
    "\t}",
    "}",
  ].join("\n");
  const res = normalizeCsgoGrenadeClipBrushes(vmf);
  assert.equal(res.pureClipSolids, 1);
  assert.equal(res.mixedNodrawSolids, 2);
  assert.match(res.vmfText, /"id" "291"[\s\S]*?TOOLS\/TOOLSSKYBOX/);
  assert.match(res.vmfText, /"id" "292"[\s\S]*?TOOLS\/TOOLSNODRAW/);
  assert.match(res.vmfText, /"id" "293"[\s\S]*?TOOLS\/TOOLSNODRAW/);
  assert.doesNotMatch(res.vmfText, /TOOLSGRENADECLIP/i);
});

test("W3/W6: rotateSourceEuler, computeBboxAlignedPlacement & calibrateCsgoLightingForGmod", () => {
  const [wx, wy, wz] = rotateSourceEuler([0, 10, 0], "0 90 0");
  assert.ok(Math.abs(wx - (-10)) < 1e-6);
  assert.ok(Math.abs(wy) < 1e-6);
  assert.ok(Math.abs(wz) < 1e-6);

  const aligned = computeBboxAlignedPlacement({
    origBox: { hmin: [-5.1, -9.9, -19.9], hmax: [37.9, 5.6, 3.0] },
    targetBox: { hmin: [-12.1, -0.9, -6.5], hmax: [29.2, 1.0, 6.3] },
    anglesStr: "0 90 0",
    originStr: "-1164 -144 71.173",
    isViewToWorld: true,
  });
  assert.equal(aligned.compensated, true);
  // yaw=90 pulls gun out along +X (in front of -1160 wall) AND shifts along +Y by origCtrX + tgtCtrX (~+25u) onto plaque center -128
  const [nx, ny] = aligned.origin.split(" ").map(Number);
  assert.ok(nx > -1160, `expected nx > -1160, got ${nx}`);
  assert.ok(Math.abs(ny - (-119.05)) < 0.2, `expected ny ~ -119.05, got ${ny}`);

  const lit = calibrateCsgoLightingForGmod(
    'entity\n{\n\t"classname" "light_environment"\n\t"_light" "255 255 255 600"\n\t"_ambient" "180 200 220 200"\n}\nentity\n{\n\t"classname" "logic_auto"\n\tconnections { "OnMapSpawn" "tonemap,SetAutoExposureMin,0.5,0,-1" "OnMapSpawn" "tonemap,SetAutoExposureMax,1.1,0,-1" }\n}\n'
  );
  assert.equal(lit.lightAdjusted, 2);
  assert.equal(lit.tonemapAdjusted, 2);
  assert.match(lit.vmfText, /"_light" "255 255 255 870"/);
  assert.match(lit.vmfText, /"_ambient" "180 200 220 330"/);
});

test("W2/W6: migrateVmfCompatibility promotes ported CS:GO prop_static models to prop_dynamic so vbsp never drops them", () => {
  const vmf = [
    'world { "id" "1" "classname" "worldspawn" }',
    "entity",
    "{",
    '\t"id" "50"',
    '\t"classname" "prop_static"',
    '\t"model" "models/props/de_nuke/hr_nuke/nuke_office_desk/nuke_conference_table.mdl"',
    '\t"solid" "6"',
    '\t"origin" "3072 -898 -32"',
    "}",
  ].join("\n") + "\n";
  const res = migrateVmfCompatibility(vmf, {
    portedModels: ["models/props/de_nuke/hr_nuke/nuke_office_desk/nuke_conference_table.mdl"],
    promotePortedStaticPropsToDynamic: true,
  });
  const out = res.bytes.toString("utf8");
  assert.match(out, /"classname"\s+"prop_dynamic"/);
  assert.match(out, /nuke_conference_table\.mdl/);
  assert.equal(res.stats.modelsRemapped, 0);
});

test("migrateVmfCompatibility keeps ported prop_static intact by default while still converting scaled props", () => {
  const vmf = [
    'world { "id" "1" "classname" "worldspawn" }',
    "entity",
    "{",
    '\t"id" "50"',
    '\t"classname" "prop_static"',
    '\t"model" "models/props/custom/crate.mdl"',
    '\t"solid" "6"',
    '\t"origin" "0 0 0"',
    "}",
    "entity",
    "{",
    '\t"id" "51"',
    '\t"classname" "prop_static"',
    '\t"model" "models/props/custom/crate.mdl"',
    '\t"uniformscale" "2"',
    '\t"origin" "64 0 0"',
    "}",
  ].join("\n") + "\n";
  const res = migrateVmfCompatibility(vmf, {
    portedModels: ["models/props/custom/crate.mdl"],
  });
  const out = res.bytes.toString("utf8");
  assert.match(out, /"id" "50"[\s\S]*?"classname"\s+"prop_static"/);
  assert.match(out, /"id" "51"[\s\S]*?"classname"\s+"prop_dynamic_override"/);
  assert.equal(res.stats.scaledStaticPropsConverted, 1);
  assert.equal(res.stats.classesRemapped, 1);
});

test("W6: normalizeCsgoSubTickIoWindows widens 10ms CS:GO bhop & Enable/Disable pulses for GMod 66-tick and normalizes filter Negated", () => {
  const vmf = [
    "entity",
    "{",
    '\t"classname" "filter_activator_name"',
    '\t"Negated" "Allow entities that match criteria"',
    '\t"filtername" "activator"',
    "}",
    "entity",
    "{",
    '\t"classname" "trigger_multiple"',
    "\tconnections",
    "\t{",
    '\t\t"OnTrigger" "!activator,AddOutput,targetname activator,0.09,-1"',
    '\t\t"OnTrigger" "!activator,AddOutput,targetname default,0.1,-1"',
    "\t}",
    "}",
    "entity",
    "{",
    '\t"classname" "logic_compare"',
    "\tconnections",
    "\t{",
    '\t\t"OnEqualTo" "keypad_compare,Enable,,0,-1"',
    '\t\t"OnEqualTo" "keypad_compare,Disable,,0.01,-1"',
    "\t}",
    "}",
  ].join("\n");
  const res = normalizeCsgoSubTickIoWindows(vmf);
  assert.equal(res.bhopWindowsWidened, 1);
  assert.equal(res.pulseWindowsWidened, 1);
  assert.equal(res.filterNegatedFixed, 1);
  assert.match(res.vmfText, /"Negated" "0"/);
  assert.match(res.vmfText, /targetname default,0\.14,-1/);
  assert.match(res.vmfText, /Disable,,0\.05,-1/);
});
