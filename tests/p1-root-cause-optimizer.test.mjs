import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HammerSession } from "../src/app/hammer-session.mjs";
import { AI_COMMANDS } from "../src/app/ai-commands.mjs";
import { verifyModificationContract } from "../src/large-map-contract.mjs";
import { classifyBuildingDoorClusters } from "../src/bsp-pvs-analyzer.mjs";
import {
  configureFogFarZAndWaterLod,
  downgradeSafeDynamicProps,
  optimizeUncontrolledSprites,
  applyFiveTierStaticPropPolicy,
  tuneLightmapScales,
  disableUnreachableDispCollision,
  nodrawHiddenDetailFaces,
  injectOptimizationBrushes,
} from "../src/map-root-optimizer.mjs";
import {
  optimizeVmtText,
  recompressUncompressedVtfToDxt,
  downscaleDxtVtfByMipStrip,
} from "../src/asset-vmt-vtf-lod.mjs";
import {
  auditSpatialIntegrity,
  computeRotatedWorldAabb,
  computeBoxContactGraph,
} from "../src/spatial-integrity-audit.mjs";
import { renderOrtho2D } from "../src/core/viewport.mjs";
import {
  inspectBspCompileProfile,
  carryOverBspCubemaps,
} from "../src/core/compiler.mjs";
import { parseVmf } from "../src/vmf-lossless.mjs";

function buildFixtureVmf() {
  return `versioninfo
{
\t"editorversion" "400"
\t"editorbuild" "8869"
\t"mapversion" "1"
\t"formatversion" "100"
\t"prefab" "0"
}
world
{
\t"id" "1"
\t"classname" "worldspawn"
\t"skyname" "painted"
\tsolid
\t{
\t\t"id" "10"
\t\tside
\t\t{
\t\t\t"id" "10"
\t\t\t"plane" "(0 256 0) (256 256 0) (256 0 0)"
\t\t\t"material" "CONCRETE/ROAD_ASPHALT01"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "11"
\t\t\t"plane" "(0 0 -16) (256 0 -16) (256 256 -16)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "12"
\t\t\t"plane" "(0 256 0) (0 0 0) (0 0 -16)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[0 1 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "13"
\t\t\t"plane" "(256 256 -16) (256 0 -16) (256 0 0)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[0 1 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "14"
\t\t\t"plane" "(256 256 0) (0 256 0) (0 256 -16)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "15"
\t\t\t"plane" "(256 0 -16) (0 0 -16) (0 0 0)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t}
\tsolid
\t{
\t\t"id" "20"
\t\tside
\t\t{
\t\t\t"id" "20"
\t\t\t"plane" "(0 256 1800) (256 256 1800) (256 0 1800)"
\t\t\t"material" "NATURE/ROCKCLIFF01"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t\tdispinfo
\t\t\t{
\t\t\t\t"power" "2"
\t\t\t\t"startposition" "[0 0 1800]"
\t\t\t\t"flags" "0"
\t\t\t}
\t\t}
\t}
}
entity
{
\t"id" "50"
\t"classname" "func_detail"
\tsolid
\t{
\t\t"id" "51"
\t\tside
\t\t{
\t\t\t"id" "51"
\t\t\t"plane" "(64 192 32) (192 192 32) (192 64 32)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "52"
\t\t\t"plane" "(64 64 0) (192 64 0) (192 192 0)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "53"
\t\t\t"plane" "(64 192 32) (64 64 32) (64 64 0)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[0 1 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "54"
\t\t\t"plane" "(192 192 0) (192 64 0) (192 64 32)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[0 1 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "55"
\t\t\t"plane" "(192 192 32) (64 192 32) (64 192 0)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "56"
\t\t\t"plane" "(192 64 0) (64 64 0) (64 64 32)"
\t\t\t"material" "BRICK/BRICKWALL001A"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t}
}
entity
{
\t"id" "100"
\t"classname" "info_player_start"
\t"origin" "32 32 16"
}
entity
{
\t"id" "101"
\t"classname" "prop_door_rotating"
\t"targetname" "front_door"
\t"origin" "128 128 54"
}
entity
{
\t"id" "102"
\t"classname" "env_fog_controller"
\t"fogenable" "1"
\t"fogstart" "300"
\t"fogend" "30000"
\t"farz" "-1"
\t"origin" "0 0 64"
}
entity
{
\t"id" "103"
\t"classname" "sky_camera"
\t"fogenable" "1"
\t"fogstart" "300"
\t"fogend" "30000"
\t"scale" "16"
\t"origin" "0 0 -7040"
}
entity
{
\t"id" "104"
\t"classname" "prop_dynamic"
\t"model" "models/props/decor_pot.mdl"
\t"origin" "80 80 0"
}
entity
{
\t"id" "105"
\t"classname" "prop_dynamic"
\t"parentname" "front_door"
\t"model" "models/props/door_handle.mdl"
\t"origin" "128 128 54"
}
entity
{
\t"id" "106"
\t"classname" "env_sprite"
\t"rendermode" "9"
\t"scale" "0.5"
\t"origin" "100 100 120"
}
entity
{
\t"id" "107"
\t"classname" "env_sprite"
\t"rendermode" "3"
\t"scale" "0.5"
\t"origin" "120 100 120"
}
entity
{
\t"id" "108"
\t"classname" "prop_static"
\t"model" "models/nita/ph_resortmadness/light_inset.mdl"
\t"fademaxdist" "0"
\t"disableshadows" "0"
\t"solid" "6"
\t"origin" "128 128 140"
}
entity
{
\t"id" "109"
\t"classname" "prop_static"
\t"model" "models/props/de_stadium/skybox_eyewheel_small.mdl"
\t"solid" "6"
\t"origin" "0 0 -6800"
}
`;
}

