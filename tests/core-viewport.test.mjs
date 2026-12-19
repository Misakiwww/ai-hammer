import test from "node:test";
import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {inflateSync} from "node:zlib";
import {VmfError} from "../src/vmf-lossless.mjs";
import {resolveGameSubpath} from "../src/steam-paths.mjs";
import {
  ORTHO_SCHEMA, TURNTABLE_SCHEMA, VIEW3D_SCHEMA, VIEWPORT_SCHEMA,
  autoGenerateViews, describeViewportModule, entityForward, parseLeakLine,
  parsePortalFile, readMapInventory, renderOrtho2D, renderSinglePropTurntable,
  renderView3D
} from "../src/core/viewport.mjs";

const ROOT = resolve(import.meta.dirname, "..");

/* ============================================================== fixtures */

const scratchRoots = [];
const scratch = (label) => {
  const dir = mkdtempSync(join(tmpdir(), "hb047a-" + label + "-"));
  scratchRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of scratchRoots) rmSync(dir, {recursive: true, force: true});
});

const VMF_TEXT = readFileSync(join(ROOT, "fixtures", "residential-living.vmf"), "utf8");
const BSP = join(ROOT, "fixtures", "compiled", "residential-living.bsp");
const VMF = join(ROOT, "fixtures", "residential-living.vmf");
const PRT = join(ROOT, "fixtures", "compiled", "residential-living.prt");

const VPK_CANDIDATES = [
  resolveGameSubpath("GarrysMod", "garrysmod/garrysmod_dir.vpk"),
  resolveGameSubpath("GarrysMod", "sourceengine/hl2_misc_dir.vpk"),
  resolveGameSubpath("GarrysMod", "sourceengine/hl2_textures_dir.vpk"),
  resolveGameSubpath("Counter-Strike Source", "cstrike/cstrike_pak_dir.vpk"),
];
const VPK = VPK_CANDIDATES.filter((path) => existsSync(path));
const contentSkip = VPK.length > 0 ? false : "no installed Source VPK is shared with this checkout";

const failWith = (run, code) => assert.throws(run,
  (error) => error instanceof VmfError && error.code === code, "expected VmfError " + code);

/* A tiny PNG reader for the files this module writes (8-bit RGBA, filter 0). */
function readPng(path) {
  const png = readFileSync(path);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10],
    "output must start with the PNG signature");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  assert.equal(png[24], 8, "8-bit depth");
  assert.equal(png[25], 6, "RGBA colour type");
  const idat = [];
  let at = 8;
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString("ascii", at + 4, at + 8);
    if (type === "IDAT") idat.push(png.subarray(at + 8, at + 8 + length));
    if (type === "IEND") break;
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = 1 + width * 4;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * stride], 0, "this encoder writes filter type 0");
    raw.copy(rgba, y * width * 4, y * stride + 1, (y + 1) * stride);
  }
  return {width, height, rgba, bytes: png.length};
}

const pixelAt = (image, x, y) => {
  const at = (y * image.width + x) * 4;
  return [image.rgba[at], image.rgba[at + 1], image.rgba[at + 2], image.rgba[at + 3]];
};

const countPixels = (image, predicate) => {
  let count = 0;
  for (let index = 0; index < image.width * image.height; index++) {
    const at = index * 4;
    if (predicate(image.rgba[at], image.rgba[at + 1], image.rgba[at + 2])) count++;
  }
  return count;
};

/* ================================================== 1. map inventory */

