/**
 * HB-047B evidence: the AI-Hammer application layer as one working piece of
 * software, not nine modules plus a wrapper.
 *
 * Every test here drives the *public* entry points a real AI agent would use:
 * `HammerSession` + the 18 commands, the MCP server over injected streams, and
 * `runCli` with injected stdio. There is no `spawn`, no browser, no
 * `vbsp`/`vvis`/`vrad` and no dependence on an installed game: the environment
 * doctor is allowed to report BLOCKED, because a blocked dependency is a fact
 * about the machine, not a reason to skip a test.
 *
 * Scratch files go to the OS temp directory and are removed on exit; the
 * repository's own `tmp/` is asserted unchanged, which is the "zero residue"
 * requirement stated as an observation rather than a promise.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {PassThrough} from "node:stream";
import {HammerSession, SESSION_SCHEMA} from "../src/app/hammer-session.mjs";
import {resolveGameSubpath} from "../src/steam-paths.mjs";
import {AI_COMMANDS, COMMAND_NAMES, CommandError, formatSelfHealingError,
  getCommandHelp, listCommands, validateCommandInput} from "../src/app/ai-commands.mjs";
import {MCP_PROTOCOL_VERSIONS, MCP_TOOLS, SERVER_INFO, createMcpServer}
  from "../src/app/mcp-server.mjs";
import {resolveTargets} from "../src/core/surface.mjs";
import {runCli} from "../bin/ai-hammer.mjs";
import * as sdk from "../src/index.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const REPO_TMP = join(ROOT, "tmp");

/* ============================================================ scratch dirs */

const scratchRoots = [];
const scratch = (label) => {
  const dir = mkdtempSync(join(tmpdir(), "hb047b-" + label + "-"));
  scratchRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of scratchRoots) rmSync(dir, {recursive: true, force: true});
});

const repoTmpBefore = existsSync(REPO_TMP)
  ? readdirSync(REPO_TMP).sort().join("|") : "<absent>";

/* ============================================================== helpers */

const failWith = (outcome, code) => {
  assert.equal(outcome.ok, false, "expected a refusal, received " + JSON.stringify(outcome).slice(0, 300));
  assert.equal(outcome.code, code, "expected code " + code + ", received " + outcome.code);
  return outcome;
};

/** Read the IHDR of the PNGs this software writes (8-bit RGBA). */
function readPngHeader(path) {
  const png = readFileSync(path);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10],
    "output must carry the PNG signature");
  return {width: png.readUInt32BE(16), height: png.readUInt32BE(20),
    depth: png[24], colorType: png[25], bytes: png.length};
}

/* Streams for the MCP test: a real `PassThrough` on the input side (so the
 * server's readline loop is genuinely exercised) and a capturing `write` sink on
 * the output side (so frames can be asserted without waiting on a pipe). */
function outputSink() {
  const chunks = [];
  return {
    chunks,
    write(chunk) { chunks.push(String(chunk)); return true; },
    frames() {
      return chunks.join("").split("\n").filter((line) => line.length)
        .map((line) => JSON.parse(line));
    }
  };
}

const settle = async (predicate, {label = "condition", timeout = 2000} = {}) => {
  const started = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - started > timeout) {
      throw new Error("Timed out waiting for " + label);
    }
    await new Promise((done) => setTimeout(done, 5));
  }
};

/* ============================================ 1. the 18 command surface */

test("the catalogue is exactly the 18 orthogonal commands, each self-describing", () => {
  const expected = ["doc.info", "doc.checkpoint", "assets.materials",
    "assets.contact_sheet", "assets.model", "geo.primitive", "geo.csg",
    "geo.construct", "surface.edit", "surface.detail", "entity.place",
    "entity.logic", "org.transform", "org.structure", "inspect.check",
    "compile.map", "viewport.render", "system.doctor"];
  assert.deepEqual([...COMMAND_NAMES].sort(), [...expected].sort());
  assert.equal(AI_COMMANDS.length, 18);

  for (const command of AI_COMMANDS) {
    assert.equal(typeof command.title, "string");
    assert.ok(command.title.length > 3, command.name + " needs a title");
    assert.ok(command.summary.length > 20, command.name + " needs a real summary");
    assert.equal(command.inputSchema.type, "object");
    assert.ok(command.inputSchema.properties,
      command.name + " must publish properties");
    assert.equal(typeof command.mutates, "boolean");
    // An example must itself be valid: the documentation cannot be a lie.
    const validation = validateCommandInput(command.name, command.example);
    assert.deepEqual(validation, {ok: true, value: command.example},
      command.name + " example does not validate: " + JSON.stringify(validation));
  }
});

test("help is complete for the whole catalogue and for one command", () => {
  const all = getCommandHelp();
  assert.equal(all.commandCount, 18);
  assert.equal(all.commands.length, 18);

  const one = getCommandHelp("geo.csg");
  assert.equal(one.ok, true);
  assert.equal(one.command.name, "geo.csg");
  assert.deepEqual(one.command.inputSchema.required, ["op"]);
  assert.ok(one.command.example.op, "the example must show a real call");

  const missing = getCommandHelp("geo.nope");
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "COMMAND_UNKNOWN");
  assert.ok(missing.suggestions.length);
  assert.ok(missing.commands.includes("geo.primitive"));

  // The catalogue never leaks handler code to a caller.
  assert.equal(JSON.stringify(listCommands()).includes("handler"), false);
});

test("input validation names the field, the expectation and the fix", () => {
  const bad = validateCommandInput("geo.primitive",
    {kind: "sphere", bounds: {min: [0, 0, 0], max: [1, 1, 1]}});
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "INPUT_INVALID");
  assert.equal(bad.field, "params.kind");
  assert.match(bad.expected, /block/);
  assert.ok(bad.suggestions.length);

  const missing = validateCommandInput("geo.primitive", {kind: "block"});
  assert.equal(missing.field, "params.bounds");
  assert.equal(missing.expected, "required");

  const extra = validateCommandInput("doc.info", {nonsense: 1});
  assert.equal(extra.ok, false);
  assert.equal(extra.field, "params.nonsense");

  // A refusal from a kernel is normalised into the same shape.
  const healing = formatSelfHealingError(
    new CommandError("ENTITY_NOT_FOUND", "No entity with id 99"), "entity.logic");
  assert.equal(healing.ok, false);
  assert.equal(healing.command, "entity.logic");
  assert.equal(healing.code, "ENTITY_NOT_FOUND");
  assert.match(healing.message, /^No entity/);
  assert.ok(healing.suggestions.length);
  assert.ok(healing.autoFixCommand);
});

/* ================================= 2. one real map, built only by commands */

