import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_COMPILER_CPU_CAP_RATIO,
  appendCompilerThreadArgs,
  auditUncompressedBspLightingAndEntities,
  collectCleanPackEntries,
  isCsgoDeadPakAsset,
  prepareGmodCompileDir,
  resolveCompilerThreadLimit,
} from "../src/source-porting-pipeline.mjs";
import {
  buildMapMechanismDossier,
  discoverMinigameComponents,
  generateArchetypeE2eScenarios,
  validateE2ePlanCoverage,
} from "../src/source-minigame-engine.mjs";

test("P0: isCsgoDeadPakAsset and collectCleanPackEntries strip .vhv/.dds/.nut/.kv/.nav/.ain and overviews", () => {
  assert.equal(isCsgoDeadPakAsset("sp_hdr_99.vhv"), true);
  assert.equal(isCsgoDeadPakAsset("resource/overviews/sample_map_radar.dds"), true);
  assert.equal(isCsgoDeadPakAsset("scripts/vscripts/foo.nut"), true);
  assert.equal(isCsgoDeadPakAsset("maps/sample_map.nav"), true);
  assert.equal(isCsgoDeadPakAsset("detail.vbsp"), true);
  assert.equal(isCsgoDeadPakAsset("maps/detail.vbsp"), true);
  assert.equal(isCsgoDeadPakAsset("materials/custom/blocks/wall_03.vtf"), false);
  assert.equal(isCsgoDeadPakAsset("sound/custom_map/music.mp3"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-pack-"));
  try {
    fs.mkdirSync(path.join(tmp, "materials", "lego"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "resource", "overviews"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "materials", "lego", "wall.vtf"), Buffer.alloc(1024));
    fs.writeFileSync(path.join(tmp, "sp_hdr_0.vhv"), Buffer.alloc(4096));
    fs.writeFileSync(path.join(tmp, "resource", "overviews", "map_radar.dds"), Buffer.alloc(2048));
    fs.writeFileSync(path.join(tmp, "detail.vbsp"), Buffer.alloc(512));

    const res = collectCleanPackEntries(tmp);
    assert.equal(res.kept.length, 1);
    assert.equal(res.kept[0].rel, "materials/lego/wall.vtf");
    assert.equal(res.pruned.length, 3);
    assert.equal(res.prunedBytes, 6656);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0: resolveCompilerThreadLimit enforces default 90% CPU cap and appendCompilerThreadArgs injects -threads and -low", () => {
  assert.equal(DEFAULT_COMPILER_CPU_CAP_RATIO, 0.9);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16 }).threads, 14);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 12 }).threads, 10);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 8 }).threads, 7);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 4 }).threads, 3);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 1 }).threads, 1);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16, explicitThreads: 6 }).threads, 6);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16, explicitThreads: 99 }).threads, 16);

  const injected = appendCompilerThreadArgs(["-both", "-game", "C:/gmod"], { threads: 14 });
  assert.deepEqual(injected, ["-threads", "14", "-low", "-both", "-game", "C:/gmod"]);

  // Respects caller-supplied -threads and -high without duplicating
  const preserved = appendCompilerThreadArgs(["-threads", "2", "-high", "-game", "C:/gmod"], { threads: 14 });
  assert.deepEqual(preserved, ["-threads", "2", "-high", "-game", "C:/gmod"]);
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

test("P0: resolveCompilerThreadLimit enforces default 90% CPU cap and appendCompilerThreadArgs injects -threads and -low", () => {
  assert.equal(DEFAULT_COMPILER_CPU_CAP_RATIO, 0.9);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16 }).threads, 14);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 12 }).threads, 10);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 8 }).threads, 7);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 4 }).threads, 3);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 1 }).threads, 1);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16, explicitThreads: 6 }).threads, 6);
  assert.equal(resolveCompilerThreadLimit({ logicalCpus: 16, explicitThreads: 99 }).threads, 16);

  const injected = appendCompilerThreadArgs(["-both", "-game", "C:/gmod"], { threads: 14 });
  assert.deepEqual(injected, ["-threads", "14", "-low", "-both", "-game", "C:/gmod"]);

  // Respects caller-supplied -threads and -high without duplicating
  const preserved = appendCompilerThreadArgs(["-threads", "2", "-high", "-game", "C:/gmod"], { threads: 14 });
  assert.deepEqual(preserved, ["-threads", "2", "-high", "-game", "C:/gmod"]);
});