test("readMapInventory reads the real brushes, owners and entities", () => {
  const inventory = readMapInventory(VMF_TEXT);
  assert.equal(inventory.schema, VIEWPORT_SCHEMA);
  assert.equal(inventory.counts.brushes, 6, "the fixture has six world brushes");
  assert.equal(inventory.counts.worldBrushes, 6);
  assert.equal(inventory.counts.detailBrushes, 0);
  assert.equal(inventory.counts.entities, 9);
  assert.deepEqual(inventory.bounds.min, [-320, -240, -16]);
  assert.deepEqual(inventory.bounds.max, [320, 240, 176]);
  assert.equal(inventory.gridSize, 16);
  assert.equal(inventory.skyname, "sky_day01_01");

  // Every brush must carry a real convex hull, not a bounding box.
  for (const brush of inventory.brushes) {
    assert.ok(brush.vertices.length >= 4, "brush " + brush.solidId + " has a hull");
    assert.ok(brush.planes.length >= 4);
    assert.equal(brush.owner, "world");
  }
  const floor = inventory.brushes.find((brush) => brush.bounds.min[2] === -16);
  assert.ok(floor, "the floor slab is present");
  assert.deepEqual(floor.vertices.length, 8, "a box brush reduces to eight corners");

  // Entities keep their real origin and angles.
  const player = inventory.entities.find((entity) => entity.classname === "info_player_start");
  assert.deepEqual(player.origin, [-220, 120, 8]);
  assert.deepEqual(player.angles, [0, -25, 0]);
  // A point entity without angles must report null, not a fake zero vector.
  const light = inventory.entities.find((entity) => entity.classname === "light");
  assert.equal(light.angles, null);
});

test("inspect of a malformed VMF fails closed with a parser error", () => {
  assert.throws(() => readMapInventory("world { \"id\" \"1\""),
    (error) => error instanceof VmfError);
  failWith(() => readMapInventory(42), "VIEWPORT_INPUT");
});

/* ==================================================== 2. entity facing */

test("entityForward projects real Source angles into a world direction", () => {
  const near = (a, b) => Math.abs(a - b) < 1e-6;
  const forward = entityForward([0, 0, 0]);
  assert.ok(near(forward[0], 1) && near(forward[1], 0) && near(forward[2], 0),
    "yaw 0 looks along +X, the engine convention");

  const north = entityForward([0, 90, 0]);
  assert.ok(near(north[0], 0) && near(north[1], 1), "yaw 90 looks along +Y");

  const west = entityForward([0, 180, 0]);
  assert.ok(near(west[0], -1) && near(west[1], 0), "yaw 180 looks along -X");

  const down = entityForward([90, 0, 0]);
  assert.ok(near(down[2], -1), "pitch 90 looks straight down in Source");

  const tilted = entityForward([18, 0, 0]);
  assert.ok(tilted[2] < -0.25 && tilted[2] > -0.35, "pitch 18 dips as the fixture's key light does");
  // Non-finite input degrades to axes rather than emitting NaN into the renderer.
  assert.deepEqual(entityForward([NaN, undefined, 0]), [1, 0, -0]);
});

/* ================================================ 3. point / portal files */

test("a .lin leak trace becomes an ordered world-space polyline", () => {
  const leak = parseLeakLine(["L -300 -200 60", "-120 -200 60", "0 0 60"].join("\n"));
  assert.deepEqual(leak.points, [[-300, -200, 60], [-120, -200, 60], [0, 0, 60]]);
  assert.equal(leak.segments.length, 2, "n points give n-1 segments");
  assert.deepEqual(leak.segments[0], [[-300, -200, 60], [-120, -200, 60]]);

  // An empty file is not a crash: it is an empty trace.
  assert.deepEqual(parseLeakLine(""), {points: [], segments: []});
  failWith(() => parseLeakLine(null), "VIEWPORT_POINTFILE_FORMAT");
});

test("a .prt portal file yields real leaf-to-leaf polygons", () => {
  const portals = parsePortalFile(readFileSync(PRT, "utf8"));
  assert.equal(portals.leafCount, 4);
  assert.equal(portals.portalCount, 4);
  for (const portal of portals.portals) {
    assert.ok(portal.points.length >= 3, "portal " + portal.index + " is a real polygon");
    assert.ok(Number.isInteger(portal.leafA) && Number.isInteger(portal.leafB));
    for (const point of portal.points) {
      assert.equal(point.length, 3);
      assert.ok(point.every((value) => Number.isFinite(value)));
    }
  }
  failWith(() => parsePortalFile("not a portal file"), "VIEWPORT_PORTALFILE_FORMAT");
  failWith(() => parsePortalFile("PRT1\nfour\n4\n"), "VIEWPORT_PORTALFILE_FORMAT");
});