test("a whole room is authored through the 18 commands alone and round-trips", () => {
  const dir = scratch("room");
  const session = HammerSession.create({skyname: "sky_day01_01", workDir: dir,
    allowNativeCompiler: false});
  assert.equal(session.revision, 0);
  assert.equal(session.doc.info().brushCount, 0);

  // --- shell: floor, four walls, ceiling, all world geometry ----------------
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-512, -512, 0], max: [512, 512, 16]}});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-512, -512, 16], max: [512, -496, 272]}});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-512, 496, 16], max: [512, 512, 272]}});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-512, -496, 16], max: [-496, 496, 272]}});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [496, -496, 16], max: [512, 496, 272]}});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-512, -512, 272], max: [512, 512, 288]}});
  assert.equal(session.doc.info().brushCount, 6);

  // --- a real door opening in the north wall, frame as func_detail ----------
  const door = session.exec("geo.construct", {kind: "wall_aperture", spec: {
    bounds: {min: [-512, -512, 16], max: [512, -496, 272]},
    axis: "x", min: -48, max: 48, bottom: 16, top: 128, frame: true}});
  assert.equal(door.ok, true);
  const doorAssembly = door.result.assembly;
  assert.equal(doorAssembly.kind, "wall_aperture");
  assert.ok(doorAssembly.worldPieceCount >= 3, "sill, lintel and jambs are world brushes");
  assert.ok(doorAssembly.detailSolidIds.length > 0, "the frame must be func_detail");
  const counts = session.doc.info().nodeCounts;
  assert.ok(counts.entity >= 1, "the frame created a func_detail entity");

  // --- a window in the west wall, glass as detail --------------------------
  const window = session.exec("geo.construct", {kind: "wall_aperture", spec: {
    bounds: {min: [-512, -496, 16], max: [-496, 496, 272]},
    axis: "y", min: -160, max: 160, bottom: 96, top: 224, frame: true,
    glass: true}});
  assert.equal(window.ok, true);
  assert.equal(window.result.assembly.glass, true);

  // --- materials over every face, by explicit target descriptor ------------
  const material = session.exec("surface.edit", {op: "material",
    targets: {all: true}, material: "PLASTER/PLASTERWALL017A"});
  assert.equal(material.ok, true);
  const applied = material.result.edit;
  assert.ok(applied.sha256.length === 64);
  assert.ok(applied.bytes instanceof Uint8Array);
  // A bytes-out kernel must be adopted, not ignored: the material has to be in
  // the live document, and the undo history has to have survived it.
  assert.equal(session.doc.info().materials.includes("PLASTER/PLASTERWALL017A"), true);
  assert.ok(session.undoDepth >= 7, "bytes-in/bytes-out edits stay undoable");

  const floor = session.exec("surface.edit", {op: "material",
    targets: {all: true, filter: {axis: "z"}},
    material: "CONCRETE/CONCRETEFLOOR021A"});
  assert.equal(floor.ok, true);

  const lightmap = session.exec("surface.edit", {op: "lightmap",
    targets: {all: true}, scale: 8});
  assert.equal(lightmap.ok, true);

  // --- semantics: a sofa placed against a wall, facing into the room -------
  const prop = session.exec("entity.place", {mode: "semantic",
    model: "models/props/cs_office/sofa.mdl",
    modelInfo: {hullMin: [-24, -60, 0], hullMax: [24, 60, 32], frontAxis: "+x"},
    supportZ: 16, backAgainst: {axis: "y", coord: 496, side: "max"}, wallGap: 1,
    roomBounds: {min: [-512, -512, 16], max: [512, 512, 272]}});
  assert.equal(prop.ok, true);
  const seated = prop.result.entity;
  assert.equal(seated.operation, "placePropSemantic");
  assert.equal(seated.yaw, 270,
    "a +x-front sofa against the +y wall faces -y, which Source yaws at 270");
  assert.equal(seated.origin[2], 16, "the hull floor lands on supportZ");

  // --- player start and a trigger, then a real I/O edge -------------------
  const spawn = session.exec("entity.place", {mode: "point",
    classname: "info_player_start", origin: [0, -256, 32], angles: [0, 90, 0]});
  assert.equal(spawn.ok, true);
  const spawnId = spawn.result.entity.entityId;

  const trigger = session.exec("entity.place", {mode: "point",
    classname: "logic_relay", origin: [0, 0, 64],
    keyvalues: {targetname: "room_ready"}});
  assert.equal(trigger.ok, true);
  const relayId = trigger.result.entity.entityId;

  const doorButton = session.exec("entity.place", {mode: "point",
    classname: "func_button", origin: [64, -480, 48],
    keyvalues: {targetname: "door_button"}});
  assert.equal(doorButton.ok, true);

  const wire = session.exec("entity.logic", {op: "connect", fromId: relayId,
    output: "OnTrigger", target: "door_button", input: "Press"});
  assert.equal(wire.ok, true);
  assert.equal(wire.result.logic.operation, "connectEntities");
  assert.equal(session.docText().includes("OnTrigger"), true);
  assert.equal(session.docText().includes("door_button,Press"), true);

  const graph = session.exec("entity.logic", {op: "graph", startId: relayId,
    mode: "connected"});
  assert.equal(graph.ok, true);
  assert.ok(graph.result.logic.entityIds.includes(String(doorButton.result.entity.entityId)));

  // --- a lighting rig with a legal 4-tuple and a real spot cone -----------
  const lighting = session.exec("entity.place", {mode: "lighting",
    environment: {origin: [0, 0, 280], angles: [0, 0, 0],
      color: [255, 240, 220], brightness: 220,
      ambient: [90, 110, 140], ambientBrightness: 24},
    lamps: [
      {origin: [128, 128, 240], color: [255, 232, 200], brightness: 320,
        fiftyPercentDistance: 256, zeroPercentDistance: 640},
      {classname: "light_spot", origin: [0, 0, 240], color: [255, 255, 255],
        brightness: 260, cone: 50, innerCone: 30, angles: [-90, 0, 0]}
    ],
    cubemaps: [{origin: [0, 0, 96], size: 128}]});
  assert.equal(lighting.ok, true);
  const rig = lighting.result.entity;
  assert.equal(rig.entityCount, 4);
  assert.ok(rig.environmentId);
  assert.equal(rig.cubemapIds.length, 1);

  // --- organization: group two entities, make a visgroup, transform -------
  const group = session.exec("org.structure", {op: "group",
    ids: [spawnId, relayId], name: "spawn_and_relay"});
  assert.equal(group.ok, true);
  assert.equal(group.result.structure.operation, "createGroup");
  assert.equal(group.result.structure.memberIds.length, 2);

  const visgroup = session.exec("org.structure", {op: "visgroup", name: "Lighting"});
  assert.equal(visgroup.ok, true);
  const visgroupId = visgroup.result.structure.visgroupId;

  const assign = session.exec("org.structure", {op: "assign_visgroup",
    ids: [String(rig.lampIds[0])], visgroupId});
  assert.equal(assign.ok, true);

  const moved = session.exec("org.transform", {op: "transform",
    ids: [spawnId], translate: [8, 0, 0], rotateZ: 90});
  assert.equal(moved.ok, true);
  assert.equal(moved.result.transform.entityIds[0], spawnId);

  // --- 23 official checks ------------------------------------------------
  const check = session.exec("inspect.check", {op: "check", checkSpatial: true});
  assert.equal(check.ok, true);
  const report = check.result.check;
  const checks = report.summary.checks;
  assert.equal(checks.length, 23, "the catalog is the 23 official rows");
  // Every row is accounted for. Two need content this checkout cannot supply
  // (a VPK index for material existence, an FGD for class keyvalue membership),
  // and the report must name them as skipped rather than quietly pass them.
  assert.equal(report.summary.checksRun + report.summary.checksSkipped.length, 23);
  const skippedCodes = report.summary.checksSkipped.map((entry) => entry.code).sort();
  assert.deepEqual(skippedCodes, ["INVALID_TEXTURE", "UNUSED_KEYVALUE"],
    "the only defensible skips are the two content-dependent rows");
  for (const row of report.summary.checksSkipped) {
    assert.ok(row.reason.length > 10, row.code + " must say why it did not run");
  }
  for (const row of checks) {
    assert.equal(typeof row.ran, "boolean");
    assert.equal(typeof row.issueCount, "number");
  }
  assert.equal(typeof report.summary.errors, "number");
  assert.equal(report.summary.brushCount, session.doc.info().brushCount);
  assert.equal(report.summary.entityCount, session.doc.info().entityCount);
  // A sealed room with a spawn must not report a leak or a missing spawn.
  assert.equal(report.summary.counts.some((row) => row.code === "NO_PLAYER_START"), false);

  // --- 2D orthographic snapshot: a real PNG of the real map --------------
  const pngPath = join(dir, "plan-xy.png");
  const view = session.exec("viewport.render", {plane: "xy", sliceZ: 64,
    width: 512, height: 512, outPath: pngPath});
  assert.equal(view.ok, true);
  assert.equal(view.result.view.outPath, resolve(pngPath));
  assert.ok(view.result.view.stats.worldBrushes >= 6);
  const png = readPngHeader(pngPath);
  assert.equal(png.width, 512);
  assert.equal(png.height, 512);
  assert.equal(png.depth, 8);
  assert.equal(png.colorType, 6);
  assert.ok(png.bytes > 2000, "a 512x512 plan is not a 20-byte stub");

  const section = session.exec("viewport.render", {plane: "xz", width: 384,
    height: 384, outPath: join(dir, "section-xz.png"), label: "section"});
  assert.equal(section.ok, true);
  assert.equal(readPngHeader(join(dir, "section-xz.png")).width, 384);

  // --- 3D viewport modes: cameras and a sandboxed dry run ----------------
  const cameras = session.exec("viewport.render", {mode: "auto_views"});
  assert.equal(cameras.ok, true);
  assert.equal(cameras.result.mode, "auto_views");
  assert.ok(cameras.result.cameras.count >= 9,
    "the review set covers the exterior, an aerial and every corner");
  assert.equal(Array.isArray(cameras.result.cameras.views), true);
  for (const camera of cameras.result.cameras.views) {
    assert.equal(typeof camera.id, "string");
    assert.ok(camera.eye || camera.from, "each camera must be placeable");
  }

  // --- compile planning is pure: no compiler process may start -----------
  const saved = session.save(join(dir, "room.vmf"));
  assert.ok(saved.bytes > 1000);
  const plan = session.exec("compile.map", {preset: "final-art"});
  assert.equal(plan.ok, true);
  assert.equal(plan.result.plan.preset.id, "final-art");
  assert.equal(plan.result.boundary.runsRealCompiler, false);
  assert.ok(plan.result.plan.stages.length === 3);
  // This session is sandboxed (`allowNativeCompiler:false`), so execute must
  // refuse by name instead of starting a compiler.
  failWith(session.exec("compile.map", {preset: "final-art", execute: true}),
    "COMPILE_LAUNCHER_MISSING");

  // --- doc.info reports session-owned history ---------------------------
  const info = session.exec("doc.info", {});
  assert.equal(info.ok, true);
  assert.equal(info.result.info.revision, session.revision);
  assert.equal(info.result.info.undoDepth, session.undoDepth);
  assert.equal(info.result.info.dirty, session.dirty);
  assert.equal(session.dirty, false, "save() clears dirty: the disk copy is current");

  // --- save, then reopen from disk and prove the bytes are the same -----
  const beforeText = session.docText();
  const reopened = HammerSession.open(join(dir, "room.vmf"), {workDir: dir});
  assert.equal(reopened.docText(), beforeText);
  assert.equal(reopened.doc.info().brushCount, session.doc.info().brushCount);
  assert.equal(reopened.doc.info().entityCount, session.doc.info().entityCount);
  assert.equal(reopened.dirty, false);
  assert.ok(reopened.doc.info().skyname === "sky_day01_01");
});

