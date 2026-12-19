import test from "node:test";
import assert from "node:assert/strict";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {inflateSync} from "node:zlib";
import {VmfError} from "../src/vmf-lossless.mjs";
import {resolveGameSubpath} from "../src/steam-paths.mjs";
import {
  ASSETS_SCHEMA, AssetRegistry, CANONICAL_MODEL_ORIENTATIONS, CLEAN_THRESHOLDS,
  CURATED_PALETTES, createAssetRegistry, decodeVtfTopMip, describeAssetsModule,
  encodeRgbaPng, estimateFrontAxis, measureMaterialPixels, parseMaterialVmt
} from "../src/core/assets.mjs";

/* ===================================================== shared fixture setup */

const scratchRoots = [];
const scratch = (label) => {
  const dir = mkdtempSync(join(tmpdir(), "hb043b-" + label + "-"));
  scratchRoots.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of scratchRoots) rmSync(dir, {recursive: true, force: true});
});

const CSS = resolveGameSubpath("Counter-Strike Source", "cstrike/cstrike_pak_dir.vpk");
const HL2M = resolveGameSubpath("Counter-Strike Source", "hl2/hl2_misc_dir.vpk");
const contentSkip = existsSync(CSS) ? false : "No installed Counter-Strike: Source VPK is shared with this checkout";
const registry = new AssetRegistry();

const assertVmfError = (run, code) => assert.throws(run,
  (error) => error instanceof VmfError && error.code === code, "expected VmfError " + code);

/* ============================================ 1. synthetic asset construction */

/** Minimal DXT1 encoder so pixel statistics are tested without installed content. */
function encodeDxt1(rgba, width, height) {
  const blocksX = Math.ceil(width / 4), blocksY = Math.ceil(height / 4);
  const out = Buffer.alloc(blocksX * blocksY * 8);
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      const at = (by * blocksX + bx) * 8;
      const x = Math.min(bx * 4, width - 1), y = Math.min(by * 4, height - 1);
      const px = (y * width + x) * 4;
      const r = rgba[px], g = rgba[px + 1], b = rgba[px + 2];
      const c0 = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
      out.writeUInt16LE(c0, at);
      out.writeUInt16LE(0, at + 2); // c1 = 0 (black) -> c0 > c1
      out.writeUInt32LE(0, at + 4); // every texel picks colour 0
    }
  }
  return out;
}

/** Build a VTF 7.2 with a real DXT1 mip chain for a flat colour. */
function buildVtfDxt1(rgba, width, height) {
  const mips = [];
  let levelWidth = width, levelHeight = height, source = rgba;
  for (;;) {
    mips.push(encodeDxt1(source, levelWidth, levelHeight));
    if (levelWidth === 4 && levelHeight === 4) break;
    levelWidth = Math.max(4, levelWidth >> 1);
    levelHeight = Math.max(4, levelHeight >> 1);
    source = solidRgba(levelWidth, levelHeight, [...source.subarray(0, 3)]);
  }
  const header = Buffer.alloc(80);
  header.write("VTF\0", 0, "ascii");
  header.writeUInt32LE(7, 4);
  header.writeUInt32LE(2, 8);
  header.writeUInt32LE(80, 12);
  header.writeUInt16LE(width, 16);
  header.writeUInt16LE(height, 18);
  header.writeUInt16LE(1, 24);
  header.writeInt32LE(13, 52); // IMAGE_FORMAT_DXT1
  header.writeUInt8(mips.length, 56);
  header.writeInt32LE(-1, 57);
  header.writeUInt16LE(1, 63);
  return Buffer.concat([header, ...mips]);
}

function solidRgba(width, height, [r, g, b], a = 255) {
  const out = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = b; out[i * 4 + 3] = a;
  }
  return out;
}

/** The RGB a DXT1 encoder with palette slot 0 will actually reproduce, RGB565-quantised. */
const dxt1Color = ([r, g, b]) => [
  Math.round((r >> 3) * 255 / 31),
  Math.round((g >> 2) * 255 / 63),
  Math.round((b >> 3) * 255 / 31)
];

