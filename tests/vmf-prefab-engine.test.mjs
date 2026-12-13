import test from "node:test";
import assert from "node:assert/strict";
import {
  clusterMapBuildings,
  extractVmfPrefab,
  placeVmfPrefab,
  extractEntityTemplates,
  exportFuncInstanceSnippet,
} from "../src/vmf-prefab-engine.mjs";
import { parseVmf } from "../src/vmf-lossless.mjs";

function boxSolid(id, x0, x1, y0, y1, z0, z1, mat = "BRICK/BRICKWALL001A") {
  return `\tsolid
\t{
\t\t"id" "${id}"
\t\tside { "id" "${id}1" "plane" "(${x0} ${y0} ${z1}) (${x0} ${y1} ${z1}) (${x1} ${y1} ${z1})" "material" "${mat}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}2" "plane" "(${x0} ${y1} ${z0}) (${x0} ${y0} ${z0}) (${x1} ${y0} ${z0})" "material" "${mat}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 -1 0 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}3" "plane" "(${x0} ${y0} ${z0}) (${x0} ${y1} ${z0}) (${x0} ${y1} ${z1})" "material" "${mat}" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}4" "plane" "(${x1} ${y1} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y0} ${z1})" "material" "${mat}" "uaxis" "[0 1 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}5" "plane" "(${x0} ${y1} ${z0}) (${x1} ${y1} ${z0}) (${x1} ${y1} ${z1})" "material" "${mat}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t\tside { "id" "${id}6" "plane" "(${x1} ${y0} ${z0}) (${x0} ${y0} ${z0}) (${x0} ${y0} ${z1})" "material" "${mat}" "uaxis" "[1 0 0 0] 0.25" "vaxis" "[0 0 -1 0] 0.25" "rotation" "0" "lightmapscale" "16" "smoothing_groups" "0" }
\t}`;
}

function buildCityMapVmf() {
  // Huge 4096x4096 road slab (must be ignored by clusterMapBuildings!)
  // Plus a 6-brush Bank building at X=1000..1256, Y=1000..1256, Z=0..192 with internal IO + 1 broken external IO + door/areaportal + streetlight + atmosphere kit
  return `versioninfo { "editorversion" "400" "formatversion" "100" }
world
{
\t"id" "1"
\t"classname" "worldspawn"
${boxSolid(10, -2048, 2048, -2048, 2048, -16, 0, "CONCRETE/ASPHALT01")}
${boxSolid(11, 1000, 1256, 1000, 1256, 0, 16, "CONCRETE/BANK_FLOOR")}
${boxSolid(12, 1000, 1256, 1000, 1256, 176, 192, "CONCRETE/BANK_ROOF")}
${boxSolid(13, 1000, 1016, 1000, 1256, 16, 176, "BRICK/BANK_WALL")}
${boxSolid(14, 1240, 1256, 1000, 1256, 16, 176, "BRICK/BANK_WALL")}
${boxSolid(15, 1016, 1240, 1240, 1256, 16, 176, "BRICK/BANK_WALL")}
${boxSolid(16, 1016, 1100, 1000, 1016, 16, 176, "BRICK/BANK_WALL")}
}
entity
{
\t"id" "200"
\t"classname" "prop_door_rotating"
\t"targetname" "bank_front_door"
\t"model" "models/props_c17/door01_left.mdl"
\t"angles" "0 0 0"
\t"origin" "1150 1008 64"
}
entity
{
\t"id" "201"
\t"classname" "func_button"
\t"targetname" "bank_btn"
\t"origin" "1120 1040 56"
\tconnections
\t{
\t\t"OnPressed" "bank_front_door,Toggle,,0,-1"
\t\t"OnPressed" "city_alarm_global,Trigger,,0,-1"
\t}
}
entity
{
\t"id" "202"
\t"classname" "func_areaportal"
\t"target" "bank_front_door"
${boxSolid(203, 1100, 1200, 1004, 1012, 16, 120, "TOOLS/TOOLSAREAPORTAL")}
}
entity
{
\t"id" "204"
\t"classname" "prop_static"
\t"model" "models/props/street_lamp01.mdl"
\t"angles" "0 90 0"
\t"origin" "1280 960 0"
}
entity
{
\t"id" "205"
\t"classname" "light_spot"
\t"origin" "1280 960 120"
}
entity
{
\t"id" "206"
\t"classname" "light_environment"
\t"origin" "0 0 512"
}
entity
{
\t"id" "207"
\t"classname" "env_fog_controller"
\t"origin" "0 0 512"
}
`;
}

test("VMF Prefab Engine: clusterMapBuildings filters road slabs and identifies building clusters", () => {
  const clusters = clusterMapBuildings(buildCityMapVmf(), { minSolidsPerCluster: 5 });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].suggestedCategory, "bank");
  assert.deepEqual(clusters[0].size, [256, 256, 192]);
  assert.equal(clusters[0].doorCount, 1);
});

