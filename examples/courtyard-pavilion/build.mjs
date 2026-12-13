import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { HammerSession } from "../../src/index.mjs";
import { renderOrtho2D } from "../../src/core/viewport.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const vmfPath = resolve(__dirname, "courtyard-pavilion.vmf");

// Verified stock Source 1 VPK materials (neutral architectural palette, zero blue-cast trim)
const MAT = {
  sky: "TOOLS/TOOLSSKYBOX",
  grass: "maxofs2d/grass_01",
  paver: "stone/stonefloor008a",
  concreteLight: "concrete/concretefloor011a",
  charcoal: "concrete/concretewall002a",
  stoneBlock: "de_dust/tilefloor01",
  plasterWarm: "cs_italy/plasterwall01",
  plasterWhite: "cs_italy/plasterwall02",
  ceiling: "plaster/milceil001",
  woodFloor: "wood/woodfloor006a",
  woodFeature: "wood/woodwall009a",
  woodTrim: "wood/woodshelf005a",
  poolTile: "tile/tilefloor011a",
  glass: "glass/prodwndwa",
};

const session = HammerSession.create({
  vmfPath,
  workDir: repoRoot,
  skyname: "sky_day01_01",
});

function must(command, params) {
  const res = session.exec(command, params);
  if (!res.ok) {
    throw new Error(`${command} failed: ${res.code} — ${res.message}`);
  }
  return res.result;
}

function block(min, max, material) {
  return must("geo.primitive", {
    kind: "block",
    bounds: { min, max },
    material,
  });
}

// 1. Sealed skybox enclosure & manicured grass lawn base (x: -512..512, y: -512..512, z: -32..448)
block([-512, -512, -32], [512, 512, 0], MAT.grass);
block([-512, -512, 432], [512, 512, 448], MAT.sky);
block([-528, -512, -32], [-512, 512, 448], MAT.sky);
block([512, -512, -32], [528, 512, 448], MAT.sky);
block([-512, -528, -32], [512, -512, 448], MAT.sky);
block([-512, 512, -32], [512, 528, 448], MAT.sky);

// 2. Courtyard stone-block perimeter walls with non-overlapping charcoal coping
block([-448, -432, 0], [-432, -64, 80], MAT.stoneBlock);
block([-450, -432, 80], [-430, -64, 86], MAT.charcoal);

block([432, -432, 0], [448, -64, 80], MAT.stoneBlock);
block([430, -432, 80], [450, -64, 86], MAT.charcoal);

block([-448, -448, 0], [-112, -432, 80], MAT.stoneBlock);
block([-450, -450, 80], [-112, -432, 86], MAT.charcoal);

block([112, -448, 0], [448, -432, 80], MAT.stoneBlock);
block([112, -450, 80], [450, -432, 86], MAT.charcoal);

// 3. Courtyard dark-slate terrace patio, entry stepping stones, and west reflecting pool
// Main south terrace patio under the overhang & east pergola
block([-384, -144, 0], [384, -64, 4], MAT.paver);
block([96, -336, 0], [384, -144, 4], MAT.paver);
// Entry walkway stepping stones
block([-96, -400, 0], [96, -144, 4], MAT.concreteLight);
block([-88, -104, 4], [88, -64, 8], MAT.concreteLight);

// West reflecting pool (clean tile basin + light concrete coping)
block([-352, -352, 0], [-160, -192, 4], MAT.poolTile);
block([-368, -368, 0], [-144, -352, 14], MAT.concreteLight);
block([-368, -192, 0], [-144, -176, 14], MAT.concreteLight);
block([-368, -352, 0], [-352, -192, 14], MAT.concreteLight);
block([-160, -352, 0], [-144, -192, 14], MAT.concreteLight);

// East courtyard timber pergola (casts clean architectural slat shadows onto the patio)
block([128, -320, 4], [140, -308, 128], MAT.charcoal);
block([356, -320, 4], [368, -308, 128], MAT.charcoal);
block([128, -320, 128], [368, -308, 138], MAT.charcoal);
block([128, -308, 128], [140, -144, 138], MAT.charcoal);
block([356, -308, 128], [368, -144, 138], MAT.charcoal);
for (let y = -296; y <= -160; y += 28) {
  block([140, y, 130], [356, y + 6, 138], MAT.woodTrim);
}

// 4. Two-storey modern pavilion (x: -384..384, y: -64..352, z: 0..304)
// Warm walnut interior floor
block([-384, -64, 0], [384, 352, 8], MAT.woodFloor);

// North feature wall (split: warm timber accent behind living room, warm plaster behind study/bar)
block([-384, 336, 8], [0, 352, 288], MAT.woodFeature);
block([0, 336, 8], [384, 352, 288], MAT.plasterWarm);