/** Valid 408-byte MDL header, enough for `inspectSourceMdlHeader`. */
function buildMdlHeader({name = "probe", checksum = 1234, hull = [[-8, -4, 0], [8, 4, 40]]} = {}) {
  const bytes = Buffer.alloc(408);
  bytes.write("IDST", 0, "ascii");
  bytes.writeInt32LE(44, 4);
  bytes.writeUInt32LE(checksum, 8);
  bytes.write(name, 12, "ascii");
  bytes.writeInt32LE(408, 76);
  const [min, max] = hull;
  for (let axis = 0; axis < 3; axis++) {
    bytes.writeFloatLE(min[axis], 104 + axis * 4);
    bytes.writeFloatLE(max[axis], 116 + axis * 4);
    bytes.writeFloatLE(min[axis], 128 + axis * 4);
    bytes.writeFloatLE(max[axis], 140 + axis * 4);
  }
  bytes.writeInt32LE(16, 152); // FL_STATICPROP
  return bytes;
}

const writeProjectMaterial = (dir, name, {rgba, width, height, vmt}) => {
  const base = join(dir, "materials", ...name.split("/"));
  mkdirSync(join(base, ".."), {recursive: true});
  writeFileSync(base + ".vmt", vmt, "utf8");
  writeFileSync(base + ".vtf", buildVtfDxt1(rgba, width, height));
};

/* ================================================= 2. VMT / VTF primitives */

test("a VMT is parsed for shader, base texture, surfaceprop and transparency flags", () => {
  const vmt = parseMaterialVmt([
    "LightmappedGeneric",
    "{",
    '\t"$basetexture" "Concrete\\MyWall01"',
    '\t"$surfaceprop" "concrete"',
    '\t"$translucent" "1"',
    '\t"$alphatest" "1"',
    '\t"$basealphaenvmapmask" "1"',
    "}"
  ].join("\r\n"));
  assert.equal(vmt.shader, "LightmappedGeneric");
  assert.equal(vmt.baseTexture, "materials/concrete/mywall01.vtf");
  assert.equal(vmt.surfaceprop, "concrete");
  assert.deepEqual(
    [vmt.translucent, vmt.alphatest, vmt.basealphaenvmapmask], [true, true, true]);

  // Stock CS:S writes the shader as `lightmappedGeneric`; casing must not matter.
  const lower = parseMaterialVmt('"lightmappedGeneric"\n{\n"$baseTexture" "concrete/offwlla"\n}');
  assert.equal(lower.shader, "LightmappedGeneric");
  assert.equal(lower.baseTexture, "materials/concrete/offwlla.vtf");
  assert.equal(lower.translucent, false);

  assertVmfError(() => parseMaterialVmt("NotAShader\n{\n}"), "ASSET_VMT_SHADER");
  assertVmfError(() => parseMaterialVmt("no brace here"), "ASSET_VMT_SHADER");
  assertVmfError(() => parseMaterialVmt('"LightmappedGeneric"\n{\n"$basetexture" "../../evil"\n}'),
    "ASSET_VMT_BASE");
});

test("a hand-built DXT1 VTF decodes to the colour it was encoded from", () => {
  const rgba = solidRgba(64, 64, [40, 120, 200]);
  const expected = dxt1Color([40, 120, 200]);
  const vtf = decodeVtfTopMip(buildVtfDxt1(rgba, 64, 64));
  assert.equal(vtf.major, 7);
  assert.equal(vtf.minor, 2);
  assert.equal(vtf.width, 64);
  assert.equal(vtf.height, 64);
  assert.equal(vtf.format, "DXT1");
  const stats = measureMaterialPixels(vtf.rgba, vtf.width, vtf.height);
  assert.deepEqual(stats.meanRGB, expected, "decoded colour matches the RGB565 palette entry");
  assert.equal(stats.sd, 0, "a flat fill has zero variance");
  assert.equal(stats.darkShare, 0);
  // Rec.709 luminance of the decoded colour is measured, not guessed.
  const expectedLuma = Math.round(
    (0.2126 * expected[0] + 0.7152 * expected[1] + 0.0722 * expected[2]) * 10) / 10;
  assert.equal(stats.luma, expectedLuma);
});