test("VMF Prefab Engine: extractVmfPrefab normalizes to origin, strips broken external IO, keeps internal IO & dependencies", () => {
  const clusters = clusterMapBuildings(buildCityMapVmf(), { minSolidsPerCluster: 5 });
  const { vmfText, manifest } = extractVmfPrefab(buildCityMapVmf(), {
    box: clusters[0].box,
    id: "bank_01",
    name: "Test Bank",
    category: "bank",
    sourceMap: "test_city",
  });

  assert.equal(manifest.localBox.minZ, 0);
  assert.equal(manifest.localBox.maxZ, 192);
  assert.deepEqual(manifest.size, [256, 256, 192]);
  assert.equal(manifest.strippedExternalIo.length, 1);
  assert.equal(manifest.strippedExternalIo[0].target, "city_alarm_global");
  assert.ok(vmfText.includes("bank_front_door,Toggle"));
  assert.ok(!vmfText.includes("city_alarm_global"));
  assert.ok(!vmfText.includes("light_environment"));
  assert.ok(manifest.dependencies.materials.includes("brick/bank_wall"));
  assert.ok(manifest.dependencies.models.includes("models/props_c17/door01_left.mdl"));
  assert.equal(manifest.spatialAudit.ok, true);
});

test("VMF Prefab Engine: placeVmfPrefab rotates planes+UVs cleanly, isolates $prefix_ across 2 instances, and catches host collision", () => {
  const city = buildCityMapVmf();
  const clusters = clusterMapBuildings(city, { minSolidsPerCluster: 5 });
  const { vmfText: prefabVmf } = extractVmfPrefab(city, { box: clusters[0].box, id: "bank_01" });

  // Clean empty host map with one obstacle wall at X=500..532, Y=-128..128, Z=0..192
  const hostVmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world
{
\t"id" "1"
\t"classname" "worldspawn"
${boxSolid(50, -1024, 1024, -1024, 1024, -16, 0, "CONCRETE/ROAD")}
${boxSolid(51, 500, 532, -128, 128, 0, 192, "CONCRETE/OBSTACLE")}
}
`;

  // 1. Place clean copy A at (0, 0, 0) rotated 90 deg
  const placedA = placeVmfPrefab(hostVmf, prefabVmf, {
    origin: [0, 0, 0],
    yawDeg: 90,
    prefix: "bankA_",
    runSpatialAudit: true,
  });
  assert.equal(placedA.spatialAudit.ok, true, JSON.stringify(placedA.spatialAudit));
  assert.ok(placedA.vmfText.includes('"targetname" "bankA_bank_front_door"'));
  assert.ok(placedA.vmfText.includes('bankA_bank_front_door,Toggle'));
  assert.ok(placedA.vmfText.includes('"angles" "0 90 0"'));
  // Verify parseable lossless VMF with strictly unique object IDs
  const docA = parseVmf(Buffer.from(placedA.vmfText, "utf8"));
  assert.ok(docA.entities.length >= 3);

  // 2. Place second copy B at (-400, 0, 0) rotated 180 deg into placedA (zero ID or targetname collision!)
  const placedB = placeVmfPrefab(placedA.vmfText, prefabVmf, {
    origin: [-400, 0, 0],
    yawDeg: 180,
    prefix: "bankB_",
    runSpatialAudit: true,
  });
  assert.equal(placedB.spatialAudit.ok, true, JSON.stringify(placedB.spatialAudit));
  assert.ok(placedB.vmfText.includes('"targetname" "bankA_bank_front_door"'));
  assert.ok(placedB.vmfText.includes('"targetname" "bankB_bank_front_door"'));
  assert.ok(placedB.stats.objectIdRange[0] > placedA.stats.objectIdRange[1]);

  // 3. Failure path: place copy C directly colliding with host obstacle wall at X=500 -> spatialAudit MUST FAIL!
  const placedCollide = placeVmfPrefab(hostVmf, prefabVmf, {
    origin: [500, 0, 0],
    yawDeg: 0,
    prefix: "bankCrash_",
    runSpatialAudit: true,
  });
  assert.equal(placedCollide.spatialAudit.ok, false);
  assert.ok(placedCollide.spatialAudit.summary.brushOverlaps >= 1);
  assert.equal(placedCollide.hostCollisionAudit.ok, false);
  assert.ok(placedCollide.hostCollisionAudit.hostBrushOverlaps >= 1);
  assert.equal(placedA.hostCollisionAudit.ok, true);
  assert.equal(placedB.hostCollisionAudit.ok, true);

  // 4. Verify func_instance snippet helper
  const inst = exportFuncInstanceSnippet("prefabs/bank_01.vmf", { origin: [128, 256, 0], angles: [0, 90, 0], fixupName: "b1" });
  assert.ok(inst.includes('"classname" "func_instance"') && inst.includes('"file" "prefabs/bank_01.vmf"'));
});

test("VMF Prefab Engine: extractEntityTemplates captures door+AreaPortal, streetlight rig, and atmosphere kit", () => {
  const templates = extractEntityTemplates(buildCityMapVmf(), { sourceMap: "test_city" });
  const kinds = new Set(templates.map((t) => t.kind));
  assert.ok(kinds.has("door_areaportal_pair"));
  assert.ok(kinds.has("streetlight_rig"));
  assert.ok(kinds.has("atmosphere_kit"));
});
