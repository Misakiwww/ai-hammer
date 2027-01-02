import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyFiveTierStaticPropPolicy,
  buildMdlBboxMapFromDirs,
  optimizeDynamicLightsAndSpotlights,
  sanitizeServerCrashHazards,
} from "../src/map-root-optimizer.mjs";
const TRIAGE_URL = new URL("../../../Ported-Maps/triage-map-integrity.mjs", import.meta.url);
let triageMapIntegrity = null;
if (fs.existsSync(TRIAGE_URL)) {
  const mod = await import(TRIAGE_URL.href);
  triageMapIntegrity = mod.triageMapIntegrity;
}

const SAMPLE_VMF_HAZARDS_AND_SPOTLIGHTS = `versioninfo
{
\t"editorversion" "400"
\t"mapversion" "1"
}
world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "10"
\t"classname" "point_servercommand"
\t"targetname" "srv_cmd"
\t"origin" "0 0 64"
}
entity
{
\t"id" "11"
\t"classname" "logic_auto"
\t"origin" "0 0 64"
\tconnections
\t{
\t\t"OnMapSpawn" "srv_cmd,Command,phys_pushscale 750,0,-1"
\t\t"OnMapSpawn" "srv_cmd,Command,sv_airaccelerate 10000,0,-1"
\t\t"OnMapSpawn" "srv_cmd,Command,say Welcome to Jailbreak,1,-1"
\t}
}
entity
{
\t"id" "20"
\t"classname" "func_physbox"
\t"targetname" "car_root"
\t"origin" "100 0 64"
}
entity
{
\t"id" "21"
\t"classname" "func_breakable"
\t"targetname" "car_bumper"
\t"parentname" "car_root"
\t"origin" "120 0 64"
\tconnections
\t{
\t\t"OnBreak" "car_root,Kill,,0,-1"
\t}
}
entity
{
\t"id" "30"
\t"classname" "point_template"
\t"targetname" "rocket_tpl"
\t"Template01" "rocket_body"
\t"Template02" "rocket_thruster"
\t"origin" "200 0 64"
}
entity
{
\t"id" "31"
\t"classname" "func_physbox"
\t"targetname" "rocket_body"
\t"origin" "200 0 64"
\tconnections
\t{
\t\t"OnBreak" "!self,Kill,,0,-1"
\t}
}
entity
{
\t"id" "32"
\t"classname" "phys_thruster"
\t"targetname" "rocket_thruster"
\t"parentname" "rocket_body"
\t"origin" "200 0 64"
}
entity
{
\t"id" "40"
\t"classname" "env_entity_maker"
\t"targetname" "rocket_maker"
\t"EntityTemplate" "rocket_tpl"
\t"origin" "250 0 64"
}
entity
{
\t"id" "41"
\t"classname" "func_button"
\t"targetname" "btn_spam_spawner"
\t"wait" "0.2"
\t"origin" "260 0 64"
\tconnections
\t{
\t\t"OnPressed" "rocket_maker,ForceSpawn,,0,-1"
\t}
}
entity
{
\t"id" "42"
\t"classname" "func_button"
\t"targetname" "btn_once_spawner"
\t"wait" "-1"
\t"origin" "280 0 64"
\tconnections
\t{
\t\t"OnPressed" "rocket_maker,ForceSpawn,,0,-1"
\t}
}
entity
{
\t"id" "50"
\t"classname" "point_spotlight"
\t"targetname" "spot_tower_1"
\t"spawnflags" "1"
\t"origin" "300 0 256"
\tconnections
\t{
\t\t"OnLightOn" "spot_tower_1,LightOn,,0,-1"
\t}
}
entity
{
\t"id" "51"
\t"classname" "point_spotlight"
\t"targetname" "spot_tower_2"
\t"spawnflags" "3"
\t"origin" "340 0 256"
}
entity
{
\t"id" "52"
\t"classname" "light_dynamic"
\t"origin" "380 0 256"
}
`;