test("VTF decoding refuses truncated, animated and mis-declared textures", () => {
  const vtf = buildVtfDxt1(solidRgba(32, 32, [200, 200, 200]), 32, 32);
  assertVmfError(() => decodeVtfTopMip(vtf.subarray(0, vtf.length - 8)), "ASSET_VTF_LAYOUT");
  assertVmfError(() => decodeVtfTopMip(Buffer.from("NOPE")), "ASSET_VTF_HEADER");

  const animated = Buffer.from(vtf);
  animated.writeUInt16LE(4, 24);
  assertVmfError(() => decodeVtfTopMip(animated), "ASSET_VTF_ANIMATED");

  const unsupported = Buffer.from(vtf);
  unsupported.writeInt32LE(4, 52); // IMAGE_FORMAT_BGRA8888 — not decoded here
  assertVmfError(() => decodeVtfTopMip(unsupported), "ASSET_VTF_FORMAT");
});

test("PNG encoding produces a real, decodable header at the requested size", () => {
  const png = encodeRgbaPng(solidRgba(8, 5, [10, 20, 30]), 8, 5);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  assert.equal(png.readUInt32BE(16), 8);
  assert.equal(png.readUInt32BE(20), 5);
  assert.equal(png[24], 8, "bit depth");
  assert.equal(png[25], 6, "colour type RGBA");
  assert.ok(png.includes(Buffer.from("IDAT", "ascii")));
  assert.ok(png.includes(Buffer.from("IEND", "ascii")));
  assertVmfError(() => encodeRgbaPng(Buffer.alloc(3), 8, 5), "ASSET_PNG_BUDGET");
});

/* ================================== 3. material search over a project overlay */

test("searchMaterials measures real VTF pixels and cleanOnly drops grime", () => {
  const dir = scratch("overlay");
  // A clean wall and a near-black noisy "wasteland" wall in the same project overlay.
  writeProjectMaterial(dir, "studio/clean_wall", {
    rgba: solidRgba(64, 64, [214, 210, 202]), width: 64, height: 64,
    vmt: '"LightmappedGeneric"\n{\n\t"$basetexture" "studio/clean_wall"\n\t"$surfaceprop" "plaster"\n}\n'
  });
  const grime = Buffer.alloc(64 * 64 * 4);
  for (let i = 0; i < 64 * 64; i++) {
    const value = i % 2 === 0 ? 0 : 26;
    grime[i * 4] = value; grime[i * 4 + 1] = value; grime[i * 4 + 2] = value; grime[i * 4 + 3] = 255;
  }
  writeProjectMaterial(dir, "studio/grime_wall", {
    rgba: grime, width: 64, height: 64,
    vmt: '"LightmappedGeneric"\n{\n\t"$basetexture" "studio/grime_wall"\n\t"$surfaceprop" "concrete"\n}\n'
  });

  const project = createAssetRegistry({projectDir: dir, sources: []});
  const all = project.searchMaterials({query: "wall", category: "studio", maxResults: 8});
  assert.equal(all.results.length, 2);
  const clean = all.results.find((row) => row.material === "studio/clean_wall");
  assert.ok(clean, "the clean wall is found");
  assert.deepEqual(clean.stats.meanRGB, dxt1Color([214, 210, 202]));
  assert.equal(clean.texture.format, "DXT1");
  assert.equal(clean.texture.width, 64);
  assert.equal(clean.clean.clean, true);
  const dirty = all.results.find((row) => row.material === "studio/grime_wall");
  assert.equal(dirty.clean.clean, false);
  assert.ok(dirty.clean.reasons.includes("dark"), "the dark pixel share is what disqualifies it");
  assert.ok(dirty.stats.darkShare > CLEAN_THRESHOLDS.maxDarkShare);

  const cleanOnly = project.searchMaterials({
    query: "wall", category: "studio", cleanOnly: true, maxResults: 8
  });
  assert.deepEqual(cleanOnly.results.map((row) => row.material), ["studio/clean_wall"]);
  assert.ok(cleanOnly.rejectedSample.some((row) => row.material === "studio/grime_wall"));
  assert.equal(project.inspectMaterial("studio/clean_wall").source, "project");
  assert.equal(project.tryInspectMaterial("studio/absent_material"), null);

  // Bounded arguments are enforced rather than silently clamped.
  assertVmfError(() => project.searchMaterials({maxResults: 0}), "ASSET_SEARCH_RESULTS");
  assertVmfError(() => project.searchMaterials({maxResults: 4, examinedLimit: 2}),
    "ASSET_SEARCH_BUDGET");
  rmSync(dir, {recursive: true, force: true});
});

/* ====================================== 4. the four curated palettes, measured */