test("P1.1: Gate 5 DARKRP_ENTITY_IDENTITY_GATE catches door MapCreationID renumbering & origin drift while supporting gmod 16384 profile", () => {
  const base = Buffer.from(buildFixtureVmf(), "utf8");
  const okRes = verifyModificationContract(base, base, { profile: "gmod" });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.gates.length, 5);
  assert.equal(okRes.gates[4].id, "DARKRP_ENTITY_IDENTITY_GATE");

  // Renumbering door id 101 -> 999 MUST be blocked!
  const renumbered = Buffer.from(buildFixtureVmf().replace('"id" "101"', '"id" "999"'), "utf8");
  const r1 = verifyModificationContract(base, renumbered);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.code === "DARKRP_MAPCREATIONID_LOST"));

  // Moving door origin by 10u MUST be blocked!
  const moved = Buffer.from(buildFixtureVmf().replace('"origin" "128 128 54"', '"origin" "138 128 54"'), "utf8");
  const r2 = verifyModificationContract(base, moved);
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.code === "DARKRP_ENTITY_ORIGIN_DRIFT"));
});

test("P1.1: map-root-optimizer primitives run deterministically and pass all 5 contract gates", () => {
  const base = Buffer.from(buildFixtureVmf(), "utf8");
  let cur = base;

  const rFog = configureFogFarZAndWaterLod(cur, { fogstart: 1800, fogend: 10000, farz: 11000, cheapWaterStart: 2200, cheapWaterEnd: 4200 });
  assert.equal(rFog.stats.fogUpdated, 1);
  assert.equal(rFog.stats.skyUpdated, 1);
  assert.equal(rFog.stats.waterLodInserted, 1);
  cur = rFog.bytes;

  const rDyn = downgradeSafeDynamicProps(cur);
  assert.equal(rDyn.stats.converted, 1);
  assert.equal(rDyn.stats.protectedSkipped, 1);
  cur = rDyn.bytes;

  const rSpr = optimizeUncontrolledSprites(cur, { fixRendermode9: true, dedupeRadius: 110 });
  assert.equal(rSpr.stats.rendermode9Fixed, 1);
  assert.equal(rSpr.stats.dedupedRemoved, 1);
  cur = rSpr.bytes;

  const bboxMap = new Map([
    ["models/nita/ph_resortmadness/light_inset.mdl", { diag: 24 }],
    ["models/props/de_stadium/skybox_eyewheel_small.mdl", { diag: 800 }],
  ]);
  const rProp = applyFiveTierStaticPropPolicy(cur, bboxMap);
  assert.equal(rProp.stats.fadeAssigned, 1);
  assert.equal(rProp.stats.shadowsDisabled, 1);
  assert.equal(rProp.stats.skyboxPhysicsStripped, 1);
  assert.equal(rProp.stats.ceilingLightPhysicsStripped, 1);
  cur = rProp.bytes;

  const rLm = tuneLightmapScales(cur);
  assert.equal(rLm.stats.dispUpdated, 1);
  assert.equal(rLm.stats.outdoorUpdated, 1);
  cur = rLm.bytes;

  const rNd = nodrawHiddenDetailFaces(cur);
  assert.equal(rNd.stats.nodrawedFaces, 1); // bottom face of func_detail flush on world road slab at Z=0!
  cur = rNd.bytes;

  const rInj = injectOptimizationBrushes(cur, [
    { kind: "areaportal", min: [124, 100, 0], max: [132, 156, 108], linkedDoorName: "front_door" },
  ]);
  assert.equal(rInj.stats.areaportals, 1);
  cur = rInj.bytes;

  // Verify 5-gate contract PASSES! (Note: dispinfo flags test checked separately since dispinfo fingerprint locks flags unless allowDisplacementEdits:true)
  const check = verifyModificationContract(base, cur, { profile: "gmod" });
  assert.equal(check.ok, true, JSON.stringify(check.violations));
  assert.equal(check.verdict, "PASS");

  // Also test unreachable cliff displacement collision strip
  const rDisp = disableUnreachableDispCollision(base, { minUnreachableCliffZ: 1400 });
  assert.equal(rDisp.stats.displacementsCollisionStripped, 1);
  assert.ok(parseVmf(rDisp.bytes).text.includes('"flags" "14"'));

  // Test building door cluster classifier
  const clusters = classifyBuildingDoorClusters(base);
  assert.equal(clusters.totalDoors, 1);
  assert.equal(clusters.buildings.length, 1);
});