/* ============================ 2b. every command, on a real repository map */

const FIXTURE_VMF = join(ROOT, "fixtures/residential-living.vmf");
const CSS_VPK = resolveGameSubpath("Counter-Strike Source", "cstrike/cstrike_pak_dir.vpk");
const contentSkip = existsSync(CSS_VPK)
  ? false : "no installed Counter-Strike: Source VPK is shared with this checkout";

test("the remaining command verbs each perform their own job", () => {
  const dir = scratch("verbs");
  const session = HammerSession.open(FIXTURE_VMF, {workDir: dir});
  const fixtureBytes = readFileSync(FIXTURE_VMF, "utf8");
  const before = session.doc.info();
  assert.ok(before.brushCount >= 4, "the fixture must carry brushes");
  assert.ok(before.entityCount >= 4, "the fixture must carry entities");

  // geo.csg — hollow a brush into a legal shell of walls. The fixture's first
  // brush is a 16-unit floor, which cannot be hollowed 8 per side, so the test
  // makes its own shell-able volume rather than hollowing a slab into nothing.
  const hullSolid = session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-1500, -1500, 0], max: [-1100, -1100, 256]}}).result;
  const hollow = session.exec("geo.csg", {op: "hollow",
    solidId: hullSolid.primitive.solidId, wallThickness: 8});
  assert.equal(hollow.ok, true);
  assert.equal(hollow.result.csg.operation, "hollow");
  assert.ok(hollow.result.csg.wallCount >= 5, "a hollowed box is at least five walls");

  // geo.csg — clip one of those walls, keeping one side.
  const wall = hollow.result.csg.solidIds[0];
  const clip = session.exec("geo.csg", {op: "clip", solidId: wall,
    plane: [[0, 0, 0], [0, 1, 0], [0, 0, 1]], keep: "back"});
  assert.equal(clip.ok, true);
  assert.equal(clip.result.csg.operation, "clip");

  // geo.csg — tie to func_detail and move back to the world.
  const tie = session.exec("geo.csg", {op: "tie",
    solidIds: [clip.result.csg.solidIds[0]], classname: "func_detail"});
  assert.equal(tie.ok, true);
  assert.equal(tie.result.csg.operation, "tieToEntity");
  const moved = session.exec("geo.csg", {op: "move_to_world",
    entityId: tie.result.csg.entityId});
  assert.equal(moved.ok, true);
  assert.equal(moved.result.csg.operation, "moveToWorld");

  // geo.csg — carve a doorway through a wall with a cutter brush.
  const wallId = session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-1000, -1000, 0], max: [-900, -800, 128]}}).result;
  const cutter = session.exec("geo.primitive", {kind: "block",
    bounds: {min: [-960, -1000, 0], max: [-940, -900, 96]}}).result;
  const carve = session.exec("geo.csg", {op: "carve",
    targetIds: [wallId.primitive.solidId],
    cutterId: cutter.primitive.solidId});
  assert.equal(carve.ok, true);
  assert.equal(carve.result.csg.operation, "carve");
  assert.ok(carve.result.csg.pieceCount >= 1);

  // surface.detail — create a displacement on a real face, then paint it.
  const floorSide = surfaceFaces(session, {all: true, filter: {axis: "z"}})[0];
  assert.ok(floorSide, "the fixture has a horizontal face to displace");
  const displaced = session.exec("surface.detail", {op: "displacement.create",
    sideId: floorSide.sideId, power: 2, elevation: 0});
  assert.equal(displaced.ok, true);
  assert.equal(displaced.result.edit.operation, "create");
  const painted = session.exec("surface.detail", {op: "displacement.paint",
    sideId: floorSide.sideId, operation: "raise", amount: 4, row: 1, column: 1});
  assert.equal(painted.ok, true);
  assert.equal(painted.result.edit.operation, "paint");

  // org.transform — snap, align, flip and Paste Special, on two real props.
  if (session.doc.listEntities({classname: "prop_static"}).length < 2) {
    session.exec("entity.place", {mode: "point", classname: "prop_static",
      origin: [0, 0, 16], keyvalues: {model: "models/props/cs_office/sofa.mdl"}});
    session.exec("entity.place", {mode: "point", classname: "prop_static",
      origin: [96, 0, 16], keyvalues: {model: "models/props/cs_office/sofa.mdl"}});
  }
  const targets = session.doc.listEntities({classname: "prop_static"})
    .slice(0, 2).map((entity) => entity.entityId);
  assert.equal(targets.length, 2, "two props are needed for a selection transform");
  const snap = session.exec("org.transform", {op: "snap", ids: targets,
    gridSize: 16});
  assert.equal(snap.ok, true);
  const align = session.exec("org.transform", {op: "align", ids: targets,
    axis: "x", edge: "min"});
  assert.equal(align.ok, true);
  const flip = session.exec("org.transform", {op: "flip", ids: targets,
    axis: "x"});
  assert.equal(flip.ok, true);
  const array = session.exec("org.transform", {op: "paste_special",
    ids: [targets[0]], count: 2, offset: [64, 0, 0]});
  assert.equal(array.ok, true);
  assert.equal(array.result.transform.operation, "pasteSpecial");
  assert.ok(session.doc.info().entityCount >= 3);

  // org.structure — prefab round-trip through the command surface.
  const exported = session.exec("org.structure", {op: "prefab_export",
    ids: targets, name: "pair"});
  assert.equal(exported.ok, true);
  const prefabText = exported.result.structure.vmfText;
  assert.ok(prefabText.includes("entity"));
  const inserted = session.exec("org.structure", {op: "prefab_insert",
    prefabText, offset: [0, 512, 0]});
  assert.equal(inserted.ok, true);
  assert.equal(inserted.result.structure.entityCount, 2);
  const cordon = session.exec("org.structure", {op: "cordon", active: true,
    mins: [-1024, -1024, 0], maxs: [1024, 1024, 512]});
  assert.equal(cordon.ok, true);
  assert.equal(cordon.result.structure.operation, "setCordon");
  assert.ok(session.docText().includes("cordons"));

  // entity.place — a deterministic sprinkle and a path chain.
  const sprinkle = session.exec("entity.place", {mode: "sprinkle",
    bounds: {min: [-256, -256, 0], max: [256, 256, 0]}, surfaceZ: 16,
    count: 4, seed: 7, minSpacing: 32,
    templates: [{classname: "prop_static",
      keyvalues: {model: "models/props/de_inferno/chairantique.mdl"}}]});
  assert.equal(sprinkle.ok, true);
  assert.equal(sprinkle.result.entity.count, 4);
  const path = session.exec("entity.place", {mode: "path", baseName: "route",
    points: [[0, 0, 16], [128, 0, 16], [128, 128, 16]], closed: true});
  assert.equal(path.ok, true);
  assert.equal(path.result.entity.nodeCount, 3);
  assert.equal(path.result.entity.links.length, 3, "a closed path links every node");

  // entity.logic — walk the graph from a path node.
  const graph = session.exec("entity.logic", {op: "graph",
    startId: path.result.entity.entityIds[0], mode: "connected"});
  assert.equal(graph.ok, true);

  // inspect.check autofix: a real repair, applied through the byte path.
  const autofix = session.exec("inspect.check", {op: "autofix"});
  assert.equal(autofix.ok, true);
  assert.equal(typeof autofix.result.autofix.fixedCount, "number");
  assert.ok(session.doc.info().byteLength > 1000);

  // doc.checkpoint round trip on the real map.
  const cp = session.exec("doc.checkpoint", {label: "real-map"});
  assert.equal(cp.ok, true);
  const restored = session.exec("doc.checkpoint", {label: "real-map",
    restore: true});
  assert.equal(restored.ok, true);

  // system.doctor on the machine we are actually on.
  const doctor = session.exec("system.doctor", {game: "garrys-mod",
    includeConfig: true});
  assert.equal(doctor.ok, true);
  assert.ok(["READY", "DEGRADED", "BLOCKED"].includes(doctor.result.report.status));
  assert.equal(doctor.result.report.checks.length >= 8, true);
  assert.ok(doctor.result.config.profile === "garrys-mod");

  // The source fixture on disk is never modified by any of this.
  assert.equal(readFileSync(FIXTURE_VMF, "utf8"), fixtureBytes,
    "editing a session must not write through to the source map");

  // compile.map resolves the session's own path.
  const plan = session.exec("compile.map", {preset: "draft"});
  assert.equal(plan.ok, true);
  assert.equal(plan.result.plan.vmfPath, resolve(FIXTURE_VMF));
});