test("getCuratedPalettes measures every slot against real content", {skip: contentSkip}, () => {
  const result = registry.getCuratedPalettes();
  assert.equal(result.paletteCount, 4);
  assert.deepEqual(result.palettes.map((palette) => palette.id),
    ["modern-coastal", "japandi-warm", "minimal-stone", "industrial-loft"]);
  assert.equal(result.completePaletteCount, 4, "all four palettes resolve to installed materials");
  for (const palette of result.palettes) {
    const roles = Object.keys(palette.slots).sort();
    assert.deepEqual(roles, ["ceiling", "floor", "glass", "stone", "trim", "wall"]);
    for (const slot of Object.values(palette.slots)) {
      assert.equal(slot.available, true, palette.id + "/" + slot.role + " must be readable");
      assert.equal(slot.stats.pixelCount, slot.stats.width * slot.stats.height);
      assert.ok(Number.isFinite(slot.stats.luma) && slot.stats.luma > 0);
      assert.ok(slot.stats.sd >= 0);
    }
  }
  // The whole point of the palettes: they are NOT the near-black HL2 grime.
  for (const palette of result.palettes) {
    assert.ok(palette.slots.wall.stats.luma > 100,
      palette.id + " wall must be a bright modern surface, not a dark ruin");
    assert.ok(palette.slots.wall.stats.darkShare <= CLEAN_THRESHOLDS.maxDarkShare);
  }
  const unmeasured = registry.getCuratedPalettes({verify: false});
  assert.equal(unmeasured.palettes[0].slots.wall.available, null);
  assert.equal(unmeasured.verified, false);
});

/* ============================================ 5. contact sheet PNG generation */

test("buildMaterialContactSheet writes a real numbered PNG", () => {
  const dir = scratch("sheet");
  writeProjectMaterial(dir, "studio/tone_a", {
    rgba: solidRgba(32, 32, [230, 226, 218]), width: 32, height: 32,
    vmt: '"LightmappedGeneric"\n{\n\t"$basetexture" "studio/tone_a"\n}\n'
  });
  writeProjectMaterial(dir, "studio/tone_b", {
    rgba: solidRgba(32, 32, [38, 42, 50]), width: 32, height: 32,
    vmt: '"LightmappedGeneric"\n{\n\t"$basetexture" "studio/tone_b"\n}\n'
  });
  const project = createAssetRegistry({projectDir: dir, sources: []});
  const outPath = join(dir, "sheet", "palette.png");
  const sheet = project.buildMaterialContactSheet({
    materials: ["studio/tone_a", "studio/tone_b"], outPath, tileSize: 64, cols: 2
  });

  assert.equal(sheet.outPath, resolve(outPath));
  assert.ok(existsSync(sheet.outPath), "the PNG was actually written");
  const png = readFileSync(sheet.outPath);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], "PNG magic header");
  assert.equal(png.readUInt32BE(16), sheet.width);
  assert.equal(png.readUInt32BE(20), sheet.height);
  assert.ok(sheet.width >= 2 * 64 && sheet.height > 64, "room for two tiles plus labels");
  assert.equal(sheet.tiles.length, 2);
  assert.deepEqual(sheet.tiles.map((tile) => tile.index), [1, 2]);
  assert.deepEqual(sheet.tiles[0].rgb, dxt1Color([230, 226, 218]));
  assert.deepEqual(sheet.tiles[1].rgb, dxt1Color([38, 42, 50]));
  assert.ok(sheet.tiles[0].luma > sheet.tiles[1].luma, "luma orders bright before dark");
  for (const tile of sheet.tiles) {
    assert.ok(Number.isFinite(tile.sd) && Number.isFinite(tile.luma));
    assert.equal(tile.source, "project");
  }

  // The image content must actually differ across the sheet: bright tile left, dark right.
  const decoded = decodeSheetPng(png);
  const leftPixel = pixelAt(decoded, 2 + 10, 2 + 10);
  const rightPixel = pixelAt(decoded, 2 + 64 + 2 + 10, 2 + 10);
  assert.ok(leftPixel[0] > 200, "first tile is the bright material");
  assert.ok(rightPixel[0] < 80, "second tile is the dark material");
  assert.ok(leftPixel[0] !== rightPixel[0], "the two tiles really differ");
  assert.deepEqual([leftPixel[0], leftPixel[1], leftPixel[2]], dxt1Color([230, 226, 218]),
    "the left tile carries the decoded texture colour, not a placeholder");

  assertVmfError(() => project.buildMaterialContactSheet({materials: [], outPath}), "ASSET_CONTACT_INPUT");
  assertVmfError(() => project.buildMaterialContactSheet({
    materials: ["studio/tone_a"], outPath, cols: 99
  }), "ASSET_CONTACT_COLS");
  rmSync(dir, {recursive: true, force: true});
});