// West wall with wide architectural window
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [-384, -48, 8], max: [-368, 336, 288] },
    axis: "y",
    min: -16,
    max: 192,
    bottom: 48,
    top: 232,
    frame: true,
    glass: true,
    material: MAT.plasterWarm,
    frameMaterial: MAT.charcoal,
    glassMaterial: MAT.glass,
  },
});

// East wall with upper mezzanine window
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [368, -48, 8], max: [384, 336, 288] },
    axis: "y",
    min: 0,
    max: 192,
    bottom: 184,
    top: 264,
    frame: true,
    glass: true,
    material: MAT.plasterWarm,
    frameMaterial: MAT.charcoal,
    glassMaterial: MAT.glass,
  },
});

// Ground-floor south facade (light architectural concrete + charcoal mullions + walnut door frame)
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [-384, -64, 8], max: [-96, -48, 152] },
    axis: "x",
    min: -344,
    max: -120,
    bottom: 16,
    top: 140,
    frame: true,
    glass: true,
    material: MAT.concreteLight,
    frameMaterial: MAT.charcoal,
    glassMaterial: MAT.glass,
  },
});
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [-96, -64, 8], max: [96, -48, 152] },
    axis: "x",
    min: -64,
    max: 64,
    bottom: 8,
    top: 132,
    frame: true,
    glass: false,
    material: MAT.concreteLight,
    frameMaterial: MAT.woodTrim,
  },
});
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [96, -64, 8], max: [384, -48, 152] },
    axis: "x",
    min: 120,
    max: 344,
    bottom: 16,
    top: 140,
    frame: true,
    glass: true,
    material: MAT.concreteLight,
    frameMaterial: MAT.charcoal,
    glassMaterial: MAT.glass,
  },
});

// Second-floor south panoramic volume (warm white plaster contrast above concrete base)
must("geo.construct", {
  kind: "wall_aperture",
  spec: {
    bounds: { min: [-384, -64, 152], max: [384, -48, 288] },
    axis: "x",
    min: -344,
    max: 344,
    bottom: 168,
    top: 272,
    frame: true,
    glass: true,
    material: MAT.plasterWhite,
    frameMaterial: MAT.charcoal,
    glassMaterial: MAT.glass,
  },
});

// Cantilevered flat roof slab + non-overlapping dark charcoal parapet fascia
block([-416, -128, 288], [416, 384, 304], MAT.ceiling);
block([-420, -132, 288], [420, -128, 310], MAT.charcoal);
block([-420, 384, 288], [420, 388, 310], MAT.charcoal);
block([-420, -128, 288], [-416, 384, 310], MAT.charcoal);
block([416, -128, 288], [420, 384, 310], MAT.charcoal);

// Slim charcoal steel columns supporting the cantilevered roof overhang
block([-368, -112, 4], [-356, -100, 288], MAT.charcoal);
block([356, -112, 4], [368, -100, 288], MAT.charcoal);

// 5. Interior double-height mezzanine (east half) + glass balustrade + open-riser timber stairs
must("geo.construct", {
  kind: "storey_slab",
  spec: {
    bounds: { min: [0, -48, 144], max: [368, 336, 160] },
    thickness: 16,
    material: MAT.woodFloor,
    exteriorMaterial: MAT.woodTrim,
  },
});

must("geo.construct", {
  kind: "stair_flight",
  spec: {
    bounds: { min: [-192, 240, 8], max: [0, 328, 152] },
    axis: "x",
    rise: 12,
    tread: 16,
    openRiser: true,
    treadThickness: 4,
    handrail: false,
    material: MAT.woodTrim,
  },
});

must("geo.construct", {
  kind: "railing",
  spec: {
    from: [6, -40, 160],
    to: [6, 232, 160],
    height: 40,
    postSpacing: 48,
    style: "glass",
    railMaterial: MAT.woodTrim,
    glassMaterial: MAT.glass,
  },
});

// 6. Ground-floor lounge counter island
must("geo.construct", {
  kind: "counter_run",
  spec: {
    bounds: { min: [176, 32, 8], max: [224, 208, 44] },
    axis: "y",
    cabinetMaterial: MAT.woodTrim,
    counterMaterial: MAT.concreteLight,
    backsplash: true,
  },
});

// 7. Grounded stock VPK static props + collect exact .vvd bounds for 2D plan projection
const customModelBounds = new Map();
function propStatic(model, origin, angles = [0, 0, 0]) {
  const norm = model.toLowerCase();
  if (!customModelBounds.has(norm)) {
    const info = session.exec("assets.model", { model });
    if (info.ok) {
      const b = info.result.model?.geometryBounds || info.result.model?.hull;
      if (b) customModelBounds.set(norm, b);
    }
  }
  return must("entity.place", {
    mode: "point",
    classname: "prop_static",
    origin,
    angles,
    keyvalues: { model, solid: "6" },
  });
}