/** Resolve a surface target descriptor to real faces of the live document. */
function surfaceFaces(session, descriptor) {
  return resolveTargets(session.docBytes(), descriptor).sides;
}

test("assets commands read the installed VPK when there is one", {skip: contentSkip}, () => {
  const dir = scratch("assets");
  const session = HammerSession.create({workDir: dir});
  const search = session.exec("assets.materials", {query: "plaster",
    maxResults: 3, palettes: true});
  assert.equal(search.ok, true);
  assert.ok(search.result.search.hitCount > 0);
  assert.equal(search.result.palettes.paletteCount, 4);

  const names = search.result.search.results.map((row) => row.material);
  assert.ok(names.length > 0);
  const sheet = session.exec("assets.contact_sheet", {materials: names,
    outPath: "sheet.png", tileSize: 64, cols: 2});
  assert.equal(sheet.ok, true);
  const png = readPngHeader(sheet.result.sheet.outPath);
  assert.ok(png.width >= 128 && png.height >= 64);
  assert.ok(png.bytes > 500);

  const model = session.exec("assets.model", {model: "models/props/cs_office/sofa.mdl"});
  assert.equal(model.ok, true);
  assert.equal(model.result.model.frontAxis, "+x");
  assert.equal(model.result.model.canonicalRegistered, true);
  assert.ok(Array.isArray(model.result.model.hull.max));
});

/* ================================ 2c. native compile + 3D viewport wiring */

test("compile.map uses an injected launcher, and only a sandbox refuses", () => {
  const dir = scratch("compile");
  const vmfPath = join(dir, "native.vmf");
  HammerSession.create({workDir: dir}).save(vmfPath);

  // Default session: native compilation is permitted (this is the product
  // behaviour a CLI/MCP caller relies on), and an injected launcher wins.
  const injected = HammerSession.open(vmfPath, {workDir: dir,
    compileLauncher: (request) => {
      assert.equal(request.vmfPath, resolve(vmfPath));
      assert.equal(typeof request.bytes, "object");
      assert.equal(request.preset, "draft");
      return {stages: [
        {name: "vbsp", exitCode: 0, log: "Building Faces...\n"},
        {name: "vvis", exitCode: 0, log: "visdatasize: 0\n"},
        {name: "vrad", exitCode: 0, log: "FinalLightFace Done\n"}]};
    }});
  assert.equal(injected.allowNativeCompiler, true);
  assert.equal(injected.status().compiledLauncherInjected, true);
  assert.equal(injected.status().allowNativeCompiler, true);

  const run = injected.exec("compile.map", {preset: "draft", execute: true});
  assert.equal(run.ok, true);
  assert.equal(run.result.compile.schema.length > 0, true);
  assert.equal(run.result.compile.stages.length, 3);
  assert.equal(run.result.compile.boundary.runsRealCompiler, false,
    "an injected launcher owns the process boundary, so nothing was spawned");
  // The mock produced no BSP, so the native gate names that as the blocker.
  // What matters is that the stages ran and were graded, not that a fake
  // launcher can manufacture a valid BSP.
  assert.equal(run.result.compile.blocked, true);
  assert.ok(run.result.compile.review.issues.length > 0,
    "a launcher with no artifact must be reported as blocked, not as success");

  // A sandboxed session refuses by name rather than starting a compiler.
  const sandboxed = HammerSession.open(vmfPath, {workDir: dir,
    allowNativeCompiler: false});
  assert.equal(sandboxed.allowNativeCompiler, false);
  assert.equal(sandboxed.status().allowNativeCompiler, false);
  const refused = sandboxed.exec("compile.map", {preset: "draft", execute: true});
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "COMPILE_LAUNCHER_MISSING");
  assert.equal(refused.field, "params.execute");
  assert.ok(refused.suggestions.some((line) => line.includes("execute:false")));

  // `execute:false` is the plan, and stays available in every session.
  const planning = sandboxed.exec("compile.map", {preset: "draft"});
  assert.equal(planning.ok, true);
  assert.equal(planning.result.boundary.runsRealCompiler, false);

  // An injected launcher still works when native is disabled: the caller said
  // exactly how to run, so the sandbox flag is not theirs to override.
  const both = HammerSession.open(vmfPath, {workDir: dir,
    allowNativeCompiler: false,
    compileLauncher: () => ({stages: [
      {name: "vbsp", exitCode: 0, log: ""},
      {name: "vvis", exitCode: 0, log: ""},
      {name: "vrad", exitCode: 0, log: ""}]})});
  assert.equal(both.exec("compile.map", {preset: "draft", execute: true}).ok, true);
});