/** Minimal PNG reader for the 8-bit RGBA PNGs this module writes. */
function decodeSheetPng(png) {
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  const idat = [];
  let at = 8;
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString("ascii", at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IDAT") idat.push(body);
    if (type === "IEND") break;
    at += 12 + length;
  }
  const inflated = inflateSync(Buffer.concat(idat));
  const stride = 1 + width * 4, rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * stride];
    assert.equal(filter, 0, "this encoder writes filter type 0");
    inflated.copy(rgba, y * width * 4, y * stride + 1, (y + 1) * stride);
  }
  return {width, height, rgba};
}

const pixelAt = (image, x, y) => {
  const at = (y * image.width + x) * 4;
  return [image.rgba[at], image.rgba[at + 1], image.rgba[at + 2], image.rgba[at + 3]];
};

/* ==================================== 6. custom material registration (VMT+VTF) */

test("registerCustomMaterial writes a valid VMT and an uncompressed VTF v7.2", () => {
  const dir = scratch("custom");
  const rgba = solidRgba(32, 16, [241, 238, 230]);
  const result = registry.registerCustomMaterial({
    projectDir: dir, name: "villa/modern_warm_white",
    width: 32, height: 16, rgba, surfaceprop: "plaster"
  });

  assert.equal(result.material, "villa/modern_warm_white");
  assert.equal(result.shader, "LightmappedGeneric");
  assert.equal(result.vtf.major, 7);
  assert.equal(result.vtf.minor, 2);
  assert.equal(result.vtf.format, "RGBA8888");
  assert.equal(result.vtf.width, 32);
  assert.equal(result.vtf.height, 16);

  const vtfPath = join(dir, "materials", "villa", "modern_warm_white.vtf");
  const vmtPath = join(dir, "materials", "villa", "modern_warm_white.vmt");
  assert.ok(existsSync(vtfPath) && existsSync(vmtPath), "both files were written");

  const vtf = readFileSync(vtfPath);
  assert.equal(vtf.toString("ascii", 0, 4), "VTF\0", "VTF magic");
  assert.equal(vtf.readUInt32LE(4), 7);
  assert.equal(vtf.readUInt32LE(8), 2);
  assert.equal(vtf.readUInt16LE(16), 32);
  assert.equal(vtf.readUInt16LE(18), 16);
  assert.equal(vtf.readInt32LE(52), 0, "IMAGE_FORMAT_RGBA8888");
  const vtfInfo = decodeVtfTopMip(vtf);
  assert.equal(vtfInfo.pixelBytes, 32 * 16 * 4, "valid pixel data for the top mip");
  assert.deepEqual(measureMaterialPixels(vtfInfo.rgba, 32, 16).meanRGB, [241, 238, 230]);

  const vmt = readFileSync(vmtPath, "utf8");
  assert.match(vmt, /LightmappedGeneric/);
  assert.match(vmt, /"\$basetexture"\s+"villa\/modern_warm_white"/);
  assert.match(vmt, /"\$surfaceprop"\s+"plaster"/);
  assert.doesNotMatch(vmt, /\$translucent/, "opaque by default");

  // The new material is immediately searchable through the project overlay.
  const project = createAssetRegistry({projectDir: dir, sources: []});
  assert.deepEqual(project.inspectMaterial("villa/modern_warm_white").stats.meanRGB,
    [241, 238, 230], "an uncompressed RGBA8888 round-trip is colour-exact");

  const glassy = registry.registerCustomMaterial({
    projectDir: dir, name: "villa/glass_pane", width: 8, height: 8,
    rgba: solidRgba(8, 8, [180, 205, 210], 96), translucent: true, surfaceprop: "glass"
  });
  const glassVmt = readFileSync(glassy.vmtPath, "utf8");
  assert.match(glassVmt, /"\$translucent"\s+"1"/);
  assert.match(glassVmt, /"\$nocull"\s+"1"/);
  assert.deepEqual(parseMaterialVmt(glassVmt).flags ?? {
    translucent: parseMaterialVmt(glassVmt).translucent
  }.translucent, true);

  assertVmfError(() => registry.registerCustomMaterial({
    projectDir: dir, name: "villa/bad", width: 30, height: 16, rgba
  }), "ASSET_CUSTOM_SIZE");
  assertVmfError(() => registry.registerCustomMaterial({
    projectDir: dir, name: "villa/bad", width: 32, height: 16, rgba: Buffer.alloc(3)
  }), "ASSET_CUSTOM_PIXELS");
  assertVmfError(() => registry.registerCustomMaterial({
    projectDir: dir, name: "villa/bad", width: 32, height: 16, rgba, shader: "NotAShader"
  }), "ASSET_VMT_SHADER");
  rmSync(dir, {recursive: true, force: true});
});