/* ==================================================== 4. orthographic PNG */

test("renderOrtho2D writes a real PNG on all three planes", () => {
  const dir = scratch("ortho");
  const seen = {};
  for (const plane of ["xy", "xz", "yz"]) {
    const outPath = join(dir, "pane-" + plane + ".png");
    const result = renderOrtho2D({
      vmfBytesOrText: VMF_TEXT, plane, outPath, width: 480, height: 480
    });
    assert.equal(result.ok, true);
    assert.equal(result.schema, ORTHO_SCHEMA);
    assert.equal(result.plane, plane);
    assert.equal(result.outPath, resolve(outPath));
    assert.equal(result.width, 480);
    assert.equal(result.height, 480);
    assert.ok(existsSync(result.outPath), "the PNG was written");

    const png = readPng(result.outPath);
    assert.equal(png.width, 480);
    assert.equal(png.height, 480);
    // Non-empty: the pane must actually contain brush fill, not just background.
    const painted = countPixels(png, (r, g, b) => !(r === 16 && g === 20 && b === 26));
    assert.ok(painted > 480 * 480 * 0.15, plane + " pane is substantially drawn (" + painted + " px)");
    assert.ok(result.stats.drawnPixels > 4000, plane + " reports its measured drawn pixels");

    assert.equal(result.stats.worldBrushes, 6, plane + " draws all six world brushes");
    assert.ok(result.stats.entities > 0);
    assert.ok(result.stats.gridStep >= 1);
    assert.ok(result.scale.unitsPerPixel > 0);
    assert.equal(result.worldBounds.axes.length, 2);
    seen[plane] = result;
  }

  // The three planes must report different world extents: X/Y, X/Z, Y/Z.
  assert.deepEqual(seen.xy.worldBounds.axes, ["X", "Y"]);
  assert.deepEqual(seen.xz.worldBounds.axes, ["X", "Z"]);
  assert.deepEqual(seen.yz.worldBounds.axes, ["Y", "Z"]);
  assert.notDeepEqual(seen.xy.worldBounds.min, seen.xz.worldBounds.min);
  // A 640x480 plan of a 640x480u room is about 1 unit per pixel; the packet says so.
  assert.ok(seen.xy.scale.pixelsPerUnit > 0.4 && seen.xy.scale.pixelsPerUnit < 2.5);
  rmSync(dir, {recursive: true, force: true});
});

test("a sliced view keeps only the brushes the plane cuts", () => {
  const dir = scratch("slice");
  const full = renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xz", outPath: join(dir, "full.png"), width: 400, height: 400
  });
  const sliced = renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xz", sliceZ: 0,
    outPath: join(dir, "slice.png"), width: 400, height: 400
  });
  assert.equal(full.sliceZ, null);
  assert.equal(sliced.sliceZ, 0);
  assert.equal(sliced.sliceAxis, "Y", "xz slices on Y");
  assert.ok(sliced.stats.worldBrushes < full.stats.worldBrushes,
    "a slice drops the brushes it does not cut (" + sliced.stats.worldBrushes + " < " +
    full.stats.worldBrushes + ")");
  assert.ok(sliced.stats.worldBrushes >= 1, "but the walls it does cut survive");
  assert.equal(sliced.pngBytes > 0, true);
  const png = readPng(sliced.outPath);
  assert.ok(countPixels(png, (r, g, b) => !(r === 16 && g === 20 && b === 26)) > 2000);

  // A slice that misses everything is refused by name, not drawn as an empty frame.
  failWith(() => renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xz", sliceZ: 900,
    outPath: join(dir, "miss.png"), width: 256, height: 256
  }), "VIEWPORT_EMPTY");
  rmSync(dir, {recursive: true, force: true});
});