test("viewport.render keeps ortho2d compatible and adds the two 3D modes", async () => {
  const dir = scratch("viewmodes");
  const session = HammerSession.open(FIXTURE_VMF, {workDir: dir});

  // 1. Ortho stays the default and its old params still work verbatim.
  const legacy = session.exec("viewport.render", {plane: "xy", sliceZ: 64,
    width: 512, height: 512, outPath: "legacy.png"});
  assert.equal(legacy.ok, true);
  assert.equal(legacy.result.mode, "ortho2d");
  assert.equal(legacy.result.view.plane, "xy");
  assert.equal(readPngHeader(join(dir, "legacy.png")).width, 512);

  // 2. auto_views: the review camera set for any map, no files needed.
  const cameras = session.exec("viewport.render", {mode: "auto_views",
    fovDeg: 70});
  assert.equal(cameras.ok, true);
  assert.equal(cameras.result.mode, "auto_views");
  assert.ok(cameras.result.cameras.count >= 9);
  assert.equal(cameras.result.cameras.views[0].fovDeg, 70);

  // 3. views3d: dryRun writes scene/page/manifest, never a browser.
  const outDir = join(dir, "review");
  const three = await session.execAsync("viewport.render", {mode: "views3d",
    vmfPath: FIXTURE_VMF, bspPath: join(ROOT, "fixtures/compiled/residential-living.bsp"),
    outDir, dryRun: true, renderWidth: 480, renderHeight: 270, labels: true});
  assert.equal(three.ok, true);
  assert.equal(three.result.mode, "views3d");
  assert.equal(three.result.view3d.dryRun, true);
  assert.ok(three.result.view3d.viewCount >= 9);
  assert.equal(existsSync(three.result.view3d.artifacts.scene), true);
  assert.equal(existsSync(three.result.view3d.artifacts.manifest), true);
  assert.equal(existsSync(three.result.view3d.artifacts.page), true);

  // 4. A 3D render is awaited, not handed back as a Promise by the sync call —
  //    and the refused call must not have written anything either.
  const refusedOut = join(dir, "refused-review");
  const syncCall = session.exec("viewport.render", {mode: "views3d",
    vmfPath: FIXTURE_VMF,
    bspPath: join(ROOT, "fixtures/compiled/residential-living.bsp"),
    outDir: refusedOut, dryRun: true});
  assert.equal(syncCall.ok, false);
  assert.equal(syncCall.code, "COMMAND_NEEDS_AWAIT");
  assert.ok(syncCall.suggestions.some((line) => line.includes("execAsync")));
  assert.equal(syncCall.expected.includes("execAsync"), true);
  assert.equal(existsSync(refusedOut), false,
    "a call refused for lack of an awaiter must not start the renderer");

  // 5. An unsaved session cannot render 3D, and says how to fix it.
  const unsaved = HammerSession.create({workDir: dir});
  const noPath = await unsaved.execAsync("viewport.render", {mode: "views3d",
    dryRun: true});
  assert.equal(noPath.ok, false);
  assert.equal(noPath.code, "VIEWPORT_VMF_PATH");
  assert.ok(noPath.suggestions.some((line) => line.includes("save")));

  // 6. A saved VMF with no BSP beside it is refused by name, not fabricated.
  const lonely = join(dir, "no-bsp.vmf");
  HammerSession.create({workDir: dir}).save(lonely);
  const noBsp = await session.execAsync("viewport.render", {mode: "views3d",
    vmfPath: lonely, dryRun: true});
  assert.equal(noBsp.ok, false);
  assert.equal(noBsp.code, "VIEWPORT_BSP_PATH");
  assert.ok(noBsp.suggestions.some((line) => line.includes("compile.map")));

  // 7. ortho2d without outPath is a schema-level refusal, not a crash.
  const noOut = session.exec("viewport.render", {plane: "xy"});
  assert.equal(noOut.ok, false);
  assert.equal(noOut.code, "INPUT_INVALID");
  assert.equal(noOut.field, "params.outPath");
});

/* ================================================ 3. undo / checkpoint contract */

test("undo, redo and checkpoints stay continuous across rebuilt documents", () => {
  const session = HammerSession.create({workDir: scratch("undo")});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [64, 64, 64]}});
  const oneBrush = session.docText();
  assert.equal(session.undoDepth, 1);
  assert.equal(session.doc.info().brushCount, 1);

  // A rebuilt-document command (createGroup) must not reset the history.
  const first = session.exec("entity.place", {mode: "point",
    classname: "info_target", origin: [0, 0, 8]});
  const second = session.exec("entity.place", {mode: "point",
    classname: "info_target", origin: [32, 0, 8]});
  const grouped = session.exec("org.structure", {op: "group",
    ids: [first.result.entity.entityId, second.result.entity.entityId], name: "pair"});
  assert.equal(grouped.ok, true);
  const withGroup = session.docText();
  assert.ok(withGroup.includes("groupid"), "the group must be in the live document");

  const cp = session.exec("doc.checkpoint", {label: "grouped"});
  assert.equal(cp.ok, true);
  assert.equal(cp.result.checkpoint.sha256.length, 64);

  // Undo the grouping and land exactly on the pre-group bytes.
  const undone = session.undo();
  assert.equal(undone.ok, true);
  assert.equal(session.docText(), beforeLastUndo(withGroup, session));

  // Redo back to the grouped state, byte-identical.
  const redone = session.redo();
  assert.equal(redone.ok, true);
  assert.equal(session.docText(), withGroup);

  // A bytes-out edit is undoable too (a real material change, not a no-op).
  const shaded = session.exec("surface.edit", {op: "material",
    targets: {all: true}, material: "PLASTER/PLASTERWALL017A"});
  assert.equal(shaded.ok, true);
  assert.notEqual(session.docText(), withGroup);
  session.undo();
  assert.equal(session.docText(), withGroup);

  // Checkpoint restore is itself undoable.
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [128, 128, 0], max: [192, 192, 64]}});
  const restored = session.exec("doc.checkpoint", {label: "grouped", restore: true});
  assert.equal(restored.ok, true);
  assert.equal(restored.result.checkpoint.restored, true);
  assert.equal(session.docText(), withGroup);
  session.undo();
  assert.ok(session.doc.info().brushCount >= 2, "the checkpoint restore is itself undoable");

  // Empty history is a value, not an exception.
  const empty = HammerSession.create({});
  const noUndo = empty.undo();
  assert.equal(noUndo.ok, false);
  assert.equal(noUndo.code, "SESSION_UNDO_EMPTY");
  assert.equal(empty.redo().code, "SESSION_REDO_EMPTY");
  assert.ok(oneBrush.includes("solid"), "the one-brush snapshot is real VMF text");
});

/** The bytes an undo must land on: the previous captured state. */
function beforeLastUndo(_current, session) {
  // The session is at `current` after redo; one undo restores the pre-group
  // text, which is the grouped map minus the groupid lines. Rather than guess,
  // rebuild the expectation from a fresh session replaying the same commands.
  const replay = HammerSession.create({workDir: session.workDir});
  replay.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [64, 64, 64]}});
  replay.exec("entity.place", {mode: "point", classname: "info_target",
    origin: [0, 0, 8]});
  replay.exec("entity.place", {mode: "point", classname: "info_target",
    origin: [32, 0, 8]});
  return replay.docText();
}