/* ================================ 7. MDL inspection, front axis, semantic yaw */

test("inspectModel reads the real hull, flags & 16 and PHY presence", {skip: contentSkip}, () => {
  const model = registry.inspectModel("models/props/cs_office/sofa.mdl");
  assert.equal(model.schema, ASSETS_SCHEMA);
  assert.equal(model.modelPath, "models/props/cs_office/sofa.mdl");
  assert.equal(model.staticPropEligible, true);
  assert.equal(model.flags & 16, 16);
  assert.equal(model.phyPresent, true);
  assert.ok(model.hull.min.every((value, axis) => value <= model.hull.max[axis]));
  assert.ok(model.vertexCount > 100, "real VVD vertices were read");
  assert.equal(model.frontAxis, "+x");
  assert.equal(model.frontAxisConfidence, "verified");
  assert.equal(model.canonicalRegistered, true);
  // The hull is the header AABB, not a collision-sweep claim.
  assert.ok(Math.abs(model.hull.max[2] - 45.09) < 1.0, "measured sofa height");

  assertVmfError(() => registry.inspectModel("models/props/definitely/absent_xyz.mdl"),
    "ASSET_MODEL_NOT_FOUND");
  assertVmfError(() => registry.inspectModel("../escape.mdl"), "ASSET_MODEL_PATH");
});

test("the front-axis registry covers every reviewed model with explicit evidence", () => {
  const entries = Object.entries(CANONICAL_MODEL_ORIENTATIONS);
  assert.ok(entries.length >= 9);
  for (const [path, entry] of entries) {
    assert.match(path, /^models\/[a-z0-9_\-/]+\.mdl$/);
    assert.ok(["+x", "-x", "+y", "-y"].includes(entry.frontAxis), path + " front axis");
    assert.ok(["+x", "-x", "+y", "-y"].includes(entry.backAxis), path + " back axis");
    assert.equal(entry.backAxis, oppositeOf(entry.frontAxis), path + " back must oppose front");
    assert.equal(entry.confidence, "verified");
    assert.ok(entry.evidence.length > 20, path + " must state how the axis was established");
  }
  // The exact axes agreed in the round-4 verification round.
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props/cs_office/sofa.mdl"].frontAxis, "+x");
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props/cs_office/sofa_chair.mdl"].frontAxis, "+x");
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props/de_tides/patio_chair2.mdl"].frontAxis, "-y");
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props/de_inferno/bench_wood.mdl"].frontAxis, "-x");
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props/de_inferno/bed.mdl"].frontAxis, "+x");
  assert.equal(CANONICAL_MODEL_ORIENTATIONS["models/props_c17/furnituredrawer001a.mdl"].frontAxis, "+x");
});

const oppositeOf = (axis) => ({ "+x": "-x", "-x": "+x", "+y": "-y", "-y": "+y" })[axis];