test("sanitizeServerCrashHazards remediates all 4 crash/edict hazard classes while preserving safe IO", () => {
  const res = sanitizeServerCrashHazards(SAMPLE_VMF_HAZARDS_AND_SPOTLIGHTS);
  const out = Buffer.from(res.bytes).toString("utf8");

  assert.equal(res.stats.dangerousServerCmdsStripped, 2);
  assert.equal(res.stats.sameFrameAncestorKillsDelayed, 1);
  assert.equal(res.stats.templateParentKillsUpgraded, 1);
  assert.equal(res.stats.spawnerButtonsThrottled, 1);
  assert.equal(res.stats.totalRemediations, 5);

  // 1) Dangerous cvars stripped, harmless say preserved
  assert.doesNotMatch(out, /phys_pushscale/i);
  assert.doesNotMatch(out, /sv_airaccelerate/i);
  assert.match(out, /say Welcome to Jailbreak/);

  // 2) Child killing parent gets >= 0.05s unwind delay
  assert.match(out, /"OnBreak"\s+"car_root,Kill,,0\.05,-1"/);

  // 3) point_template parent with child upgrades !self,Kill -> KillHierarchy (>= 0.02s)
  assert.match(out, /"OnBreak"\s+"!self,KillHierarchy,,0\.02,-1"/);

  // 4) Explicit 0 <= wait < 1 spawner button throttled to 2, while wait -1 single-use button is untouched
  assert.match(out, /"targetname"\s+"btn_spam_spawner"[\s\S]*?"wait"\s+"2"/);
  assert.match(out, /"targetname"\s+"btn_once_spawner"[\s\S]*?"wait"\s+"-1"/);

  // Idempotent on second pass
  const res2 = sanitizeServerCrashHazards(out);
  assert.equal(res2.stats.totalRemediations, 0);
});

test("optimizeDynamicLightsAndSpotlights sets No Dynamic Light bit (2) idempotently and preserves IO", () => {
  const res = optimizeDynamicLightsAndSpotlights(SAMPLE_VMF_HAZARDS_AND_SPOTLIGHTS);
  const out = Buffer.from(res.bytes).toString("utf8");

  assert.equal(res.stats.totalSpotlights, 2);
  assert.equal(res.stats.spotlightsNoDynAdded, 1);
  assert.equal(res.stats.lightDynamicsFound, 1);

  // spot_tower_1 had spawnflags 1 -> 1 | 2 = 3; IO preserved
  assert.match(out, /"targetname"\s+"spot_tower_1"\r?\n\t"spawnflags"\s+"3"/);
  assert.match(out, /"OnLightOn"\s+"spot_tower_1,LightOn,,0,-1"/);

  // Idempotent on second pass
  const res2 = optimizeDynamicLightsAndSpotlights(out);
  assert.equal(res2.stats.spotlightsNoDynAdded, 0);
});

