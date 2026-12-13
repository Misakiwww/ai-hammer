import { mkdirSync, copyFileSync, rmSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { HammerSession } from "../../src/index.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../..");
const vmfPath = resolve(__dirname, "courtyard-pavilion.vmf");

// Curated verified Source 1 VPK materials (japandi-warm + modern-coastal)
const MAT = {
  sky: "TOOLS/TOOLSSKYBOX",
  courtyard: "stone/stonefloor003a",
  poolRim: "stone/stonetrim003a",
  poolFloor: "tile/tilefloor011a",
  concrete: "concrete/concretewall021a",
  plaster: "plaster/infintwllc",
  ceiling: "plaster/milceil001",
  woodFloor: "wood/milflr002lit",
  woodTrim: "wood/woodshelf005a",
  metalTrim: "metal/drtrimc",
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
    throw new Error(`${command} failed: ${res.code} — ${res.message} (${JSON.stringify(res)})`);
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

// 1. Sealed skybox enclosure & courtyard ground (x: -512..512, y: -512..512, z: -32..448)
block([-512, -512, -32], [512, 512, 0], MAT.courtyard);
block([-512, -512, 432], [512, 512, 448], MAT.sky);
block([-528, -512, -32], [-512, 512, 448], MAT.sky);
block([512, -512, -32], [528, 512, 448], MAT.sky);
block([-512, -528, -32], [512, -512, 448], MAT.sky);
block([-512, 512, -32], [512, 528, 448], MAT.sky);

// 2. Courtyard perimeter low walls with metal coping
block([-448, -448, 0], [-432, -64, 88], MAT.concrete);
block([-450, -450, 88], [-430, -64, 94], MAT.metalTrim);
block([432, -448, 0], [448, -64, 88], MAT.concrete);
block([430, -450, 88], [450, -64, 94], MAT.metalTrim);
block([-432, -448, 0], [-128, -432, 88], MAT.concrete);
block([-432, -450, 88], [-128, -430, 94], MAT.metalTrim);
block([128, -448, 0], [432, -432, 88], MAT.concrete);
block([128, -450, 88], [432, -430, 94], MAT.metalTrim);

// 3. Courtyard reflecting pool (west lawn) & stone entry step
block([-368, -368, 0], [-144, -176, 4], MAT.poolFloor);
block([-384, -384, 0], [-128, -368, 16], MAT.poolRim);
block([-384, -176, 0], [-128, -160, 16], MAT.poolRim);
block([-384, -368, 0], [-368, -176, 16], MAT.poolRim);
block([-144, -368, 0], [-128, -176, 16], MAT.poolRim);
// Stepping walkway from south gate to front door
block([-96, -400, 0], [96, -112, 4], MAT.poolRim);
block([-96, -112, 0], [96, -64, 8], MAT.poolRim);

// 4. Two-storey modern pavilion shell (x: -384..384, y: -64..352, z: 0..304)
// Warm wood interior floor
block([-384, -64, 0], [384, 352, 8], MAT.woodFloor);

// North back wall (full height 8..288)
block([-384, 336, 8], [384, 352, 288], MAT.plaster);

// West wall with wide architectural window opening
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
    material: MAT.plaster,
    frameMaterial: MAT.metalTrim,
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
    material: MAT.plaster,
    frameMaterial: MAT.metalTrim,
    glassMaterial: MAT.glass,
  },
});

// South ground-floor facade: 3 bays (left glass window, center entry doorway, right glass window)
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
    material: MAT.concrete,
    frameMaterial: MAT.metalTrim,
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
    material: MAT.concrete,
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
    material: MAT.concrete,
    frameMaterial: MAT.metalTrim,
    glassMaterial: MAT.glass,
  },
});

// South second-floor panoramic curtain wall (152..288)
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
    material: MAT.concrete,
    frameMaterial: MAT.metalTrim,
    glassMaterial: MAT.glass,
  },
});

