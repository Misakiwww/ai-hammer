/**
 * General-Purpose Cross-Branch Source 1 VMF Compatibility Auditor & Migrator
 * (`source-compat-migrator.mjs`).
 *
 * Bridges CS:GO (Source 1 v21) maps into CS:S / Garry's Mod (Source 1 v20) at the
 * lossless VMF layer (prior to native VBSP/VVIS/VRAD compilation), preserving all
 * untouched VMF bytes, displacements, and Hammer IDs.
 *
 * Capabilities:
 *   1. `auditBranchCompatibility`:
 *      - Residual branch-exclusive entities (`CSGO_ONLY_CLASSES` + `point_dz_*`)
 *      - Remappable entity classes (`point_viewcontrol_multiplayer` -> `point_viewcontrol`)
 *      - Weapon remap & removal matrix (entities + `game_player_equip` keyvalues)
 *      - Unsupported keyvalues & dead CS:GO-only IO inputs
 *      - Full IO graph validation (respecting reserved `!self`/`!activator` targets)
 *      - Runtime Lua bridge inventory: `vscripts` (`.nut`), `point_template` brush
 *        entities (`func_rotating`/`trigger_hurt`/`func_door`/`trigger_push`), and
 *        `trigger_hurt` instant-contact caveats
 *      - Referenced asset preflight (materials, models, sounds, skybox) against
 *        provided `contentDirs` / `availablePaths`
 *   2. `migrateVmfCompatibility`:
 *      - Deterministic, span-preserving VMF surgical transform (supports `dryRun`)
 *      - Removes unsupported entities/weapons/keyvalues/dead IO outputs
 *      - Remaps CS:GO weapons and compatible entity classes
 *      - Emits structured `luaBridgeHints` for runtime differences that VMF cannot fix
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { VmfError, parseVmf } from "./vmf-lossless.mjs";

export const COMPAT_MIGRATOR_SCHEMA = "source1-branch-compat-migrator-v1";

/** Single source of truth for CS:GO-only entity classnames (aligned with csgo-map-to-css). */
export const CSGO_ONLY_CLASSES = Object.freeze(new Set([
  "env_cs_place",
  "func_instance_io_proxy",
  "func_nav_blocker",
  "hostage_entity",
  "info_hostage_spawn",
  "info_game_event_proxy",
  "func_survival_c4_target",
  "env_screenoverlay",
  "game_round_end",
  "env_instructor_hint",
  "env_hudhint",
  "point_give_ammo",
  "vgui_movie_display",
  "info_player_dz_safezone",
  "info_player_logo",
  "info_dz_terrorist_zone",
  "info_dz_ct_zone",
]));

export const REMOVE_CLASSNAME_PREFIXES = Object.freeze(["point_dz_"]);

export const ENTITY_CLASS_REMAP = Object.freeze({
  point_viewcontrol_multiplayer: "point_viewcontrol",
  prop_dynamic_glow: "prop_dynamic",
});

export const CSGO_WEAPON_REMAP = Object.freeze({
  weapon_hkp2000: "weapon_usp",
  weapon_p250: "weapon_p228",
  weapon_ssg08: "weapon_scout",
  weapon_scar20: "weapon_sg550",
  weapon_sg556: "weapon_sg552",
  weapon_mp9: "weapon_tmp",
  weapon_mp7: "weapon_mp5navy",
  weapon_mag7: "weapon_m3",
  weapon_nova: "weapon_m3",
  weapon_sawedoff: "weapon_xm1014",
  weapon_negev: "weapon_m249",
  weapon_bizon: "weapon_p90",
  weapon_tec9: "weapon_elite",
  weapon_cz75a: "weapon_fiveseven",
  weapon_molotov: "weapon_hegrenade",
  weapon_incgrenade: "weapon_hegrenade",
  weapon_revolver: "weapon_deagle",
  weapon_mp5sd: "weapon_mp5navy",
  weapon_m4a1_silencer: "weapon_m4a1",
  weapon_usp_silencer: "weapon_usp",
  weapon_galilar: "weapon_galil",
});

export const CSGO_REMOVE_WEAPONS = Object.freeze(new Set([
  "weapon_decoy",
  "weapon_taser",
  "weapon_healthshot",
  "weapon_shield",
  "weapon_tagrenade",
]));

export const CSGO_AMMO_REMAP = Object.freeze({
  // Non-standard / CS:GO-only ammo keys in game_player_equip -> standard CS:S/GMod ammo entities
  ammo_50_aw: "ammo_556mm_box",
  ammo_50ae_aw: "ammo_556mm_box",
});

export const CSGO_MODEL_REMAP = Object.freeze({
  // World/viewmodel weapon props: remap CS:GO-only & viewmodel (v_*) props to clean GMod/CS:S world models (w_*)
  "models/weapons/v_rif_ak47.mdl": "models/weapons/w_rif_ak47.mdl",
  "models/weapons/v_rif_m4a1.mdl": "models/weapons/w_rif_m4a1.mdl",
  "models/weapons/v_rif_m4a1_s.mdl": "models/weapons/w_rif_m4a1.mdl",
  "models/weapons/v_rif_aug.mdl": "models/weapons/w_rif_aug.mdl",
  "models/weapons/v_rif_sg556.mdl": "models/weapons/w_rif_sg552.mdl",
  "models/weapons/w_rif_sg556.mdl": "models/weapons/w_rif_sg552.mdl",
  "models/weapons/v_smg_p90.mdl": "models/weapons/w_smg_p90.mdl",
  "models/weapons/v_pist_deagle.mdl": "models/weapons/w_pist_deagle.mdl",
  "models/weapons/v_snip_awp.mdl": "models/weapons/w_snip_awp.mdl",
  "models/weapons/v_mach_m249para.mdl": "models/weapons/w_mach_m249para.mdl",
  "models/weapons/w_rif_m4a1_s.mdl": "models/weapons/w_rif_m4a1.mdl",
  "models/weapons/w_pist_p250.mdl": "models/weapons/w_pist_p228.mdl",
  "models/weapons/w_pist_hkp2000.mdl": "models/weapons/w_pist_usp.mdl",
  "models/weapons/w_pist_223.mdl": "models/weapons/w_pist_usp.mdl",
  "models/weapons/w_pist_cz_75.mdl": "models/weapons/w_pist_fiveseven.mdl",
  "models/weapons/w_pist_revolver.mdl": "models/weapons/w_pist_deagle.mdl",
  "models/weapons/w_pist_tec9.mdl": "models/weapons/w_pist_elite.mdl",
  "models/weapons/w_snip_scar20.mdl": "models/weapons/w_snip_sg550.mdl",
  "models/weapons/v_snip_scar20.mdl": "models/weapons/w_snip_sg550.mdl",
  "models/weapons/w_shot_nova.mdl": "models/weapons/w_shot_m3super90.mdl",
  "models/weapons/v_shot_nova.mdl": "models/weapons/w_shot_m3super90.mdl",
  "models/weapons/w_snip_awp_icon.mdl": "models/weapons/w_snip_awp.mdl",
  "models/weapons/w_eq_incendiarygrenade.mdl": "models/weapons/w_eq_fraggrenade.mdl",
  "models/weapons/w_eq_healthshot.mdl": "models/items/healthkit.mdl",
  // CS:GO-only environment/prop models -> native GMod/HL2/CS:S equivalents
  "models/props/de_tvstation/studio_spotlight_small.mdl": "models/props_wasteland/light_spotlight01_lamp.mdl",
  "models/props/de_nuke/hr_nuke/nuke_light_fixture/nuke_light_fixture.mdl": "models/props_c17/light_cagelight02_on.mdl",
  "models/props/de_dust/hr_dust/dust_soccerball/dust_soccer_ball001.mdl": "models/props_phx/misc/soccerball.mdl",
  "models/props/coop_cementplant/coop_shelf/coop_shelf.mdl": "models/props_c17/shelfunit01a.mdl",
  "models/props/coop_cementplant/coop_bunk_bed/coop_bunk_bed.mdl": "models/props/de_inferno/bed.mdl",
  "models/props/de_inferno/hr_i/bench/bench.mdl": "models/props_c17/bench01a.mdl",
  "models/props/de_nuke/hr_nuke/metal_ladder_001/metal_ladder_001_64.mdl": "models/props_c17/metalladder002.mdl",
  "models/props/de_nuke/hr_nuke/metal_ladder_001/metal_ladder_001_128.mdl": "models/props_c17/metalladder002.mdl",
  "models/props/de_nuke/hr_nuke/metal_ladder_001/metal_ladder_001_256.mdl": "models/props_c17/metalladder002.mdl",
  "models/props/de_nuke/hr_nuke/nuke_office_desk/nuke_conference_table.mdl": "models/props/cs_office/table_meeting.mdl",
  "models/props/de_nuke/hr_nuke/web_joist_001/web_joist_001_large_128.mdl": "models/props_c17/truss02a.mdl",
  "models/props/de_nuke/hr_nuke/web_joist_001/web_joist_001_large_256.mdl": "models/props_c17/truss02a.mdl",
  "models/props_interiors/stove03_industrial.mdl": "models/props_c17/furniturestove001a.mdl",
  "models/props_office/desk_01.mdl": "models/props/cs_office/table_meeting.mdl",
  "models/player/ctm_st6_vest.mdl": "models/items/item_item_crate.mdl",
});