test("P0: auditUncompressedBspLightingAndEntities passes on optional local raw BSP and emits factual entity telemetry", () => {
  const rawBsp = process.env.AI_HAMMER_REAL_BSP_PATH || "";
  if (!rawBsp || !fs.existsSync(rawBsp)) return;
  const audit = auditUncompressedBspLightingAndEntities(fs.readFileSync(rawBsp));
  assert.equal(audit.ok, true);
  assert.equal(audit.lighting.missingVmtUnlitCount, 0);
  assert.ok(audit.lighting.ldrMB >= 0, `expected non-negative ldrMB, got ${audit.lighting.ldrMB}`);
  assert.ok(audit.entities.totalEntities > 0);
  assert.ok(audit.entities.estimatedNetworkedEdicts <= audit.entities.totalEntities);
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

test("Interactive Control Archetypes & Anti-False-PASS Gate: DRIVEABLE_VEHICLE / KEY_ACTIVATED_SKILL / RIDEABLE_PLATFORM", () => {
  const vmf = `
world { "id" "1" "classname" "worldspawn" }
entity {
  "id" "10" "classname" "func_physbox" "targetname" "TankPhysbox_1"
  solid { "id" "11" side { "id" "12" "plane" "(0 0 0) (100 0 0) (100 100 0)" } }
}
entity {
  "id" "13" "classname" "func_button" "targetname" "TankDriveButton_1" "parentname" "TankPhysbox_1" "origin" "50 50 30"
  connections {
    "OnPressed" "TankDriveUi_1,Activate,,0,-1"
    "OnPressed" "!activator,SetParent,TankDriveButton_1,0,-1"
  }
}
entity {
  "id" "14" "classname" "game_ui" "targetname" "TankDriveUi_1" "spawnflags" "416"
  connections {
    "YAxis" "TankForward_1,Scale,,0,-1"
    "Attack2Axis" "TankBoost_1,Activate,,0,-1"
    "PlayerOn" "!activator,AddOutput,movetype 0,0,-1"
    "PlayerOff" "!activator,ClearParent,,0,-1"
  }
}
entity { "id" "15" "classname" "phys_thruster" "targetname" "TankForward_1" }
entity { "id" "16" "classname" "phys_thruster" "targetname" "TankBoost_1" }
entity {
  "id" "20" "classname" "weapon_knife" "targetname" "sq03" "origin" "300 0 16"
  connections { "OnPlayerPickup" "speed_ui,Activate,,0,-1" }
}
entity {
  "id" "21" "classname" "game_ui" "targetname" "speed_ui"
  connections { "PressedAttack2" "speed_push,Enable,,0,-1" }
}
entity { "id" "22" "classname" "trigger_push" "targetname" "speed_push" }
entity { "id" "30" "classname" "func_movelinear" "targetname" "hovercraft" }
entity {
  "id" "31" "classname" "func_button" "parentname" "hovercraft" "origin" "600 0 16"
  connections { "OnPressed" "hovercraft,Open,,0,-1" }
}
`;
  const dossier = buildMapMechanismDossier(vmf, { mapName: "test_vehicles" });
  const veh = dossier.summary.find((c) => c.archetype === "DRIVEABLE_VEHICLE");
  const skill = dossier.summary.find((c) => c.archetype === "KEY_ACTIVATED_SKILL");
  const plat = dossier.summary.find((c) => c.archetype === "RIDEABLE_PLATFORM");
  assert.ok(veh, "expected DRIVEABLE_VEHICLE");
  assert.equal(veh.vehicleSubtype, "VEHICLE_SEATED_PHYSBOX");
  assert.ok(veh.features.includes("game_ui_attack2axis"));
  assert.ok(veh.features.includes("movetype_0_freeze"));
  assert.ok(skill, "expected KEY_ACTIVATED_SKILL");
  assert.ok(plat, "expected RIDEABLE_PLATFORM");

  // Shallow button-only plan must be rejected by anti-false-PASS gate
  const shallow = validateE2ePlanCoverage(dossier, {
    scenarios: [
      {
        id: "sc_veh",
        componentId: veh.componentId,
        steps: [
          { action: "snapshot_ent", saveAs: "btn", name: "TankDriveButton_1" },
          { action: "ent_use", name: "TankDriveButton_1" },
          { action: "assert_ent_changed", fromSnapshot: "btn" },
          { action: "spawn" },
        ],
      },
      {
        id: "sc_skill",
        componentId: skill.componentId,
        steps: [
          { action: "snapshot_ent", saveAs: "p", name: "speed_push" },
          { action: "wait", ms: 100 },
          { action: "assert_ent_changed", fromSnapshot: "p" },
        ],
      },
      {
        id: "sc_plat",
        componentId: plat.componentId,
        steps: [
          { action: "snapshot_ent", saveAs: "h", name: "hovercraft" },
          { action: "ent_use", near: { x: 600, y: 0, z: 16, radius: 32 } },
          { action: "assert_ent_changed", fromSnapshot: "h" },
        ],
      },
    ],
    skipped: [],
  });
  assert.equal(shallow.ok, false);
  assert.ok(shallow.stepErrors.some((e) => e.includes("VEHICLE_NO_CONTROL_INPUT")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("VEHICLE_Q43_NO_REAL_USE_TRACE")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("VEHICLE_BUTTON_ONLY_ASSERT")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("VEHICLE_NO_EXIT_MOBILITY_ASSERT")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("VEHICLE_NO_DEATH_RECOVERY")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("SKILL_NO_INPUT_CHAIN")));
  assert.ok(shallow.stepErrors.some((e) => e.includes("PLATFORM_NO_RIDER_ASSERT")));

  // Complete real-control plan must pass
  const proper = validateE2ePlanCoverage(dossier, {
    scenarios: [
      {
        id: "sc_veh",
        componentId: veh.componentId,
        steps: [
          { action: "snapshot_ent", saveAs: "tank", name: "TankPhysbox_1" },
          { action: "player_use_trace", lookAt: { x: 50, y: 50, z: 30 } },
          { action: "bot_input", keys: ["IN_FORWARD"], durationMs: 800 },
          { action: "assert_ent_changed", fromSnapshot: "tank", requireMove: true, minMove: 20 },
          { action: "bot_input", keys: ["IN_USE"], durationMs: 200 },
          { action: "assert_player_can_move" },
          { action: "player_use_trace", lookAt: { x: 50, y: 50, z: 30 } },
          { action: "kill" },
          { action: "spawn" },
          { action: "assert_player_can_move" },
        ],
      },
      {
        id: "sc_skill",
        componentId: skill.componentId,
        steps: [
          { action: "pickup_weapon", name: "sq03" },
          { action: "snapshot_player", saveAs: "p0" },
          { action: "bot_input", keys: ["IN_ATTACK2"], durationMs: 250 },
          { action: "assert_player_moved", fromSnapshot: "p0", minDist: 20 },
        ],
      },
      {
        id: "sc_plat",
        componentId: plat.componentId,
        steps: [
          { action: "snapshot_ent", saveAs: "h", name: "hovercraft" },
          { action: "ent_use", near: { x: 600, y: 0, z: 16, radius: 32 } },
          { action: "assert_ent_changed", fromSnapshot: "h" },
          { action: "assert_player_state", alive: true },
        ],
      },
    ],
    skipped: [],
  });
  assert.equal(proper.ok, true, `expected proper plan to pass, got errors: ${JSON.stringify(proper.stepErrors)}`);
});

test("discoverArtifactsAndAnchors derives map-agnostic gameUiVehicles & gameUiStrafeBridges pure-data configs", async () => {
  const { discoverArtifactsAndAnchors } = await import("../src/source-artifact-runtime.mjs");
  const vmf = `
world { "id" "1" "classname" "worldspawn" }
entity { "id" "10" "classname" "func_physbox" "targetname" "HeliPhysbox_1" }
entity {
  "id" "11" "classname" "func_button" "targetname" "HeliDriveButton_1" "parentname" "HeliPhysbox_1"
  connections { "OnPressed" "HeliDriveRelay_1,Trigger,,0,-1" "OnPressed" "!activator,SetParent,HeliDriveButton_1,0,-1" }
}
entity {
  "id" "12" "classname" "logic_relay" "targetname" "HeliDriveRelay_1"
  connections { "OnTrigger" "HeliDriveUi_1,Activate,,0,-1" "OnTrigger" "HeliUpThruster_1,Activate,,0,-1" }
}
entity {
  "id" "13" "classname" "game_ui" "targetname" "HeliDriveUi_1"
  connections { "Attack2Axis" "HeliBoostCompare_1,SetValueCompare,,0,-1" }
}
entity {
  "id" "14" "classname" "logic_compare" "targetname" "HeliBoostCompare_1"
  connections { "OnGreaterThan" "HeliBoostUp_1,Activate,,0,-1" }
}
entity { "id" "15" "classname" "phys_thruster" "targetname" "HeliUpThruster_1" }
entity { "id" "16" "classname" "phys_thruster" "targetname" "HeliBoostUp_1" }
entity {
  "id" "20" "classname" "game_ui" "targetname" "t3_ui"
  connections { "PressedMoveLeft" "t3_left,Enable,,0,-1" "PressedMoveRight" "t3_right,Enable,,0,-1" }
}
entity { "id" "21" "classname" "logic_timer" "targetname" "t3_left" }
entity { "id" "22" "classname" "logic_timer" "targetname" "t3_right" }
`;
  const audit = discoverArtifactsAndAnchors(vmf);
  assert.equal(audit.summary.gameUiVehicleCount, 1);
  const heli = audit.runtimeConfig.gameUiVehicles.heliphysbox_1;
  assert.equal(heli.flightLift, true);
  assert.equal(heli.anchorDriver, false);
  assert.deepEqual(heli.blockThrusters, ["HeliBoostUp_1", "HeliUpThruster_1"]);
  assert.equal(audit.summary.gameUiStrafeBridgeCount, 1);
  assert.equal(audit.runtimeConfig.gameUiStrafeBridges.t3_ui.leftActions.length, 1);
});

test("discoverArtifactsAndAnchors discovers trigger-entered game_ui vehicles and physbox projectiles", async () => {
  const { discoverArtifactsAndAnchors } = await import("../src/source-artifact-runtime.mjs");
  const vmf = `
world { "id" "1" "classname" "worldspawn" }
entity { "id" "10" "classname" "func_physbox" "targetname" "tank_hull" }
entity { "id" "11" "classname" "func_door_rotating" "targetname" "tank_hatch" "parentname" "tank_hull" }
entity {
  "id" "12" "classname" "trigger_multiple" "targetname" "tank_entry" "parentname" "tank_hull"
  connections { "OnTrigger" "tank_ui,Activate,,0.5,-1" "OnTrigger" "tank_entry,Disable,,0,-1" }
}
entity {
  "id" "13" "classname" "game_ui" "targetname" "tank_ui"
  connections {
    "PlayerOn" "!activator,SetParent,tank_slot,0,-1"
    "PlayerOn" "tank_hatch,Close,,0,-1"
    "PlayerOn" "tank_hatch,Lock,,0,-1"
    "PlayerOn" "tank_keepalive_ui,Activate,,0.1,-1"
    "PressedForward" "tank_fwd,Activate,,0,-1"
  }
}
entity {
  "id" "15" "classname" "game_ui" "targetname" "tank_keepalive_ui"
  connections { "PlayerOn" "!self,Activate,,0.05,-1" }
}
entity { "id" "14" "classname" "phys_thruster" "targetname" "tank_fwd" "attach1" "tank_hull" }
entity {
  "id" "20" "classname" "func_physbox" "targetname" "tank_shell"
  connections { "OnBreak" "tank_shell_exp,Explode,,0,-1" }
}
entity {
  "id" "21" "classname" "trigger_once" "targetname" "tank_shell_tri" "parentname" "tank_shell"
  connections { "OnTrigger" "tank_shell,Break,,0,-1" }
}
entity { "id" "22" "classname" "env_explosion" "targetname" "tank_shell_exp" "iRadiusOverride" "200" "iMagnitude" "350" }
entity { "id" "23" "classname" "phys_thruster" "targetname" "tank_shell_force" "attach1" "tank_shell" }
`;
  const audit = discoverArtifactsAndAnchors(vmf);
  assert.equal(audit.summary.gameUiVehicleCount, 1);
  const tank = audit.runtimeConfig.gameUiVehicles.tank_hull;
  assert.equal(tank.entryKind, "trigger");
  assert.equal(tank.driveButton, "tank_entry");
  assert.equal(tank.driveUi, "tank_ui");
  assert.deepEqual(tank.hatchDoors, ["tank_hatch"]);
  assert.deepEqual(tank.blockLoopingUis, ["tank_keepalive_ui"]);
  assert.equal(audit.summary.projectileExplodeCount, 1);
  assert.deepEqual(audit.runtimeConfig.projectileExplode[0], {
    namePattern: "^tank_shell(&%d+)?$",
    radius: 200,
    damage: 350,
    graceTime: 0.08,
    minSpeed: 20,
    thrusterPrefix: "tank_shell_force",
  });
});

test("M2: isVtf75IncompatibleForGmod, getVtfImageDataRange (7.0/7.3+ trailing resource), and DXT1_ONEBITALPHA", async () => {
  const {
    isVtf75IncompatibleForGmod,
    downgradeVtf75Buffer,
    getVtfImageDataRange,
    analyzeVtfAlphaDistribution,
    dxtLevelBytes,
  } = await import("../src/source-porting-extensions.mjs");

  // Regular VTF 7.5 vs 6-face cubemap VTF 7.5 (flags & 0x4000)
  const reg75 = Buffer.alloc(80);
  reg75.write("VTF\0", 0, "ascii");
  reg75.writeUInt32LE(7, 4); reg75.writeUInt32LE(5, 8); reg75.writeUInt32LE(80, 12);
  assert.equal(isVtf75IncompatibleForGmod(reg75), true);
  assert.equal(downgradeVtf75Buffer(reg75).changed, true);

  const cube75 = Buffer.from(reg75);
  cube75.writeUInt32LE(0x4000, 20);
  assert.equal(isVtf75IncompatibleForGmod(cube75), false);
  assert.equal(downgradeVtf75Buffer(cube75).changed, false);

  // VTF 7.0 64-byte header with lowW=0, lowH=0 (RGBA8888 4x4 binary cutout)
  const hdr70 = Buffer.alloc(64);
  hdr70.write("VTF\0", 0, "ascii");
  hdr70.writeUInt32LE(7, 4); hdr70.writeUInt32LE(0, 8); hdr70.writeUInt32LE(64, 12);
  hdr70.writeUInt16LE(4, 16); hdr70.writeUInt16LE(4, 18);
  hdr70.writeUInt16LE(1, 24); hdr70.writeInt32LE(0, 52);
  hdr70.writeUInt8(1, 56); hdr70.writeInt32LE(13, 57); hdr70.writeUInt8(0, 61); hdr70.writeUInt8(0, 62);
  const px = Buffer.alloc(4 * 4 * 4);
  for (let i = 0; i < 16; i++) px[i * 4 + 3] = i < 8 ? 0 : 255;
  const vtf70 = Buffer.concat([hdr70, px]);
  const r70 = getVtfImageDataRange(vtf70);
  assert.ok(r70);
  assert.equal(r70.imageDataOffset, 64);
  assert.equal(analyzeVtfAlphaDistribution(vtf70).isBinaryCutout, true);

  // VTF 7.3 with trailing non-inline resource after image data (must not misalign top mip!)
  const resTable = Buffer.alloc(16);
  // Entry 0: image data tag 0x30 0x00 0x00 at offset 96
  resTable[0] = 0x30; resTable[1] = 0x00; resTable[2] = 0x00; resTable[3] = 0;
  resTable.writeUInt32LE(96, 4);
  // Entry 1: trailing CRC/meta resource at offset 96 + 64 = 160
  resTable[8] = 0x58; resTable[9] = 0x58; resTable[10] = 0x58; resTable[11] = 0;
  resTable.writeUInt32LE(160, 12);
  const hdr73 = Buffer.alloc(80);
  hdr73.write("VTF\0", 0, "ascii");
  hdr73.writeUInt32LE(7, 4); hdr73.writeUInt32LE(3, 8); hdr73.writeUInt32LE(96, 12);
  hdr73.writeUInt16LE(4, 16); hdr73.writeUInt16LE(4, 18);
  hdr73.writeUInt16LE(1, 24); hdr73.writeInt32LE(0, 52);
  hdr73.writeUInt8(1, 56); hdr73.writeUInt16LE(1, 63); hdr73.writeUInt32LE(2, 68);
  const trailingJunk = Buffer.alloc(32, 0x80); // mid-alpha junk if misread from EOF!
  const vtf73 = Buffer.concat([hdr73, resTable, px, trailingJunk]);
  const r73 = getVtfImageDataRange(vtf73);
  assert.equal(r73.imageDataOffset, 96);
  assert.equal(r73.imageDataEnd, 160);
  assert.equal(analyzeVtfAlphaDistribution(vtf73).isBinaryCutout, true);

  // DXT1_ONEBITALPHA (20) must be 8 bytes/block
  assert.equal(dxtLevelBytes(4, 4, 20), 8);
});

test("M2: scaled prop_static + portedModels merge without COMPAT_SPAN_OVERLAP and auditBranchCompatibility has zero ReferenceError", async () => {
  const { auditBranchCompatibility, migrateVmfCompatibility } = await import("../src/source-compat-migrator.mjs");
  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "10"
\t"classname" "prop_static"
\t"model" "models/props/custom_crate.mdl"
\t"origin" "0 0 0"
\t"uniformscale" "2.5"
}
entity
{
\t"id" "11"
\t"classname" "trigger_hurt"
\t"spawnflags" "4097"
}
entity
{
\t"id" "12"
\t"classname" "env_sun"
\t"material" "sprites/nuke_sunflare"
}
`;
  const audit = auditBranchCompatibility(vmf);
  assert.equal(audit.summary.triggerHurtEntities, 1);

  const mig = migrateVmfCompatibility(vmf, {
    targetBranch: "gmod-css",
    portedModels: ["models/props/custom_crate.mdl"],
  });
  const out = Buffer.from(mig.bytes).toString("utf8");
  assert.ok(out.includes('"classname" "prop_dynamic_override"'));
  assert.ok(out.includes('"modelscale" "2.5"'));
  assert.ok(!out.includes('"uniformscale"'));
  assert.equal(mig.stats.scaledStaticPropsConverted, 1);
  assert.equal(mig.stats.triggerDisallowBotsStripped, 1);
});

test("M2: in-place leak self-heal primitives (findSolidIdsNearPointfile, promoteFuncDetailSolidsToWorld, convertWorldClipSolidsToNodraw) & audio failure capture", async () => {
  const {
    findSolidIdsNearPointfile,
    promoteFuncDetailSolidsToWorld,
    convertWorldClipSolidsToNodraw,
    auditAndRepairAudioDirectory,
  } = await import("../src/source-porting-extensions.mjs");

  const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
\tsolid
\t{
\t\t"id" "100"
\t\tside
\t\t{
\t\t\t"id" "101"
\t\t\t"plane" "(0 64 64) (64 64 64) (64 0 64)"
\t\t\t"material" "TOOLS/TOOLSPLAYERCLIP"
\t\t\tdispinfo
\t\t\t{
\t\t\t\t"power" "2"
\t\t\t}
\t\t}
\t\tside
\t\t{
\t\t\t"id" "102"
\t\t\t"plane" "(0 0 0) (64 0 0) (64 64 0)"
\t\t\t"material" "TOOLS/TOOLSPLAYERCLIP"
\t\t}
\t}
}
entity
{
\t"id" "200"
\t"classname" "func_detail"
\tsolid
\t{
\t\t"id" "201"
\t\tside
\t\t{
\t\t\t"id" "202"
\t\t\t"plane" "(200 64 64) (264 64 64) (264 0 64)"
\t\t\t"material" "BRICK/WALL"
\t\t}
\t\tside
\t\t{
\t\t\t"id" "203"
\t\t\t"plane" "(200 0 0) (264 0 0) (264 64 0)"
\t\t\t"material" "BRICK/WALL"
\t\t}
\t}
}
entity
{
\t"id" "300"
\t"classname" "func_illusionary"
\tsolid
\t{
\t\t"id" "301"
\t\tside
\t\t{
\t\t\t"id" "302"
\t\t\t"plane" "(0 64 64) (64 64 64) (64 0 64)"
\t\t\t"material" "TOOLS/TOOLSPLAYERCLIP"
\t\t}
\t}
}
`;
  const linNearDetail = "180 32 32\n280 32 32\n";
  const nearDetail = findSolidIdsNearPointfile(vmf, linNearDetail, { candidateSolidIds: ["201"] });
  assert.deepEqual(nearDetail, ["201"]);
  const prom = promoteFuncDetailSolidsToWorld(vmf, nearDetail);
  assert.deepEqual(prom.promotedIds, ["201"]);
  assert.equal(prom.removedEmptyEntities, 1);
  assert.ok(prom.vmfText.includes('"classname" "func_illusionary"'), "in-place promotion must preserve downstream func_illusionary");

  const linNearClip = "-10 32 32\n80 32 32\n";
  const nearClip = findSolidIdsNearPointfile(prom.vmfText, linNearClip);
  assert.ok(nearClip.includes("100"));
  const conv = convertWorldClipSolidsToNodraw(prom.vmfText, nearClip);
  assert.deepEqual(conv.convertedIds, ["100"], "must convert only world-owned pure clip solid 100 and never touch entity solid 301");

  // Audio repair captures missing ffmpeg binary in failed[]
  const tmpAudio = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-audio-"));
  try {
    fs.mkdirSync(path.join(tmpAudio, "sound"), { recursive: true });
    // Minimal 48kHz 24-bit WAV header (triggers badRate + badBits)
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "ascii"); wav.writeUInt32LE(36, 4); wav.write("WAVE", 8, "ascii");
    wav.write("fmt ", 12, "ascii"); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22); wav.writeUInt32LE(48000, 24); wav.writeUInt16LE(24, 34);
    wav.write("data", 36, "ascii"); wav.writeUInt32LE(0, 40);
    fs.writeFileSync(path.join(tmpAudio, "sound", "bad.wav"), wav);
    const aRes = auditAndRepairAudioDirectory(tmpAudio, { dryRun: false, ffmpegPath: "__nonexistent_ffmpeg_bin__" });
    assert.equal(aRes.issues.length, 1);
    assert.equal(aRes.failed.length, 1);
    assert.equal(aRes.failed[0].file, "sound/bad.wav");
  } finally {
    fs.rmSync(tmpAudio, { recursive: true, force: true });
  }
});