test("buildMdlBboxMapFromDirs parses IDST header bbox and feeds applyFiveTierStaticPropPolicy", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-mdl-bbox-"));
  try {
    const mdlPath = path.join(tmpDir, "models", "props", "small_crate.mdl");
    fs.mkdirSync(path.dirname(mdlPath), { recursive: true });
    const hdr = Buffer.alloc(160);
    hdr.write("IDST", 0, "ascii");
    // Hull min (-10, -10, 0) to max (10, 10, 20) -> diag = sqrt(400+400+400) ~= 34.6 (T1 < 40)
    hdr.writeFloatLE(-10, 104); hdr.writeFloatLE(-10, 108); hdr.writeFloatLE(0, 112);
    hdr.writeFloatLE(10, 116); hdr.writeFloatLE(10, 120); hdr.writeFloatLE(20, 124);
    hdr.writeUInt32LE(0x10, 152); // STUDIOHDR_FLAGS_STATIC_PROP
    fs.writeFileSync(mdlPath, hdr);

    const bboxMap = buildMdlBboxMapFromDirs([tmpDir]);
    const info = bboxMap.get("models/props/small_crate.mdl");
    assert.ok(info);
    assert.equal(info.isStaticProp, true);
    assert.ok(info.diag > 34 && info.diag < 35);

    const vmf = `world\n{\n\t"id" "1"\n\t"classname" "worldspawn"\n}\nentity\n{\n\t"id" "2"\n\t"classname" "prop_static"\n\t"model" "models/props/small_crate.mdl"\n\t"origin" "0 0 0"\n}\n`;
    const opt = applyFiveTierStaticPropPolicy(vmf, bboxMap);
    assert.equal(opt.stats.fadeAssigned, 1);
    assert.equal(opt.stats.shadowsDisabled, 1);
    assert.equal(opt.stats.byTier.T1, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("triageMapIntegrity distinguishes LIVE_MISSING_DEST vs DEAD_OFFMAP_LEFTOVER and V0/V1/V2 scripts", (t) => {
  if (!triageMapIntegrity) {
    t.skip("external Ported-Maps/triage-map-integrity.mjs not present in standalone checkout");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-hammer-triage-"));
  try {
    const vscriptDir = path.join(tmpDir, "assets", "scripts", "vscripts", "demo");
    fs.mkdirSync(vscriptDir, { recursive: true });
    fs.writeFileSync(path.join(vscriptDir, "dead_unused.nut"), "// unused\nfunction Foo() {}\n", "utf8");
    fs.writeFileSync(path.join(vscriptDir, "simple_pick.nut"), "function Pick() {\n  local r = RandomInt(1, 3);\n  EntFire(\"door_\" + r, \"Open\", \"\", 0);\n}\n", "utf8");
    const bigLines = Array.from({ length: 165 }, (_, i) => `local v${i} = ${i};`).join("\n");
    fs.writeFileSync(path.join(vscriptDir, "complex_boss.nut"), `function StartBoss() {\n${bigLines}\n}\n`, "utf8");

    const vmf = `world
{
\t"id" "1"
\t"classname" "worldspawn"
}
entity
{
\t"id" "2"
\t"classname" "info_player_terrorist"
\t"origin" "0 0 64"
}
entity
{
\t"id" "3"
\t"classname" "trigger_teleport"
\t"targetname" "tp_live"
\t"target" "missing_dest_live"
\t"origin" "128 0 64"
}
entity
{
\t"id" "4"
\t"classname" "trigger_teleport"
\t"targetname" "tp_dead"
\t"target" "missing_dest_dead"
\t"StartDisabled" "1"
\t"origin" "9999 9999 -9999"
}
entity
{
\t"id" "5"
\t"classname" "logic_script"
\t"targetname" "scr_pick"
\t"vscripts" "demo/simple_pick.nut"
\t"origin" "0 0 64"
}
entity
{
\t"id" "6"
\t"classname" "logic_script"
\t"targetname" "scr_boss"
\t"vscripts" "demo/complex_boss.nut"
\t"origin" "0 0 64"
}
entity
{
\t"id" "7"
\t"classname" "func_button"
\t"targetname" "btn_start"
\t"origin" "64 0 64"
\tconnections
\t{
\t\t"OnPressed" "scr_pick,RunScriptCode,Pick(),0,-1"
\t\t"OnPressed" "scr_boss,RunScriptCode,StartBoss(),0,-1"
\t}
}
`;
    fs.writeFileSync(path.join(tmpDir, "demo_map.vmf"), vmf, "utf8");

    const report = triageMapIntegrity({ mapDir: tmpDir, mapName: "demo_map" });
    assert.equal(report.teleports.liveMissingCount, 1);
    assert.equal(report.teleports.deadLeftoverCount, 1);
    assert.equal(report.teleports.liveMissing[0].missingTarget, "missing_dest_live");
    assert.equal(report.teleports.deadLeftover[0].missingTarget, "missing_dest_dead");

    assert.equal(report.vscripts.counts.V0_DEAD_UNREFERENCED, 1);
    assert.equal(report.vscripts.counts.V1_DECLARATIVE_PORTABLE, 1);
    assert.equal(report.vscripts.counts.V2_COMPLEX_CUSTOM, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