test("P1.1: optimizeVmtText cleanly upgrades water, glass Refract, and pixel-proven Early-Z VMTs", () => {
  const w1 = optimizeVmtText("materials/dev/dev_water3_exp.vmt", 'Water\n{\n$forceexpensive 1\n$reflecttexture _rt_WaterReflection\n}\n');
  assert.equal(w1.changed, true);
  assert.equal(w1.reason, "WATER_FORCEEXPENSIVE_DELEGATED_TO_LOD");
  assert.ok(!w1.text.includes("$forceexpensive 1"));

  const w2 = optimizeVmtText("materials/liquids/custom_puddle.vmt", '"Water"\n{\n\t"$refractamount" "0"\n\t"$refracttexture" "_rt_WaterRefraction"\n}\n');
  assert.equal(w2.changed, true);
  assert.equal(w2.reason, "MICRO_WATER_REFRACT_REMOVED");
  assert.ok(w2.text.includes('"$forcecheap" "1"'));

  // Refract glass without $basetexture or explicit fallback must Fail-Closed skip (no purple-black checkerboard)
  const gSkip = optimizeVmtText("materials/glass/door01_glass_diff.vmt", 'Refract\n{\n$refractamount ".015"\n$bluramount "1"\n}\n');
  assert.equal(gSkip.changed, false);
  assert.equal(gSkip.reason, "GLASS_REFRACT_NO_BASETEXTURE_SKIPPED");

  // Refract glass with $basetexture preserves original texture
  const g1 = optimizeVmtText("materials/glass/door01_glass_diff.vmt", 'Refract\n{\n"$basetexture" "glass/custom_pane"\n$refractamount ".015"\n}\n');
  assert.equal(g1.changed, true);
  assert.equal(g1.reason, "GLASS_REFRACT_TO_ENVMAP");
  assert.ok(g1.text.includes('"VertexLitGeneric"'));
  assert.ok(g1.text.includes('"glass/custom_pane"'));

  // Refract glass with explicit fallback texture succeeds
  const g2 = optimizeVmtText("materials/glass/door01_glass_diff.vmt", 'Refract\n{\n$refractamount ".015"\n}\n', {
    glassFallbackTexture: "glass/glasswindow007a",
  });
  assert.equal(g2.changed, true);
  assert.ok(g2.text.includes('"glass/glasswindow007a"'));

  // $translucent -> $alphatest requires real VTF pixel-alpha proof (Fail-Closed skip without VTF)
  const fNoVtf = optimizeVmtText("materials/models/foliage/tree5_1.vmt", '"VertexLitGeneric"\n{\n\t"$translucent" "1"\n}\n');
  assert.equal(fNoVtf.changed, false);
  assert.equal(fNoVtf.reason, "CUTOUT_NO_VTF_SKIPPED");

  // Synthetic 4x4 RGBA8888 VTF 7.2 with binary cutout alpha (0 and 255 only) -> upgraded to $alphatest
  const makeRgbaVtf = (alphaAt) => {
    const hdr = Buffer.alloc(80);
    hdr.write("VTF\0", 0, "ascii");
    hdr.writeUInt32LE(7, 4); hdr.writeUInt32LE(2, 8); hdr.writeUInt32LE(80, 12);
    hdr.writeUInt16LE(4, 16); hdr.writeUInt16LE(4, 18);
    hdr.writeUInt16LE(1, 24); hdr.writeInt32LE(0, 52);
    hdr.writeUInt8(1, 56); hdr.writeInt32LE(-1, 57); hdr.writeUInt16LE(1, 63);
    const px = Buffer.alloc(4 * 4 * 4);
    for (let i = 0; i < 16; i++) { px[i * 4 + 3] = alphaAt(i); }
    return Buffer.concat([hdr, px]);
  };
  const binaryVtf = makeRgbaVtf((i) => (i < 8 ? 0 : 255));
  const fBinary = optimizeVmtText("materials/custom/any_name_cutout.vmt", '"VertexLitGeneric"\n{\n\t"$translucent" "1"\n}\n', { vtfBuffer: binaryVtf });
  assert.equal(fBinary.changed, true);
  assert.equal(fBinary.reason, "FOLIAGE_EARLYZ_ALPHATEST");
  assert.ok(fBinary.text.includes('"$alphatest" "1"'));

  // Semi-transparent glass VTF (alpha=128) -> preserved as $translucent (never broken!)
  const glassVtf = makeRgbaVtf(() => 128);
  const fGlass = optimizeVmtText("materials/models/foliage/glass_leaf.vmt", '"VertexLitGeneric"\n{\n\t"$translucent" "1"\n}\n', { vtfBuffer: glassVtf });
  assert.equal(fGlass.changed, false);
  assert.equal(fGlass.reason, "CUTOUT_GRADIENT_ALPHA_PRESERVED");
});

