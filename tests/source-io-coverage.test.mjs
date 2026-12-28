import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IO_COVERAGE_SCHEMA,
  IO_GRAPH_SCHEMA,
  PLAYBOOK_PLAN_SCHEMA,
  buildMapIoGraph,
  buildPlaybookBlueprint,
  formatPlaybookBlueprint,
  reconcileIoCoverage,
  validatePlaybookPlan,
} from "../src/source-io-coverage.mjs";
import { buildMapMechanismDossier } from "../src/source-minigame-engine.mjs";

function makeBoxSolid(id, minX, minY, minZ, maxX, maxY, maxZ, material = "DEV/DEV_MEASUREGENERIC01B") {
  return `
  solid
  {
    "id" "${id}"
    side
    {
      "id" "${id}1"
      "plane" "(${minX} ${maxY} ${maxZ}) (${maxX} ${maxY} ${maxZ}) (${maxX} ${minY} ${maxZ})"
      "material" "${material}"
    }
    side
    {
      "id" "${id}2"
      "plane" "(${minX} ${minY} ${minZ}) (${maxX} ${minY} ${minZ}) (${maxX} ${maxY} ${minZ})"
      "material" "${material}"
    }
    side
    {
      "id" "${id}3"
      "plane" "(${minX} ${maxY} ${maxZ}) (${minX} ${minY} ${maxZ}) (${minX} ${minY} ${minZ})"
      "material" "${material}"
    }
    side
    {
      "id" "${id}4"
      "plane" "(${maxX} ${maxY} ${minZ}) (${maxX} ${minY} ${minZ}) (${maxX} ${minY} ${maxZ})"
      "material" "${material}"
    }
    side
    {
      "id" "${id}5"
      "plane" "(${maxX} ${maxY} ${maxZ}) (${minX} ${maxY} ${maxZ}) (${minX} ${maxY} ${minZ})"
      "material" "${material}"
    }
    side
    {
      "id" "${id}6"
      "plane" "(${maxX} ${minY} ${minZ}) (${minX} ${minY} ${minZ}) (${minX} ${minY} ${maxZ})"
      "material" "${material}"
    }
  }`;
}

function makeFixtureVmf() {
  return `versioninfo
{
  "editorversion" "400"
  "formatversion" "100"
}
world
{
  "id" "1"
  "classname" "worldspawn"
  ${makeBoxSolid(10, -512, -512, -32, 512, 512, 0)}
  ${makeBoxSolid(11, -16, -64, 0, 0, 64, 128)}
}
entity
{
  "id" "100"
  "classname" "filter_activator_team"
  "targetname" "ct_only"
  "filterteam" "3"
  "Negated" "0"
}
entity
{
  "id" "101"
  "classname" "func_button"
  "targetname" "btn_door"
  "filtername" "ct_only"
  ${makeBoxSolid(1010, 0, -12, 48, 8, 12, 64)}
  connections
  {
    "OnPressed" "main_door,Open,,0,-1"
  }
}
entity
{
  "id" "102"
  "classname" "func_door"
  "targetname" "main_door"
  ${makeBoxSolid(1020, 200, -32, 0, 216, 32, 96)}
}
entity
{
  "id" "103"
  "classname" "func_button"
  "targetname" "btn_case"
  ${makeBoxSolid(1030, 120, -12, 48, 128, 12, 64)}
  connections
  {
    "OnPressed" "rand_case,PickRandom,,0,-1"
  }
}
entity
{
  "id" "104"
  "classname" "logic_case"
  "targetname" "rand_case"
  connections
  {
    "OnCase01" "equip_a,Use,,0,-1"
    "OnCase02" "equip_b,Use,,0,-1"
  }
}
entity
{
  "id" "105"
  "classname" "game_player_equip"
  "targetname" "equip_a"
  "origin" "128 0 16"
}
entity
{
  "id" "106"
  "classname" "game_player_equip"
  "targetname" "equip_b"
  "origin" "128 32 16"
}
entity
{
  "id" "107"
  "classname" "trigger_hurt"
  "targetname" "pit_hurt"
  ${makeBoxSolid(1070, 300, 0, 0, 364, 64, 64, "TOOLS/TOOLSTRIGGER")}
  ${makeBoxSolid(1071, 460, 0, 0, 492, 32, 32, "TOOLS/TOOLSTRIGGER")}
}
entity
{
  "id" "108"
  "classname" "func_button"
  "targetname" "btn_inert"
  ${makeBoxSolid(1080, -200, 0, 48, -192, 16, 64)}
}
entity
{
  "id" "109"
  "classname" "trigger_hurt"
  "targetname" "dead_hurt"
  "StartDisabled" "1"
  ${makeBoxSolid(1090, -300, 0, 0, -250, 50, 50, "TOOLS/TOOLSTRIGGER")}
}
`;
}