/* ================================================ 4. execBatch atomicity */

test("execBatch rolls back to byte-identical state on any failure", () => {
  const session = HammerSession.create({workDir: scratch("batch")});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [128, 128, 128]}});
  const snapshot = session.docText();
  const revision = session.revision;
  const undoDepth = session.undoDepth;

  const failed = session.execBatch([
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [16, 16, 16]}}},
    {command: "entity.place", params: {mode: "point",
      classname: "info_player_start", origin: [8, 8, 8]}},
    // A degenerate brush: the kernel refuses "not a valid convex brush".
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [0, 0, 0]}}},
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [8, 8, 8]}}}
  ], {atomic: true});

  assert.equal(failed.ok, false);
  assert.equal(failed.failedIndex, 2);
  assert.equal(failed.failedCommand, "geo.primitive");
  assert.equal(failed.rolledBack, true);
  assert.equal(failed.error.ok, false);
  assert.ok(failed.error.code);
  assert.ok(failed.error.suggestions.length);
  // The whole point: the two edits that *did* succeed are gone, byte for byte.
  assert.equal(session.docText(), snapshot);
  assert.equal(session.revision, revision);
  assert.equal(session.undoDepth, undoDepth);
  assert.equal(session.doc.info().brushCount, 1);
  assert.equal(session.doc.info().entityCount, 0);

  // The same steps, individually, do leave work behind — proving the rollback
  // above is the batch's doing and not the kernel refusing everything.
  assert.equal(session.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [16, 16, 16]}}).ok, true);
  assert.equal(session.doc.info().brushCount, 2);

  // A successful batch commits as one history entry, not four.
  const before = session.undoDepth;
  const good = session.execBatch([
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [32, 32, 0], max: [48, 48, 16]}}},
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [64, 64, 0], max: [80, 80, 16]}}}
  ]);
  assert.equal(good.ok, true);
  assert.equal(good.steps, 2);
  assert.equal(session.doc.info().brushCount, 4);
  assert.ok(session.undoDepth >= before + 1);

  // An empty batch and a nameless step are refusals, not crashes.
  assert.equal(session.execBatch([]).code, "BATCH_EMPTY");
  const nameless = session.execBatch([{params: {}}]);
  assert.equal(nameless.ok, false);
  assert.equal(nameless.error.code, "BATCH_STEP_INVALID");

  // Non-atomic mode keeps the successful prefix and says how many landed.
  const partial = session.execBatch([
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [4, 4, 4]}}},
    {command: "entity.place", params: {mode: "point", classname: "bad class", origin: [0, 0, 0]}}
  ], {atomic: false});
  assert.equal(partial.ok, false);
  assert.equal(partial.rolledBack, false);
  assert.equal(partial.appliedBeforeFailure, 1);
  assert.equal(session.doc.info().brushCount, 5);
});

test("a refusing command never leaves a half-adopted document behind", () => {
  const session = HammerSession.create({workDir: scratch("refuse")});
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [64, 64, 64]}});
  const before = session.docText();
  const outcome = session.exec("geo.csg", {op: "clip", solidId: "not-an-id",
    plane: [[0, 0, 0], [0, 1, 0], [0, 0, 1]], keep: "front"});
  assert.equal(outcome.ok, false);
  assert.equal(session.docText(), before);
  assert.equal(session.doc.info().brushCount, 1);

  // A kernel-level plane refusal, through the same surface.
  const degenerate = session.exec("geo.csg", {op: "clip", solidId: "2",
    plane: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], keep: "front"});
  assert.equal(degenerate.ok, false);
  assert.equal(session.docText(), before);
});

/* ==================================================== 5. the MCP protocol */

test("MCP JSON-RPC 2.0: handshake, tools/list, tools/call, recovery, notifications", async () => {
  const dir = scratch("mcp");
  const session = HammerSession.create({skyname: "sky_day01_01", workDir: dir});
  const input = new PassThrough();
  const output = outputSink();
  const server = createMcpServer({session, input, output, workDir: dir});
  server.start();
  assert.equal(server.state.initialized, false);

  // Frames are delivered exactly as a client writes them: newline-delimited JSON.
  const send = (message) => { input.write(JSON.stringify(message) + "\n"); };

  send({jsonrpc: "2.0", id: 1, method: "initialize",
    params: {protocolVersion: "2025-06-18",
      clientInfo: {name: "hb047b-test", version: "1"}}});
  send({jsonrpc: "2.0", method: "notifications/initialized"});
  send({jsonrpc: "2.0", id: 2, method: "tools/list"});
  send({jsonrpc: "2.0", id: 3, method: "tools/call",
    params: {name: "geo.primitive", arguments: {kind: "block",
      bounds: {min: [-128, -128, 0], max: [128, 128, 128]}}}});
  send({jsonrpc: "2.0", id: 4, method: "tools/call",
    params: {name: "doc.info", arguments: {}}});
  // A tool-level refusal: the result is delivered with isError, not a JSON-RPC error.
  send({jsonrpc: "2.0", id: 5, method: "tools/call",
    params: {name: "geo.primitive", arguments: {kind: "sphere",
      bounds: {min: [0, 0, 0], max: [1, 1, 1]}}}});
  // Recovery after reading the suggestions.
  send({jsonrpc: "2.0", id: 6, method: "tools/call",
    params: {name: "ai_hammer_help", arguments: {name: "geo.primitive"}}});
  send({jsonrpc: "2.0", id: 7, method: "tools/call",
    params: {name: "geo.primitive", arguments: {kind: "block",
      bounds: {min: [0, 0, 0], max: [64, 64, 64]}}}});
  // Control tools.
  send({jsonrpc: "2.0", id: 8, method: "tools/call",
    params: {name: "ai_hammer_session", arguments: {action: "status"}}});
  send({jsonrpc: "2.0", id: 9, method: "tools/call",
    params: {name: "ai_hammer_batch", arguments: {steps: [
      {command: "geo.primitive", params: {kind: "block",
        bounds: {min: [128, 128, 0], max: [160, 160, 32]}}},
      {command: "geo.primitive", params: {kind: "block",
        bounds: {min: [0, 0, 0], max: [0, 0, 0]}}}
    ]}}});
  // An unknown tool, an unknown method, a protocol-level ping and bad JSON.
  send({jsonrpc: "2.0", id: 10, method: "tools/call",
    params: {name: "no_such_tool", arguments: {}}});
  send({jsonrpc: "2.0", id: 11, method: "no/such/method"});
  send({jsonrpc: "2.0", id: 12, method: "ping"});
  input.write("{not json\n");

  // 13 frames are expected: 12 requests answered, plus one -32700 for bad JSON.
  await settle(() => output.chunks.join("").split("\n")
    .filter((line) => line.length).length >= 13, {label: "all MCP frames"});
  await server.stop();

  const frames = output.frames();
  const byId = new Map(frames.filter((frame) => frame.id != null)
    .map((frame) => [frame.id, frame]));
  assert.equal(frames.length, 13, "one frame per request, and no reply to a notification");

  // initialize
  const init = byId.get(1).result;
  assert.equal(init.protocolVersion, MCP_PROTOCOL_VERSIONS[0]);
  assert.equal(init.serverInfo.name, SERVER_INFO.name);
  assert.ok(init.capabilities.tools);
  assert.match(init.instructions, /ai_hammer_session/);
  assert.equal(server.state.ready, true);

  // notifications/initialized produced no frame at all
  assert.equal(frames.some((frame) => frame.id === null && !frame.error), false,
    "a notification must not be answered");

  // tools/list
  const tools = byId.get(2).result.tools;
  assert.equal(tools.length, 21, "18 commands + batch + session + help");
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...MCP_TOOLS]
    .map((tool) => tool.name).sort());
  const primitiveTool = tools.find((tool) => tool.name === "geo.primitive");
  assert.equal(primitiveTool.inputSchema.required.includes("bounds"), true);
  assert.equal(primitiveTool.annotations.readOnlyHint, false);
  assert.equal(tools.find((tool) => tool.name === "doc.info")
    .annotations.readOnlyHint, true);
  assert.equal(tools.find((tool) => tool.name === "doc.checkpoint")
    .annotations.readOnlyHint, false);

  // tools/call — success
  const created = byId.get(3).result;
  assert.equal(created.isError, false);
  assert.equal(created.structuredContent.ok, true);
  assert.equal(JSON.parse(created.content[0].text).command, "geo.primitive");

  const info = byId.get(4).result;
  assert.equal(info.structuredContent.result.info.brushCount, 1);

  // tools/call — tool refusal is isError with the self-healing body
  const refused = byId.get(5).result;
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.code, "INPUT_INVALID");
  assert.equal(refused.structuredContent.field, "params.kind");
  assert.ok(refused.structuredContent.suggestions.length);
  assert.equal(refused.structuredContent.command, "geo.primitive");

  // recovery after reading them
  const help = byId.get(6).result;
  assert.equal(help.isError, false);
  assert.equal(help.structuredContent.command.name, "geo.primitive");
  const recovered = byId.get(7).result;
  assert.equal(recovered.isError, false);
  assert.equal(recovered.structuredContent.revision, 2,
    "the refusal consumed no revision: only the two accepted brushes did");
  assert.equal(session.doc.info().brushCount, 2);

  // session status
  const status = byId.get(8).result.structuredContent;
  assert.equal(status.session.schema, SESSION_SCHEMA);
  assert.equal(status.session.revision, session.revision);

  // batch refusal is a tool error carrying the rollback proof
  const batch = byId.get(9).result;
  assert.equal(batch.isError, true);
  assert.equal(batch.structuredContent.failedIndex, 1);
  assert.equal(batch.structuredContent.rolledBack, true);
  assert.equal(session.doc.info().brushCount, 2);

  // unknown tool, unknown method, ping
  assert.equal(byId.get(10).result.isError, true);
  assert.equal(byId.get(10).result.structuredContent.code, "TOOL_UNKNOWN");
  assert.equal(byId.get(11).error.code, -32601);
  assert.ok(byId.get(11).error.data.known.includes("tools/call"));
  assert.deepEqual(byId.get(12).result, {});

  // parse error is answered with a null id, never thrown
  const parseError = frames.find((frame) => frame.error?.code === -32700);
  assert.ok(parseError, "bad JSON must produce a -32700 frame");
  assert.equal(parseError.id, null);

  // Every frame is a legal JSON-RPC 2.0 envelope with exactly one of result/error.
  for (const frame of frames) {
    assert.equal(frame.jsonrpc, "2.0");
    assert.equal("result" in frame && "error" in frame, false);
    assert.equal("result" in frame || "error" in frame, true);
  }

  // A session-less server refuses tool calls but still completes a handshake.
  const bare = createMcpServer({input: new PassThrough(), output: outputSink()});
  const bareInit = bare.handle({jsonrpc: "2.0", id: 1, method: "initialize",
    params: {protocolVersion: "2024-11-05"}});
  assert.equal(bareInit.result.protocolVersion, "2024-11-05");
  const bareCall = bare.handle({jsonrpc: "2.0", id: 2, method: "tools/call",
    params: {name: "doc.info", arguments: {}}});
  assert.equal(bareCall.result.isError, true);
  assert.equal(bareCall.result.structuredContent.code, "SESSION_MISSING");
  assert.ok(bareCall.result.structuredContent.autoFixCommand);
});