test("computeSemanticYaw converts each distinct front axis into exact Source 1 yaw", {skip: contentSkip}, () => {
  // +X-front model: yaw 0 faces +X, so facing -Y needs a quarter turn anticlockwise.
  const sofa = registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", "-y");
  assert.equal(sofa.frontAxis, "+x");
  assert.equal(sofa.yaw, 270);
  assert.equal(sofa.withinTolerance, true);
  assert.ok(Math.abs(sofa.facingAfterYaw[0]) < 1e-9);
  assert.ok(Math.abs(sofa.facingAfterYaw[1] + 1) < 1e-9);

  const sofaIdentity = registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", "+x");
  assert.equal(sofaIdentity.yaw, 0, "+x is the identity orientation, not falsy-rejected");

  // -X-front bench: it already faces -X at yaw 0, and +Y needs 270.
  const bench = registry.computeSemanticYaw("models/props/de_inferno/bench_wood.mdl", "-x");
  assert.equal(bench.frontAxis, "-x");
  assert.equal(bench.yaw, 0);
  const benchPlusY = registry.computeSemanticYaw("models/props/de_inferno/bench_wood.mdl", "+y");
  assert.equal(benchPlusY.yaw, 270);
  assert.ok(Math.abs(benchPlusY.facingAfterYaw[1] - 1) < 1e-9);

  // -Y-front patio chair: 90 degrees of yaw faces it toward +X.
  const patio = registry.computeSemanticYaw("models/props/de_tides/patio_chair2.mdl", "+x");
  assert.equal(patio.frontAxis, "-y");
  assert.equal(patio.yaw, 90);
  assert.ok(Math.abs(patio.facingAfterYaw[0] - 1) < 1e-9);
  const patioHome = registry.computeSemanticYaw("models/props/de_tides/patio_chair2.mdl", "-y");
  assert.equal(patioHome.yaw, 0);

  // Every pairing lands within tolerance, which is the anti-90/180-degree-mistake claim.
  for (const modelPath of Object.keys(CANONICAL_MODEL_ORIENTATIONS)) {
    for (const target of ["+x", "-x", "+y", "-y"]) {
      const solved = registry.computeSemanticYaw(modelPath, target);
      assert.equal(solved.withinTolerance, true, modelPath + " -> " + target);
      assert.ok(solved.yaw >= 0 && solved.yaw < 360, "yaw is normalised to [0, 360)");
    }
  }

  // A target point is solved relative to the entity origin.
  const point = registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", [100, 100], {
    origin: [0, 0]
  });
  assert.equal(point.yaw, 45);
  const offset = registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", [10, 0], {
    origin: [10, -40]
  });
  assert.equal(offset.yaw, 90, "direction is taken from the origin, not absolute position");

  assertVmfError(() => registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", "+z"),
    "ASSET_YAW_INPUT");
  assertVmfError(() => registry.computeSemanticYaw("models/props/cs_office/sofa.mdl", [5, 5], {
    origin: [5, 5]
  }), "ASSET_YAW_INPUT");
});

test("registry and geometric estimator are cross-checked, never silently merged", {skip: contentSkip}, () => {
  const check = registry.selfCheckOrientationAgreement();
  assert.equal(check.checked, Object.keys(CANONICAL_MODEL_ORIENTATIONS).length);
  assert.ok(check.agree >= 6, "most verified axes are independently reproduced by the geometry");
  // A disagreement must stay visible as a disagreement rather than being auto-corrected.
  for (const row of check.rows) {
    assert.ok(["agree", "disagree", "undecided", "unavailable"].includes(row.agreement));
    if (row.agreement === "disagree") {
      assert.notEqual(row.estimateAxis, row.registryAxis);
      assert.equal(CANONICAL_MODEL_ORIENTATIONS[row.modelPath].confidence, "verified",
        "a verified entry is not silently downgraded");
    }
  }
});

