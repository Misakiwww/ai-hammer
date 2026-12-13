/**
 * P0 Large-Map Cordon Compile Bridge (`cordon-compile-bridge.mjs`).
 *
 * Implements authentic Valve Hammer Cordon cropping for multi-tens-of-megabytes
 * DarkRP maps (e.g. `rp_riverden_v1a`, 25 MiB VMF):
 *   1. Keeps only `world` solids & brush/point entities intersecting the Cordon AABB
 *      (plus global lighting/fog atmosphere entities, deliberately excluding remote
 *      3D `sky_camera` islands that would otherwise leak).
 *   2. Wraps the cropped region in a sealed 6-brush `TOOLS/TOOLSSKYBOX` hull with
 *      fresh monotonic IDs above the map's existing max ID.
 *   3. Optionally invokes real `vbsp.exe` (and `vvis.exe` / `vrad.exe`) in an
 *      isolated temp/output directory and returns structured leak + BSP evidence.
 *
 * Never mutates the source VMF on disk.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join, resolve } from "node:path";
import { VmfError, decodeVmf, digest, parseVmf } from "./vmf-lossless.mjs";
import { inspectGameToolchain } from "./source-game-toolchain.mjs";
import { inspectNativeBsp, assessCompileStages } from "./source-native-compile.mjs";

export const CORDON_COMPILE_SCHEMA = "source1-cordon-compile-bridge-v1";

const GLOBAL_ATMOS_CLASSES = new Set([
  "light_environment",
  "env_fog_controller",
  "shadow_control",
  "water_lod_control",
  "env_tonemap_controller",
  "color_correction",
]);

function aabbIntersects(a, b) {
  return (
    a.min[0] <= b.max[0] && a.max[0] >= b.min[0] &&
    a.min[1] <= b.max[1] && a.max[1] >= b.min[1] &&
    a.min[2] <= b.max[2] && a.max[2] >= b.min[2]
  );
}

function pointInside(p, box) {
  return (
    p[0] >= box.min[0] && p[0] <= box.max[0] &&
    p[1] >= box.min[1] && p[1] <= box.max[1] &&
    p[2] >= box.min[2] && p[2] <= box.max[2]
  );
}

function solidBounds(solidNode) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const child of solidNode.children) {
    if (child.kind !== "block" || child.name !== "side") continue;
    for (const sc of child.children) {
      if (sc.kind === "pair" && sc.key === "plane") {
        const nums = sc.value.match(/-?\d+(?:\.\d+)?/g);
        if (nums && nums.length >= 9) {
          for (let i = 0; i < 9; i += 3) {
            const x = Number(nums[i]), y = Number(nums[i + 1]), z = Number(nums[i + 2]);
            if (x < minX) minX = x; if (x > maxX) maxX = x;
            if (y < minY) minY = y; if (y > maxY) maxY = y;
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
          }
        }
      }
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function parseOrigin(val) {
  if (typeof val !== "string") return null;
  const parts = val.trim().split(/\s+/).map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
}

function makeAxisBoxSolid(idAlloc, min, max, material = "TOOLS/TOOLSSKYBOX") {
  const [x0, y0, z0] = min;
  const [x1, y1, z1] = max;
  // Standard Source inward-pointing CW plane triples (matches core/document.mjs)
  const faces = [
    { plane: `(${x0} ${y1} ${z1}) (${x1} ${y1} ${z1}) (${x1} ${y0} ${z1})`, u: "[1 0 0 0] 0.25", v: "[0 -1 0 0] 0.25" }, // top +Z
    { plane: `(${x0} ${y0} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y1} ${z0})`, u: "[1 0 0 0] 0.25", v: "[0 -1 0 0] 0.25" }, // bottom -Z
    { plane: `(${x0} ${y1} ${z1}) (${x0} ${y0} ${z1}) (${x0} ${y0} ${z0})`, u: "[0 1 0 0] 0.25", v: "[0 0 -1 0] 0.25" }, // west -X
    { plane: `(${x1} ${y1} ${z0}) (${x1} ${y0} ${z0}) (${x1} ${y0} ${z1})`, u: "[0 1 0 0] 0.25", v: "[0 0 -1 0] 0.25" }, // east +X
    { plane: `(${x1} ${y1} ${z1}) (${x0} ${y1} ${z1}) (${x0} ${y1} ${z0})`, u: "[1 0 0 0] 0.25", v: "[0 0 -1 0] 0.25" }, // north +Y
    { plane: `(${x1} ${y0} ${z0}) (${x0} ${y0} ${z0}) (${x0} ${y0} ${z1})`, u: "[1 0 0 0] 0.25", v: "[0 0 -1 0] 0.25" }, // south -Y
  ];
  const solidId = idAlloc();
  const sides = faces.map((f) =>
    `\t\tside\n\t\t{\n\t\t\t"id" "${idAlloc()}"\n\t\t\t"plane" "${f.plane}"\n\t\t\t"material" "${material}"\n\t\t\t"uaxis" "${f.u}"\n\t\t\t"vaxis" "${f.v}"\n\t\t\t"rotation" "0"\n\t\t\t"lightmapscale" "16"\n\t\t\t"smoothing_groups" "0"\n\t\t}`
  ).join("\n");
  return `\tsolid\n\t{\n\t\t"id" "${solidId}"\n${sides}\n\t}`;
}

function findMaxId(nodes) {
  let maxId = 1000;
  const walk = (list) => {
    for (const n of list) {
      if (n.kind === "pair" && n.key === "id" && /^[0-9]+$/.test(n.value)) {
        const v = Number(n.value);
        if (v > maxId) maxId = v;
      } else if (n.kind === "block" && n.children) {
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return maxId;
}

/**
 * Crop any VMF (including 25+ MiB DarkRP maps) to a sealed Hammer Cordon region.
 * Preserves verbatim source text of all kept solids (including displacements) and
 * kept entities (including I/O connections).
 */