/**
 * CS:GO-only 3D skybox dome/backdrop models that have no CS:S/GMod equivalent
 * and are replaced cleanly by a real 6-face HD skybox.
 */
export const CSGO_REMOVE_SKYBOX_MODELS = Object.freeze(new Set([
  "models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_001.mdl",
  "models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_002.mdl",
  "models/props/de_nuke/hr_nuke/nuke_skydome_001/nuke_skydome_003.mdl",
  "models/props/de_nuke/hr_nuke/nuke_skybox_buildings/nuke_skybox_silo.mdl",
  "models/props/de_nuke/hr_nuke/nuke_skybox_buildings/nuke_skybox_warehouse02.mdl",
]));

/**
 * Local orientation & pivot compensation when remapping a CS:GO viewmodel (`v_*`)
 * display prop to a CS:S/GMod worldmodel (`w_*`).
 * Viewmodels hang below their camera origin (Z ~ -6..-12) and carry a first-person
 * yaw/roll bias; worldmodels are centered around Z=0 with barrel along +X.
 */
export const WEAPON_VIEW_TO_WORLD_COMP = Object.freeze({
  default: { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_rif_ak47.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_rif_m4a1.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_rif_m4a1_s.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_rif_aug.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_rif_sg556.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_smg_p90.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -5 },
  "models/weapons/v_snip_awp.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -6 },
  "models/weapons/v_pist_deagle.mdl": { pitchDelta: 0, yawDelta: 0, rollDelta: 0, zOffset: -4 },
});