/* ============================================================ 6. the CLI */

test("runCli emits one JSON document on stdout and honours the exit codes", async () => {
  const dir = scratch("cli");
  const vmf = join(dir, "cli-map.vmf");

  const capture = async (argv, readInput) => {
    const lines = [];
    const errors = [];
    const result = await runCli(argv, {
      workDir: dir,
      stdout: {write(text) { lines.push(String(text)); return true; }},
      stderr: {write(text) { errors.push(String(text)); return true; }},
      readInput
    });
    const raw = lines.join("");
    const frames = raw.split("\n").filter((line) => line.length);
    assert.equal(frames.length, 1, "stdout must carry exactly one JSON document per run");
    return {...result, payload: JSON.parse(frames[0]), stderr: errors.join("")};
  };

  // exit 0 — catalogue
  const commands = await capture(["commands"]);
  assert.equal(commands.exitCode, 0);
  assert.equal(commands.payload.ok, true);
  assert.equal(commands.payload.commandCount, 18);

  // exit 0 — help for one command
  const help = await capture(["help", "geo.construct"]);
  assert.equal(help.exitCode, 0);
  assert.equal(help.payload.command.name, "geo.construct");

  // exit 0 — new map actually writes a valid VMF
  const created = await capture(["new", vmf, "--skyname", "sky_day01_01"]);
  assert.equal(created.exitCode, 0);
  assert.ok(existsSync(vmf));
  assert.match(readFileSync(vmf, "utf8"), /skyname/);

  // exit 0 — open reports the document summary
  const opened = await capture(["open", vmf]);
  assert.equal(opened.exitCode, 0);
  assert.equal(opened.payload.doc.brushCount, 0);

  // exit 0 — exec with inline JSON, without saving
  const edited = await capture(["exec", "geo.primitive", "--vmf", vmf, "--input",
    JSON.stringify({kind: "block", bounds: {min: [-64, -64, 0], max: [64, 64, 64]}})]);
  assert.equal(edited.exitCode, 0);
  assert.equal(edited.payload.ok, true);
  assert.equal(edited.payload.result.primitive.pieceCount, 1);
  // Not saved: the file on disk is still the empty map.
  assert.equal(readFileSync(vmf, "utf8").includes("solid"), false);

  // exit 0 — exec with --save writes it back
  const savedEdit = await capture(["exec", "geo.primitive", "--vmf", vmf, "--save",
    "--input", JSON.stringify({kind: "block", bounds: {min: [0, 0, 128], max: [32, 32, 160]}})]);
  assert.equal(savedEdit.exitCode, 0);
  assert.ok(savedEdit.payload.saved.bytes > 0);
  assert.equal(readFileSync(vmf, "utf8").includes("solid"), true);

  // exit 0 — batch from stdin
  const batched = await capture(["batch", "--vmf", vmf], () => JSON.stringify({steps: [
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [96, 96, 0], max: [128, 128, 32]}}}
  ]}));
  assert.equal(batched.exitCode, 0);
  assert.equal(batched.payload.steps, 1);

  // exit 1 — a business refusal with the self-healing body
  const refused = await capture(["exec", "geo.primitive", "--vmf", vmf,
    "--input", JSON.stringify({kind: "tetrahedron",
      bounds: {min: [0, 0, 0], max: [1, 1, 1]}})]);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.payload.ok, false);
  assert.equal(refused.payload.code, "INPUT_INVALID");
  assert.ok(refused.payload.suggestions.length);

  // exit 1 — a batch that rolls back
  const rolled = await capture(["batch", "--vmf", vmf, "--input", JSON.stringify({steps: [
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [8, 8, 8]}}},
    {command: "geo.primitive", params: {kind: "block",
      bounds: {min: [0, 0, 0], max: [0, 0, 0]}}}
  ]})]);
  assert.equal(rolled.exitCode, 1);
  assert.equal(rolled.payload.rolledBack, true);
  assert.equal(rolled.payload.failedIndex, 1);

  // exit 1 — doctor reports the environment honestly (BLOCKED is allowed)
  const doctor = await capture(["doctor"]);
  assert.equal([0, 1].includes(doctor.exitCode), true);
  assert.ok(doctor.payload.report || doctor.payload.ok === false);
  if (doctor.payload.report) {
    assert.equal(typeof doctor.payload.report.status, "string");
    assert.ok(["READY", "DEGRADED", "BLOCKED"].includes(doctor.payload.report.status));
  }

  // exit 2 — usage errors
  const noSubcommand = await capture([]);
  assert.equal(noSubcommand.exitCode, 2);
  assert.equal(noSubcommand.payload.code, "CLI_USAGE");
  assert.ok(noSubcommand.payload.usage);

  const unknown = await capture(["frobnicate"]);
  assert.equal(unknown.exitCode, 2);
  assert.match(unknown.payload.message, /Unknown subcommand/);
  assert.ok(unknown.payload.expected.includes("commands"));

  const noInput = await capture(["exec", "doc.info", "--vmf", vmf]);
  assert.equal(noInput.exitCode, 2);
  assert.equal(noInput.payload.code, "CLI_USAGE");

  const badFlag = await capture(["open", vmf, "--nonsense", "1"]);
  assert.equal(badFlag.exitCode, 2);
  assert.equal(badFlag.payload.field, "cli.nonsense");

  const missingMap = await capture(["open", join(dir, "nope.vmf")]);
  assert.equal(missingMap.exitCode, 2);
  assert.match(missingMap.payload.message, /No such map/);

  // exit 2 — bad JSON on --input-file
  const badFile = join(dir, "bad.json");
  writeFileSync(badFile, "{oops");
  const bad = await capture(["batch", "--vmf", vmf, "--input-file", badFile]);
  assert.equal(bad.exitCode, 2);
  assert.equal(bad.payload.field, "cli.--input-file");
});