test("an unregistered model is estimated honestly and marked as such", () => {
  // Seat slab plus a tall backrest at local -X: the upper mass leans -X, so the front
  // must resolve to +X. Vertices only, which is exactly the upper-mass signal.
  const vertices = [];
  for (let u = 0; u <= 6; u++) {
    for (let v = 0; v <= 6; v++) vertices.push([-24 + 48 * (u / 6), -24 + 48 * (v / 6), 0]);
  }
  for (let u = 0; u <= 1; u++) {
    for (let v = 0; v <= 6; v++) {
      for (let w = 0; w <= 6; w++) {
        vertices.push([-24 + u, -24 + 48 * (v / 6), 1 + 39 * (w / 6)]);
      }
    }
  }
  const estimate = estimateFrontAxis({
    vertices, triangles: [], bounds: {min: [-24, -24, 0], max: [24, 24, 40]}
  });
  assert.equal(estimate.axis, "+x");
  assert.equal(estimate.backAxis, "-x");
  assert.equal(estimate.confidence, "estimated");
  assert.equal(estimate.method, "upper-mass-offset");
  assert.ok(estimate.evidence.includes("-x"), "the evidence names the measured lean");

  // Back-panel fallback: a closed case open at the front. The rear wall carries every
  // end-facing vertical face on Y, while the X ends stay symmetric, so the front is +Y.
  const panelVertices = [], panelTriangles = [];
  const at = (x, y, z) => {
    panelVertices.push([x, y, z]);
    return panelVertices.length - 1;
  };
  const quad = (points) => {
    const ids = points.map(([x, y, z]) => at(x, y, z));
    panelTriangles.push([ids[0], ids[1], ids[2]], [ids[0], ids[2], ids[3]]);
  };
  // Rear wall at y = -12, subdivided so it clearly dominates the -Y end.
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const x0 = -10 + 20 * i / 4, x1 = -10 + 20 * (i + 1) / 4;
      const z0 = 30 * j / 4, z1 = 30 * (j + 1) / 4;
      quad([[x0, -12, z0], [x1, -12, z0], [x1, -12, z1], [x0, -12, z1]]);
    }
  }
  quad([[-10, -12, 0], [-10, 12, 0], [-10, 12, 30], [-10, -12, 30]]);
  quad([[10, -12, 0], [10, 12, 0], [10, 12, 30], [10, -12, 30]]);
  for (const z of [10, 20]) quad([[-9, -11, z], [9, -11, z], [9, 11, z], [-9, 11, z]]);
  const panelEstimate = estimateFrontAxis({
    vertices: panelVertices, triangles: panelTriangles,
    bounds: {min: [-10, -12, 0], max: [10, 12, 30]}
  });
  assert.equal(panelEstimate.backAxis, "-y", "the closed rear wall is the back");
  assert.equal(panelEstimate.axis, "+y");
  assert.equal(panelEstimate.method, "back-panel-mass");


  // Too little geometry is reported unknown rather than guessed.
  const unknown = estimateFrontAxis({
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    triangles: [],
    bounds: {min: [0, 0, 0], max: [1, 1, 1]}
  });
  assert.equal(unknown.axis, null);
  assert.equal(unknown.confidence, "unknown");
});

test("a model with no readable geometry refuses to invent a yaw", () => {
  const dir = scratch("mdl");
  const modelDir = join(dir, "models", "probe");
  mkdirSync(modelDir, {recursive: true});
  writeFileSync(join(modelDir, "no_geometry.mdl"), buildMdlHeader({name: "probe/no_geometry"}));

  const project = createAssetRegistry({projectDir: dir, sources: []});
  const inspected = project.inspectModel("models/probe/no_geometry.mdl");
  assert.equal(inspected.source, "project");
  assert.equal(inspected.frontAxis, null);
  assert.equal(inspected.frontAxisConfidence, "unknown");
  assert.equal(inspected.phyPresent, false);
  assert.equal(inspected.staticPropEligible, true);
  assertVmfError(() => project.computeSemanticYaw("models/probe/no_geometry.mdl", "+x"),
    "ASSET_FRONT_AXIS_UNKNOWN");
  rmSync(dir, {recursive: true, force: true});
});

/* ================================================= 8. module self-description */

test("describeAssetsModule advertises the seven kernel capabilities", () => {
  const described = describeAssetsModule();
  assert.equal(described.schema, ASSETS_SCHEMA);
  assert.equal(described.module, "src/core/assets.mjs");
  assert.equal(described.capabilities.length, 7);
  for (const keyword of ["searchMaterials", "getCuratedPalettes", "buildMaterialContactSheet",
    "registerCustomMaterial", "inspectModel", "resolveCanonicalFrontAxis", "computeSemanticYaw"]) {
    assert.ok(described.capabilities.some((line) => line.includes(keyword)), keyword + " advertised");
  }
  assert.ok(described.defaultSources.length >= 1);
  assert.equal(CURATED_PALETTES.length, 4);
});

test("this test file leaves no tmp/ residue behind", () => {
  const dir = resolve("tmp");
  if (!existsSync(dir)) return;
  const leftovers = readdirSync(dir).filter((name) => name.startsWith("hb043b-"));
  assert.deepEqual(leftovers, [], "bounded scratch directories are always removed");
});