// Cantilevered flat roof slab with deep south overhang & dark fascia
block([-416, -128, 288], [416, 384, 304], MAT.ceiling);
block([-420, -132, 288], [420, -128, 308], MAT.metalTrim);
block([-420, 384, 288], [420, 388, 308], MAT.metalTrim);
block([-420, -128, 288], [-416, 384, 308], MAT.metalTrim);
block([416, -128, 288], [420, 384, 308], MAT.metalTrim);

// Two exterior architectural columns supporting the deep overhang
block([-368, -112, 0], [-352, -96, 288], MAT.metalTrim);
block([352, -112, 0], [368, -96, 288], MAT.metalTrim);

// 5. Interior double-height mezzanine slab (east half) + glass railing + cantilevered stairs
must("geo.construct", {
  kind: "storey_slab",
  spec: {
    bounds: { min: [0, -48, 144], max: [368, 336, 160] },
    thickness: 16,
    material: MAT.woodFloor,
    exteriorMaterial: MAT.woodTrim,
  },
});

// Open-riser timber stair flight ascending along the north wall (x: -192..0, y: 240..328, z: 8..152)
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

// Glass balustrade along the mezzanine overlook edge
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

// 6. Ground-floor east lounge bar / kitchen island counter
must("geo.construct", {
  kind: "counter_run",
  spec: {
    bounds: { min: [176, 32, 8], max: [224, 208, 44] },
    axis: "y",
    cabinetMaterial: MAT.woodTrim,
    counterMaterial: MAT.poolRim,
    backsplash: true,
  },
});

// 7. Grounded real VPK static props (exact .vvd minZ placement, zero clipping/floating)
function propStatic(model, origin, angles = [0, 0, 0]) {
  return must("entity.place", {
    mode: "point",
    classname: "prop_static",
    origin,
    angles,
    keyvalues: { model, solid: "6" },
  });
}

// Ground-floor double-height living area (floor z = 8)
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

// Courtyard benches facing the reflecting pool and pavilion (courtyard z = 0)
propStatic("models/props_c17/bench01a.mdl", [216, -264, 19.6], [0, 135, 0]);
propStatic("models/props_c17/bench01a.mdl", [-256, -120, 19.6], [0, 270, 0]);

// 8. Lighting rig (golden-hour sunlight + warm interior lights + cubemaps + spawn)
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

const interiorLights = [
  [-208, 80, 240, "255 236 208 260"],
  [208, 120, 128, "255 232 196 220"],
  [-112, 272, 224, "255 238 214 200"],
  [192, 96, 260, "255 238 212 240"],
];
for (const [x, y, z, color] of interiorLights) {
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
  origin: [0, -320, 16],
  angles: [0, 90, 0],
});

// 9. Save VMF, run Alt+P inspection + 2D orthographic renders
const saved = session.save(vmfPath);
const check = must("inspect.check", { op: "check" });
const xy = must("viewport.render", {
  mode: "ortho2d",
  plane: "xy",
  width: 900,
  height: 900,
  showGrid: true,
  showEntities: true,
  showPropBounds: true,
  label: "courtyard-pavilion (XY plan)",
  outPath: resolve(__dirname, "top-xy.png"),
});
const xz = must("viewport.render", {
  mode: "ortho2d",
  plane: "xz",
  width: 900,
  height: 500,
  showGrid: true,
  showEntities: true,
  showPropBounds: true,
  label: "courtyard-pavilion (XZ elevation)",
  outPath: resolve(__dirname, "side-xz.png"),
});

console.log(JSON.stringify({
  vmf: saved.filePath,
  bytes: saved.bytes,
  errors: check.check.errorCount,
  warnings: check.check.warningCount,
  sealed: check.check.leak?.sealed,
  brushes: check.check.brushCount,
  entities: check.check.entityCount,
  xyPng: xy.view.pngBytes,
  xzPng: xz.view.pngBytes,
}, null, 2));
