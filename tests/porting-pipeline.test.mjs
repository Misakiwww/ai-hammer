import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  auditUncompressedBspLightingAndEntities,
  collectCleanPackEntries,
  isCsgoDeadPakAsset,
  prepareGmodCompileDir,
} from "../src/source-porting-pipeline.mjs";
import {
  buildMapMechanismDossier,
  discoverMinigameComponents,
  generateArchetypeE2eScenarios,
  validateE2ePlanCoverage,
} from "../src/source-minigame-engine.mjs";

test("P0: isCsgoDeadPakAsset and collectCleanPackEntries strip .vhv/.dds/.nut/.kv/.nav/.ain and overviews", () => {
  assert.equal(isCsgoDeadPakAsset("sp_hdr_99.vhv"), true);
  assert.equal(isCsgoDeadPakAsset("resource/overviews/ba_cg_105_jail_radar.dds"), true);
  assert.equal(isCsgoDeadPakAsset("scripts/vscripts/foo.nut"), true);
  assert.equal(isCsgoDeadPakAsset("maps/ba_cg_105_jail.nav"), true);
  assert.equal(isCsgoDeadPakAsset("materials/boharox/lego/dawall_03.vtf"), false);
  assert.equal(isCsgoDeadPakAsset("sound/105/music.mp3"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-pack-"));
  try {
    fs.mkdirSync(path.join(tmp, "materials", "lego"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "resource", "overviews"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "materials", "lego", "wall.vtf"), Buffer.alloc(1024));
    fs.writeFileSync(path.join(tmp, "sp_hdr_0.vhv"), Buffer.alloc(4096));
    fs.writeFileSync(path.join(tmp, "resource", "overviews", "map_radar.dds"), Buffer.alloc(2048));

    const res = collectCleanPackEntries(tmp);
    assert.equal(res.kept.length, 1);
    assert.equal(res.kept[0].rel, "materials/lego/wall.vtf");
    assert.equal(res.pruned.length, 2);
    assert.equal(res.prunedBytes, 6144);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0: prepareGmodCompileDir creates materials/models junctions, mount.cfg, and full gameinfo.txt", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-compdir-"));
  try {
    const assetsDir = path.join(tmp, "assets");
    const compileDir = path.join(tmp, "_compile");
    const fakeGmod = path.join(tmp, "gmod");
    fs.mkdirSync(path.join(assetsDir, "materials"), { recursive: true });
    fs.mkdirSync(path.join(assetsDir, "models"), { recursive: true });
    fs.mkdirSync(path.join(fakeGmod, "garrysmod", "cfg"), { recursive: true });
    fs.writeFileSync(path.join(fakeGmod, "garrysmod", "cfg", "mount.cfg"), '"mountcfg" {}', "utf8");

    const res = prepareGmodCompileDir({ compileDir, assetsDir, gmodRoot: fakeGmod });
    assert.ok(res.actions.includes("junction:materials"));
    assert.ok(res.actions.includes("junction:models"));
    assert.ok(res.actions.includes("mount.cfg"));
    assert.ok(fs.existsSync(path.join(compileDir, "gameinfo.txt")));
    assert.ok(fs.existsSync(path.join(compileDir, "cfg", "mount.cfg")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0: auditUncompressedBspLightingAndEntities passes on real 2.20MB ba_cg_105_jail raw BSP and emits factual entity telemetry", () => {
  const rawBsp = "F:/work/Workspace/Hammer-Blender/Ported-Maps/ba_cg_105_jail/_compile_w6/ba_cg_105_jail.bsp";
  if (!fs.existsSync(rawBsp)) return;
  const audit = auditUncompressedBspLightingAndEntities(fs.readFileSync(rawBsp));
  assert.equal(audit.ok, true);
  assert.equal(audit.lighting.missingVmtUnlitCount, 0);
  assert.ok(audit.lighting.ldrMB >= 2.0, `expected ldrMB >= 2.0, got ${audit.lighting.ldrMB}`);
  assert.ok(audit.entities.totalEntities > 500);
  assert.ok(audit.entities.estimatedNetworkedEdicts < audit.entities.totalEntities);
  assert.ok(audit.entities.topPropDynamic.length > 0);
});

test("BHOP_TIMED_FILTER: discovers timed !activator bhop blocks paired with filtered trigger_teleport and synthesizes stand-still warp scenario", () => {
  const sampleVmf = `
world
{
  "id" "1"
  "classname" "worldspawn"
}
entity
{
  "id" "10"
  "classname" "filter_activator_name"
  "targetname" "bhop_filter"
  "filtername" "activator"
  "Negated" "0"
  "origin" "100 100 0"
}
entity
{
  "id" "11"
  "classname" "trigger_multiple"
  "origin" "100 100 0"
  connections
  {
    "OnTrigger" "!activator,AddOutput,targetname activator,0.09,-1"
    "OnTrigger" "!activator,AddOutput,targetname default,0.14,-1"
  }
}
entity
{
  "id" "12"
  "classname" "trigger_teleport"
  "origin" "100 100 0"
  "filtername" "bhop_filter"
  "target" "bhop_start"
}
`;
  const discovery = discoverMinigameComponents(sampleVmf);
  const bhopComp = discovery.components.find((c) => c.archetype === "BHOP_TIMED_FILTER");
  assert.ok(bhopComp, "expected BHOP_TIMED_FILTER component to be discovered");
  assert.equal(bhopComp.counts.bhopBlocks, 1);
  assert.equal(bhopComp.bhopBlocks[0].windowMs, 50);

  const suite = generateArchetypeE2eScenarios(sampleVmf, { mapName: "test_bhop", maxScenarios: 8 });
  const bhopScenario = suite.scenarios.find((s) => s.archetype === "BHOP_TIMED_FILTER");
  assert.ok(bhopScenario, "expected BHOP_TIMED_FILTER stand-still warp scenario");
  assert.ok(
    bhopScenario.steps.some((st) => st.action === "assert_player_teleported"),
    "expected assert_player_teleported step"
  );
});

test("Dossier & Coverage Gate: cuts shared filter_activator_team bus, merges nearby orphans, and enforces 100% plan coverage", () => {
  const vmf = `
world { "id" "1" "classname" "worldspawn" }
entity { "id" "2" "classname" "filter_activator_team" "targetname" "onlyct" "filterteam" "3" "origin" "0 0 0" }
entity { "id" "3" "classname" "func_button" "targetname" "btn_a" "origin" "100 0 0" connections { "OnPressed" "door_a,Open,,0,-1" } }
entity { "id" "4" "classname" "func_door" "targetname" "door_a" "filtername" "onlyct" "origin" "120 0 0" }
entity { "id" "5" "classname" "func_button" "targetname" "btn_b" "origin" "900 0 0" connections { "OnPressed" "door_b,Open,,0,-1" } }
entity { "id" "6" "classname" "func_door" "targetname" "door_b" "filtername" "onlyct" "origin" "920 0 0" }
entity { "id" "7" "classname" "func_button" "targetname" "gun1" "origin" "500 500 0" connections { "OnPressed" "w1,ForceSpawn,,0,-1" } }
entity { "id" "8" "classname" "func_button" "targetname" "gun2" "origin" "540 500 0" connections { "OnPressed" "w2,ForceSpawn,,0,-1" } }
`;
  const dossier = buildMapMechanismDossier(vmf, { mapName: "test_bus" });
  // door_a and door_b must NOT be glued into one component through onlyct
  assert.equal(dossier.componentCount, 3, `expected 3 components (door_a, door_b, gun cluster), got ${dossier.componentCount}`);
  const cluster = dossier.summary.find((c) => c.archetype === "SPATIAL_CLUSTER");
  assert.ok(cluster && cluster.counts.buttons === 2, "expected nearby orphan buttons merged into SPATIAL_CLUSTER");

  const partial = validateE2ePlanCoverage(dossier, {
    scenarios: [{ id: "s1", componentId: "comp_01" }],
    skipped: [],
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.missingComponentIds.length, 2);

  const full = validateE2ePlanCoverage(dossier, {
    scenarios: [
      { id: "s1", componentId: "comp_01", steps: [{ action: "snapshot_ent", saveAs: "d", name: "door_a" }, { action: "ent_use", name: "btn_a" }, { action: "assert_ent_changed", fromSnapshot: "d" }] },
      { id: "s2", componentId: "comp_02", steps: [{ action: "snapshot_ent", saveAs: "d2", name: "door_b" }, { action: "ent_use", near: { x: 900, y: 0, z: 0, radius: 32 } }, { action: "assert_ent_changed", fromSnapshot: "d2" }] },
    ],
    skipped: [{ componentId: "comp_03", reason: "armory weapon buttons covered separately" }],
  });
  assert.equal(full.ok, true);
  assert.equal(full.missingComponentIds.length, 0);
  assert.equal(full.stepErrors.length, 0);

  // Anti-false-PASS gate: zero-assertion (existence/use-only) scenario is rejected unless marked NEEDS_VISUAL_CHECK
  const zeroAssert = validateE2ePlanCoverage(dossier, {
    scenarios: [
      { id: "s1", componentId: "comp_01", steps: [{ action: "snapshot_ent", saveAs: "d", name: "door_a" }] },
      { id: "s2", componentId: "comp_02", verificationMode: "NEEDS_VISUAL_CHECK", visualCheckReason: "pure visual shader check", steps: [{ action: "capture", file: "s2.png" }] },
    ],
    skipped: [{ componentId: "comp_03", reason: "covered separately" }],
  });
  assert.equal(zeroAssert.ok, false);
  assert.equal(zeroAssert.stepErrors.length, 1);
  assert.match(zeroAssert.stepErrors[0], /0 assertion steps/);

  // Static step sanity gate catches non-existent entity names, broken snapshot refs, empty `near` targets, and zero-assertion scenarios
  const badSteps = validateE2ePlanCoverage(dossier, {
    scenarios: [
      {
        id: "s1",
        componentId: "comp_01",
        steps: [
          { action: "ent_use", name: "key_00_missing" },
          { action: "assert_ent_changed", fromSnapshot: "unsaved_snap" },
        ],
      },
      {
        id: "s2",
        componentId: "comp_02",
        steps: [{ action: "ent_use", near: { x: 9999, y: 9999, z: 0, radius: 16 } }],
      },
    ],
    skipped: [{ componentId: "comp_03", reason: "skipped" }],
  });
  assert.equal(badSteps.ok, false);
  assert.equal(badSteps.stepErrors.length, 4, `expected 4 stepErrors, got ${JSON.stringify(badSteps.stepErrors)}`);
});