describe("source-io-coverage L1 graph & reconciliation (ADR 0004)", () => {
  it("extracts live entries, guards, sinks, and filters inert/unreachable entries", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    assert.equal(graph.schema, IO_GRAPH_SCHEMA);
    assert.equal(graph.stats.liveEntriesCount, 3);
    assert.equal(graph.stats.inertEntriesCount, 1);
    assert.equal(graph.stats.unreachableEntriesCount, 1);
    assert.equal(graph.stats.guardsCount, 1);

    const btnDoor = graph.liveEntries.find((e) => e.targetname === "btn_door");
    assert.ok(btnDoor);
    assert.equal(btnDoor.guardId, "guard:ct_only");
    assert.equal(btnDoor.sinks.length, 1);
    assert.equal(btnDoor.sinks[0].targetname, "main_door");

    // Wall is on -X side (-16..0); +X candidate must outrank -X blocked candidate
    assert.ok(btnDoor.candidateStandPositions.length >= 2);
    assert.equal(btnDoor.candidateStandPositions[0].clearBody, true);
    assert.equal(btnDoor.candidateStandPositions[0].clearSight, true);
    assert.notEqual(btnDoor.candidateStandPositions[0].dir, "-x");

    // Multi-solid trigger_hurt must pick largest solid's interior center (332, 32, 32)
    const pitHurt = graph.liveEntries.find((e) => e.targetname === "pit_hurt");
    assert.ok(pitHurt);
    assert.equal(pitHurt.solidCount, 2);
    assert.deepEqual(pitHurt.samplePos, { x: 332, y: 32, z: 32 });
  });

  it("fails closed when an entry is only pressed without downstream sink or guard negative test", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    const cov = reconcileIoCoverage(graph, {
      events: [
        { kind: "accept_input", ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 3 },
      ],
    });
    assert.equal(cov.schema, IO_COVERAGE_SCHEMA);
    assert.equal(cov.ok, false);
    assert.equal(cov.uncoveredEntries.length, 2);
    assert.equal(cov.uncoveredSinks.length, 1);
    assert.equal(cov.uncoveredGuards.length, 1);
    assert.deepEqual(cov.uncoveredGuards[0].missingBranches, ["rejected_blocked", "allowed_propagated"]);
  });

  it("passes when all entries, both guard branches, and >=1 logic_case sink branch are observed", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    const cov = reconcileIoCoverage(graph, {
      events: [
        { kind: "accept_input", ts: 10.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 2 },
        { kind: "accept_input", ts: 13.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "accept_input", ts: 13.1, ent_name: "main_door", ent_class: "func_door", input: "Open", activator_team: 3 },
        { kind: "accept_input", ts: 20.0, ent_name: "btn_case", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "weapon_equip", ts: 20.2, weapon_class: "weapon_smg1" },
        { kind: "entity_take_damage", ts: 30.0, inflictor_name: "pit_hurt", inflictor_class: "trigger_hurt" },
      ],
    });
    assert.equal(cov.ok, true);
    assert.equal(cov.summary.entryCoveragePct, 100);
    assert.equal(cov.summary.guardCoveragePct, 100);
    assert.equal(cov.summary.entrySinkReachPct, 100);
  });

  it("catches breached team filter guard (rejected team still opens door) and unrelated global weapon_equip", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    const cov = reconcileIoCoverage(graph, {
      events: [
        { kind: "weapon_equip", ts: 1.0, weapon_class: "weapon_crowbar" },
        { kind: "accept_input", ts: 10.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 2 },
        { kind: "accept_input", ts: 10.1, ent_name: "main_door", ent_class: "func_door", input: "Open", activator_team: 2 },
        { kind: "accept_input", ts: 13.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "accept_input", ts: 13.1, ent_name: "main_door", ent_class: "func_door", input: "Open", activator_team: 3 },
        { kind: "accept_input", ts: 20.0, ent_name: "btn_case", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "entity_take_damage", ts: 30.0, inflictor_name: "pit_hurt", inflictor_class: "trigger_hurt" },
      ],
    });
    assert.equal(cov.ok, false);
    assert.equal(cov.uncoveredGuards.length, 1);
    assert.equal(cov.uncoveredGuards[0].guardBreached, true);
    assert.equal(cov.uncoveredSinks.length, 1);
    assert.equal(cov.uncoveredSinks[0].targetname, "btn_case");
  });

  it("fails closed on truncated runtime trace and missing coordinates for anonymous triggers", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    const truncCov = reconcileIoCoverage(graph, {
      truncated: true,
      dropped: 42,
      events: [
        { kind: "accept_input", ts: 10.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 2 },
        { kind: "accept_input", ts: 13.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "accept_input", ts: 13.1, ent_name: "main_door", ent_class: "func_door", input: "Open", activator_team: 3 },
        { kind: "accept_input", ts: 20.0, ent_name: "btn_case", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "weapon_equip", ts: 20.2, weapon_class: "weapon_smg1" },
        { kind: "entity_take_damage", ts: 30.0, inflictor_name: "pit_hurt", inflictor_class: "trigger_hurt" },
      ],
    });
    assert.equal(truncCov.ok, false);
    assert.equal(truncCov.summary.traceTruncated, true);
    assert.equal(truncCov.summary.traceDropped, 42);

    const tpVmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" ${makeBoxSolid(10, -512, -512, -32, 512, 512, 0)} }
entity { "id" "301" "classname" "trigger_teleport" "target" "dest_a" ${makeBoxSolid(3010, 0, 0, 0, 64, 64, 64, "TOOLS/TOOLSTRIGGER")} }`;
    const tpGraph = buildMapIoGraph(tpVmf, { mapName: "tp_anon" });
    const noPosCov = reconcileIoCoverage(tpGraph, {
      events: [{ kind: "player_teleport", ts: 5.0, ent_class: "trigger_teleport" }],
    });
    assert.equal(noPosCov.ok, false);
    assert.equal(noPosCov.uncoveredEntries.length, 1);

    const withPosCov = reconcileIoCoverage(tpGraph, {
      events: [{ kind: "player_teleport", ts: 5.0, ent_class: "trigger_teleport", ent_pos: { x: 32, y: 32, z: 32 } }],
    });
    assert.equal(withPosCov.ok, true);
  });

  it("records explicit manual waivers separately without failing coverage", () => {
    const graph = buildMapIoGraph(makeFixtureVmf(), { mapName: "fixture_map" });
    const cov = reconcileIoCoverage(
      graph,
      {
        events: [
          { kind: "accept_input", ts: 10.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 2 },
          { kind: "accept_input", ts: 13.0, ent_name: "btn_door", ent_class: "func_button", input: "Use", activator_team: 3 },
          { kind: "accept_input", ts: 13.1, ent_name: "main_door", ent_class: "func_door", input: "Open", activator_team: 3 },
          { kind: "entity_take_damage", ts: 30.0, inflictor_name: "pit_hurt", inflictor_class: "trigger_hurt" },
        ],
      },
      [{ targetname: "btn_case", reason: "Requires manual multi-player secret sequence" }]
    );
    assert.equal(cov.ok, true);
    assert.equal(cov.waivedEntries.length, 1);
    assert.equal(cov.waivedEntries[0].targetname, "btn_case");
  });

  it("distinguishes anonymous func_button entries by world position (ent_pos)", () => {
    const anonVmf = `versioninfo
{
  "editorversion" "400"
  "formatversion" "100"
}
world
{
  "id" "1"
  "classname" "worldspawn"
  ${makeBoxSolid(10, -512, -512, -32, 512, 512, 0)}
}
entity
{
  "id" "201"
  "classname" "func_button"
  ${makeBoxSolid(2010, 0, 0, 40, 16, 16, 56)}
  connections { "OnPressed" "door_a,Open,,0,-1" }
}
entity
{
  "id" "202"
  "classname" "func_button"
  ${makeBoxSolid(2020, 300, 0, 40, 316, 16, 56)}
  connections { "OnPressed" "door_b,Open,,0,-1" }
}
entity
{
  "id" "203"
  "classname" "func_door"
  "targetname" "door_a"
  ${makeBoxSolid(2030, 0, 100, 0, 32, 116, 96)}
}
entity
{
  "id" "204"
  "classname" "func_door"
  "targetname" "door_b"
  ${makeBoxSolid(2040, 300, 100, 0, 332, 116, 96)}
}
`;
    const g = buildMapIoGraph(anonVmf, { mapName: "anon_test" });
    assert.equal(g.liveEntries.length, 2);
    const covPartial = reconcileIoCoverage(g, {
      events: [
        { kind: "accept_input", ent_name: "", ent_class: "func_button", ent_pos: { x: 8, y: 8, z: 48 }, input: "Use" },
        { kind: "accept_input", ent_name: "door_a", ent_class: "func_door", input: "Open" },
      ],
    });
    assert.equal(covPartial.ok, false);
    assert.equal(covPartial.uncoveredEntries.length, 1);
    assert.equal(covPartial.uncoveredEntries[0].entryId, "202");
  });

  it("rejects control inputs (Disable/Lock) as player triggers, supports trigger_touch_attempt for filtered triggers, and does not truncate causal window on caller burst", () => {
    const trigGuardVmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" ${makeBoxSolid(10, -512, -512, -32, 512, 512, 0)} }
entity { "id" "400" "classname" "filter_activator_team" "targetname" "ct_only" "filterteam" "3" "Negated" "0" }
entity {
  "id" "401"
  "classname" "trigger_teleport"
  "targetname" "ct_tp"
  "filtername" "ct_only"
  "target" "dest_ct"
  ${makeBoxSolid(4010, 0, 0, 0, 128, 128, 128, "TOOLS/TOOLSTRIGGER")}
}
entity {
  "id" "402"
  "classname" "func_button"
  "targetname" "btn_locked"
  ${makeBoxSolid(4020, 200, 0, 40, 216, 16, 56)}
  connections { "OnPressed" "door_x,Open,,0,-1" }
}
entity { "id" "403" "classname" "func_door" "targetname" "door_x" ${makeBoxSolid(4030, 300, 0, 0, 316, 64, 96)} }`;
    const g = buildMapIoGraph(trigGuardVmf, { mapName: "trig_guard" });

    // Sending Lock/Disable to btn_locked MUST NOT count as player trigger
    const ctrlOnly = reconcileIoCoverage(g, {
      events: [
        { kind: "accept_input", ts: 1.0, ent_name: "btn_locked", ent_class: "func_button", input: "Lock" },
        { kind: "accept_input", ts: 1.1, ent_name: "door_x", ent_class: "func_door", input: "Open" },
      ],
    });
    assert.equal(ctrlOnly.ok, false);
    assert.ok(ctrlOnly.uncoveredEntries.some((e) => e.targetname === "btn_locked"));

    // Filtered trigger_teleport + caller-tagged button Open burst
    const full = reconcileIoCoverage(g, {
      events: [
        { kind: "trigger_touch_attempt", ts: 5.0, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 2 },
        { kind: "trigger_touch_attempt", ts: 8.0, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 3 },
        { kind: "player_teleport", ts: 8.1, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 3 },
        { kind: "accept_input", ts: 10.0, ent_name: "btn_locked", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "accept_input", ts: 10.05, ent_name: "door_x", ent_class: "func_door", caller_name: "btn_locked", caller_class: "func_button", input: "Open", activator_team: 3 },
      ],
    });
    assert.equal(full.ok, true);
    assert.equal(full.summary.guardCoveragePct, 100);
    assert.equal(full.summary.entrySinkReachPct, 100);

    // Delayed same-team breach: rejected team=2 triggers at t=5.0, allowed team=3 triggers at t=5.4
    // (cutting off immWin), then delayed breach for team=2 lands at t=6.0 -> must still catch guardBreached
    const delayedBreach = reconcileIoCoverage(g, {
      events: [
        { kind: "trigger_touch_attempt", ts: 5.0, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 2 },
        { kind: "trigger_touch_attempt", ts: 5.4, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 3 },
        { kind: "player_teleport", ts: 5.5, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 3 },
        { kind: "player_teleport", ts: 6.0, ent_name: "ct_tp", ent_class: "trigger_teleport", activator_team: 2 },
        { kind: "accept_input", ts: 10.0, ent_name: "btn_locked", ent_class: "func_button", input: "Use", activator_team: 3 },
        { kind: "accept_input", ts: 10.05, ent_name: "door_x", ent_class: "func_door", caller_name: "btn_locked", caller_class: "func_button", input: "Open", activator_team: 3 },
      ],
    });
    assert.equal(delayedBreach.ok, false);
    assert.equal(delayedBreach.uncoveredGuards.length, 1);
    assert.equal(delayedBreach.uncoveredGuards[0].guardBreached, true);
  });

  it("co-located anonymous team-split trigger_teleports attribute each teleport to its owning guard", () => {
    const colocatedVmf = `
entity { "id" "500" "classname" "filter_activator_team" "targetname" "Filter_T" "filterteam" "2" "Negated" "0" }
entity { "id" "501" "classname" "filter_activator_team" "targetname" "Filter_CT" "filterteam" "3" "Negated" "0" }
entity {
  "id" "502"
  "classname" "trigger_teleport"
  "filtername" "Filter_T"
  "target" "dest_t"
  ${makeBoxSolid(5020, 0, 0, 0, 64, 64, 64, "TOOLS/TOOLSTRIGGER")}
}
entity {
  "id" "503"
  "classname" "trigger_teleport"
  "filtername" "Filter_CT"
  "target" "dest_ct"
  ${makeBoxSolid(5030, 0, 0, 0, 64, 64, 64, "TOOLS/TOOLSTRIGGER")}
}`;
    const g = buildMapIoGraph(colocatedVmf, { mapName: "colocated_guards" });
    const cov = reconcileIoCoverage(g, {
      events: [
        { kind: "trigger_touch_attempt", ts: 1.0, ent_class: "trigger_teleport", ent_pos: { x: 32, y: 32, z: 32 }, activator_team: 2 },
        { kind: "player_teleport", ts: 1.05, ent_class: "trigger_teleport", ent_pos: { x: 32, y: 32, z: 32 }, activator_team: 2 },
        { kind: "trigger_touch_attempt", ts: 3.5, ent_class: "trigger_teleport", ent_pos: { x: 32, y: 32, z: 32 }, activator_team: 3 },
        { kind: "player_teleport", ts: 3.55, ent_class: "trigger_teleport", ent_pos: { x: 32, y: 32, z: 32 }, activator_team: 3 },
      ],
    });
    assert.equal(cov.ok, true);
    assert.equal(cov.summary.guardsTotal, 2);
    assert.equal(cov.summary.guardsCovered, 2);
    assert.equal(cov.uncoveredGuards.length, 0);
  });

  it("enforces StartDisabled=1 precondition causal chain (including gated StartDisabled logic_timer) and builds/validates Playbook Blueprint (ADR 0006)", () => {
    const precondVmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" ${makeBoxSolid(10, -2000, -2000, -32, 2000, 2000, 0)} }
entity {
  "id" "601"
  "classname" "func_button"
  "targetname" "arena_start_btn"
  ${makeBoxSolid(6010, 0, -12, 48, 8, 12, 64)}
  connections { "OnPressed" "arena_timer,Enable,,0,-1" }
}
entity {
  "id" "602"
  "classname" "logic_timer"
  "targetname" "arena_timer"
  "StartDisabled" "1"
  "origin" "64 0 64"
  connections { "OnTimer" "arena_hurt,Enable,,0,-1" }
}
entity {
  "id" "603"
  "classname" "trigger_hurt"
  "targetname" "arena_hurt"
  "StartDisabled" "1"
  "damage" "50"
  ${makeBoxSolid(6030, 128, -32, 0, 192, 32, 64, "TOOLS/TOOLSTRIGGER")}
}
entity {
  "id" "604"
  "classname" "trigger_hurt"
  "targetname" "heal_pad"
  "damage" "-20"
  ${makeBoxSolid(6040, 1800, 0, 0, 1864, 64, 64, "TOOLS/TOOLSTRIGGER")}
}
entity {
  "id" "605"
  "classname" "func_button"
  "targetname" "far_door_btn"
  ${makeBoxSolid(6050, 1800, 100, 48, 1808, 124, 64)}
  connections { "OnPressed" "far_door,Open,,0,-1" }
}
entity {
  "id" "606"
  "classname" "func_door"
  "targetname" "far_door"
  ${makeBoxSolid(6060, 1850, 100, 0, 1866, 164, 96)}
}`;

    const g = buildMapIoGraph(precondVmf, { mapName: "precond_test" });
    const hurt = g.liveEntries.find((e) => e.targetname === "arena_hurt");
    const heal = g.liveEntries.find((e) => e.targetname === "heal_pad");
    assert.ok(hurt);
    assert.equal(hurt.initiallyDisabled, true);
    assert.equal(hurt.autoEnabled, false, "StartDisabled=1 logic_timer must NOT mark downstream hurt as autoEnabled");
    assert.deepEqual(hurt.enablerEntryIds, ["601"]);
    assert.equal(heal.isHealTrigger, true);

    // Triggering arena_hurt BEFORE pressing arena_start_btn fails uncoveredPreconditions
    const badOrder = reconcileIoCoverage(g, {
      events: [
        { kind: "entity_take_damage", ts: 2.0, inflictor_name: "arena_hurt", inflictor_class: "trigger_hurt" },
        { kind: "accept_input", ts: 5.0, ent_name: "arena_start_btn", ent_class: "func_button", input: "Use" },
        { kind: "accept_input", ts: 5.1, ent_name: "arena_timer", ent_class: "logic_timer", input: "Enable" },
        { kind: "entity_take_damage", ts: 7.0, inflictor_name: "heal_pad", inflictor_class: "trigger_hurt" },
        { kind: "accept_input", ts: 9.0, ent_name: "far_door_btn", ent_class: "func_button", input: "Use" },
        { kind: "accept_input", ts: 9.1, ent_name: "far_door", ent_class: "func_door", input: "Open" },
      ],
    });
    assert.equal(badOrder.ok, false);
    assert.equal(badOrder.uncoveredPreconditions.length, 1);
    assert.equal(badOrder.uncoveredPreconditions[0].entryId, "603");

    // Pressing arena_start_btn BEFORE arena_hurt passes
    const goodOrder = reconcileIoCoverage(g, {
      events: [
        { kind: "accept_input", ts: 1.0, ent_name: "arena_start_btn", ent_class: "func_button", input: "Use" },
        { kind: "accept_input", ts: 1.1, ent_name: "arena_timer", ent_class: "logic_timer", input: "Enable" },
        { kind: "accept_input", ts: 1.2, ent_name: "arena_hurt", ent_class: "trigger_hurt", input: "Enable" },
        { kind: "entity_take_damage", ts: 2.0, inflictor_name: "arena_hurt", inflictor_class: "trigger_hurt" },
        { kind: "entity_take_damage", ts: 7.0, inflictor_name: "heal_pad", inflictor_class: "trigger_hurt" },
        { kind: "accept_input", ts: 9.0, ent_name: "far_door_btn", ent_class: "func_button", input: "Use" },
        { kind: "accept_input", ts: 9.1, ent_name: "far_door", ent_class: "func_door", input: "Open" },
      ],
    });
    assert.equal(goodOrder.ok, true);
    assert.equal(goodOrder.uncoveredPreconditions.length, 0);
    assert.equal(goodOrder.summary.preconditionsTotal, 1);
    assert.equal(goodOrder.summary.preconditionsCovered, 1);

    // Playbook blueprint formatting & plan validator
    const bp = buildPlaybookBlueprint(precondVmf, { mapName: "precond_test" });
    assert.equal(bp.preconditionChecklist.length, 1);
    assert.equal(bp.stats.healTriggersCount, 1);
    const text = formatPlaybookBlueprint(bp);
    assert.match(text, /StartDisabled\(enabledBy:#601:arena_start_btn\)/);
    assert.match(text, /HEAL\(dmg=-20\)/);

    const dossier = buildMapMechanismDossier(precondVmf, { mapName: "precond_test" });
    const allCids = dossier.summary.map((c) => c.componentId);
    assert.ok(allCids.length >= 2);

    // Grab-bag merging far uncoupled components without mergeReason + omitting precondition must fail
    const badPlan = validatePlaybookPlan({
      plan: {
        schema: PLAYBOOK_PLAN_SCHEMA,
        playbooks: [
          {
            id: "PB_grab_bag",
            name: "Everything merged",
            roomOrUnit: "mixed",
            componentIds: allCids,
            stateMachinePhases: ["press everything"],
          },
        ],
      },
      dossier,
      ioGraph: g,
    });
    assert.equal(badPlan.ok, false);
    assert.ok(badPlan.errors.some((e) => e.includes("mergeReason")));
    assert.ok(badPlan.errors.some((e) => e.includes("precondition")));

    // Clean split plan acknowledging precondition #601 -> #603 passes
    const goodPlan = validatePlaybookPlan({
      plan: {
        schema: PLAYBOOK_PLAN_SCHEMA,
        playbooks: allCids.map((cid, idx) => ({
          id: `PB0${idx + 1}`,
          name: `Unit ${cid}`,
          roomOrUnit: `room_${idx + 1}`,
          componentIds: [cid],
          preconditions: ["unlock #603 arena_hurt via #601 arena_start_btn"],
          stateMachinePhases: ["unlock via arena_start_btn", "verify damage/door", "reset"],
        })),
      },
      dossier,
      ioGraph: g,
    });
    assert.equal(goodPlan.ok, true, `unexpected plan errors: ${goodPlan.errors.join("; ")}`);
  });

  it("blocks plan.deadLeftovers tampering, empty waiver reason, Disable-button false enabler, substring ID false positive, and allows >1200u sink-coupled merges (wb-review fixes)", () => {
    const vmf = `versioninfo { "editorversion" "400" "formatversion" "100" }
world { "id" "1" "classname" "worldspawn" ${makeBoxSolid(10, -2500, -2500, -32, 2500, 2500, 0)} }
entity {
  "id" "12"
  "classname" "func_button"
  "targetname" "btn_enable"
  ${makeBoxSolid(120, 0, -12, 48, 8, 12, 64)}
  connections { "OnPressed" "gated_timer,Enable,,0,-1" }
}
entity {
  "id" "13"
  "classname" "func_button"
  "targetname" "btn_disable"
  ${makeBoxSolid(130, 32, -12, 48, 40, 12, 64)}
  connections { "OnPressed" "gated_timer,Disable,,0,-1" }
}
entity {
  "id" "14"
  "classname" "logic_timer"
  "targetname" "gated_timer"
  "StartDisabled" "1"
  "origin" "64 0 64"
  connections { "OnTimer" "gated_hurt,Enable,,0,-1" }
}
entity {
  "id" "15"
  "classname" "trigger_hurt"
  "targetname" "gated_hurt"
  "StartDisabled" "1"
  "damage" "50"
  ${makeBoxSolid(150, 128, -32, 0, 192, 32, 64, "TOOLS/TOOLSTRIGGER")}
}
entity {
  "id" "20"
  "classname" "func_button"
  "targetname" "remote_ctrl_btn"
  ${makeBoxSolid(200, -1800, 0, 48, -1792, 24, 64)}
  connections { "OnPressed" "remote_tp,Enable,,0,-1" }
}
entity {
  "id" "21"
  "classname" "trigger_teleport"
  "targetname" "remote_tp"
  "target" "dest_remote"
  ${makeBoxSolid(210, 1800, 0, 0, 1864, 64, 64, "TOOLS/TOOLSTRIGGER")}
}`;
    const u8 = new TextEncoder().encode(vmf);
    const bp = buildPlaybookBlueprint(u8, { mapName: "review_map" });
    assert.ok(bp.stats.liveEntriesCount >= 4);

    const g = buildMapIoGraph(u8, { mapName: "review_map" });
    const hurt = g.liveEntries.find((e) => e.entryId === "15");
    assert.ok(hurt);
    assert.deepEqual(hurt.enablerEntryIds, ["12"], "Disable button #13 must NOT be treated as an enabler");

    const dossier = buildMapMechanismDossier(vmf, { mapName: "review_map" });
    const allCids = dossier.summary.map((c) => c.componentId);

    // 1) Self-declared plan.deadLeftovers, empty preDeclaredWaivers reason, wrong map, and substring "1200u" false match must ALL fail
    const tampered = validatePlaybookPlan({
      plan: {
        schema: PLAYBOOK_PLAN_SCHEMA,
        map: "other_map",
        deadLeftovers: [allCids[0]],
        preDeclaredWaivers: [{ entryId: "999", reason: "   " }],
        playbooks: allCids.map((cid, idx) => ({
          id: `PB_${idx + 1}`,
          name: `Unit ${cid}`,
          roomOrUnit: `room_${idx + 1}`,
          componentIds: [cid],
          stateMachinePhases: ["walk 1200u across arena"], // must NOT match entryId "12"
        })),
      },
      dossier,
      ioGraph: g,
      deadLeftovers: [],
      expectedMapName: "review_map",
    });
    assert.equal(tampered.ok, false);
    assert.ok(tampered.errors.some((e) => e.includes("Plan map mismatch")));
    assert.ok(tampered.errors.some((e) => e.includes("unverified deadLeftover")));
    assert.ok(tampered.errors.some((e) => e.includes("missing a non-empty reason")));
    assert.ok(tampered.errors.some((e) => e.includes("precondition")));

    // 2) >1200u components coupled via sink `nodeId` (btn #20 -> remote_tp #21) do NOT require mergeReason
    const ctrlComp = g.liveEntries.find((e) => e.entryId === "20")?.componentId;
    const tpComp = g.liveEntries.find((e) => e.entryId === "21")?.componentId;
    if (ctrlComp && tpComp && ctrlComp !== tpComp) {
      const rest = allCids.filter((c) => c !== ctrlComp && c !== tpComp);
      const sinkCoupledPlan = validatePlaybookPlan({
        plan: {
          schema: PLAYBOOK_PLAN_SCHEMA,
          map: "review_map",
          playbooks: [
            {
              id: "PB_coupled",
              name: "Remote Control + Teleport",
              roomOrUnit: "remote_pair",
              componentIds: [ctrlComp, tpComp],
              stateMachinePhases: ["press remote_ctrl_btn", "walk remote_tp"],
            },
            ...rest.map((cid, i) => ({
              id: `PB_rest_${i}`,
              name: `Rest ${cid}`,
              roomOrUnit: `rest_${i}`,
              componentIds: [cid],
              preconditions: [{ entryId: "15", enablerEntryId: "12" }],
              stateMachinePhases: ["press #12", "test #15"],
            })),
          ],
        },
        dossier,
        ioGraph: g,
        expectedMapName: "review_map",
      });
      assert.equal(sinkCoupledPlan.ok, true, `sink-coupled >1200u pair should pass without mergeReason: ${sinkCoupledPlan.errors.join("; ")}`);
    }
  });
});