// Ground-floor double-height living lounge (floor z = 8)
propStatic("models/props_c17/furniturecouch001a.mdl", [-288, 72, 8 + 16.6], [0, 0, 0]);
propStatic("models/props_c17/furnituretable001a.mdl", [-196, 72, 8 + 18.2], [0, 0, 0]);
propStatic("models/props_c17/furniturechair001a.mdl", [-196, 16, 8 + 19.9], [0, 90, 0]);
propStatic("models/props_c17/furniturechair001a.mdl", [-196, 128, 8 + 19.9], [0, 270, 0]);
propStatic("models/props_interiors/furniture_lamp01a.mdl", [-324, 152, 8 + 33.5], [0, 0, 0]);
propStatic("models/props_c17/furnitureshelf001a.mdl", [-320, 316, 8 + 43.3], [0, 270, 0]);

// Second-floor mezzanine study overlooking the courtyard (floor z = 160)
propStatic("models/props_interiors/furniture_desk01a.mdl", [184, 64, 160 + 19.7], [0, 270, 0]);
propStatic("models/props_lab/monitor02.mdl", [184, 64, 160 + 39.2], [0, 270, 0]);
propStatic("models/props_c17/furniturechair001a.mdl", [184, 112, 160 + 19.9], [0, 270, 0]);
propStatic("models/props_interiors/furniture_lamp01a.mdl", [256, 36, 160 + 33.5], [0, 0, 0]);
propStatic("models/props_c17/furnitureshelf001a.mdl", [340, 224, 160 + 43.3], [0, 180, 0]);

// Courtyard benches under pergola and beside reflecting pool (patio z = 4)
propStatic("models/props_c17/bench01a.mdl", [244, -228, 4 + 19.6], [0, 180, 0]);
propStatic("models/props_c17/bench01a.mdl", [-256, -112, 4 + 19.6], [0, 270, 0]);

// 8. Golden-hour sunlight + warm interior lights + cubemaps + spawn
must("entity.place", {
  mode: "point",
  classname: "light_environment",
  origin: [0, -240, 360],
  angles: [0, 235, 0],
  keyvalues: {
    pitch: "-34",
    _light: "255 236 206 540",
    _ambient: "156 184 224 150",
    SunSpreadAngle: "4",
  },
});

for (const [x, y, z, color] of [
  [-208, 80, 240, "255 236 208 260"],
  [208, 120, 128, "255 232 196 220"],
  [-112, 272, 224, "255 238 214 200"],
  [192, 96, 260, "255 238 212 240"],
]) {
  must("entity.place", {
    mode: "point",
    classname: "light",
    origin: [x, y, z],
    keyvalues: { _light: color },
  });
}

for (const [x, y, z] of [
  [-256, -272, 64],
  [-196, 72, 72],
  [184, 96, 216],
]) {
  must("entity.place", { mode: "point", classname: "env_cubemap", origin: [x, y, z] });
}

must("entity.place", {
  mode: "point",
  classname: "info_player_start",
  origin: [0, -320, 20],
  angles: [0, 90, 0],
});

// 9. Save VMF, run Alt+P check, and render 2D plans with real rotated .vvd prop hulls
const saved = session.save(vmfPath);
const check = must("inspect.check", { op: "check" });
const vmfText = readFileSync(vmfPath, "utf8");

const xy = renderOrtho2D({
  vmfBytesOrText: vmfText,
  plane: "xy",
  width: 900,
  height: 900,
  showGrid: true,
  showEntities: true,
  showPropBounds: true,
  customModelBounds,
  label: "courtyard-pavilion (XY plan)",
  outPath: resolve(__dirname, "top-xy.png"),
});
const xz = renderOrtho2D({
  vmfBytesOrText: vmfText,
  plane: "xz",
  width: 900,
  height: 500,
  showGrid: true,
  showEntities: true,
  showPropBounds: true,
  customModelBounds,
  label: "courtyard-pavilion (XZ elevation)",
  outPath: resolve(__dirname, "side-xz.png"),
});

console.log(JSON.stringify({
  vmf: saved.filePath,
  bytes: saved.bytes,
  errors: check.check.errorCount,
  warnings: check.check.warningCount,
  propBoundsDrawnXY: xy.stats.propBoundsDrawn,
  entityArrowsXY: xy.stats.entityArrows,
  xyPng: xy.pngBytes,
  xzPng: xz.pngBytes,
}, null, 2));