export function cropVmfToCordon(
  vmfBytes,
  {
    min,
    max,
    wallThickness = 64,
    shellMargin = 64,
    skyMaterial = "TOOLS/TOOLSSKYBOX",
    skynameOverride = "painted",
    ensureSpawn = true,
  } = {},
) {
  if (!Array.isArray(min) || !Array.isArray(max) || min.length !== 3 || max.length !== 3) {
    throw new VmfError("CORDON_BOUNDS", "Cordon requires min:[x,y,z] and max:[x,y,z]");
  }
  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(min[i]) || !Number.isFinite(max[i]) || min[i] >= max[i]) {
      throw new VmfError("CORDON_BOUNDS", "Cordon min must be strictly less than max on all axes");
    }
  }
  const cordonBox = { min: min.map(Math.round), max: max.map(Math.round) };
  const rawBuf = vmfBytes instanceof Uint8Array ? vmfBytes : Buffer.from(String(vmfBytes), "utf8");
  const parsed = parseVmf(rawBuf);
  const text = parsed.text;
  let nextId = findMaxId(parsed.nodes) + 100;
  const alloc = () => String(nextId++);

  const worldNode = parsed.nodes.find((n) => n.kind === "block" && n.name === "world");
  if (!worldNode) throw new VmfError("CORDON_WORLD", "VMF has no world block");

  const keptWorldSolids = [];
  let totalWorldSolids = 0;
  let keptDisplacements = 0;
  const worldPairs = [];
  let sawSkyname = false;

  for (const child of worldNode.children) {
    if (child.kind === "pair") {
      if (skynameOverride && child.key.toLowerCase() === "skyname") {
        worldPairs.push(`\t"${child.key}" "${skynameOverride}"`);
        sawSkyname = true;
      } else {
        worldPairs.push(`\t"${child.key}" "${child.value}"`);
      }
    } else if (child.kind === "block" && child.name === "solid") {
      totalWorldSolids++;
      const b = solidBounds(child);
      if (b && aabbIntersects(b, cordonBox)) {
        const snippet = text.slice(child.span[0], child.span[1]);
        keptWorldSolids.push("\t" + snippet);
        if (snippet.includes("dispinfo")) keptDisplacements++;
      }
    }
  }
  if (skynameOverride && !sawSkyname) {
    worldPairs.push(`\t"skyname" "${skynameOverride}"`);
  }

  // Build 6 sealed skybox cordon walls wrapping [min - m - t, max + m + t]
  // with inner cavity [min - m, max + m] so no kept entity origin touches the shell.
  const t = Math.max(16, Math.round(wallThickness));
  const m = Math.max(16, Math.round(shellMargin));
  const [x0, y0, z0] = cordonBox.min.map((v) => v - m);
  const [x1, y1, z1] = cordonBox.max.map((v) => v + m);
  const shellSolids = [
    makeAxisBoxSolid(alloc, [x0 - t, y0 - t, z1], [x1 + t, y1 + t, z1 + t], skyMaterial), // ceiling
    makeAxisBoxSolid(alloc, [x0 - t, y0 - t, z0 - t], [x1 + t, y1 + t, z0], skyMaterial), // floor
    makeAxisBoxSolid(alloc, [x0 - t, y0, z0], [x0, y1, z1], skyMaterial),                 // west
    makeAxisBoxSolid(alloc, [x1, y0, z0], [x1 + t, y1, z1], skyMaterial),                 // east
    makeAxisBoxSolid(alloc, [x0 - t, y1, z0], [x1 + t, y1 + t, z1], skyMaterial),         // north
    makeAxisBoxSolid(alloc, [x0 - t, y0 - t, z0], [x1 + t, y0, z1], skyMaterial),         // south
  ];

  // Filter entities
  const keptEntities = [];
  let keptBrushEntities = 0, keptPointEntities = 0, hasSpawn = false;
  for (const ent of parsed.entities) {
    const cls = (ent.children.find((c) => c.kind === "pair" && c.key === "classname")?.value ?? "").toLowerCase();
    if (cls === "sky_camera") continue; // never pull remote 3D skybox camera into local cordon
    const entSolids = ent.children.filter((c) => c.kind === "block" && c.name === "solid");
    let keep = false;
    if (entSolids.length > 0) {
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let anyIntersects = false;
      for (const s of entSolids) {
        const b = solidBounds(s);
        if (!b) continue;
        if (aabbIntersects(b, cordonBox)) anyIntersects = true;
        if (b.min[0] < minX) minX = b.min[0]; if (b.max[0] > maxX) maxX = b.max[0];
        if (b.min[1] < minY) minY = b.min[1]; if (b.max[1] > maxY) maxY = b.max[1];
        if (b.min[2] < minZ) minZ = b.min[2]; if (b.max[2] > maxZ) maxZ = b.max[2];
      }
      if (anyIntersects && Number.isFinite(minX)) {
        if (cls === "func_detail") {
          keep = true;
        } else {
          // Runtime brush entities (func_illusionary, func_door, trigger_*, etc.) seed VBSP
          // flood-fill from their origin (or bbox center). Only keep them if their leak seed
          // point lies strictly inside cordonBox so VBSP never leaks outside the sealed shell!
          const oriVal = ent.children.find((c) => c.kind === "pair" && c.key === "origin")?.value;
          const ori = parseOrigin(oriVal);
          const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
          keep = ori ? pointInside(ori, cordonBox) : pointInside(center, cordonBox);
        }
      }
      if (keep) keptBrushEntities++;
    } else if (GLOBAL_ATMOS_CLASSES.has(cls)) {
      // Reposition atmosphere point entities cleanly inside cordon so VBSP never reports outside-hull leak!
      const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2), cz = Math.round((z0 + z1) / 2);
      const rawEnt = text.slice(ent.span[0], ent.span[1]);
      const relocated = rawEnt.replace(/"origin"\s+"[^"]*"/, `"origin" "${cx} ${cy} ${cz}"`);
      keptEntities.push(relocated);
      keptPointEntities++;
      continue;
    } else {
      const oriVal = ent.children.find((c) => c.kind === "pair" && c.key === "origin")?.value;
      const ori = parseOrigin(oriVal);
      if (ori && pointInside(ori, cordonBox)) {
        keep = true;
        keptPointEntities++;
        if (cls.startsWith("info_player_")) hasSpawn = true;
      }
    }
    if (keep) keptEntities.push(text.slice(ent.span[0], ent.span[1]));
  }

  let injectedSpawn = false;
  if (ensureSpawn && !hasSpawn) {
    const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2), cz = Math.round((z0 + z1) / 2);
    keptEntities.push(`entity\n{\n\t"id" "${alloc()}"\n\t"classname" "info_player_start"\n\t"angles" "0 0 0"\n\t"origin" "${cx} ${cy} ${cz}"\n}`);
    injectedSpawn = true;
  }

  const versionBlock = parsed.nodes.find((n) => n.kind === "block" && n.name === "versioninfo");
  const versionText = versionBlock
    ? text.slice(versionBlock.span[0], versionBlock.span[1])
    : `versioninfo\n{\n\t"editorversion" "400"\n\t"editorbuild" "8869"\n\t"mapversion" "1"\n\t"formatversion" "100"\n\t"prefab" "0"\n}`;

  const outText = [
    versionText,
    `world\n{\n${worldPairs.join("\n")}\n${keptWorldSolids.join("\n")}\n${shellSolids.join("\n")}\n}`,
    ...keptEntities,
  ].join("\n") + "\n";

  const outBytes = Buffer.from(outText, "utf8");
  return {
    schema: CORDON_COMPILE_SCHEMA,
    sourceSha256: digest(rawBuf),
    cordonSha256: digest(outBytes),
    cordonBounds: cordonBox,
    wallThickness: t,
    stats: {
      sourceBytes: rawBuf.length,
      cordonBytes: outBytes.length,
      totalWorldSolids,
      keptWorldSolids: keptWorldSolids.length,
      shellSolids: shellSolids.length,
      keptDisplacements,
      totalEntities: parsed.entities.length,
      keptBrushEntities,
      keptPointEntities,
      injectedSpawn,
    },
    bytes: outBytes,
  };
}