test("P1.6: native VTF binary recompression (RGBA8888 -> DXT1/DXT5) and lossless Mip0-Strip downscale preserve valid headers & exact byte lengths", () => {
  // Build a synthetic 32x32 RGBA8888 VTF 7.2 with 1 mipmap + NO_MIP flag + variable alpha
  const w = 32, h = 32;
  const hdr = Buffer.alloc(80);
  hdr.write("VTF\0", 0, "ascii");
  hdr.writeUInt32LE(7, 4);
  hdr.writeUInt32LE(2, 8);
  hdr.writeUInt32LE(80, 12);
  hdr.writeUInt16LE(w, 16);
  hdr.writeUInt16LE(h, 18);
  hdr.writeUInt32LE(0x0100 | 0x0002, 20); // NO_MIP | TRILINEAR
  hdr.writeUInt16LE(1, 24);
  hdr.writeInt32LE(0, 52); // RGBA8888
  hdr.writeUInt8(1, 56); // 1 mip
  hdr.writeInt32LE(-1, 57); // no lowRes
  hdr.writeUInt16LE(1, 63);
  const px = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    px[i * 4] = (i * 7) & 255;
    px[i * 4 + 1] = (i * 13) & 255;
    px[i * 4 + 2] = (i * 19) & 255;
    px[i * 4 + 3] = i % 2 === 0 ? 255 : 128; // variable alpha -> must select DXT5
  }
  const origVtf = Buffer.concat([hdr, px]);
  const rComp = recompressUncompressedVtfToDxt(origVtf, { maxDim: 1024 });
  assert.equal(rComp.changed, true);
  assert.equal(rComp.outFormat, "DXT5");
  assert.equal(rComp.mipCount, 6); // 32, 16, 8, 4, 2, 1
  assert.equal(rComp.buffer.readUInt32LE(20) & 0x0300, 0); // NO_MIP/NO_LOD cleared
  assert.ok(rComp.buffer.readUInt32LE(20) & 0x0002); // TRILINEAR preserved

  // Now lossless Mip0-Strip 32x32 -> 16x16!
  const rStrip = downscaleDxtVtfByMipStrip(rComp.buffer, 16);
  assert.equal(rStrip.changed, true);
  assert.equal(rStrip.afterW, 16);
  assert.equal(rStrip.afterH, 16);
  assert.equal(rStrip.buffer.readUInt8(56), 5);
  assert.ok(rStrip.bytesSaved > 0);
});