function parseVec3(str) {
  const parts = String(str || "0 0 0").trim().split(/\s+/).map(Number);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function fmtVec3([x, y, z]) {
  const f = (n) => Number(n.toFixed(3));
  return `${f(x)} ${f(y)} ${f(z)}`;
}

/**
 * Rotate a local vector [lx, ly, lz] by Source Engine Euler angles (pitch, yaw, roll) in degrees.
 * Source convention: forward=+X, left=+Y, up=+Z; rotation order Rz(yaw) * Ry(pitch) * Rx(roll).
 */
export function rotateSourceEuler(vec, anglesStr) {
  const [pitchDeg, yawDeg, rollDeg] = parseVec3(anglesStr);
  const p = (pitchDeg * Math.PI) / 180;
  const y = (yawDeg * Math.PI) / 180;
  const r = (rollDeg * Math.PI) / 180;
  const sp = Math.sin(p), cp = Math.cos(p);
  const sy = Math.sin(y), cy = Math.cos(y);
  const sr = Math.sin(r), cr = Math.cos(r);
  const [lx, ly, lz] = vec;
  // Exact right-handed Source Engine basis vectors (forward=+X, left=+Y, up=+Z):
  // At yaw=0: forward=(1,0,0), left=(0,1,0), up=(0,0,1). At yaw=+90: forward=(0,1,0), left=(-1,0,0).
  const fx = cp * cy, fy = cp * sy, fz = -sp;
  const leftX = sr * sp * cy - cr * sy;
  const leftY = sr * sp * sy + cr * cy;
  const leftZ = sr * cp;
  const ux = cr * sp * cy + sr * sy;
  const uy = cr * sp * sy - sr * cy;
  const uz = cr * cp;
  return [
    lx * fx + ly * leftX + lz * ux,
    lx * fy + ly * leftY + lz * uy,
    lx * fz + ly * leftZ + lz * uz,
  ];
}

/**
 * Universal 2-case CS:GO `TOOLS/TOOLSGRENADECLIP` brush normalizer for CS:S/GMod:
 *  - Pure overhead horizontal `TOOLS/TOOLSGRENADECLIP` slab (`dx>=256, dy>=256, dz<=128, minZ>0`) -> `TOOLS/TOOLSSKYBOX`
 *    (seals the map with 0 leaks, keeps vvis portalclusters minimal, and emits 100% `light_environment` sunlight!).
 *  - Vertical, underground, or mixed-material solids with `TOOLS/TOOLSGRENADECLIP` backfaces -> `TOOLS/TOOLSNODRAW`
 *    (seals world geometry without `Bad detail brush side` or opaque magenta faces!).
 */
export function normalizeCsgoGrenadeClipBrushes(vmfText) {
  let pureClipSolids = 0;
  let mixedNodrawSolids = 0;
  let blockbulletsNodraw = 0;
  let out = String(vmfText || "").replace(
    /(\tsolid\r?\n\t\{[\s\S]*?\r?\n\t\})/g,
    (solidBlock) => {
      if (!/tools\/toolsgrenadeclip/i.test(solidBlock)) return solidBlock;
      const mats = [...new Set([...solidBlock.matchAll(/"material"\s+"([^"]+)"/gi)].map((m) => m[1].toUpperCase()))];
      if (mats.length === 1 && mats[0] === "TOOLS/TOOLSGRENADECLIP") {
        // Convert wide overhead horizontal clip slabs (e.g. courtyard grenade ceiling)
        // to TOOLS/TOOLSSKYBOX so they seal with 0 leaks AND pass 100% VRAD sunlight.
        const pts = [...solidBlock.matchAll(/\(([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\)/g)].map((p) => p.slice(1).map(Number));
        if (pts.length >= 3) {
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), zs = pts.map((p) => p[2]);
          const dx = Math.max(...xs) - Math.min(...xs);
          const dy = Math.max(...ys) - Math.min(...ys);
          const dz = Math.max(...zs) - Math.min(...zs);
          const minZ = Math.min(...zs);
          if (dx >= 256 && dy >= 256 && dz <= 128 && minZ > 0) {
            pureClipSolids++;
            return solidBlock.replace(/tools\/toolsgrenadeclip/gi, "TOOLS/TOOLSSKYBOX");
          }
        }
      }
      mixedNodrawSolids++;
      return solidBlock.replace(/tools\/toolsgrenadeclip/gi, "TOOLS/TOOLSNODRAW");
    }
  );
  // CS:GO-only TOOLS/TOOLSBLOCKBULLETS_CS does not exist in GMod; leaving it untouched causes
  // vbsp.exe to compile giant missing-texture magenta walls/ceilings across the sky.
  if (/tools\/toolsblockbullets_cs/i.test(out)) {
    out = out.replace(/tools\/toolsblockbullets_cs/gi, () => {
      blockbulletsNodraw++;
      return "TOOLS/TOOLSNODRAW";
    });
  }
  return { vmfText: out, pureClipSolids, mixedNodrawSolids, blockbulletsNodraw };
}

/**
 * Exact 3D bounding-box center alignment when replacing `origBox` ({hmin, hmax})
 * with `targetBox` ({hmin, hmax}) at (anglesStr, originStr).
 * Uses pure center-to-center alignment in local model space (rotated by exact Source Euler)
 * so weapons stay centered on their display boards and never sink into walls.
 */
export function computeBboxAlignedPlacement({ origBox, targetBox, anglesStr, originStr, isViewToWorld = false }) {
  if (!origBox || !targetBox) return { compensated: false, angles: anglesStr, origin: originStr };
  const origCtr = [0, 1, 2].map((i) => (origBox.hmin[i] + origBox.hmax[i]) / 2);
  const tgtCtr = [0, 1, 2].map((i) => (targetBox.hmin[i] + targetBox.hmax[i]) / 2);
  // For CS:GO v_* -> CS:S w_* weapon replacements:
  // CS:S w_* models render their VVD mesh with entity +X center at -tgtCtr[0] (inverted relative to MDL hull_min/max),
  // whereas CS:GO v_* viewmodels center at +origCtr[0]. Thus deltaLocal[0] = origCtr[0] - (-tgtCtr[0]).
  const deltaLocal = [
    isViewToWorld ? (origCtr[0] + tgtCtr[0]) : (origCtr[0] - tgtCtr[0]),
    origCtr[1] - tgtCtr[1],
    origCtr[2] - tgtCtr[2],
  ];
  // For CS:GO viewmodels (v_*) placed with yaw=90 (barrel +Y, camera right = +X outward),
  // CS:GO viewmodels have a ~6u right-side offset; pull thin w_* out along -Y only when origCtr[1] < 0 and yaw is ~90.
  if (isViewToWorld) {
    const [, yawDeg] = parseVec3(anglesStr);
    const normYaw = ((yawDeg % 360) + 360) % 360;
    const origThickY = origBox.hmax[1] - origBox.hmin[1];
    const tgtThickY = targetBox.hmax[1] - targetBox.hmin[1];
    if (origThickY > tgtThickY * 2 && Math.abs(normYaw - 90) < 15) {
      deltaLocal[1] = -Math.abs(origBox.hmin[1] - targetBox.hmin[1]);
    }
  }
  const deltaWorld = rotateSourceEuler(deltaLocal, anglesStr);
  const [ox, oy, oz] = parseVec3(originStr);
  const [p, y, r] = parseVec3(anglesStr);
  const np = Math.abs(p) < 5 ? 0 : p;
  const nr = Math.abs(r) < 5 ? 0 : r;
  return {
    compensated: true,
    angles: fmtVec3([np, ((y % 360) + 360) % 360, nr]),
    origin: fmtVec3([ox + deltaWorld[0], oy + deltaWorld[1], oz + deltaWorld[2]]),
    deltaLocal,
    deltaWorld,
  };
}

/**
 * Calibrate CS:GO light_environment & env_tonemap_controller brightness for CS:S/GMod VRAD.
 * Compensates for missing CS:GO env_cascade_light & linear sRGB exposure clamping.
 */
/**
 * Ensure maps compiled with VRAD -both (HDR) always have an env_tonemap_controller
 * locking auto-exposure range so turning on the flashlight cannot collapse room brightness.
 */
export function ensureHdrTonemapController(vmfText) {
  const text = String(vmfText ?? "");
  if (/"classname"\s+"env_tonemap_controller"/i.test(text)) {
    return { vmfText: text, injected: false };
  }
  const ents = text.split(/\n(?=entity\s*\{)/);
  const brights = [];
  let spawnOrigin = "0 0 64";
  let foundOrigin = false;
  for (const e of ents) {
    const cls = e.match(/"classname"\s+"([^"]+)"/i)?.[1] ?? "";
    if (cls === "light") {
      const tok = (e.match(/"_light"\s+"([^"]+)"/i)?.[1] ?? "").trim().split(/\s+/)[3];
      const b = Number(tok);
      if (Number.isFinite(b)) brights.push(b);
    }
    if (!foundOrigin && /^info_player_/i.test(cls)) {
      const om = e.match(/"origin"\s+"([^"]+)"/i);
      if (om) { spawnOrigin = om[1]; foundOrigin = true; }
    }
  }
  brights.sort((a, b) => a - b);
  const p50 = brights.length ? brights[Math.floor(brights.length * 0.5)] : 200;
  const isDimMap = p50 < 100;
  const expMin = isDimMap ? "1.0" : "0.85";
  const expMax = isDimMap ? "1.25" : "1.15";
  let maxId = 900000;
  for (const m of text.matchAll(/"id"\s+"(\d+)"/g)) {
    const v = Number(m[1]);
    if (v > maxId) maxId = v;
  }
  const id1 = maxId + 1;
  const id2 = maxId + 2;
  const block = [
    "entity",
    "{",
    `	"id" "${id1}"`,
    `	"classname" "env_tonemap_controller"`,
    `	"targetname" "ai_hammer_tonemap"`,
    `	"origin" "${spawnOrigin}"`,
    "}",
    "entity",
    "{",
    `	"id" "${id2}"`,
    `	"classname" "logic_auto"`,
    `	"spawnflags" "0"`,
    `	"origin" "${spawnOrigin}"`,
    "	connections",
    "	{",
    `		"OnMapSpawn" "ai_hammer_tonemap,SetAutoExposureMin,${expMin},0,-1"`,
    `		"OnMapSpawn" "ai_hammer_tonemap,SetAutoExposureMax,${expMax},0,-1"`,
    `		"OnMapSpawn" "ai_hammer_tonemap,SetBloomScale,0.25,0,-1"`,
    `		"OnMapSpawn" "ai_hammer_tonemap,SetTonemapRate,0.1,0,-1"`,
    "	}",
    "}",
  ].join("\n");
  const insertIdx = text.search(/\n(?:cameras|cordon)\s*\{/);
  const out = insertIdx >= 0
    ? text.slice(0, insertIdx) + "\n" + block + text.slice(insertIdx)
    : text.trimEnd() + "\n" + block + "\n";
  return { vmfText: out, injected: true, p50, expMin, expMax };
}

export function calibrateCsgoLightingForGmod(vmfText, {
  lightScale = 1.45,
  ambientScale = 1.65,
  minExposure = 1.0,
  maxExposure = 1.8,
} = {}) {
  let out = String(vmfText || "");
  let lightAdjusted = 0;
  let tonemapAdjusted = 0;

  // Boost light_environment _light and _ambient intensity (4th numeric token)
  out = out.replace(
    /("_(?:light|ambient)"\s+")(\d+)\s+(\d+)\s+(\d+)\s+(\d+)(")/gi,
    (full, pre, r, g, b, intensity, suf) => {
      const isAmb = pre.toLowerCase().includes("ambient");
      const factor = isAmb ? ambientScale : lightScale;
      const nextInt = Math.min(2000, Math.round(Number(intensity) * factor));
      if (nextInt === Number(intensity)) return full;
      lightAdjusted++;
      return `${pre}${r} ${g} ${b} ${nextInt}${suf}`;
    }
  );

  // Relax env_tonemap_controller SetAutoExposureMin / SetAutoExposureMax in IO outputs
  out = out.replace(/(SetAutoExposureMin[,|\x1b])([0-9.]+)/gi, (m, pre, val) => {
    const n = Number(val);
    if (Number.isFinite(n) && n < minExposure) {
      tonemapAdjusted++;
      return `${pre}${minExposure}`;
    }
    return m;
  });
  out = out.replace(/(SetAutoExposureMax[,|\x1b])([0-9.]+)/gi, (m, pre, val) => {
    const n = Number(val);
    if (Number.isFinite(n) && n < maxExposure) {
      tonemapAdjusted++;
      return `${pre}${maxExposure}`;
    }
    return m;
  });

  return { vmfText: out, lightAdjusted, tonemapAdjusted };
}

/**
 * Normalize CS:GO 128-tick sub-tick IO windows (<= 25ms) for GMod 66-tick (15.15ms/tick):
 *  - Widens bhop `AddOutput,targetname <active>@t1` -> `targetname <reset>@t2` windows
 *    when `0 < t2 - t1 <= 0.025` to `t1 + 0.05` (~3.3 ticks) so `trigger_teleport` reliably catches standing players.
 *  - Widens `Enable@t1` -> `Disable@t2` pulses when `0 < t2 - t1 <= 0.02` to `t1 + 0.05`.
 *  - Normalizes BSPSrc string `Negated` values on `filter_*` entities to `"0"` / `"1"`.
 */
export function normalizeCsgoSubTickIoWindows(vmfText, { minWindowSec = 0.05 } = {}) {
  let bhopWindowsWidened = 0;
  let pulseWindowsWidened = 0;
  let filterNegatedFixed = 0;

  let out = String(vmfText || "").replace(
    /("Negated"\s+)"(Allow entities that match criteria|Disallow entities that match criteria)"/gi,
    (_, pre, val) => {
      filterNegatedFixed++;
      return `${pre}"${/^disallow/i.test(val) ? "1" : "0"}"`;
    }
  );

  out = out.replace(/(connections\r?\n\t\{[\s\S]*?\r?\n\t\})/g, (connBlock) => {
    const lines = connBlock.split(/\r?\n/);
    const parsed = lines.map((line, idx) => {
      const m = line.match(/^(\s*"(On[^"]+)"\s+")([^"]+)("\s*)$/i);
      if (!m) return null;
      const sep = m[3].includes("\x1b") ? "\x1b" : ",";
      const parts = m[3].split(sep);
      if (parts.length < 4) return null;
      const delay = Number(parts[3]);
      if (!Number.isFinite(delay)) return null;
      return { idx, pre: m[1], out: m[2], sep, parts, suf: m[4], delay };
    }).filter(Boolean);

    let changed = false;
    for (let i = 0; i < parsed.length; i++) {
      for (let j = 0; j < parsed.length; j++) {
        if (i === j) continue;
        const a = parsed[i];
        const b = parsed[j];
        if (a.out.toLowerCase() !== b.out.toLowerCase()) continue;
        if (a.parts[0].toLowerCase() !== b.parts[0].toLowerCase()) continue;
        const diff = b.delay - a.delay;
        if (diff <= 0 || diff > 0.025) continue;

        const isBhopTargetname =
          /^addoutput$/i.test(a.parts[1]) &&
          /^addoutput$/i.test(b.parts[1]) &&
          /^targetname\s+/i.test(a.parts[2]) &&
          /^targetname\s+/i.test(b.parts[2]) &&
          a.parts[2].toLowerCase() !== b.parts[2].toLowerCase();

        const isEnableDisablePulse =
          diff <= 0.02 &&
          /^enable$/i.test(a.parts[1]) &&
          /^disable$/i.test(b.parts[1]);

        const isUseKillPulse =
          diff <= 0.025 &&
          /^use$/i.test(a.parts[1]) &&
          /^kill$/i.test(b.parts[1]);

        if (isBhopTargetname || isEnableDisablePulse || isUseKillPulse) {
          const gap = isUseKillPulse ? Math.max(minWindowSec, 0.1) : minWindowSec;
          const nextDelay = Number((a.delay + gap).toFixed(3));
          b.parts[3] = String(nextDelay);
          b.delay = nextDelay;
          lines[b.idx] = `${b.pre}${b.parts.join(b.sep)}${b.suf}`;
          changed = true;
          if (isBhopTargetname) bhopWindowsWidened++;
          else pulseWindowsWidened++;
        }
      }
    }
    return changed ? lines.join("\n") : connBlock;
  });

  return { vmfText: out, bhopWindowsWidened, pulseWindowsWidened, filterNegatedFixed };
}

/**
 * Compute compensated angles & origin for a remapped display weapon prop (`v_*` -> `w_*`),
 * snapping near-axis pitch/roll drift (<5 deg) while preserving intentional mapper angles.
 */
export function computeWeaponPlacementCompensation(origModel, anglesStr, originStr, modelBoxes = null) {
  const norm = String(origModel || "").trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  if (!/models\/weapons\/v_[^/]+\.mdl$/.test(norm)) {
    return { compensated: false, angles: anglesStr, origin: originStr };
  }
  const targetModel = CSGO_MODEL_REMAP[norm];
  if (modelBoxes && targetModel && modelBoxes[norm] && modelBoxes[targetModel]) {
    return computeBboxAlignedPlacement({
      origBox: modelBoxes[norm],
      targetBox: modelBoxes[targetModel],
      anglesStr,
      originStr,
      isViewToWorld: true,
    });
  }
  const comp = WEAPON_VIEW_TO_WORLD_COMP[norm] ?? WEAPON_VIEW_TO_WORLD_COMP.default;
  const [p, y, r] = parseVec3(anglesStr);
  const [ox, oy, oz] = parseVec3(originStr);
  const np = Math.abs(p) < 5 ? 0 : p + comp.pitchDelta;
  const ny = ((y + comp.yawDelta) % 360 + 360) % 360;
  const nr = Math.abs(r) < 5 ? 0 : r + comp.rollDelta;
  return {
    compensated: true,
    angles: fmtVec3([np, ny, nr]),
    origin: fmtVec3([ox, oy, oz + comp.zOffset]),
    comp,
  };
}

export const CSGO_UNSUPPORTED_KEYVALUES = Object.freeze(new Set([
  "allowct",
  "allowt",
  "hazardtype",
  "uselandmarkangles",
  "filtername2",
]));

export const CSGO_ONLY_IO_INPUTS = Object.freeze(new Set([
  "showhint",
  "endhint",
  "giveammo",
]));

export const RESERVED_IO_TARGETS = Object.freeze(new Set([
  "!self",
  "!activator",
  "!caller",
  "!player",
  "!pvsplayer",
  "!speechtarget",
  "!firstplayer",
]));

const TEMPLATE_BRUSH_WARN_CLASSES = new Set([
  "func_rotating",
  "trigger_hurt",
  "func_door",
  "func_door_rotating",
  "trigger_push",
]);

function getPairMap(block) {
  const map = new Map();
  for (const child of block.children ?? []) {
    if (child.kind === "pair") {
      const k = child.key.toLowerCase();
      if (!map.has(k)) map.set(k, child);
    }
  }
  return map;
}

function isRemovedClassname(cls) {
  if (CSGO_ONLY_CLASSES.has(cls) || CSGO_REMOVE_WEAPONS.has(cls)) return true;
  return REMOVE_CLASSNAME_PREFIXES.some((p) => cls.startsWith(p));
}

function parseIoPayload(rawValue) {
  // Source VMF IO connections separate fields with ASCII 0x1B (ESC) or comma
  const sep = rawValue.includes("\x1b") ? "\x1b" : ",";
  const parts = rawValue.split(sep);
  return {
    sep,
    target: (parts[0] ?? "").trim(),
    input: (parts[1] ?? "").trim(),
    param: (parts[2] ?? "").trim(),
    delay: (parts[3] ?? "0").trim(),
    refire: (parts[4] ?? "-1").trim(),
  };
}

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  let prevStart = Infinity;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new VmfError("COMPAT_SPAN_OVERLAP", `Overlapping VMF edit spans at ${e.start}..${e.end}`);
    }
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}

function resolveAssetExists(relPath, contentDirs, availableSet) {
  const norm = relPath.replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase();
  if (availableSet && availableSet.has(norm)) return true;
  for (const dir of contentDirs) {
    if (existsSync(path.join(dir, norm))) return true;
  }
  return false;
}

/**
 * Audit a VMF for cross-branch compatibility (CS:GO -> CS:S/GMod), IO integrity,
 * runtime Lua bridge requirements, and asset references.
 */
export function auditBranchCompatibility(vmfInput, {
  targetBranch = "gmod-css",
  contentDirs = [],
  availablePaths = null,
} = {}) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const availSet = availablePaths
    ? new Set([...availablePaths].map((p) => String(p).replaceAll("\\", "/").replace(/^\/+/, "").toLowerCase()))
    : null;
  const canCheckAssets = Boolean(availSet) || (Array.isArray(contentDirs) && contentDirs.length > 0);

  const entityNames = new Set();
  const entitiesByName = new Map();
  for (const ent of parsed.entities) {
    const pm = getPairMap(ent);
    const tn = (pm.get("targetname")?.value ?? "").trim();
    const cls = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    if (tn) {
      entityNames.add(tn.toLowerCase());
      if (!entitiesByName.has(tn.toLowerCase())) entitiesByName.set(tn.toLowerCase(), []);
      entitiesByName.get(tn.toLowerCase()).push({ id: pm.get("id")?.value ?? "", classname: cls });
    }
  }

  const csgoOnlyEntities = [];
  const remappableClasses = [];
  const weaponRemaps = [];
  const unsupportedWeapons = [];
  const unsupportedKeyvalues = [];
  const deadCsgoIoInputs = [];
  const brokenIoTargets = [];
  const vscriptEntities = [];
  const templateBrushRisks = [];
  const triggerHurtEntities = [];
  const referencedModels = new Set();
  const referencedSounds = new Set();
  const referencedMaterials = new Set();

  // World materials & skybox
  let skyname = null;
  if (parsed.world) {
    const wpm = getPairMap(parsed.world);
    skyname = (wpm.get("skyname")?.value ?? "").trim() || null;
    for (const child of parsed.world.children ?? []) {
      if (child.kind !== "block" || child.name !== "solid") continue;
      for (const sc of child.children ?? []) {
        if (sc.kind !== "block" || sc.name !== "side") continue;
        const mat = getPairMap(sc).get("material")?.value?.trim();
        if (mat && !mat.toLowerCase().startsWith("tools/")) {
          referencedMaterials.add(`materials/${mat.replaceAll("\\", "/").toLowerCase()}.vmt`);
        }
      }
    }
  }

  for (const ent of parsed.entities) {
    const pm = getPairMap(ent);
    const id = pm.get("id")?.value ?? "";
    const cls = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pm.get("targetname")?.value ?? "").trim();

    if (CSGO_ONLY_CLASSES.has(cls) || REMOVE_CLASSNAME_PREFIXES.some((p) => cls.startsWith(p))) {
      csgoOnlyEntities.push({ id, classname: cls, targetname });
    }
    if (Object.hasOwn(ENTITY_CLASS_REMAP, cls)) {
      remappableClasses.push({ id, from: cls, to: ENTITY_CLASS_REMAP[cls], targetname });
    }
    if (Object.hasOwn(CSGO_WEAPON_REMAP, cls)) {
      weaponRemaps.push({ id, scope: "entity", from: cls, to: CSGO_WEAPON_REMAP[cls], targetname });
    }
    if (CSGO_REMOVE_WEAPONS.has(cls)) {
      unsupportedWeapons.push({ id, scope: "entity", weapon: cls, targetname });
    }
    if (cls === "trigger_hurt") {
      triggerHurtEntities.push({ id, targetname, startdisabled: pm.get("startdisabled")?.value ?? "0" });
    }

    for (const child of ent.children ?? []) {
      if (child.kind === "pair") {
        const kl = child.key.toLowerCase();
        const val = child.value.trim();
        if (CSGO_UNSUPPORTED_KEYVALUES.has(kl)) {
          unsupportedKeyvalues.push({ id, classname: cls, key: child.key, value: val });
        }

        if (cls === "game_player_equip") {
          if (Object.hasOwn(CSGO_WEAPON_REMAP, kl)) {
            weaponRemaps.push({ id, scope: "game_player_equip", from: kl, to: CSGO_WEAPON_REMAP[kl], targetname });
          } else if (Object.hasOwn(CSGO_AMMO_REMAP, kl)) {
            weaponRemaps.push({ id, scope: "game_player_equip", from: kl, to: CSGO_AMMO_REMAP[kl], targetname });
          } else if (CSGO_REMOVE_WEAPONS.has(kl)) {
            unsupportedWeapons.push({ id, scope: "game_player_equip", weapon: kl, targetname });
          }
        }
        if (kl === "vscripts" && val) {
          vscriptEntities.push({ id, classname: cls, targetname, scripts: val.split(/\s+/).filter(Boolean) });
        }
        if (kl === "model" && val.toLowerCase().endsWith(".mdl")) {
          referencedModels.add(val.replaceAll("\\", "/").toLowerCase());
        }
        if ((kl === "message" && cls === "ambient_generic") ||
            kl === "noise1" || kl === "noise2" || kl === "movement_noise") {
          if (val && val !== "0") {
            const normSnd = val.replace(/^[*#@><^()!]+/, "").replaceAll("\\", "/").toLowerCase();
            if (normSnd.endsWith(".wav") || normSnd.endsWith(".mp3")) {
              referencedSounds.add(normSnd.startsWith("sound/") ? normSnd : `sound/${normSnd}`);
            }
          }
        }
        if (cls === "point_template" && /^template\d+$/i.test(kl) && val) {
          const targets = entitiesByName.get(val.toLowerCase()) ?? [];
          for (const t of targets) {
            if (TEMPLATE_BRUSH_WARN_CLASSES.has(t.classname)) {
              templateBrushRisks.push({
                templateId: id,
                templateName: targetname,
                spawnedName: val,
                spawnedClass: t.classname,
              });
            }
          }
        }
      } else if (child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const io = parseIoPayload(conn.value);
          if (CSGO_ONLY_IO_INPUTS.has(io.input.toLowerCase())) {
            deadCsgoIoInputs.push({
              id, classname: cls, output: conn.key, target: io.target, input: io.input,
            });
          }
          const tl = io.target.toLowerCase();
          if (tl && !RESERVED_IO_TARGETS.has(tl) && !tl.includes("*") && !entityNames.has(tl)) {
            brokenIoTargets.push({
              id, classname: cls, targetname, output: conn.key, target: io.target, input: io.input,
            });
          }
        }
      } else if (child.kind === "block" && child.name === "solid") {
        for (const sc of child.children ?? []) {
          if (sc.kind !== "block" || sc.name !== "side") continue;
          const mat = getPairMap(sc).get("material")?.value?.trim();
          if (mat && !mat.toLowerCase().startsWith("tools/")) {
            referencedMaterials.add(`materials/${mat.replaceAll("\\", "/").toLowerCase()}.vmt`);
          }
        }
      }
    }
  }

  const missingAssets = { materials: [], models: [], sounds: [] };
  if (canCheckAssets) {
    for (const m of referencedMaterials) {
      if (!resolveAssetExists(m, contentDirs, availSet)) missingAssets.materials.push(m);
    }
    for (const m of referencedModels) {
      if (!resolveAssetExists(m, contentDirs, availSet)) missingAssets.models.push(m);
    }
    for (const s of referencedSounds) {
      if (!resolveAssetExists(s, contentDirs, availSet)) missingAssets.sounds.push(s);
    }
  }

  const staticIssues = csgoOnlyEntities.length + remappableClasses.length +
    weaponRemaps.length + unsupportedWeapons.length +
    unsupportedKeyvalues.length + deadCsgoIoInputs.length;

  return {
    schema: COMPAT_MIGRATOR_SCHEMA,
    targetBranch,
    ok: staticIssues === 0 && brokenIoTargets.length === 0,
    summary: {
      entityCount: parsed.entities.length,
      skyname,
      csgoOnlyEntities: csgoOnlyEntities.length,
      remappableClasses: remappableClasses.length,
      weaponRemaps: weaponRemaps.length,
      unsupportedWeapons: unsupportedWeapons.length,
      unsupportedKeyvalues: unsupportedKeyvalues.length,
      deadCsgoIoInputs: deadCsgoIoInputs.length,
      brokenIoTargets: brokenIoTargets.length,
      vscriptEntities: vscriptEntities.length,
      templateBrushRisks: templateBrushRisks.length,
      triggerHurtEntities: triggerHurtEntities.length,
      referencedAssets: {
        materials: referencedMaterials.size,
        models: referencedModels.size,
        sounds: referencedSounds.size,
      },
      missingAssetCounts: canCheckAssets
        ? {
          materials: missingAssets.materials.length,
          models: missingAssets.models.length,
          sounds: missingAssets.sounds.length,
        }
        : null,
    },
    csgoOnlyEntities,
    remappableClasses,
    weaponRemaps,
    unsupportedWeapons,
    unsupportedKeyvalues,
    deadCsgoIoInputs,
    brokenIoTargets,
    luaBridgeHints: {
      vscripts: vscriptEntities,
      templateBrushSpawns: templateBrushRisks,
      triggerHurtCount: triggerHurtEntities.length,
    },
    ...(canCheckAssets ? { missingAssets } : {}),
  };
}

