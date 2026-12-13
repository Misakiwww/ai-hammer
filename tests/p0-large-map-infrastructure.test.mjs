import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { MAX_VMF_BYTES, digest, parseVmf } from "../src/vmf-lossless.mjs";
import { MapDocument, MAX_DOCUMENT_BYTES } from "../src/core/document.mjs";
import { HammerSession } from "../src/app/hammer-session.mjs";
import { createAssetSource, resolveSourceAsset } from "../src/source-asset-resolve.mjs";
import { cropVmfToCordon } from "../src/cordon-compile-bridge.mjs";
import { inspectLargeMapPerf, verifyModificationContract } from "../src/large-map-contract.mjs";

function makeSampleMap({
  parentedDoorProp = true,
  animatedProp = true,
  dispDist = "4",
  includeSpawn = true,
  includeIo = true,
} = {}) {
  const ents = [];
  if (includeSpawn) {
    ents.push(`entity\n{\n\t"id" "100"\n\t"classname" "info_player_start"\n\t"origin" "0 0 16"\n}`);
  }
  ents.push(`entity\n{\n\t"id" "101"\n\t"classname" "func_door_rotating"\n\t"targetname" "bank_vault_door"\n\t"origin" "64 0 32"\n${includeIo ? '\tconnections\n\t{\n\t\t"OnOpen" "alarm_bell,PlaySound,,0,-1"\n\t}\n' : ''}}`);
  ents.push(`entity\n{\n\t"id" "102"\n\t"classname" "ambient_generic"\n\t"targetname" "alarm_bell"\n\t"origin" "64 0 96"\n}`);
  // Parented prop_dynamic (no targetname! must still be protected!)
  ents.push(`entity\n{\n\t"id" "103"\n\t"classname" "${parentedDoorProp ? "prop_dynamic" : "prop_static"}"\n\t"parentname" "bank_vault_door"\n\t"model" "models/props/door_panel.mdl"\n\t"origin" "64 0 32"\n}`);
  // Animated prop_dynamic (no targetname, no parentname! must still be protected!)
  ents.push(`entity\n{\n\t"id" "104"\n\t"classname" "${animatedProp ? "prop_dynamic" : "prop_static"}"\n\t"DefaultAnim" "idle_spin"\n\t"model" "models/props/fan.mdl"\n\t"origin" "0 64 96"\n}`);
  // Pure decorative prop_dynamic (safe to convert to prop_static)
  ents.push(`entity\n{\n\t"id" "105"\n\t"classname" "prop_dynamic"\n\t"model" "models/props/plant.mdl"\n\t"origin" "-64 0 0"\n}`);
  // Static prop without fade
  ents.push(`entity\n{\n\t"id" "106"\n\t"classname" "prop_static"\n\t"model" "models/props/chair.mdl"\n\t"fademaxdist" "0"\n\t"origin" "32 32 0"\n}`);
  // Remote 3D skybox camera (must be excluded by Cordon crop!)
  ents.push(`entity\n{\n\t"id" "107"\n\t"classname" "sky_camera"\n\t"origin" "0 0 -7040"\n\t"scale" "16"\n}`);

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
\t"skyname" "sky_day01_01"
\tsolid
\t{
\t\t"id" "10"
\t\tside
\t\t{
\t\t\t"id" "10"
\t\t\t"plane" "(-128 128 0) (128 128 0) (128 -128 0)"
\t\t\t"material" "CONCRETE/CONCRETEFLOOR001A"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 -1 0 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t\tdispinfo
\t\t\t{
\t\t\t\t"power" "2"
\t\t\t\t"startposition" "[-128 -128 0]"
\t\t\t\tdistances
\t\t\t\t{
\t\t\t\t\t"row0" "0 ${dispDist} 0 0 0"
\t\t\t\t}
\t\t\t}
\t\t}
\t\tside
\t\t{
\t\t\t"id" "11"
\t\t\t"plane" "(-128 -128 -16) (128 -128 -16) (128 128 -16)"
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
\t\t\t"plane" "(-128 128 0) (-128 -128 0) (-128 -128 -16)"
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
\t\t\t"plane" "(128 128 -16) (128 -128 -16) (128 -128 0)"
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
\t\t\t"plane" "(128 128 0) (-128 128 0) (-128 128 -16)"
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
\t\t\t"plane" "(128 -128 -16) (-128 -128 -16) (-128 -128 0)"
\t\t\t"material" "TOOLS/TOOLSNODRAW"
\t\t\t"uaxis" "[1 0 0 0] 0.25"
\t\t\t"vaxis" "[0 0 -1 0] 0.25"
\t\t\t"rotation" "0"
\t\t\t"lightmapscale" "16"
\t\t\t"smoothing_groups" "0"
\t\t}
\t}
}
${ents.join("\n")}
`;
}

test("P0.1: VMF & Document byte ceilings raised to 128 MiB and Valve Hammer separate object/face ID namespaces open losslessly", () => {
  assert.equal(MAX_VMF_BYTES, 128 * 1024 * 1024);
  assert.equal(MAX_DOCUMENT_BYTES, 128 * 1024 * 1024);

  // Sample map intentionally has solid id=10 AND side id=10 (valid Valve Hammer separate counters!)
  const vmf = makeSampleMap();
  const doc = MapDocument.fromVmfText(vmf);
  assert.equal(doc.toVmfText(), vmf);
  // Duplicate side IDs inside face namespace MUST still be refused (STR_40012)
  const dupFace = vmf.replace('"id" "11"', '"id" "10"');
  assert.throws(() => MapDocument.fromVmfText(dupFace), /ID_DUPLICATE/);
});

test("P0.3: cropVmfToCordon builds sealed 6-wall skybox shell, keeps dispinfo, excludes remote sky_camera", () => {
  const vmf = Buffer.from(makeSampleMap(), "utf8");
  const cropped = cropVmfToCordon(vmf, { min: [-256, -256, -64], max: [256, 256, 256] });
  assert.equal(cropped.stats.keptWorldSolids, 1);
  assert.equal(cropped.stats.shellSolids, 6);
  assert.equal(cropped.stats.keptDisplacements, 1);
  assert.equal(cropped.stats.injectedSpawn, false);
  const parsed = parseVmf(cropped.bytes);
  assert.equal(parsed.entities.some((e) => e.children.some((c) => c.key === "classname" && c.value === "sky_camera")), false);
  assert.ok(parsed.text.includes("TOOLS/TOOLSSKYBOX"));
  assert.ok(parsed.text.includes('"skyname" "painted"'));
});

test("P0.4: No-Regression Modification Contract passes safe edits and blocks parentname/anim/IO/disp/gameplay regressions", () => {
  const base = Buffer.from(makeSampleMap(), "utf8");

  // 1. Safe downgrade of pure decorative prop_dynamic (id 105) -> prop_static MUST PASS
  const safeEdit = Buffer.from(
    makeSampleMap().replace(
      `"id" "105"\n\t"classname" "prop_dynamic"`,
      `"id" "105"\n\t"classname" "prop_static"`
    ),
    "utf8"
  );
  const passRes = verifyModificationContract(base, safeEdit);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.verdict, "PASS");
  assert.equal(passRes.deltas.runtimeEdictEstimate, -1);

  // 2. Downgrading parented door panel (id 103) MUST BE BLOCKED
  const badParent = Buffer.from(makeSampleMap({ parentedDoorProp: false }), "utf8");
  const rParent = verifyModificationContract(base, badParent);
  assert.equal(rParent.ok, false);
  assert.ok(rParent.violations.some((v) => v.code === "PROTECTED_ENTITY_DOWNGRADED" && v.detail.includes("parentname")));

  // 3. Downgrading animated prop (id 104) MUST BE BLOCKED
  const badAnim = Buffer.from(makeSampleMap({ animatedProp: false }), "utf8");
  const rAnim = verifyModificationContract(base, badAnim);
  assert.equal(rAnim.ok, false);
  assert.ok(rAnim.violations.some((v) => v.code === "PROTECTED_ENTITY_DOWNGRADED" && v.detail.includes("DefaultAnim")));

  // 4. Losing I/O connection MUST BE BLOCKED
  const badIo = Buffer.from(makeSampleMap({ includeIo: false }), "utf8");
  const rIo = verifyModificationContract(base, badIo);
  assert.equal(rIo.ok, false);
  assert.ok(rIo.violations.some((v) => v.code === "IO_OUTPUT_LOST"));

  // 5. Drifting displacement data MUST BE BLOCKED
  const badDisp = Buffer.from(makeSampleMap({ dispDist: "99" }), "utf8");
  const rDisp = verifyModificationContract(base, badDisp);
  assert.equal(rDisp.ok, false);
  assert.ok(rDisp.violations.some((v) => v.code === "DISPLACEMENT_DRIFT"));

  // 6. Deleting spawn MUST BE BLOCKED
  const badSpawn = Buffer.from(makeSampleMap({ includeSpawn: false }), "utf8");
  const rSpawn = verifyModificationContract(base, badSpawn);
  assert.equal(rSpawn.ok, false);
  assert.ok(rSpawn.violations.some((v) => v.code === "GAMEPLAY_ENTITY_LOST"));
});

test("P0.4: ai-hammer session exposes inspect.check op:perf, op:contract, and compile.map cordon dry-run", () => {
  const dir = mkdtempSync(join(tmpdir(), "p0-hammer-test-"));
  try {
    const vmfPath = join(dir, "sample.vmf");
    writeFileSync(vmfPath, makeSampleMap(), "utf8");
    const session = HammerSession.open(vmfPath, { allowNativeCompiler: false });

    const perfRes = session.exec("inspect.check", { op: "perf" });
    assert.equal(perfRes.ok, true);
    assert.equal(perfRes.result.perf.vmf.solids.total, 1);
    assert.equal(perfRes.result.perf.vmf.solids.displacementSolids, 1);
    assert.equal(perfRes.result.perf.vmf.solids.vbspBrushEstimate, 0);
    assert.equal(perfRes.result.perf.vmf.propDynamic.hasParent, 1);
    assert.equal(perfRes.result.perf.vmf.propDynamic.hasAnim, 1);
    assert.equal(perfRes.result.perf.vmf.propDynamic.safeStaticCandidates, 1);

    const contractRes = session.exec("inspect.check", { op: "contract", baselineVmfPath: vmfPath });
    assert.equal(contractRes.ok, true);
    assert.equal(contractRes.result.contract.verdict, "PASS");

    const cordonRes = session.exec("compile.map", {
      execute: false,
      cordon: { min: [-256, -256, -64], max: [256, 256, 256] },
    });
    assert.equal(cordonRes.ok, true);
    assert.equal(cordonRes.result.cordonPlan.stats.shellSolids, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