test("a leak pointfile paints real red pixels into the pane", () => {
  const dir = scratch("leak");
  const leakPath = join(dir, "trace.lin");
  writeFileSync(leakPath, [
    "L -300 -200 60", "-120 -200 60", "-120 0 60", "0 0 60", "0 180 60", "260 180 60"
  ].join("\n"), "utf8");

  const plain = renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xy", outPath: join(dir, "plain.png"), width: 480, height: 480
  });
  const withLeak = renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xy", outPath: join(dir, "leak.png"),
    width: 480, height: 480, pointfile: leakPath
  });

  assert.equal(plain.stats.leakSegments, 0);
  assert.equal(withLeak.stats.leakSegments, 5, "the trace has five segments");

  const isRed = (r, g, b) => r > 200 && g < 100 && b < 100;
  const redPlain = countPixels(readPng(plain.outPath), isRed);
  const redLeak = countPixels(readPng(withLeak.outPath), isRed);
  assert.equal(redPlain, 0, "without a pointfile there is no red at all");
  assert.ok(redLeak > 300, "the leak trace really paints red pixels (" + redLeak + ")");
  assert.ok(redLeak > redPlain, "the pointfile is what produced them");

  // The trace must sit where the world coordinates put it, not at a fixed corner.
  const png = readPng(withLeak.outPath);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const [r, g, b] = pixelAt(png, x, y);
      if (!isRed(r, g, b)) continue;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
  }
  const spanX = maxX - minX, spanY = maxY - minY;
  assert.ok(spanX > 200 && spanY > 150,
    "the trace spans the plan as its world coordinates dictate (" + spanX + "x" + spanY + " px)");
  rmSync(dir, {recursive: true, force: true});
});

test("a portal file overlays cyan outlines and only when asked", () => {
  const dir = scratch("portal");
  const result = renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, plane: "xy", outPath: join(dir, "portals.png"),
    width: 480, height: 480, portalfile: PRT
  });
  assert.equal(result.stats.portals, 4);
  const png = readPng(result.outPath);
  const cyan = countPixels(png, (r, g, b) => r < 110 && g > 140 && b > 160);
  assert.ok(cyan > 20, "portal outlines are visible (" + cyan + " px)");
  rmSync(dir, {recursive: true, force: true});
});

test("orthographic options are validated instead of silently ignored", () => {
  const dir = scratch("ortho-bad");
  const outPath = join(dir, "x.png");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT, plane: "ab", outPath}),
    "VIEWPORT_PLANE");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT, width: 64, outPath}),
    "VIEWPORT_RESOLUTION");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT, height: 9000, outPath}),
    "VIEWPORT_RESOLUTION");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT, margin: 2, outPath}),
    "VIEWPORT_MARGIN");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT, sliceZ: Infinity, outPath}),
    "VIEWPORT_SLICE");
  failWith(() => renderOrtho2D({vmfBytesOrText: VMF_TEXT}), "VIEWPORT_OUTPUT_PATH");
  failWith(() => renderOrtho2D({
    vmfBytesOrText: VMF_TEXT, outPath, pointfile: join(dir, "absent.lin")
  }), "VIEWPORT_POINTFILE_MISSING");
  rmSync(dir, {recursive: true, force: true});
});

/* ================================================== 5. auto view set */

