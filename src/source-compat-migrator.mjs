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
  "prop_dynamic_glow",
  "info_player_dz_safezone",
  "info_player_logo",
  "info_dz_terrorist_zone",
  "info_dz_ct_zone",
]));

export const REMOVE_CLASSNAME_PREFIXES = Object.freeze(["point_dz_"]);

export const ENTITY_CLASS_REMAP = Object.freeze({
  point_viewcontrol_multiplayer: "point_viewcontrol",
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
  "models/props_office/desk_01.mdl": "models/props/cs_office/table_meeting.mdl",
  "models/player/ctm_st6_vest.mdl": "models/items/item_item_crate.mdl",
});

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
        if (cls === "env_sun" && (kl === "material" || kl === "overlaymaterial")) {
          const valLower = String(child.value || "").replaceAll("\\", "/").toLowerCase();
          if (valLower.includes("nuke_sunflare") || valLower.includes("sunflare_001")) {
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), '"sprites/light_glow02_add_noz"');
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            continue;
          }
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
  dryRun = false,
} = {}) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const text = parsed.text;
  const edits = [];

  const stats = {
    entitiesRemoved: 0,
    classesRemapped: 0,
    weaponsRemapped: 0,
    ammoRemapped: 0,
    weaponsRemoved: 0,
    modelsRemapped: 0,
    keyvaluesStripped: 0,
    ioInputsStripped: 0,
  };
  const luaBridgeHints = { vscripts: [], templateBrushSpawns: [] };

  for (const ent of parsed.entities) {
    const pm = getPairMap(ent);
    const clsPair = pm.get("classname");
    const cls = (clsPair?.value ?? "").trim().toLowerCase();
    const id = pm.get("id")?.value ?? "";
    const targetname = (pm.get("targetname")?.value ?? "").trim();

    const vs = pm.get("vscripts")?.value?.trim();
    if (vs) {
      luaBridgeHints.vscripts.push({ id, classname: cls, targetname, scripts: vs.split(/\s+/).filter(Boolean) });
    }

    // 1. Remove CS:GO-only entity classes or unsupported weapon entities
    if (stripUnsupportedEntities && isRemovedClassname(cls)) {
      let start = ent.span[0];
      let end = ent.span[1];
      while (end < text.length && (text[end] === "\r" || text[end] === "\n")) end++;
      edits.push({ start, end, replacement: "" });
      if (CSGO_REMOVE_WEAPONS.has(cls)) stats.weaponsRemoved++;
      else stats.entitiesRemoved++;
      continue;
    }

    // 2. Surgical edits inside kept entity block
    for (const child of ent.children ?? []) {
      if (child.kind === "pair") {
        const kl = child.key.toLowerCase();
        const origLine = text.slice(child.span[0], child.span[1]);

        if (kl === "classname") {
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
          const normModel = child.value.trim().replaceAll("\\", "/").toLowerCase();
          if (Object.hasOwn(CSGO_MODEL_REMAP, normModel)) {
            const targetModel = CSGO_MODEL_REMAP[normModel];
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), `"${targetModel}"`);
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            stats.modelsRemapped++;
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

        if (cls === "env_sun" && (kl === "material" || kl === "overlaymaterial")) {
          const valLower = String(child.value || "").replaceAll("\\", "/").toLowerCase();
          if (valLower.includes("nuke_sunflare") || valLower.includes("sunflare_001")) {
            const repl = origLine.replace(new RegExp(`"${child.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`), '"sprites/light_glow02_add_noz"');
            edits.push({ start: child.span[0], end: child.span[1], replacement: repl });
            continue;
          }
        }

        if (cls === "game_player_equip") {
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

  const outText = dryRun ? text : applySpanEdits(text, edits);
  return {
    schema: COMPAT_MIGRATOR_SCHEMA,
    targetBranch,
    dryRun,
    changed: edits.length > 0,
    stats,
    luaBridgeHints,
    bytes: Buffer.from(outText, "utf8"),
  };
}