test("Spatial Integrity Auditor catches brush 3D overlaps, coplanar textured Z-fighting, and rotated prop-vs-solid clipping", () => {
  const customBounds = new Map([
    ["models/test/pipe_128.mdl", { source: "vvd", min: [-8, 0, -8], max: [8, 128, 8] }],
  ]);
  // Verify exact Valve yaw=90 rotation (+Y -> -X)
  const rotBox = computeRotatedWorldAabb([128, 32, 64], [0, 90, 0], customBounds.get("models/test/pipe_128.mdl"));
  assert.ok(Math.abs(rotBox.x0 - 0) < 0.01 && Math.abs(rotBox.x1 - 128) < 0.01);

  // Build synthetic VMF with:
  //   - Wall brush X[0..16] Y[0..128] Z[0..128]
  //   - Overlapping pilaster brush X[8..32] Y[0..128] Z[0..128] (8u overlap!)
  //   - Pipe prop at (100, 32, 64) yaw=90 -> extends X[-28..100], piercing right through the wall at X[0..16]!
  const badVmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world
{
\t"id" "1"
\t"classname" "worldspawn"
\tsolid
\t{
\t\t"id" "10"
\t\tside { "id" "101" "plane" "(0 0 128) (0 128 128) (16 128 128)" "material" "CONCRETE/WALL" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "102" "plane" "(0 128 0) (0 0 0) (16 0 0)" "material" "CONCRETE/WALL" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "103" "plane" "(0 0 0) (0 128 0) (0 128 128)" "material" "CONCRETE/WALL" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "104" "plane" "(16 128 0) (16 0 0) (16 0 128)" "material" "CONCRETE/WALL" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "105" "plane" "(0 128 0) (16 128 0) (16 128 128)" "material" "CONCRETE/WALL" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "106" "plane" "(16 0 0) (0 0 0) (0 0 128)" "material" "CONCRETE/WALL" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t}
}
entity
{
\t"id" "20"
\t"classname" "func_detail"
\tsolid
\t{
\t\t"id" "21"
\t\tside { "id" "201" "plane" "(8 0 128) (8 128 128) (32 128 128)" "material" "CONCRETE/RIB" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "202" "plane" "(8 128 0) (8 0 0) (32 0 0)" "material" "CONCRETE/RIB" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "203" "plane" "(8 0 0) (8 128 0) (8 128 128)" "material" "CONCRETE/RIB" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "204" "plane" "(32 128 0) (32 0 0) (32 0 128)" "material" "CONCRETE/RIB" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "205" "plane" "(8 128 0) (32 128 0) (32 128 128)" "material" "CONCRETE/RIB" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "206" "plane" "(32 0 0) (8 0 0) (8 0 128)" "material" "CONCRETE/RIB" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t}
}
entity
{
\t"id" "30"
\t"classname" "prop_static"
\t"model" "models/test/pipe_128.mdl"
\t"angles" "0 90 0"
\t"origin" "100 32 64"
}
`;
  const rBad = auditSpatialIntegrity(badVmf, { customModelBounds: customBounds });
  assert.equal(rBad.ok, false);
  assert.equal(rBad.summary.brushOverlaps, 1);
  assert.ok(rBad.summary.coplanarZFights >= 1);
  assert.ok(rBad.summary.propClips >= 1);

  // Clean version: pilaster strictly starts at X=16..32, pipe at X=168 yaw=90 (spans X=40..168, 8u clear!)
  const cleanVmf = badVmf
    .replaceAll("(8 ", "(16 ")
    .replaceAll("(8\t", "(16\t")
    .replace('"origin" "100 32 64"', '"origin" "168 32 64"');
  const rGood = auditSpatialIntegrity(cleanVmf, { customModelBounds: customBounds });
  assert.equal(rGood.ok, true, JSON.stringify(rGood));
  assert.equal(rGood.verdict, "PASS");
});

test("Foundational Primitive 1: EXPOSED_NODRAW_FACE catches uncovered NODRAW faces after wall demolition and 6-face contact graph classifies ANCHORED vs FLOATING", () => {
  // Pre-VMF: Solid 10 (X=0..16, east face X=16 is TOOLS/TOOLSNODRAW) covered by Solid 11 (X=16..32, all concrete)
  const makeBoxSolid = (id, x0, x1, y0, y1, z0, z1, mats = {}) => {
    const m = (k) => mats[k] ?? "CONCRETE/WALL";
    return `\tsolid
\t{
\t\t"id" "${id}"
\t\tside { "id" "${id}1" "plane" "(${x0} ${y0} ${z1}) (${x0} ${y1} ${z1}) (${x1} ${y1} ${z1})" "material" "${m("top")}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}2" "plane" "(${x0} ${y1} ${z0}) (${x0} ${y0} ${z0}) (${x1} ${y0} ${z0})" "material" "${m("bottom")}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}3" "plane" "(${x0} ${y0} ${z0}) (${x0} ${y1} ${z0}) (${x0} ${y1} ${z1})" "material" "${m("west")}" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}4" "plane" "(${x1} ${y1} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y0} ${z1})" "material" "${m("east")}" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}5" "plane" "(${x0} ${y1} ${z0}) (${x1} ${y1} ${z0}) (${x1} ${y1} ${z1})" "material" "${m("north")}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}6" "plane" "(${x1} ${y0} ${z0}) (${x0} ${y0} ${z0}) (${x0} ${y0} ${z1})" "material" "${m("south")}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t}`;
  };
  const wrapVmf = (solids, entities = "") =>
    `versioninfo { "editorversion" "400" "formatversion" "100" }\nworld\n{\n\t"id" "1"\n\t"classname" "worldspawn"\n${solids}\n}\n${entities}`;

  const preVmf = wrapVmf(
    makeBoxSolid(10, 0, 16, 0, 128, 0, 128, { east: "TOOLS/TOOLSNODRAW" }) + "\n" +
    makeBoxSolid(11, 16, 32, 0, 128, 0, 128) + "\n" +
    makeBoxSolid(12, 0, 256, 0, 128, -16, 0)
  );
  // Post-VMF deletes Solid 11, exposing Solid 10's east NODRAW face! Plus 1 anchored prop & 1 floating prop
  const customBounds = new Map([
    ["models/test/crate.mdl", { source: "vvd", min: [-8, -8, 0], max: [8, 8, 16] }],
  ]);
  const props = `entity { "id" "40" "classname" "prop_static" "model" "models/test/crate.mdl" "angles" "0 0 0" "origin" "80 64 0" }
entity { "id" "41" "classname" "prop_static" "model" "models/test/crate.mdl" "angles" "0 0 0" "origin" "160 64 48" }`;
  const postExposed = wrapVmf(
    makeBoxSolid(10, 0, 16, 0, 128, 0, 128, { east: "TOOLS/TOOLSNODRAW" }) + "\n" +
    makeBoxSolid(12, 0, 256, 0, 128, -16, 0),
    props
  );

  const rExposed = auditSpatialIntegrity(postExposed, {
    preVmfInput: preVmf,
    customModelBounds: customBounds,
    flagFloatingProps: true,
  });
  assert.equal(rExposed.ok, false);
  assert.equal(rExposed.summary.exposedNodrawFaces, 1);
  assert.equal(rExposed.exposedNodrawFaces[0].code, "EXPOSED_NODRAW_FACE");
  assert.equal(String(rExposed.exposedNodrawFaces[0].solidId), "10");
  assert.equal(String(rExposed.exposedNodrawFaces[0].uncoveredBySolidId), "11");
  assert.equal(rExposed.summary.floatingProps, 1);
  assert.equal(String(rExposed.floatingProps[0].propId), "41");
  assert.equal(rExposed.propContacts.find((p) => String(p.propId) === "40").status, "ANCHORED");
  assert.equal(rExposed.propContacts.find((p) => String(p.propId) === "41").status, "FLOATING");

  // Direct unit check on computeBoxContactGraph
  const g = computeBoxContactGraph(
    { x0: 72, x1: 88, y0: 56, y1: 72, z0: 0, z1: 16 },
    [{ solidId: 12, x0: 0, x1: 256, y0: 0, y1: 128, z0: -16, z1: 0 }]
  );
  assert.equal(g.contactCount, 1);
  assert.deepEqual(g.contactFaces, ["bottom"]);

  // Fix: re-texture exposed NODRAW face and land the floating prop onto the floor
  const postFixed = wrapVmf(
    makeBoxSolid(10, 0, 16, 0, 128, 0, 128, { east: "CONCRETE/WALL" }) + "\n" +
    makeBoxSolid(12, 0, 256, 0, 128, -16, 0),
    props.replace('"origin" "160 64 48"', '"origin" "160 64 0"')
  );
  const rFixed = auditSpatialIntegrity(postFixed, {
    preVmfInput: preVmf,
    customModelBounds: customBounds,
    flagFloatingProps: true,
  });
  assert.equal(rFixed.ok, true, JSON.stringify(rFixed));
  assert.equal(rFixed.summary.exposedNodrawFaces, 0);
  assert.equal(rFixed.summary.floatingProps, 0);
});

test("Foundational Primitive 2: renderOrtho2D draws rotated .vvd prop silhouettes natively", () => {
  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-vp-prop-"));
  try {
    const outPng = join(dir, "plan.png");
    const vmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn"
  solid { "id" "10"
    side { "id" "1" "plane" "(0 0 16) (0 128 16) (128 128 16)" "material" "CONCRETE/FLOOR" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
    side { "id" "2" "plane" "(0 128 0) (0 0 0) (128 0 0)" "material" "CONCRETE/FLOOR" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
    side { "id" "3" "plane" "(0 0 0) (0 128 0) (0 128 16)" "material" "CONCRETE/FLOOR" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
    side { "id" "4" "plane" "(128 128 0) (128 0 0) (128 0 16)" "material" "CONCRETE/FLOOR" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
    side { "id" "5" "plane" "(0 128 0) (128 128 0) (128 128 16)" "material" "CONCRETE/FLOOR" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
    side { "id" "6" "plane" "(128 0 0) (0 0 0) (0 0 16)" "material" "CONCRETE/FLOOR" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
  }
}
entity { "id" "20" "classname" "prop_static" "model" "models/test/beam.mdl" "angles" "0 45 0" "origin" "64 64 32" }`;
    const customBounds = new Map([
      ["models/test/beam.mdl", { source: "vvd", min: [-4, -32, -4], max: [4, 32, 4] }],
    ]);
    const res = renderOrtho2D({
      vmfBytesOrText: vmf,
      plane: "xy",
      width: 256,
      height: 256,
      outPath: outPng,
      showPropBounds: true,
      customModelBounds: customBounds,
    });
    assert.equal(res.stats.propBoundsDrawn, 1);
    assert.ok(existsSync(outPng));
    assert.equal(readFileSync(outPng).subarray(0, 4).toString("hex"), "89504e47");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Foundational Primitive 3: inspectBspCompileProfile & carryOverBspCubemaps conserve baseline LDR/HDR/cubemap compiler state", () => {
  const buildStoreZipEntry = (name, dataBuf) => {
    const nameBuf = Buffer.from(name, "utf8");
    const hdr = Buffer.alloc(30);
    hdr.writeUInt32LE(0x04034b50, 0); // local file header sig
    hdr.writeUInt16LE(20, 4);
    hdr.writeUInt16LE(0, 8); // STORE
    hdr.writeUInt32LE(dataBuf.length, 18);
    hdr.writeUInt32LE(dataBuf.length, 22);
    hdr.writeUInt16LE(nameBuf.length, 26);
    return Buffer.concat([hdr, nameBuf, dataBuf]);
  };
  const buildSyntheticBsp = ({ hasLdr, hasHdr, cubemaps, pakEntries }) => {
    const header = Buffer.alloc(1036);
    header.write("VBSP", 0, "ascii");
    header.writeInt32LE(20, 4);
    const chunks = [header];
    let cursor = header.length;
    const setLump = (id, buf) => {
      if (!buf || !buf.length) return;
      header.writeInt32LE(cursor, 8 + id * 16);
      header.writeInt32LE(buf.length, 8 + id * 16 + 4);
      chunks.push(buf);
      cursor += buf.length;
    };
    if (hasLdr) setLump(8, Buffer.alloc(64, 1));
    if (hasHdr) setLump(53, Buffer.alloc(64, 2));
    if (cubemaps.length) {
      const cm = Buffer.alloc(cubemaps.length * 16);
      cubemaps.forEach(([x, y, z], i) => {
        cm.writeInt32LE(x, i * 16);
        cm.writeInt32LE(y, i * 16 + 4);
        cm.writeInt32LE(z, i * 16 + 8);
        cm.writeInt32LE(0, i * 16 + 12);
      });
      setLump(42, cm);
    }
    if (pakEntries.length) {
      setLump(40, Buffer.concat(pakEntries));
    }
    return Buffer.concat(chunks);
  };

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-bsp-state-"));
  try {
    const srcBspPath = join(dir, "baseline_map.bsp");
    const tgtBspPath = join(dir, "derived_map.bsp");
    const fakeBspzip = join(dir, "bspzip.exe");
    writeFileSync(fakeBspzip, "stub");

    const srcBuf = buildSyntheticBsp({
      hasLdr: true,
      hasHdr: true,
      cubemaps: [[100, 200, 64]],
      pakEntries: [
        buildStoreZipEntry("materials/maps/baseline_map/c100_200_64.vtf", Buffer.from("VTF_LDR_DATA")),
        buildStoreZipEntry("materials/maps/baseline_map/c100_200_64.hdr.vtf", Buffer.from("VTF_HDR_DATA")),
      ],
    });
    // Target map keeps exact cubemap [100,200,64] and adds a brand-new cubemap [132,200,64] (nearest-neighbor fallback!)
    const tgtBuf = buildSyntheticBsp({
      hasLdr: true,
      hasHdr: true,
      cubemaps: [[100, 200, 64], [132, 200, 64]],
      pakEntries: [],
    });
    writeFileSync(srcBspPath, srcBuf);
    writeFileSync(tgtBspPath, tgtBuf);

    const profile = inspectBspCompileProfile(srcBspPath);
    assert.equal(profile.hasLdr, true);
    assert.equal(profile.hasHdr, true);
    assert.equal(profile.hasStaticPropLighting, false);
    assert.equal(profile.cubemapSampleCount, 1);
    assert.equal(profile.pakCubemapVtfCount, 2);
    assert.deepEqual(profile.recommendedVradFlags, ["-both"]);

    let capturedArgs = null;
    const carry = carryOverBspCubemaps({
      sourceBspPath: srcBspPath,
      targetBspPath: tgtBspPath,
      bspzipPath: fakeBspzip,
      workDir: join(dir, "stage"),
      launch: (_bin, args) => {
        capturedArgs = args;
        writeFileSync(args[3], tgtBuf); // simulate bspzip writing packed output
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(carry.ok, true);
    assert.equal(carry.exactMatched, 1);
    assert.equal(carry.nearestMatched, 1);
    assert.equal(carry.unmatched, 0);
    assert.equal(carry.filesPrepared, 4); // 2 cubemaps * (LDR + HDR)
    assert.equal(carry.packed, true);
    assert.equal(capturedArgs[0], "-addlist");
    const addListText = readFileSync(carry.addListPath, "utf8");
    assert.ok(addListText.includes("materials/maps/derived_map/c100_200_64.vtf"));
    assert.ok(addListText.includes("materials/maps/derived_map/c132_200_64.hdr.vtf"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("First-Principles Compliance: 18-command discipline, Axiom 4 baseline VRAD conservation, Axiom 1 binary MDL staticprop guard, and asset/optimizer mounting", () => {
  assert.equal(AI_COMMANDS.length, 18, "Top-level command count must remain strictly 18 orthogonal commands");

  const dir = mkdtempSync(join(tmpdir(), "ai-hammer-fp-compliance-"));
  try {
    // Build synthetic contentDir with two binary IDST .mdl files:
    //  - ok_static.mdl: flags = 0x10 (STUDIOHDR_FLAGS_STATIC_PROP set)
    //  - no_static.mdl: flags = 0x00 (NOT compiled with $staticprop)
    const modelsDir = join(dir, "models", "test");
    mkdirSync(modelsDir, { recursive: true });
    const makeMdl = (flags) => {
      const b = Buffer.alloc(224, 0);
      b.write("IDST", 0, "ascii");
      b.writeInt32LE(48, 4);
      b.writeUInt32LE(flags, 152);
      return b;
    };
    writeFileSync(join(modelsDir, "ok_static.mdl"), makeMdl(0x10));
    writeFileSync(join(modelsDir, "no_static.mdl"), makeMdl(0x00));

    // Build a synthetic baseline BSP with LDR + HDR (recommends -both)
    const bspBuf = Buffer.alloc(1036 + 64, 0);
    bspBuf.write("VBSP", 0, "ascii");
    bspBuf.writeInt32LE(20, 4);
    bspBuf.writeInt32LE(1036, 8 + 8 * 16);
    bspBuf.writeInt32LE(16, 8 + 8 * 16 + 4); // LUMP_LIGHTING (LDR)
    bspBuf.writeInt32LE(1052, 8 + 53 * 16);
    bspBuf.writeInt32LE(16, 8 + 53 * 16 + 4); // LUMP_LIGHTING_HDR
    const baseBspPath = join(dir, "baseline.bsp");
    writeFileSync(baseBspPath, bspBuf);

    const vmfText = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" }
entity { "id" "20" "classname" "prop_dynamic" "model" "models/test/ok_static.mdl" "origin" "0 0 0" }
entity { "id" "21" "classname" "prop_dynamic" "model" "models/test/no_static.mdl" "origin" "64 0 0" }
`;
    const vmfPath = join(dir, "test.vmf");
    writeFileSync(vmfPath, vmfText, "utf8");

    const session = HammerSession.open(vmfPath, { workDir: dir, allowNativeCompiler: false });

    // 1. Axiom 4: compile.map auto-merges baseline recommendedVradFlags (-both) into plan VRAD argv
    const planRes = session.exec("compile.map", { preset: "standard", baselineBspPath: baseBspPath, execute: false });
    assert.equal(planRes.ok, true, JSON.stringify(planRes));
    assert.deepEqual(planRes.result.conservedVradFlags, ["-both"]);
    const vradStage = planRes.result.plan.stages.find((s) => s.stage === "vrad");
    assert.ok(vradStage.argv.includes("-both"), "VRAD plan must automatically include conserved -both flag");

    // Explicit caller override (-ldr) must NOT be duplicated with -both
    const overrideRes = session.exec("compile.map", {
      preset: "standard",
      baselineBspPath: baseBspPath,
      extraArgs: { vrad: ["-ldr"] },
      execute: false,
    });
    assert.equal(overrideRes.ok, true);
    assert.deepEqual(overrideRes.result.conservedVradFlags, []);
    const vradOverride = overrideRes.result.plan.stages.find((s) => s.stage === "vrad");
    assert.ok(vradOverride.argv.includes("-ldr") && !vradOverride.argv.includes("-both"));

    // 2. Axiom 1 + 18-command mounting: inspect.check op:"optimize" downgrade_dynamic_props with binary MDL guard
    const optBad = session.exec("inspect.check", { op: "optimize" });
    assert.equal(optBad.ok, false);
    assert.equal(optBad.code, "INPUT_INVALID");

    const optRes = session.exec("inspect.check", {
      op: "optimize",
      optimizePass: "downgrade_dynamic_props",
      contentDirs: [dir],
    });
    assert.equal(optRes.ok, true, JSON.stringify(optRes));
    assert.equal(optRes.result.optimization.stats.converted, 1);
    assert.equal(optRes.result.optimization.stats.nonStaticModelSkipped, 1);
    assert.ok(session.docText().includes('"classname" "prop_static"'));
    assert.ok(session.docText().includes('"classname" "prop_dynamic"'));

    // 3. 18-command mounting: assets.materials op:"optimize_vmt" (via real VTF pixel proof) + failure path op:"audit_gma"
    const vtfPath = join(dir, "leaves01.vtf");
    const vtfHdr = Buffer.alloc(80);
    vtfHdr.write("VTF\0", 0, "ascii");
    vtfHdr.writeUInt32LE(7, 4); vtfHdr.writeUInt32LE(2, 8); vtfHdr.writeUInt32LE(80, 12);
    vtfHdr.writeUInt16LE(4, 16); vtfHdr.writeUInt16LE(4, 18);
    vtfHdr.writeUInt16LE(1, 24); vtfHdr.writeInt32LE(0, 52);
    vtfHdr.writeUInt8(1, 56); vtfHdr.writeInt32LE(-1, 57); vtfHdr.writeUInt16LE(1, 63);
    const vtfPx = Buffer.alloc(4 * 4 * 4);
    for (let i = 0; i < 16; i++) vtfPx[i * 4 + 3] = i < 8 ? 0 : 255;
    writeFileSync(vtfPath, Buffer.concat([vtfHdr, vtfPx]));

    const vmtRes = session.exec("assets.materials", {
      op: "optimize_vmt",
      relPath: "materials/nature/leaves01.vmt",
      vmtText: '"LightmappedGeneric"\n{\n\t"$basetexture" "nature/leaves01"\n\t"$translucent" 1\n}\n',
      vtfPath,
    });
    assert.equal(vmtRes.ok, true, JSON.stringify(vmtRes));
    assert.equal(vmtRes.result.vmtOptimization.changed, true);
    assert.ok(vmtRes.result.vmtOptimization.text.includes("$alphatest"));

    const gmaMissing = session.exec("assets.materials", {
      op: "audit_gma",
      gmaPath: join(dir, "nonexistent.gma"),
    });
    assert.equal(gmaMissing.ok, false);
    assert.equal(gmaMissing.code, "GMA_MISSING");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