/* ============================================ 7. session persistence cycle */

test("a session persists, resumes and restores its checkpoint across processes", () => {
  const dir = scratch("persist");
  const vmf = join(dir, "persist.vmf");
  const sessionPath = join(dir, ".ai-hammer-session.json");

  const first = HammerSession.create({workDir: dir, skyname: "sky_day01_01"});
  first.exec("geo.primitive", {kind: "block",
    bounds: {min: [-64, -64, 0], max: [64, 64, 64]}});
  first.save(vmf);
  first.checkpoint("shell");
  first.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 64], max: [32, 32, 96]}});
  const persisted = first.persist(sessionPath);
  assert.equal(persisted.dirty, true);
  assert.equal(persisted.checkpointsPersisted, 1);
  assert.ok(existsSync(sessionPath));
  assert.ok(existsSync(persisted.workingPath), "unsaved work must be on disk to resume");

  // The record is a small JSON file, not a copy of the map in the record.
  const record = JSON.parse(readFileSync(sessionPath, "utf8"));
  assert.equal(record.schema, SESSION_SCHEMA);
  assert.equal(record.dirty, true);
  assert.equal(typeof record.checkpoints[0].text, "string");

  const resumed = HammerSession.resume(sessionPath, {workDir: dir});
  assert.equal(resumed.docText(), first.docText(),
    "resume must restore the unsaved working bytes, not the last save");
  assert.equal(resumed.doc.info().brushCount, 2);
  assert.deepEqual([...resumed.checkpointNames()], ["shell"]);

  // Restoring the persisted checkpoint drops back to one brush.
  const restored = resumed.restoreCheckpoint("shell");
  assert.equal(restored.restored, true);
  assert.equal(resumed.doc.info().brushCount, 1);

  // Discard removes both the record and the working copy it wrote.
  const discarded = resumed.discardSession();
  assert.equal(existsSync(sessionPath), false);
  assert.ok(discarded.removed.length >= 1);

  // A corrupted record is refused with a code, not a stack trace.
  writeFileSync(sessionPath, "{\"schema\":\"something-else\"}");
  assert.throws(() => HammerSession.resume(sessionPath),
    (error) => error?.code === "SESSION_CORRUPT");
  assert.throws(() => HammerSession.resume(join(dir, "absent.json")),
    (error) => error?.code === "SESSION_PATH");
});

/* ================================================ 8. SDK and honest limits */

test("the SDK exposes every kernel plus the software description", () => {
  const description = sdk.describeSoftware();
  assert.equal(description.schema, sdk.SDK_SCHEMA);
  assert.equal(description.commandCount, 18);
  assert.equal(description.tools.length, 21);
  assert.equal(description.kernels.length, 9);
  for (const kernel of description.kernels) {
    assert.ok(kernel.exportCount > 0, kernel.name + " must export something");
    assert.ok(existsSync(join(ROOT, kernel.file)));
  }
  assert.equal(typeof sdk.HammerSession.create, "function");
  assert.equal(typeof sdk.AI_COMMANDS, "object");
  assert.equal(typeof sdk.createMcpServer, "function");
  assert.equal(typeof sdk.discoverGameConfig, "function");
  assert.equal(typeof sdk.runDoctor, "function");
  assert.equal(typeof sdk.MapDocument, "function");
  assert.equal(typeof sdk.geometry.createPrimitive, "function");
  assert.equal(typeof sdk.surface.applyMaterial, "function");
  assert.equal(typeof sdk.entities.placeEntity, "function");
  assert.equal(typeof sdk.organization.createGroup, "function");
  assert.equal(typeof sdk.inspector.inspectMap, "function");
  assert.equal(typeof sdk.compiler.buildCompilePlan, "function");
  assert.equal(typeof sdk.viewport.renderOrtho2D, "function");
  assert.equal(typeof sdk.assets.AssetRegistry, "function");
  assert.equal(sdk.HAMMER_CHECK_CATALOG.length, 23);

  // The namespace export and the explicit re-export are the same object.
  assert.equal(sdk.document.MapDocument, sdk.MapDocument);
});

test("commands refuse honest failure paths instead of pretending", () => {
  const dir = scratch("honest");
  const session = HammerSession.create({workDir: dir});

  // A missing map on disk is a coded refusal.
  assert.throws(() => HammerSession.open(join(dir, "absent.vmf")),
    (error) => error?.code === "DOCUMENT_PATH");

  // No model in any source: a structured refusal, never a crash.
  const model = session.exec("assets.model", {model: "models/props_does/not_exist.mdl"});
  assert.equal(model.ok, false);
  assert.ok(model.code);
  assert.ok(model.suggestions.length);

  // A material that does not exist cannot be applied silently.
  session.exec("geo.primitive", {kind: "block",
    bounds: {min: [0, 0, 0], max: [64, 64, 64]}});
  const missingFace = session.exec("surface.edit", {op: "material",
    targets: {sideId: ["999999"]}, material: "PLASTER/PLASTERWALL017A"});
  assert.equal(missingFace.ok, false);
  assert.equal(missingFace.code, "SURFACE_SIDE_MISSING");

  // Autofix of a code with no deterministic repair is refused by name.
  const unsupported = session.exec("inspect.check", {op: "autofix",
    codes: ["NO_PLAYER_START"]});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, "AUTO_FIX_UNSUPPORTED");

  // Collapse without an instance body is refused, not silently skipped.
  const collapse = session.exec("org.structure", {op: "collapse",
    instanceFiles: {}});
  assert.equal(collapse.ok, false);
  assert.ok(collapse.suggestions.length);
});

/* ==================================================== 9. zero tmp residue */

test("the repository tmp/ directory is untouched by these tests", () => {
  // Every scratch tree this file created was in the OS temp directory, so the
  // repository's own tmp/ must read exactly as it did before the run.
  assert.equal(scratchRoots.length > 0, true, "the suite did create scratch trees");
  assert.equal(scratchRoots.every((dir) => dir.startsWith(tmpdir())), true,
    "no scratch tree may live inside the repository");
  const after = existsSync(REPO_TMP)
    ? readdirSync(REPO_TMP).sort().join("|") : "<absent>";
  assert.equal(after, repoTmpBefore,
    "the tests must use the OS temp directory, never the repository tmp/");
});