/**
 * Crop a large VMF to a Cordon region and run real native VBSP (and optionally VVIS/VRAD)
 * in an isolated output directory. Designed for rapid 5-30s district leak/AP checks.
 */
export function compileCordonRegion({
  vmfPath,
  cordon,
  outDir,
  name = "cordon-check",
  game = "garrys-mod",
  stages = ["vbsp"],
  extraArgs = {},
  stageTimeouts = { vbsp: 180000, vvis: 300000, vrad: 600000 },
  maxBuffer = 16 * 1024 * 1024,
  gameDirectory = undefined,
  compilerDirectory = undefined,
  launch = spawnSync,
} = {}) {
  const absVmf = resolve(vmfPath);
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const raw = readFileSync(absVmf);
  const cropped = cropVmfToCordon(raw, cordon);

  const safeName = String(name).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "cordon_check";
  const vmfOut = join(absOut, `${safeName}.vmf`);
  const bspOut = join(absOut, `${safeName}.bsp`);
  writeFileSync(vmfOut, cropped.bytes);

  const toolchain = inspectGameToolchain({ profile: game });
  const gDir = gameDirectory ?? toolchain.gameDirectory;
  const cDir = compilerDirectory ?? toolchain.compilerDirectory;
  const ordered = ["vbsp", "vvis", "vrad"].filter((s) => stages.includes(s));

  const stageResults = [];
  for (const stage of ordered) {
    const exe = join(cDir, `${stage}.exe`);
    const stageExtra = Array.isArray(extraArgs?.[stage]) ? extraArgs[stage] : [];
    const targetArg = stage === "vbsp" ? vmfOut : join(absOut, safeName);
    const argv = ["-game", gDir, ...stageExtra, targetArg];
    const t0 = Date.now();
    const res = launch(exe, argv, {
      cwd: absOut,
      encoding: "utf8",
      timeout: stageTimeouts?.[stage] ?? 180000,
      maxBuffer,
      windowsHide: true,
      shell: false,
    });
    const elapsedMs = Date.now() - t0;
    const log = `${res.stdout ?? ""}\n${res.stderr ?? ""}${res.error ? `\n[runner error ${res.error.code ?? "ERR"}]` : ""}`;
    writeFileSync(join(absOut, `${safeName}-${stage}.log`), log, "utf8");
    const bspBytes = existsSync(bspOut) ? readFileSync(bspOut) : new Uint8Array();
    stageResults.push({
      name: stage,
      exitCode: res.status ?? null,
      timedOut: res.error?.code === "ETIMEDOUT",
      elapsedMs,
      argv: [basename(exe), ...argv],
      log,
      bspBytes,
    });
    if ((res.status ?? 1) !== 0 || /\*{4}\s*leaked\s*\*{4}/i.test(log)) break;
  }

  const review = assessCompileStages(stageResults, {
    sourceSha256: cropped.cordonSha256,
    outputSha256: existsSync(bspOut) ? digest(readFileSync(bspOut)) : null,
    markers: toolchain.markers,
  });

  const bspInfo = existsSync(bspOut) ? inspectNativeBsp(readFileSync(bspOut)) : null;
  return {
    schema: CORDON_COMPILE_SCHEMA,
    sourceVmf: absVmf,
    cordonVmf: vmfOut,
    cordonBsp: existsSync(bspOut) ? bspOut : null,
    cropStats: cropped.stats,
    cordonBounds: cropped.cordonBounds,
    stagesRun: stageResults.map((s) => ({ name: s.name, exitCode: s.exitCode, elapsedMs: s.elapsedMs, timedOut: s.timedOut })),
    issues: review.issues,
    ok: review.issues.length === 0 && stageResults.length === ordered.length && Boolean(bspInfo),
    bspInfo,
  };
}