/**
 * Losslessly migrate a CS:GO VMF toward CS:S/GMod compatibility via surgical span edits.
 */
export function migrateVmfCompatibility(vmfInput, {
  targetBranch = "gmod-css",
  stripUnsupportedEntities = true,
  remapEntityClasses = true,
  remapWeapons = true,
  stripUnsupportedKeyvalues = true,
  stripDeadCsgoInputs = true,
  portedModels = null,
  promotePortedStaticPropsToDynamic = false,
  modelBoxes = null,
  calibrateLighting = false,
  dryRun = false,
} = {}) {
  const portedSet = portedModels
    ? new Set([...portedModels].map((p) => String(p).trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase()))
    : new Set();
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const edits = [];

  const stats = {
    entitiesRemoved: 0,
    skyboxPropsRemoved: 0,
    classesRemapped: 0,
    weaponsRemapped: 0,
    weaponPlacementsCompensated: 0,
    constrainedWeaponsRecorded: 0,
    ammoRemapped: 0,
    autoEquipAmmoStripped: 0,
    weaponsRemoved: 0,
    modelsRemapped: 0,
    keyvaluesStripped: 0,
    ioInputsStripped: 0,
    triggerDisallowBotsStripped: 0,
    scaledStaticPropsConverted: 0,
  };
  const luaBridgeHints = { vscripts: [], templateBrushSpawns: [], constrainedWeapons: [] };
  const downgradeLedger = [];

  for (const ent of parsed.entities) {
    const pm = getPairMap(ent);
    const clsPair = pm.get("classname");
    const cls = (clsPair?.value ?? "").trim().toLowerCase();
    const id = pm.get("id")?.value ?? "";
    const targetname = (pm.get("targetname")?.value ?? "").trim();
    const rawModelVal = (pm.get("model")?.value ?? "").trim();
    const normEntModel = rawModelVal.replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();

    const vs = pm.get("vscripts")?.value?.trim();
    if (vs) {
      luaBridgeHints.vscripts.push({ id, classname: cls, targetname, scripts: vs.split(/\s+/).filter(Boolean) });
    }

    // 1. Remove CS:GO-only entity classes, unsupported weapon entities, or CS:GO-only 3D skydome props
    if (stripUnsupportedEntities && (isRemovedClassname(cls) || CSGO_REMOVE_SKYBOX_MODELS.has(normEntModel))) {
      let start = ent.span[0];
      let end = ent.span[1];
      while (end < text.length && (text[end] === "\r" || text[end] === "\n")) end++;
      edits.push({ start, end, replacement: "" });
      if (CSGO_REMOVE_SKYBOX_MODELS.has(normEntModel)) {
        stats.skyboxPropsRemoved++;
        downgradeLedger.push({
          kind: "skybox_prop_removed",
          id,
          from: normEntModel,
          to: "6-face HD skybox",
          origin: pm.get("origin")?.value ?? "",
        });
      } else if (CSGO_REMOVE_WEAPONS.has(cls)) {
        stats.weaponsRemoved++;
      } else {
        stats.entitiesRemoved++;
      }
      continue;
    }

    // Record ground / armory / outdoor weapon_* entities that rely on original placement/angles
    if (cls.startsWith("weapon_") && !CSGO_REMOVE_WEAPONS.has(cls)) {
      const targetCls = remapWeapons && Object.hasOwn(CSGO_WEAPON_REMAP, cls) ? CSGO_WEAPON_REMAP[cls] : cls;
      const sf = Number(pm.get("spawnflags")?.value ?? 0);
      const ang = (pm.get("angles")?.value ?? "0 0 0").trim();
      const org = (pm.get("origin")?.value ?? "").trim();
      if ((sf & 1) !== 0 || (ang && ang !== "0 0 0")) {
        luaBridgeHints.constrainedWeapons.push({
          id,
          classname: targetCls,
          originalClassname: cls,
          targetname,
          origin: org,
          angles: ang,
          spawnflags: sf,
        });
        stats.constrainedWeaponsRecorded++;
      }
    }

    // Precompute viewmodel -> worldmodel placement compensation if applicable (only when model is NOT directly ported!)
    const viewComp = !portedSet.has(normEntModel) && Object.hasOwn(CSGO_MODEL_REMAP, normEntModel)
      ? computeWeaponPlacementCompensation(normEntModel, pm.get("angles")?.value ?? "0 0 0", pm.get("origin")?.value ?? "0 0 0", modelBoxes)
      : { compensated: false };

    // CS:GO sprp v11 non-1.0 uniformscale on prop_static -> prop_dynamic_override + modelscale
    // Merged with portedSet branch below into ONE classname edit to prevent COMPAT_SPAN_OVERLAP.
    const uniformScaleRaw = Number.parseFloat(String(pm.get("uniformscale")?.value ?? "1").trim());
    const isScaledStaticProp = cls === "prop_static"
      && Number.isFinite(uniformScaleRaw)
      && uniformScaleRaw > 0.01
      && uniformScaleRaw < 100
      && Math.abs(uniformScaleRaw - 1) > 1e-3;

    // 2. Surgical edits inside kept entity block
    for (const child of ent.children ?? []) {
      if (child.kind === "pair") {
        const kl = child.key.toLowerCase();
        const origLine = text.slice(child.span[0], child.span[1]);

        if (kl === "classname") {
          if (isScaledStaticProp) {
            const repl = origLine.replace(new RegExp(`"${clsPair.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), '"prop_dynamic_override"');
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.classesRemapped++;
            stats.scaledStaticPropsConverted = (stats.scaledStaticPropsConverted ?? 0) + 1;
            downgradeLedger.push({
              kind: "scaled_static_prop_to_dynamic_override",
              id,
              model: normEntModel,
              scale: Number(uniformScaleRaw.toFixed(4)),
              origin: pm.get("origin")?.value ?? "",
            });
            continue;
          }
          if (promotePortedStaticPropsToDynamic && cls === "prop_static" && portedSet.has(normEntModel)) {
            const repl = origLine.replace(new RegExp(`"${clsPair.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), '"prop_dynamic"');
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.classesRemapped++;
            continue;
          }
          if (remapEntityClasses && Object.hasOwn(ENTITY_CLASS_REMAP, cls)) {
            const target = ENTITY_CLASS_REMAP[cls];
            const repl = origLine.replace(new RegExp(`"${clsPair.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${target}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.classesRemapped++;
            continue;
          }
          if (remapWeapons && Object.hasOwn(CSGO_WEAPON_REMAP, cls)) {
            const target = CSGO_WEAPON_REMAP[cls];
            const repl = origLine.replace(new RegExp(`"${clsPair.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${target}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.weaponsRemapped++;
            continue;
          }
        }

        if (kl === "model") {
          const normModel = child.value.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
          if (!portedSet.has(normModel) && Object.hasOwn(CSGO_MODEL_REMAP, normModel)) {
            const targetModel = CSGO_MODEL_REMAP[normModel];
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${targetModel}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.modelsRemapped++;
            downgradeLedger.push({
              kind: "model_remapped",
              id,
              from: normModel,
              to: targetModel,
              origin: pm.get("origin")?.value ?? "",
            });
            continue;
          }
          if (child.value.trim().startsWith("./")) {
            const cleaned = child.value.trim().replace(/^\.\//, "");
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${cleaned}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            continue;
          }
        }

        if (viewComp.compensated && kl === "angles" && viewComp.angles !== child.value.trim()) {
          const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${viewComp.angles}"`);
          edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
          continue;
        }
        if (viewComp.compensated && kl === "origin" && viewComp.origin !== child.value.trim()) {
          const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${viewComp.origin}"`);
          edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
          stats.weaponPlacementsCompensated++;
          continue;
        }

        if (isScaledStaticProp && kl === "uniformscale") {
          const repl = origLine.replace(/"uniformscale"/i, '"modelscale"');
          edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
          continue;
        }
        if (remapEntityClasses && cls === "prop_dynamic_glow" && kl === "rendercolor") {
          const gcVal = (pm.get("glowcolor")?.value ?? "").trim();
          const rcVal = child.value.trim();
          if (gcVal && gcVal !== "255 255 255" && (!rcVal || rcVal === "255 255 255")) {
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${gcVal}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            continue;
          }
        }

        if (stripUnsupportedKeyvalues && CSGO_UNSUPPORTED_KEYVALUES.has(kl)) {
          let start = child.span[0];
          let end = child.span[1];
          while (start > ent.span[0] && (text[start - 1] === "\t" || text[start - 1] === " ")) start--;
          while (end < ent.span[1] && (text[end] === "\r" || text[end] === "\n")) end++;
          edits.push({ start, end, replacement: "" });
          stats.keyvaluesStripped++;
          continue;
        }

        if (cls.startsWith("trigger_") && kl === "spawnflags") {
          const sf = Number.parseInt(String(child.value || "").trim(), 10);
          if (Number.isFinite(sf) && (sf & 4096) !== 0) {
            const cleaned = sf & ~4096;
            const repl = origLine.replace(`"${child.value}"`, `"${cleaned}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.triggerDisallowBotsStripped++;
            continue;
          }
        }

        if (cls === "env_sun" && (kl === "material" || kl === "overlaymaterial")) {
          const valLower = String(child.value || "").replaceAll("\\", "/").toLowerCase();
          if (valLower.includes("nuke_sunflare") || valLower.includes("sunflare_001")) {
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), '"sprites/light_glow02_add_noz"');
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            continue;
          }
        }

        if (cls === "game_player_equip") {
          const spawnflags = Number.parseInt(String(pm.get("spawnflags")?.value ?? "0"), 10) || 0;
          const isAutoEquip = !targetname && (spawnflags & 1) === 0;
          const ammoCount = Number.parseFloat(String(child.value ?? ""));
          // Unnamed auto-equip (spawnflags=0) carrying high-count ammo_* keys (e.g. ammo_*=50)
          // triggers hundreds of GiveNamedItem calls per player Spawn() in GMod srcds and can
          // deadlock the server main thread at 99.9% CPU.
          if (stripUnsupportedKeyvalues && isAutoEquip && kl.startsWith("ammo_") && Number.isFinite(ammoCount) && ammoCount >= 10) {
            let start = child.span[0];
            let end = child.span[1];
            while (start > ent.span[0] && (text[start - 1] === "\t" || text[start - 1] === " ")) start--;
            while (end < ent.span[1] && (text[end] === "\r" || text[end] === "\n")) end++;
            edits.push({ start, end, replacement: "" });
            stats.autoEquipAmmoStripped++;
            downgradeLedger.push({
              kind: "auto_equip_high_ammo_stripped",
              id,
              key: child.key,
              value: child.value,
            });
            continue;
          }
          if (remapWeapons && Object.hasOwn(CSGO_WEAPON_REMAP, kl)) {
            const target = CSGO_WEAPON_REMAP[kl];
            const repl = origLine.replace(new RegExp(`"${child.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${target}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.weaponsRemapped++;
            continue;
          }
          if (remapWeapons && Object.hasOwn(CSGO_AMMO_REMAP, kl)) {
            const target = CSGO_AMMO_REMAP[kl];
            const repl = origLine.replace(new RegExp(`"${child.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${target}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.ammoRemapped++;
            continue;
          }
          if (stripUnsupportedEntities && CSGO_REMOVE_WEAPONS.has(kl)) {
            let start = child.span[0];
            let end = child.span[1];
            while (start > ent.span[0] && (text[start - 1] === "\t" || text[start - 1] === " ")) start--;
            while (end < ent.span[1] && (text[end] === "\r" || text[end] === "\n")) end++;
            edits.push({ start, end, replacement: "" });
            stats.weaponsRemoved++;
            continue;
          }
        }
      } else if (stripDeadCsgoInputs && child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const io = parseIoPayload(conn.value);
          if (CSGO_ONLY_IO_INPUTS.has(io.input.toLowerCase())) {
            let start = conn.span[0];
            let end = conn.span[1];
            while (start > child.span[0] && (text[start - 1] === "\t" || text[start - 1] === " ")) start--;
            while (end < child.span[1] && (text[end] === "\r" || text[end] === "\n")) end++;
            edits.push({ start, end, replacement: "" });
            stats.ioInputsStripped++;
          }
        }
      }
    }
  }

  let outText = dryRun ? text : applySpanEdits(text, edits);
  let grenadeClipNormalized = null;
  if (!dryRun && /tools\/tools(?:grenadeclip|blockbullets_cs)/i.test(outText)) {
    const gc = normalizeCsgoGrenadeClipBrushes(outText);
    outText = gc.vmfText;
    grenadeClipNormalized = {
      pureClipSolids: gc.pureClipSolids,
      mixedNodrawSolids: gc.mixedNodrawSolids,
      blockbulletsNodraw: gc.blockbulletsNodraw,
    };
  }
  let skyboxClipFixed = 0;
  let mixedPlayerClipFixed = 0;
  if (!dryRun && /tools\/tools(?:player)?clip/i.test(outText)) {
    const parts = [];
    let cursor = 0;
    let inQuotes = false;
    for (let i = 0; i < outText.length; i++) {
      const ch = outText[i];
      if (ch === '"' && outText[i - 1] !== "\\") {
        inQuotes = !inQuotes;
        continue;
      }
      if (inQuotes) continue;
      if (outText.startsWith("solid", i)) {
        const prevCh = i > 0 ? outText[i - 1] : " ";
        const afterWord = outText[i + 5] || "";
        if (!/[A-Za-z0-9_]/.test(prevCh) && /[\s{]/.test(afterWord)) {
          let openIdx = i + 5;
          while (openIdx < outText.length && /\s/.test(outText[openIdx])) openIdx++;
          if (outText[openIdx] === "{") {
            let sd = 0, siq = false, closeIdx = -1;
            for (let j = openIdx; j < outText.length; j++) {
              const sc = outText[j];
              if (sc === '"' && outText[j - 1] !== "\\") siq = !siq;
              else if (!siq) {
                if (sc === "{") sd++;
                else if (sc === "}") { sd--; if (sd === 0) { closeIdx = j; break; } }
              }
            }
            if (closeIdx > openIdx) {
              const solidBlock = outText.slice(i, closeIdx + 1);
              if (/TOOLS\/TOOLS(?:PLAYER)?CLIP/i.test(solidBlock)) {
                const mats = [...solidBlock.matchAll(/"material"\s+"([^"]+)"/gi)].map((m) => m[1]);
                const hasSkybox = mats.some((m) => /^TOOLS\/TOOLSSKYBOX$/i.test(m));
                const hasVisibleMat = mats.some((m) => !/^TOOLS\//i.test(m));
                if (hasSkybox) {
                  skyboxClipFixed++;
                  parts.push(outText.slice(cursor, i));
                  parts.push(solidBlock.replace(/TOOLS\/TOOLS(?:PLAYER)?CLIP/gi, "TOOLS/TOOLSSKYBOX"));
                  cursor = closeIdx + 1;
                } else if (hasVisibleMat) {
                  // CS:S/GMod VBSP strips visible faces on any solid that mixes TOOLSPLAYERCLIP with visible materials
                  mixedPlayerClipFixed++;
                  parts.push(outText.slice(cursor, i));
                  parts.push(solidBlock.replace(/TOOLS\/TOOLS(?:PLAYER)?CLIP/gi, "TOOLS/TOOLSNODRAW"));
                  cursor = closeIdx + 1;
                }
              }
              i = closeIdx;
            }
          }
        }
      }
    }
    if (skyboxClipFixed > 0 || mixedPlayerClipFixed > 0) {
      parts.push(outText.slice(cursor));
      outText = parts.join("");
    }
  }
  // CS:GO invisible func_button / func_rot_button brushes may decompile as TOOLSBLOCKLIGHT / TOOLSCLIP /
  // TOOLSNPCCLIP / TOOLSBLOCK_LOS, which lack CONTENTS_SOLID in GMod VBSP and make +use traces pass right through.
  let nonSolidButtonFixed = 0;
  if (!dryRun && /tools[\\/]tools(?:blocklight|playerclip|npcclip|clip|block_los)/i.test(outText)) {
    const parsedButtons = parseVmf(Buffer.from(outText, "utf8"));
    const buttonEdits = [];
    const nonSolidMatRe = /("material"\s+")TOOLS[\\/]TOOLS(?:BLOCKLIGHT|PLAYERCLIP|NPCCLIP|CLIP|BLOCK_LOS)(")/gi;
    for (const ent of parsedButtons.entities) {
      if (!ent.span) continue;
      const clsPair = (ent.children ?? []).find((c) => c.kind === "pair" && c.key.toLowerCase() === "classname");
      const cls = (clsPair?.value || "").trim().toLowerCase();
      if (cls !== "func_button" && cls !== "func_rot_button") continue;
      const blockText = outText.slice(ent.span[0], ent.span[1]);
      if (!nonSolidMatRe.test(blockText)) continue;
      nonSolidMatRe.lastIndex = 0;
      const replaced = blockText.replace(nonSolidMatRe, '$1TOOLS/TOOLSNODRAW$2');
      if (replaced !== blockText) {
        buttonEdits.push({ start: ent.span[0], end: ent.span[1], replacement: replaced });
        nonSolidButtonFixed++;
      }
    }
    if (buttonEdits.length > 0) {
      outText = applySpanEdits(outText, buttonEdits);
      downgradeLedger.push({
        kind: "func_button_nonsolid_tool_mat_fixed",
        count: nonSolidButtonFixed,
      });
    }
  }
  let skyboxUpgraded = false;
  if (!dryRun && /"skyname"\s+"nukeblank"/i.test(outText)) {
    outText = outText.replace(/"skyname"\s+"nukeblank"/i, '"skyname" "sky_day01_01"');
    skyboxUpgraded = true;
    downgradeLedger.push({
      kind: "skybox_upgraded",
      id: "world",
      from: "nukeblank",
      to: "sky_day01_01",
    });
  }
  let hdrTonemapInjected = null;
  if (!dryRun) {
    const tm = ensureHdrTonemapController(outText);
    if (tm.injected) {
      outText = tm.vmfText;
      hdrTonemapInjected = { p50: tm.p50, expMin: tm.expMin, expMax: tm.expMax };
      downgradeLedger.push({ kind: 'hdr_tonemap_injected', id: 'ai_hammer_tonemap', p50: tm.p50, expMin: tm.expMin, expMax: tm.expMax });
    }
  }
  let lightingCalibration = null;
  if (!dryRun && calibrateLighting) {
    const cal = calibrateCsgoLightingForGmod(outText);
    outText = cal.vmfText;
    lightingCalibration = { lightAdjusted: cal.lightAdjusted, tonemapAdjusted: cal.tonemapAdjusted };
  }
  let subTickIoNormalized = null;
  if (!dryRun) {
    const st = normalizeCsgoSubTickIoWindows(outText);
    if (st.bhopWindowsWidened || st.pulseWindowsWidened || st.filterNegatedFixed) {
      outText = st.vmfText;
      subTickIoNormalized = {
        bhopWindowsWidened: st.bhopWindowsWidened,
        pulseWindowsWidened: st.pulseWindowsWidened,
        filterNegatedFixed: st.filterNegatedFixed,
      };
    }
  }
  return {
    schema: COMPAT_MIGRATOR_SCHEMA,
    targetBranch,
    dryRun,
    changed: edits.length > 0 || Boolean(grenadeClipNormalized) || skyboxClipFixed > 0 || mixedPlayerClipFixed > 0 || nonSolidButtonFixed > 0 || skyboxUpgraded || Boolean(subTickIoNormalized) || Boolean(hdrTonemapInjected) || Boolean(lightingCalibration && (lightingCalibration.lightAdjusted || lightingCalibration.tonemapAdjusted)),
    stats: { ...stats, skyboxClipFixed, mixedPlayerClipFixed, nonSolidButtonFixed, skyboxUpgraded: skyboxUpgraded ? 1 : 0 },
    luaBridgeHints,
    downgradeLedger,
    ...(grenadeClipNormalized ? { grenadeClipNormalized } : {}),
    ...(hdrTonemapInjected ? { hdrTonemapInjected } : {}),
    ...(lightingCalibration ? { lightingCalibration } : {}),
    ...(subTickIoNormalized ? { subTickIoNormalized } : {}),
    bytes: Buffer.from(outText, "utf8"),
  };
}