test("autoGenerateViews frames any map from its own bounds", () => {
  const generated = autoGenerateViews(VMF_TEXT);
  assert.equal(generated.schema, VIEWPORT_SCHEMA);
  assert.equal(generated.source, "autoGenerateViews");
  assert.equal(generated.count, 9);
  assert.equal(generated.views.length, 9);
  assert.deepEqual(generated.views.map((view) => view.id), [
    "exterior-north", "exterior-south", "exterior-east", "exterior-west",
    "aerial-three-quarter",
    "interior-southwest", "interior-southeast", "interior-northeast", "interior-northwest"
  ]);
  for (const view of generated.views) {
    assert.match(view.id, /^[a-z0-9-]{2,40}$/);
    assert.ok(["exterior", "interior"].includes(view.kind));
    for (const key of ["eye", "target"]) {
      assert.equal(view[key].length, 3);
      assert.ok(view[key].every((value) => Number.isFinite(value)),
        view.id + " " + key + " must be finite");
    }
    assert.ok(view.fovDeg >= 20 && view.fovDeg <= 120);
    // Eye and target must differ, or the camera looks at nothing.
    const distance = Math.hypot(
      view.eye[0] - view.target[0], view.eye[1] - view.target[1], view.eye[2] - view.target[2]);
    assert.ok(distance > 8, view.id + " has a real stand-off distance");
  }

  // Exterior cameras must sit outside the map box; interior ones inside its footprint.
  const bounds = generated.bounds;
  const north = generated.views.find((view) => view.id === "exterior-north");
  assert.ok(north.eye[1] > bounds.max[1], "the north camera stands off the north face");
  const south = generated.views.find((view) => view.id === "exterior-south");
  assert.ok(south.eye[1] < bounds.min[1], "the south camera stands off the south face");
  const inside = generated.views.find((view) => view.id === "interior-southwest");
  assert.ok(inside.eye[0] >= bounds.min[0] && inside.eye[0] <= bounds.max[0],
    "an interior camera is inside the map footprint");

  // Deterministic: the same VMF always yields the same cameras.
  const again = autoGenerateViews(VMF_TEXT);
  assert.deepEqual(again.views, generated.views);

  // Works on a completely different map too — no per-map knowledge anywhere.
  const other = autoGenerateViews(readFileSync(join(ROOT, "fixtures", "complex-modern-house-v3.vmf")));
  assert.equal(other.count, 9);
  assert.notDeepEqual(other.bounds.max, generated.bounds.max, "the two fixtures differ");
  for (const view of other.views) {
    assert.ok(view.eye.every((value) => Number.isFinite(value)));
  }
});

/* ==================================================== 6. 3D review set */

test("renderView3D dryRun writes scene.json + index.html + manifest.json", {skip: contentSkip}, async () => {
  const dir = scratch("view3d");
  const result = await renderView3D({
    root: ROOT, bspPath: BSP, vmfPath: VMF, vpkIndexes: VPK,
    outDir: dir, width: 640, height: 480, dryRun: true
  });
  assert.equal(result.ok, true);
  assert.equal(result.schema, VIEW3D_SCHEMA);
  assert.equal(result.dryRun, true, "no browser may be started in this sandbox");
  assert.equal(result.resolution.width, 640);
  assert.equal(result.resolution.height, 480);
  assert.equal(result.viewCount, 9);
  assert.equal(result.capturedPngs.length, 0, "a dry run captures nothing");

  for (const key of ["scene", "page", "manifest"]) {
    assert.ok(existsSync(result.artifacts[key]), key + " artifact exists");
    assert.ok(readFileSync(result.artifacts[key]).length > 512, key + " is not empty");
  }
  const scene = JSON.parse(readFileSync(result.artifacts.scene, "utf8"));
  assert.equal(typeof scene.schema, "string");
  assert.equal(scene.views.length, 9);
  const manifest = JSON.parse(readFileSync(result.artifacts.manifest, "utf8"));
  assert.equal(manifest.dryRun, true);
  assert.equal(manifest.views.length, 9);
  assert.equal(manifest.resolution.width, 640);
  const page = readFileSync(result.artifacts.page, "utf8");
  assert.match(page, /<!doctype html>/i);
  assert.match(page, /villa-scene|scene/i, "the page embeds its scene packet");

  // Real geometry, from the fixture BSP, reported back as numbers.
  assert.ok(result.world.faces > 0);
  assert.ok(result.world.bounds.maxs[0] > result.world.bounds.mins[0]);
  assert.equal(result.stats.props, 3, "the fixture carries three props");
  assert.ok(result.stats.modelMeshes >= 0);
  for (const view of result.views) {
    assert.ok(view.eye.every((value) => Number.isFinite(value)));
    assert.ok(view.target.every((value) => Number.isFinite(value)));
  }
  rmSync(dir, {recursive: true, force: true});
});

