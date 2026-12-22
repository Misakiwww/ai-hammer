import test from "node:test";
import assert from "node:assert/strict";
import { ensureHdrTonemapController } from "../src/source-compat-migrator.mjs";

test("ensureHdrTonemapController injects dim-map tonemap before cameras block", () => {
  const vmf = [
    "world { \"id\" \"1\" }",
    "entity",
    "{",
    "\t\"id\" \"10\"",
    "\t\"classname\" \"info_player_terrorist\"",
    "\t\"origin\" \"128 256 64\"",
    "}",
    "entity",
    "{",
    "\t\"id\" \"11\"",
    "\t\"classname\" \"light\"",
    "\t\"_light\" \"255 255 255 70\"",
    "}",
    "cameras",
    "{",
    "\t\"activecamera\" \"-1\"",
    "}",
  ].join("\n");
  const res = ensureHdrTonemapController(vmf);
  assert.equal(res.injected, true);
  assert.equal(res.p50, 70);
  assert.equal(res.expMin, "1.0");
  assert.equal(res.expMax, "1.25");
  assert.match(res.vmfText, /"classname" "env_tonemap_controller"/);
  assert.match(res.vmfText, /"targetname" "ai_hammer_tonemap"/);
  assert.match(res.vmfText, /"origin" "128 256 64"/);
  assert.ok(res.vmfText.indexOf("ai_hammer_tonemap") < res.vmfText.indexOf("cameras"));
  // Idempotent on second pass
  const res2 = ensureHdrTonemapController(res.vmfText);
  assert.equal(res2.injected, false);
  assert.equal(res2.vmfText, res.vmfText);
});

test("ensureHdrTonemapController uses bright-map exposure band when p50 >= 100", () => {
  const vmf = [
    "entity",
    "{",
    "\t\"id\" \"5\"",
    "\t\"classname\" \"light\"",
    "\t\"_light\" \"255 255 255 200\"",
    "}",
  ].join("\n");
  const res = ensureHdrTonemapController(vmf);
  assert.equal(res.injected, true);
  assert.equal(res.p50, 200);
  assert.equal(res.expMin, "0.85");
  assert.equal(res.expMax, "1.15");
  assert.match(res.vmfText, /SetAutoExposureMin,0\.85/);
  assert.match(res.vmfText, /SetAutoExposureMax,1\.15/);
});