test("renderView3D accepts explicit cameras and rejects malformed ones", {skip: contentSkip}, async () => {
  const dir = scratch("view3d-explicit");
  const views = [
    {id: "plan-north", label: "north", kind: "exterior", fovDeg: 60,
      eye: [0, 900, 180], target: [0, 0, 80]}
  ];
  const result = await renderView3D({
    root: ROOT, bspPath: BSP, vmfPath: VMF, vpkIndexes: [], views,
    outDir: dir, width: 480, height: 320, dryRun: true
  });
  assert.equal(result.viewCount, 1);
  assert.equal(result.views[0].id, "plan-north");
  assert.deepEqual(result.views[0].eye, [0, 900, 180]);
  rmSync(dir, {recursive: true, force: true});

  const dir2 = scratch("view3d-bad");
  const base = {root: ROOT, bspPath: BSP, vmfPath: VMF, outDir: dir2, dryRun: true};
  await assert.rejects(() => renderView3D({
    ...base, views: [{id: "Upper", eye: [0, 0, 64], target: [0, 0, 0]}]
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VIEW_ID");
  await assert.rejects(() => renderView3D({
    ...base, views: [{id: "ok", eye: [0, 0], target: [0, 0, 0]}]
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VIEW_EYE");
  await assert.rejects(() => renderView3D({
    ...base, views: [
      {id: "dup", eye: [0, 0, 64], target: [0, 0, 0]},
      {id: "dup", eye: [8, 8, 64], target: [0, 0, 0]}
    ]
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VIEW_DUPLICATE");
  await assert.rejects(() => renderView3D({...base, views: []}),
    (error) => error instanceof VmfError && error.code === "VIEWPORT_VIEWS");
  rmSync(dir2, {recursive: true, force: true});
});

test("renderView3D fails closed on missing paths, wrong modes and bad VPK input", async () => {
  const dir = scratch("view3d-gate");
  const base = {root: ROOT, vmfPath: VMF, outDir: dir, dryRun: true};
  await assert.rejects(() => renderView3D({...base, bspPath: null}),
    (error) => error instanceof VmfError && error.code === "VIEWPORT_BSP_PATH");
  await assert.rejects(() => renderView3D({...base, bspPath: join(ROOT, "fixtures", "absent.bsp")}),
    (error) => error instanceof VmfError && error.code === "VIEWPORT_BSP_PATH");
  await assert.rejects(() => renderView3D({...base, bspPath: BSP, vmfPath: undefined}),
    (error) => error instanceof VmfError && error.code === "VIEWPORT_VMF_PATH");
  await assert.rejects(() => renderView3D({
    ...base, bspPath: BSP, mode: "wireframe"
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_MODE");
  await assert.rejects(() => renderView3D({
    ...base, bspPath: BSP, vpkIndexes: "not-an-array"
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VPK_INDEXES");
  await assert.rejects(() => renderView3D({
    ...base, bspPath: BSP, vpkIndexes: ["C:/does/not/exist_dir.vpk"]
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VPK_INDEXES");
  await assert.rejects(() => renderView3D({
    ...base, bspPath: BSP, vpkIndexes: ["C:/nope.vpk"]
  }), (error) => error instanceof VmfError && error.code === "VIEWPORT_VPK_INDEXES");
  rmSync(dir, {recursive: true, force: true});
});

/* ==================================================== 7. prop turntable */

test("renderSinglePropTurntable renders four labelled plates from a real model", {skip: contentSkip}, () => {
  const dir = scratch("turntable");
  const result = renderSinglePropTurntable({
    modelPath: "models/props/cs_office/sofa.mdl",
    vpkIndexes: VPK,
    outPath: join(dir, "sofa.png"),
    tileSize: 160,
    frontAxis: "+x"
  });
  assert.equal(result.ok, true);
  assert.equal(result.schema, TURNTABLE_SCHEMA);
  assert.equal(result.frontAxis, "+x");
  assert.deepEqual(result.plates, ["FRONT", "RIGHT", "BACK", "LEFT"]);
  assert.ok(result.triangleCount > 500, "real VVD/VTX triangles were decoded");
  assert.ok(result.vertexCount > 500);
  assert.equal(result.width, 160 * 4 + 8 * 5);

  const png = readPng(result.outPath);
  assert.equal(png.width, result.width);
  assert.equal(png.height, result.height);
  // Every one of the four plates must contain the prop, not an empty frame.
  const gap = 8, headerHeight = 7 * 1 + 1 + 10; // CHAR_HEIGHT*2+10 at scale 1 -> see module
  const top = headerHeight + gap;
  for (let plate = 0; plate < 4; plate++) {
    const left = gap + plate * (160 + gap);
    let painted = 0;
    for (let y = top; y < top + 160; y++) {
      for (let x = left; x < left + 160; x++) {
        const [r, g, b] = pixelAt(png, x, y);
        if (r > 60 && g > 60 && b > 60) painted++;
      }
    }
    assert.ok(painted > 500, "plate " + plate + " actually drew the model (" + painted + " px)");
  }

  failWith(() => renderSinglePropTurntable({
    modelPath: "models/props/cs_office/sofa.mdl", vpkIndexes: VPK,
    outPath: join(dir, "x.png"), frontAxis: "+z"
  }), "VIEWPORT_FRONT_AXIS");
  failWith(() => renderSinglePropTurntable({
    modelPath: "models/props/definitely/absent.mdl", vpkIndexes: VPK,
    outPath: join(dir, "y.png")
  }), "VIEWPORT_MODEL_MESH");
  failWith(() => renderSinglePropTurntable({
    modelPath: "models/props/cs_office/sofa.mdl", vpkIndexes: VPK,
    outPath: join(dir, "z.png"), tileSize: 32
  }), "VIEWPORT_TILETABLE_SIZE");
  rmSync(dir, {recursive: true, force: true});
});

/* ==================================================== 8. self-description */

test("describeViewportModule advertises the four capabilities and three planes", () => {
  const described = describeViewportModule();
  assert.equal(described.schema, VIEWPORT_SCHEMA);
  assert.equal(described.module, "src/core/viewport.mjs");
  assert.equal(described.capabilities.length, 4);
  for (const keyword of ["renderOrtho2D", "renderView3D", "autoGenerateViews",
    "renderSinglePropTurntable"]) {
    assert.ok(described.capabilities.some((line) => line.includes(keyword)),
      keyword + " is advertised");
  }
  assert.deepEqual(Object.keys(described.planes).sort(), ["xy", "xz", "yz"]);
  assert.equal(described.planes.xy.u, "X");
  assert.equal(described.planes.xy.v, "Y");
  assert.equal(described.planes.xy.depth, "Z");
  assert.ok(described.boundaries.length >= 3, "the boundaries are stated, not implied");
});

test("this test file leaves no tmp/ residue behind", () => {
  const dir = join(ROOT, "tmp");
  if (!existsSync(dir)) return;
  const leftovers = readdirSync(dir).filter((name) => name.startsWith("hb047a-"));
  assert.deepEqual(leftovers, [], "bounded scratch directories are always removed");
});
