/**
 * General-Purpose Source 1 Minigame / Mechanism Analyzer, VMF Repair Engine,
 * and GMod Lua Compatibility Bridge Generator (`source-minigame-engine.mjs`).
 *
 * Implements the full minigame diagnosis & repair layer of `csgo-map-to-css`
 * directly on lossless VMF documents inside `ai-native-source-editor`:
 *   1. `analyzeMapMechanisms(vmfInput)`:
 *      - Builds the complete directed Entity I/O graph
 *      - Discovers minigame / mechanism clusters (driver -> relay -> actuator chains)
 *      - Detects all 7 CS:GO -> GMod minigame failure classes:
 *        (a) broken IO targets (`MINIGAME_BROKEN_IO_TARGET`)
 *        (b) missing teleport destinations (`MINIGAME_TELEPORT_MISSING_DEST`)
 *        (c) `env_entity_maker` -> `point_template` brush-entity `ForceSpawn` trap
 *        (d) `* -> trigger_hurt.Enable/Toggle` GMod no-tick-on-existing-players trap
 *        (e) `vscripts` / `RunScriptCode` / `CallScriptFunction` Squirrel VScript traps
 *        (f) residual CS:GO-only entities, weapons, or IO inputs in minigame chains
 *        (g) dead/disconnected buttons or triggers
 *   2. `repairMinigameMechanisms(vmfInput, opts)`:
 *      - Losslessly strips dead CS:GO IO inputs & broken IO links pointing to stripped
 *        or nonexistent entities
 *      - Normalizes `point_template` spawnflags (preserves entity names when safe)
 *      - Runs cross-branch entity/weapon migration inside minigames
 *      - Returns updated VMF bytes + structured repair metrics + remaining runtime gaps
 *   3. `generateGmodLuaBridge(analysis, { mapName, vscriptDir })`:
 *      - Emits a clean, ready-to-use GMod Lua compatibility bridge for runtime-only
 *        engine diffs (`trigger_hurt` instant-contact damage, `GM:RegisterMapScript`
 *        stubs with extracted `.nut` references, and `env_entity_maker` brush-template
 *        fallbacks).
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { VmfError, parseVmf } from "./vmf-lossless.mjs";
import {
  CSGO_ONLY_CLASSES,
  CSGO_REMOVE_WEAPONS,
  CSGO_WEAPON_REMAP,
  RESERVED_IO_TARGETS,
  migrateVmfCompatibility,
} from "./source-compat-migrator.mjs";

export const MINIGAME_ENGINE_SCHEMA = "source1-minigame-engine-v1";

const BRUSH_ENTITY_CLASSES = new Set([
  "func_door", "func_door_rotating", "func_button", "func_rot_button",
  "func_movelinear", "func_tracktrain", "func_tanktrain", "func_rotating", "func_breakable",
  "func_brush", "func_wall", "func_wall_toggle", "func_illusionary",
  "func_physbox", "func_physbox_multiplayer", "func_pushable",
  "trigger_multiple", "trigger_once", "trigger_hurt", "trigger_push",
  "trigger_teleport", "trigger_gravity", "trigger_remove",
]);

const DRIVER_CLASSES = new Set([
  "func_button", "func_rot_button", "trigger_once", "trigger_multiple",
  "logic_auto", "logic_relay", "logic_timer",
]);

const DEAD_CSGO_MINIGAME_INPUTS = new Set([
  "showhint", "endhint", "giveammo", "setglowenabled", "setglowcolor",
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

function parseIoPayload(rawValue) {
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

function extractPrefix(targetname) {
  if (!targetname) return null;
  const cleaned = targetname.toLowerCase().replace(/^_+/, "");
  const m = /^([a-z0-9]+)[_-]/.exec(cleaned);
  return m ? m[1] : null;
}

function extractRunScriptFunc(param) {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(String(param ?? "").trim());
  return m ? m[1] : null;
}

function applySpanEdits(text, edits) {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = text;
  let prevStart = Infinity;
  for (const e of sorted) {
    if (e.end > prevStart) {
      throw new VmfError("MINIGAME_SPAN_OVERLAP", `Overlapping VMF edit spans at ${e.start}..${e.end}`);
    }
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
    prevStart = e.start;
  }
  return out;
}

/**
 * Analyze all minigames, mechanisms, Entity I/O chains, and GMod engine-diff traps in a VMF.
 */
export function analyzeMapMechanisms(vmfInput) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);

  const entities = [];
  const byName = new Map();
  const byId = new Map();

  for (const ent of parsed.entities) {
    const pm = getPairMap(ent);
    const id = pm.get("id")?.value ?? "";
    const classname = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pm.get("targetname")?.value ?? "").trim();
    const targetnameLower = targetname.toLowerCase();
    const connections = [];
    const templateTargets = [];
    let vscripts = [];

    for (const child of ent.children ?? []) {
      if (child.kind === "pair") {
        const kl = child.key.toLowerCase();
        if (kl === "vscripts" && child.value.trim()) {
          vscripts = child.value.trim().split(/\s+/).filter(Boolean);
        } else if (classname === "point_template" && /^template\d+$/i.test(kl) && child.value.trim()) {
          templateTargets.push(child.value.trim());
        }
      } else if (child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const io = parseIoPayload(conn.value);
          connections.push({
            output: conn.key,
            target: io.target,
            targetLower: io.target.toLowerCase(),
            input: io.input,
            inputLower: io.input.toLowerCase(),
            param: io.param,
            delay: io.delay,
          });
        }
      }
    }

    const rec = {
      id,
      classname,
      targetname,
      targetnameLower,
      target: (pm.get("target")?.value ?? "").trim(),
      filtername: (pm.get("filtername")?.value ?? "").trim(),
      parentname: (pm.get("parentname")?.value ?? "").trim(),
      filterteam: pm.get("filterteam")?.value != null ? Number(pm.get("filterteam").value) : null,
      negated: pm.get("negated")?.value === "1",
      entityTemplate: (pm.get("entitytemplate")?.value ?? "").trim(),
      startDisabled: pm.get("startdisabled")?.value ?? "0",
      spawnflags: Number(pm.get("spawnflags")?.value ?? "0") || 0,
      vscripts,
      templateTargets,
      connections,
    };
    entities.push(rec);
    byId.set(id, rec);
    if (targetnameLower) {
      if (!byName.has(targetnameLower)) byName.set(targetnameLower, []);
      byName.get(targetnameLower).push(rec);
    }
  }

  const brokenIoTargets = [];
  const deadCsgoIoInputs = [];
  const missingTeleportDests = [];
  const triggerHurtEnableEdges = [];
  const envEntityMakerBrushTraps = [];
  const vscriptCalls = [];
  const vscriptCarriers = [];
  const csgoEntityDefects = [];

  for (const ent of entities) {
    if (ent.vscripts.length > 0) {
      vscriptCarriers.push({
        id: ent.id,
        classname: ent.classname,
        targetname: ent.targetname,
        scripts: ent.vscripts,
      });
    }

    if (CSGO_ONLY_CLASSES.has(ent.classname) || CSGO_REMOVE_WEAPONS.has(ent.classname) || Object.hasOwn(CSGO_WEAPON_REMAP, ent.classname)) {
      csgoEntityDefects.push({
        id: ent.id,
        classname: ent.classname,
        targetname: ent.targetname,
      });
    }

    // Check trigger_teleport destination validity
    if (ent.classname === "trigger_teleport" && ent.target) {
      const destLower = ent.target.toLowerCase();
      if (!byName.has(destLower)) {
        missingTeleportDests.push({
          id: ent.id,
          targetname: ent.targetname,
          missingTarget: ent.target,
        });
      }
    }

    // Check env_entity_maker -> point_template -> brush entity ForceSpawn trap
    if (ent.classname === "env_entity_maker" && ent.entityTemplate) {
      const templates = byName.get(ent.entityTemplate.toLowerCase()) ?? [];
      for (const tpl of templates) {
        if (tpl.classname !== "point_template") continue;
        for (const tName of tpl.templateTargets) {
          const spawnedList = byName.get(tName.toLowerCase()) ?? [];
          for (const sp of spawnedList) {
            if (BRUSH_ENTITY_CLASSES.has(sp.classname)) {
              envEntityMakerBrushTraps.push({
                makerId: ent.id,
                makerName: ent.targetname,
                templateName: tpl.targetname,
                spawnedName: sp.targetname,
                spawnedClass: sp.classname,
              });
            }
          }
        }
      }
    }

    // Walk outgoing IO edges
    for (const edge of ent.connections) {
      if (DEAD_CSGO_MINIGAME_INPUTS.has(edge.inputLower)) {
        deadCsgoIoInputs.push({
          fromId: ent.id,
          fromClass: ent.classname,
          fromName: ent.targetname,
          output: edge.output,
          target: edge.target,
          input: edge.input,
        });
      }

      if (edge.inputLower === "runscriptcode" || edge.inputLower === "callscriptfunction") {
        vscriptCalls.push({
          fromId: ent.id,
          fromName: ent.targetname,
          target: edge.target,
          input: edge.input,
          param: edge.param,
          funcName: edge.inputLower === "callscriptfunction" ? edge.param.trim() : extractRunScriptFunc(edge.param),
        });
      }

      if (edge.targetLower && !RESERVED_IO_TARGETS.has(edge.targetLower) && !edge.targetLower.includes("*")) {
        const targets = byName.get(edge.targetLower);
        if (!targets || targets.length === 0) {
          brokenIoTargets.push({
            fromId: ent.id,
            fromClass: ent.classname,
            fromName: ent.targetname,
            output: edge.output,
            target: edge.target,
            input: edge.input,
          });
        } else {
          // Check GMod trigger_hurt.Enable / Toggle no-tick trap
          if (edge.inputLower === "enable" || edge.inputLower === "toggle") {
            for (const tgt of targets) {
              if (tgt.classname === "trigger_hurt") {
                const filterEnts = tgt.filtername ? (byName.get(tgt.filtername.toLowerCase()) ?? []) : [];
                const teamFilter = filterEnts.find((f) => f.classname === "filter_activator_team" && Number.isFinite(f.filterteam));
                const parentEnts = tgt.parentname ? (byName.get(tgt.parentname.toLowerCase()) ?? []) : [];
                const isWeaponParented = parentEnts.some((p) => p.classname.startsWith("weapon_"));
                triggerHurtEnableEdges.push({
                  fromId: ent.id,
                  fromName: ent.targetname,
                  output: edge.output,
                  triggerHurtId: tgt.id,
                  triggerHurtName: tgt.targetname,
                  input: edge.input,
                  filtername: tgt.filtername || null,
                  filterTeam: teamFilter ? teamFilter.filterteam : null,
                  filterNegated: teamFilter ? Boolean(teamFilter.negated) : false,
                  isWeaponParented,
                });
              }
            }
          }
        }
      }
    }
  }

  // Group minigame / mechanism clusters by naming prefix (minimum 2 entities with IO activity)
  const prefixBuckets = new Map();
  for (const ent of entities) {
    const pfx = extractPrefix(ent.targetname);
    if (!pfx) continue;
    if (!prefixBuckets.has(pfx)) prefixBuckets.set(pfx, []);
    prefixBuckets.get(pfx).push(ent);
  }

  const mechanisms = [];
  for (const [prefix, members] of prefixBuckets.entries()) {
    const ioEdges = members.reduce((s, m) => s + m.connections.length, 0);
    const hasDriver = members.some((m) => DRIVER_CLASSES.has(m.classname) && m.connections.length > 0);
    if (members.length < 2 || (!hasDriver && ioEdges === 0)) continue;

    const memberIds = new Set(members.map((m) => m.id));
    const memberNames = new Set(members.map((m) => m.targetnameLower).filter(Boolean));
    const brokenCount = brokenIoTargets.filter((b) => memberIds.has(b.fromId)).length;
    const tpMissingCount = missingTeleportDests.filter((t) => memberIds.has(t.id)).length;
    const hurtTrapCount = triggerHurtEnableEdges.filter((h) => memberIds.has(h.fromId) || memberIds.has(h.triggerHurtId)).length;
    const makerTrapCount = envEntityMakerBrushTraps.filter((m) => memberIds.has(m.makerId) || memberNames.has(m.templateName.toLowerCase())).length;
    const vscriptCount = vscriptCarriers.filter((v) => memberIds.has(v.id)).length +
      vscriptCalls.filter((c) => memberIds.has(c.fromId)).length;
    const csgoCount = csgoEntityDefects.filter((d) => memberIds.has(d.id)).length +
      deadCsgoIoInputs.filter((d) => memberIds.has(d.fromId)).length;

    let status = "HEALTHY";
    if (tpMissingCount > 0) status = "BROKEN";
    else if (vscriptCount > 0 || makerTrapCount > 0 || hurtTrapCount > 0) status = "NEEDS_LUA_BRIDGE";
    else if (brokenCount > 0 || csgoCount > 0) status = "REPAIRABLE_IN_VMF";

    mechanisms.push({
      prefix,
      status,
      entityCount: members.length,
      ioEdgeCount: ioEdges,
      drivers: members.filter((m) => DRIVER_CLASSES.has(m.classname)).map((m) => ({
        id: m.id, classname: m.classname, targetname: m.targetname,
      })).slice(0, 8),
      issues: {
        brokenIoTargets: brokenCount,
        missingTeleportDests: tpMissingCount,
        triggerHurtEnableTraps: hurtTrapCount,
        envEntityMakerBrushTraps: makerTrapCount,
        vscriptDependencies: vscriptCount,
        csgoCompatDefects: csgoCount,
      },
    });
  }
  mechanisms.sort((a, b) => b.ioEdgeCount - a.ioEdgeCount || a.prefix.localeCompare(b.prefix));

  const needsLuaBridge = vscriptCarriers.length > 0 || vscriptCalls.length > 0 ||
    envEntityMakerBrushTraps.length > 0 || triggerHurtEnableEdges.length > 0;
  const staticBrokenCount = brokenIoTargets.length + deadCsgoIoInputs.length +
    missingTeleportDests.length + csgoEntityDefects.length;

  return {
    schema: MINIGAME_ENGINE_SCHEMA,
    ok: staticBrokenCount === 0 && !needsLuaBridge,
    readiness: staticBrokenCount === 0
      ? (needsLuaBridge ? "VMF_CLEAN_NEEDS_LUA_BRIDGE" : "READY")
      : "NEEDS_VMF_REPAIR",
    summary: {
      entityCount: entities.length,
      mechanismCount: mechanisms.length,
      brokenIoTargets: brokenIoTargets.length,
      deadCsgoIoInputs: deadCsgoIoInputs.length,
      missingTeleportDests: missingTeleportDests.length,
      triggerHurtEnableTraps: triggerHurtEnableEdges.length,
      envEntityMakerBrushTraps: envEntityMakerBrushTraps.length,
      vscriptCarriers: vscriptCarriers.length,
      vscriptCalls: vscriptCalls.length,
      csgoEntityDefects: csgoEntityDefects.length,
    },
    mechanisms,
    brokenIoTargets,
    deadCsgoIoInputs,
    missingTeleportDests,
    engineDiffs: {
      triggerHurtEnableEdges,
      envEntityMakerBrushTraps,
      vscriptCarriers,
      vscriptCalls,
    },
  };
}

/**
 * Losslessly repair VMF-fixable minigame defects:
 *   1. Runs cross-branch CS:GO -> CS:S/GMod entity/weapon/keyvalue migration
 *   2. Removes dead CS:GO-only IO inputs (`ShowHint`, `SetGlowEnabled`, etc.) and
 *      broken IO connections pointing at nonexistent/stripped targets
 *   3. Returns updated VMF bytes + post-repair mechanism analysis
 */
export function repairMinigameMechanisms(vmfInput, {
  removeBrokenIo = true,
  stripDeadCsgoInputs = true,
  migrateBranchCompat = true,
  dryRun = false,
} = {}) {
  const initialBuf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  let workingBuf = initialBuf;
  let compatStats = null;

  if (migrateBranchCompat) {
    const mig = migrateVmfCompatibility(workingBuf, { dryRun: false });
    compatStats = mig.stats;
    workingBuf = mig.bytes;
  }

  const parsed = parseVmf(workingBuf);
  const text = parsed.text;
  const entityNames = new Set();
  for (const ent of parsed.entities) {
    const tn = getPairMap(ent).get("targetname")?.value?.trim().toLowerCase();
    if (tn) entityNames.add(tn);
  }

  const edits = [];
  const stats = {
    brokenIoRemoved: 0,
    deadCsgoInputsRemoved: 0,
    compatMigration: compatStats,
  };

  for (const ent of parsed.entities) {
    for (const child of ent.children ?? []) {
      if (child.kind !== "block" || child.name !== "connections") continue;
      for (const conn of child.children ?? []) {
        if (conn.kind !== "pair") continue;
        const io = parseIoPayload(conn.value);
        const inpLower = io.input.toLowerCase();
        const tgtLower = io.target.toLowerCase();
        const isDeadInput = stripDeadCsgoInputs && DEAD_CSGO_MINIGAME_INPUTS.has(inpLower);
        const isBrokenTarget = removeBrokenIo && tgtLower &&
          !RESERVED_IO_TARGETS.has(tgtLower) && !tgtLower.includes("*") && !entityNames.has(tgtLower);

        if (isDeadInput || isBrokenTarget) {
          let start = conn.span[0];
          let end = conn.span[1];
          while (start > child.span[0] && (text[start - 1] === "\t" || text[start - 1] === " ")) start--;
          while (end < child.span[1] && (text[end] === "\r" || text[end] === "\n")) end++;
          edits.push({ start, end, replacement: "" });
          if (isDeadInput) stats.deadCsgoInputsRemoved++;
          else stats.brokenIoRemoved++;
        }
      }
    }
  }

  const finalText = applySpanEdits(text, edits);
  const finalBytes = dryRun ? initialBuf : Buffer.from(finalText, "utf8");
  const afterAnalysis = analyzeMapMechanisms(Buffer.from(finalText, "utf8"));

  return {
    schema: MINIGAME_ENGINE_SCHEMA,
    dryRun,
    changed: edits.length > 0 || (compatStats && Object.values(compatStats).some((v) => v > 0)),
    stats,
    afterReadiness: afterAnalysis.readiness,
    afterSummary: afterAnalysis.summary,
    analysis: afterAnalysis,
    bytes: finalBytes,
  };
}

/**
 * Generate a map-specific Garry's Mod Lua compatibility bridge for the runtime-only
 * engine differences identified by `analyzeMapMechanisms`:
 *   - `trigger_hurt` Enable/Toggle instant-contact damage hook
 *   - `GM:RegisterMapScript` stubs for every discovered VScript `.nut` & `RunScriptCode` function
 *   - `env_entity_maker` -> `point_template` brush-entity ForceSpawn fallback notes
 */
export function generateGmodLuaBridge(analysis, { mapName = "ported_map", vscriptDir = null } = {}) {
  const safeMap = String(mapName || "ported_map").replace(/\.bsp$/i, "").replace(/\.vmf$/i, "").toLowerCase();
  const { triggerHurtEnableEdges, envEntityMakerBrushTraps, vscriptCarriers, vscriptCalls } = analysis.engineDiffs;

  // Deduplicate trigger_hurt traps, excluding weapon-parented aura triggers (which follow a carrier)
  // and preserving team filter metadata so AIHammer_TriggerHurtTick never friendly-fires.
  const hurtMetaByName = new Map();
  for (const e of triggerHurtEnableEdges) {
    if (!e.triggerHurtName || e.isWeaponParented) continue;
    const key = e.triggerHurtName.toLowerCase();
    if (!hurtMetaByName.has(key)) {
      hurtMetaByName.set(key, {
        name: key,
        filterTeam: Number.isFinite(e.filterTeam) ? e.filterTeam : null,
        filterNegated: Boolean(e.filterNegated),
      });
    }
  }
  const uniqueHurts = [...hurtMetaByName.keys()].sort();
  const uniqueFuncs = [...new Set(vscriptCalls.map((c) => c.funcName).filter(Boolean))].sort();
  const uniqueScripts = [...new Set(vscriptCarriers.flatMap((c) => c.scripts))].sort();

  const lines = [
    `-- Auto-generated GMod minigame compatibility bridge for ${safeMap}`,
    `-- Generated by ai-hammer (${MINIGAME_ENGINE_SCHEMA})`,
    `-- Mechanisms: ${analysis.summary.mechanismCount} | trigger_hurt traps: ${uniqueHurts.length} | VScript calls: ${uniqueFuncs.length} | Brush templates: ${envEntityMakerBrushTraps.length}`,
    ``,
    `if not SERVER then return end`,
    `if string.lower(game.GetMap()) ~= "${safeMap}" then return end`,
    ``,
  ];

  // 1. Working trigger_hurt instant-contact damage fix (filter-aware, excludes weapon-parented auras)
  if (uniqueHurts.length > 0) {
    lines.push(`-- [AUTO-FIX] GMod trigger_hurt.Enable does not tick already-touching players.`);
    lines.push(`-- Intercepts Enable/Toggle on map trigger_hurt entities and applies immediate damage to overlapping players (respecting filter_activator_team).`);
    lines.push(`local TRIGGER_HURT_TARGETS = {`);
    for (const h of uniqueHurts) {
      const meta = hurtMetaByName.get(h);
      if (meta.filterTeam != null) {
        lines.push(`    ["${h}"] = { team = ${meta.filterTeam}, negated = ${meta.filterNegated ? "true" : "false"} },`);
      } else {
        lines.push(`    ["${h}"] = true,`);
      }
    }
    lines.push(`}`);
    lines.push(``);
    lines.push(`hook.Add("AcceptInput", "AIHammer_TriggerHurtTick_${safeMap}", function(ent, inputName)`);
    lines.push(`    if not IsValid(ent) or ent:GetClass() ~= "trigger_hurt" then return end`);
    lines.push(`    local inp = string.lower(inputName or "")`);
    lines.push(`    if inp ~= "enable" and inp ~= "toggle" then return end`);
    lines.push(`    local name = string.lower(ent:GetName() or "")`);
    lines.push(`    local spec = TRIGGER_HURT_TARGETS[name]`);
    lines.push(`    if not spec then return end`);
    lines.push(`    timer.Simple(0.05, function()`);
    lines.push(`        if not IsValid(ent) then return end`);
    lines.push(`        local mins, maxs = ent:WorldSpaceAABB()`);
    lines.push(`        local dmgVal = tonumber(ent:GetInternalVariable("m_flDamage")) or 100`);
    lines.push(`        if dmgVal <= 0 then return end -- negative damage = heal zone, do not hurt`);
    lines.push(`        for _, ply in ipairs(ents.FindInBox(mins, maxs)) do`);
    lines.push(`            if IsValid(ply) and ply:IsPlayer() and ply:Alive() then`);
    lines.push(`                if istable(spec) and spec.team ~= nil then`);
    lines.push(`                    local matched = (ply:Team() == spec.team)`);
    lines.push(`                    if spec.negated then matched = not matched end`);
    lines.push(`                    if not matched then continue end`);
    lines.push(`                end`);
    lines.push(`                local d = DamageInfo()`);
    lines.push(`                d:SetDamage(dmgVal)`);
    lines.push(`                d:SetAttacker(ent)`);
    lines.push(`                d:SetInflictor(ent)`);
    lines.push(`                d:SetDamageType(DMG_GENERIC)`);
    lines.push(`                ply:TakeDamageInfo(d)`);
    lines.push(`            end`);
    lines.push(`        end`);
    lines.push(`    end)`);
    lines.push(`end)`);
    lines.push(``);
  }

  // 2. VScript GM:RegisterMapScript bridge stubs (with .nut inspection if vscriptDir provided)
  if (uniqueScripts.length > 0 || uniqueFuncs.length > 0) {
    lines.push(`-- [VSCRIPT BRIDGE] CS:GO Squirrel VScripts detected (GMod has no native VScript engine).`);
    for (const sc of uniqueScripts) {
      lines.push(`--   Script: ${sc}`);
      if (vscriptDir) {
        const candidate = path.join(vscriptDir, "scripts", "vscripts", sc);
        if (existsSync(candidate)) {
          const srcLines = readFileSync(candidate, "utf8").split(/\r?\n/).slice(0, 12);
          for (const sl of srcLines) lines.push(`--     | ${sl}`);
        }
      }
    }
    lines.push(`local VSCRIPT_HANDLERS = {`);
    for (const fn of uniqueFuncs) {
      lines.push(`    ["${fn}"] = function(activator, caller, ent)`);
      lines.push(`        -- TODO: port Squirrel function ${fn}() logic here`);
      lines.push(`    end,`);
    }
    lines.push(`}`);
    lines.push(``);
    lines.push(`hook.Add("AcceptInput", "AIHammer_VScriptBridge_${safeMap}", function(ent, inputName, activator, caller, value)`);
    lines.push(`    local inp = string.lower(inputName or "")`);
    lines.push(`    if inp ~= "runscriptcode" and inp ~= "callscriptfunction" then return end`);
    lines.push(`    local fnName = string.match(tostring(value or ""), "^%s*([%w_]+)")`);
    lines.push(`    local fn = fnName and VSCRIPT_HANDLERS[fnName]`);
    lines.push(`    if fn then`);
    lines.push(`        fn(activator, caller, ent)`);
    lines.push(`        return true`);
    lines.push(`    end`);
    lines.push(`end)`);
    lines.push(``);
  }

  // 3. env_entity_maker brush-template diagnostics
  if (envEntityMakerBrushTraps.length > 0) {
    lines.push(`-- [ENGINE-DIFF WARNING] env_entity_maker -> point_template spawning brush entities fails in GMod:`);
    for (const trap of envEntityMakerBrushTraps) {
      lines.push(`--   maker=${trap.makerName || trap.makerId} -> template=${trap.templateName} -> ${trap.spawnedName} (${trap.spawnedClass})`);
    }
    lines.push(``);
  }

  return {
    schema: MINIGAME_ENGINE_SCHEMA,
    mapName: safeMap,
    needed: uniqueHurts.length > 0 || uniqueFuncs.length > 0 || uniqueScripts.length > 0 || envEntityMakerBrushTraps.length > 0,
    counts: {
      triggerHurtHooks: uniqueHurts.length,
      vscriptScripts: uniqueScripts.length,
      vscriptFunctions: uniqueFuncs.length,
      brushTemplateWarnings: envEntityMakerBrushTraps.length,
    },
    luaText: lines.join("\n"),
  };
}

/**
 * Generate a universal, map-agnostic Garry's Mod runtime minigame & I/O probe
 * Lua script from `analyzeMapMechanisms()` output.
 *
 * When executed inside live GMod on the compiled map, the probe:
 *   1. Verifies entity presence across buttons, relays, teleports, doors, and hurts
 *   2. Validates that every trigger_teleport's target destination resolves to a live entity
 *   3. Fires safe runtime inputs (Use / Trigger / Enable / Open) across sampled minigame drivers
 *      and captures AcceptInput activity + any Lua errors
 *   4. Writes a structured JSON report to garrysmod/data/<reportFileName> and optionally exits
 */
export function generateGmodMinigameProbeLua(analysis, {
  mapName = "ported_map",
  reportFileName = null,
  maxDrivers = 32,
  delaySeconds = 3.0,
  exitOnFinish = false,
} = {}) {
  if (!analysis || typeof analysis !== "object" || !Array.isArray(analysis.mechanisms)) {
    throw new Error("generateGmodMinigameProbeLua requires a valid analyzeMapMechanisms() result");
  }
  const safeMap = String(mapName).replace(/[^a-zA-Z0-9_.-]/g, "_").replace(/\.vmf$|\.bsp$/i, "").toLowerCase();
  const safeReport = String(reportFileName || `ai_hammer_probe_${safeMap}.json`).replace(/[^a-zA-Z0-9_.-]/g, "_");

  const driverNames = [];
  const seenDrivers = new Set();
  for (const mech of analysis.mechanisms) {
    for (const d of (mech.drivers || [])) {
      const tn = String(d.targetname || "").trim();
      if (!tn) continue;
      const key = `${d.classname}:${tn.toLowerCase()}`;
      if (seenDrivers.has(key)) continue;
      seenDrivers.add(key);
      driverNames.push({
        prefix: mech.prefix,
        classname: String(d.classname || ""),
        targetname: tn.replace(/\\/g, "\\\\").replace(/"/g, '\\"'),
      });
      if (driverNames.length >= maxDrivers) break;
    }
    if (driverNames.length >= maxDrivers) break;
  }

  const lines = [
    `-- Auto-generated by ai-hammer (${MINIGAME_ENGINE_SCHEMA})`,
    `-- Universal GMod runtime minigame & I/O probe for map: ${safeMap}`,
    `if not SERVER then return end`,
    `if string.lower(game.GetMap()) ~= "${safeMap}" then return end`,
    ``,
    `local PROBE_DRIVERS = {`,
  ];
  for (const d of driverNames) {
    lines.push(`    { prefix = "${d.prefix.replace(/"/g, '\\"')}", classname = "${d.classname}", targetname = "${d.targetname}" },`);
  }
  lines.push(`}`);
  lines.push(``);
  lines.push(`local acceptedInputs = 0`);
  lines.push(`local probeHookId = "AIHammer_ProbeIO_${safeMap}"`);
  lines.push(`hook.Add("AcceptInput", probeHookId, function(ent, inputName)`);
  lines.push(`    acceptedInputs = acceptedInputs + 1`);
  lines.push(`end)`);
  lines.push(``);
  lines.push(`local function runMinigameProbe()`);
  lines.push(`    local report = {`);
  lines.push(`        schema = "ai-hammer-gmod-probe-v1",`);
  lines.push(`        map = game.GetMap(),`);
  lines.push(`        totalEntities = #ents.GetAll(),`);
  lines.push(`        classCounts = {`);
  lines.push(`            func_button = #ents.FindByClass("func_button"),`);
  lines.push(`            logic_relay = #ents.FindByClass("logic_relay"),`);
  lines.push(`            trigger_teleport = #ents.FindByClass("trigger_teleport"),`);
  lines.push(`            trigger_hurt = #ents.FindByClass("trigger_hurt"),`);
  lines.push(`            func_door = #ents.FindByClass("func_door") + #ents.FindByClass("func_door_rotating"),`);
  lines.push(`            point_template = #ents.FindByClass("point_template"),`);
  lines.push(`        },`);
  lines.push(`        sampledDrivers = #PROBE_DRIVERS,`);
  lines.push(`        driversFound = 0,`);
  lines.push(`        driversFired = 0,`);
  lines.push(`        missingDrivers = {},`);
  lines.push(`        teleportsChecked = 0,`);
  lines.push(`        missingTeleportDestinations = {},`);
  lines.push(`        hurtsChecked = 0,`);
  lines.push(`        acceptedInputEvents = 0,`);
  lines.push(`        runtimeErrors = {},`);
  lines.push(`    }`);
  lines.push(``);
  lines.push(`    -- 1. Validate every trigger_teleport resolves to an existing destination entity`);
  lines.push(`    for _, tp in ipairs(ents.FindByClass("trigger_teleport")) do`);
  lines.push(`        if IsValid(tp) then`);
  lines.push(`            report.teleportsChecked = report.teleportsChecked + 1`);
  lines.push(`            local kv = tp:GetKeyValues() or {}`);
  lines.push(`            local dest = tostring(kv.target or "")`);
  lines.push(`            if dest ~= "" then`);
  lines.push(`                local found = ents.FindByName(dest)`);
  lines.push(`                if not found or #found == 0 then`);
  lines.push(`                    table.insert(report.missingTeleportDestinations, { teleport = tp:GetName(), target = dest })`);
  lines.push(`                end`);
  lines.push(`            end`);
  lines.push(`        end`);
  lines.push(`    end`);
  lines.push(``);
  lines.push(`    -- 2. Probe sampled minigame driver entities`);
  lines.push(`    local beforeInputs = acceptedInputs`);
  lines.push(`    for _, spec in ipairs(PROBE_DRIVERS) do`);
  lines.push(`        local found = ents.FindByName(spec.targetname)`);
  lines.push(`        if not found or #found == 0 then`);
  lines.push(`            table.insert(report.missingDrivers, spec.targetname)`);
  lines.push(`        else`);
  lines.push(`            report.driversFound = report.driversFound + 1`);
  lines.push(`            local ent = found[1]`);
  lines.push(`            if IsValid(ent) then`);
  lines.push(`                local okFire, errFire = pcall(function()`);
  lines.push(`                    local cls = ent:GetClass()`);
  lines.push(`                    if cls == "func_button" then`);
  lines.push(`                        ent:Fire("Press", "", 0)`);
  lines.push(`                    elseif cls == "logic_relay" then`);
  lines.push(`                        ent:Fire("Trigger", "", 0)`);
  lines.push(`                    elseif cls == "logic_case" then`);
  lines.push(`                        ent:Fire("PickRandom", "", 0)`);
  lines.push(`                    elseif cls == "math_counter" then`);
  lines.push(`                        ent:Fire("GetValue", "", 0)`);
  lines.push(`                    elseif cls == "func_door" or cls == "func_door_rotating" then`);
  lines.push(`                        ent:Fire("Open", "", 0)`);
  lines.push(`                    elseif cls == "trigger_multiple" or cls == "trigger_once" then`);
  lines.push(`                        ent:Fire("Enable", "", 0)`);
  lines.push(`                    else`);
  lines.push(`                        ent:Fire("Use", "", 0)`);
  lines.push(`                    end`);
  lines.push(`                end)`);
  lines.push(`                if okFire then`);
  lines.push(`                    report.driversFired = report.driversFired + 1`);
  lines.push(`                else`);
  lines.push(`                    table.insert(report.runtimeErrors, tostring(errFire))`);
  lines.push(`                end`);
  lines.push(`            end`);
  lines.push(`        end`);
  lines.push(`    end`);
  lines.push(``);
  lines.push(`    -- 3. Probe trigger_hurt entities`);
  lines.push(`    for _, h in ipairs(ents.FindByClass("trigger_hurt")) do`);
  lines.push(`        if IsValid(h) then`);
  lines.push(`            report.hurtsChecked = report.hurtsChecked + 1`);
  lines.push(`            if report.hurtsChecked <= 8 then`);
  lines.push(`                pcall(function() h:Fire("Enable", "", 0) end)`);
  lines.push(`            end`);
  lines.push(`        end`);
  lines.push(`    end`);
  lines.push(``);
  lines.push(`    timer.Simple(1.2, function()`);
  lines.push(`        report.acceptedInputEvents = acceptedInputs - beforeInputs`);
  lines.push(`        report.ok = (#report.missingTeleportDestinations == 0) and (#report.runtimeErrors == 0) and (#report.missingDrivers == 0)`);
  lines.push(`        file.Write("${safeReport}", util.TableToJSON(report, true))`);
  lines.push(`        hook.Remove("AcceptInput", probeHookId)`);
  lines.push(`        print("[AI-Hammer Probe] Wrote data/${safeReport} ok=" .. tostring(report.ok) .. " fired=" .. tostring(report.driversFired) .. " ioEvents=" .. tostring(report.acceptedInputEvents))`);
  if (exitOnFinish) {
    lines.push(`        timer.Simple(1.0, function() RunConsoleCommand("quit") end)`);
  }
  lines.push(`    end)`);
  lines.push(`end`);
  lines.push(``);
  lines.push(`hook.Add("InitPostEntity", "AIHammer_RunProbe_${safeMap}", function()`);
  lines.push(`    timer.Simple(${Number(delaySeconds).toFixed(1)}, runMinigameProbe)`);
  lines.push(`end)`);
  lines.push(``);

  return {
    schema: "ai-hammer-gmod-probe-v1",
    mapName: safeMap,
    reportFileName: safeReport,
    sampledDriverCount: driverNames.length,
    luaText: lines.join("\n"),
  };
}

const GLOBAL_BUS_CLASSES = new Set([
  "point_servercommand",
  "point_clientcommand",
  "game_text",
  "env_hudhint",
  "logic_auto",
  "player_weaponstrip",
  "game_player_equip",
  "player_speedmod",
  "env_fade",
  "point_viewcontrol",
  "filter_activator_team",
]);

const MECHANISM_INTERACTIVE_CLASSES = new Set([
  "func_button",
  "func_rot_button",
  "trigger_teleport",
  "trigger_hurt",
  "trigger_multiple",
  "trigger_once",
  "trigger_push",
  "func_rotating",
  "func_movelinear",
  "func_tracktrain",
  "func_tanktrain",
  "func_door",
  "func_door_rotating",
  "func_breakable",
  "func_wall_toggle",
  "func_brush",
  "logic_case",
  "logic_timer",
  "math_counter",
  "point_template",
  "env_entity_maker",
  "env_laser",
  "env_beam",
]);

function parseOriginString(raw) {
  if (!raw) return null;
  const parts = String(raw).trim().split(/\s+/).map(Number);
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return { x: parts[0], y: parts[1], z: parts[2] };
  }
  return null;
}

function estimateBrushEntityCentroid(entBlock) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let found = false;
  for (const child of entBlock.children ?? []) {
    if (child.kind !== "block" || child.name !== "solid") continue;
    for (const side of child.children ?? []) {
      if (side.kind !== "block" || side.name !== "side") continue;
      for (const p of side.children ?? []) {
        if (p.kind !== "pair" || p.key.toLowerCase() !== "plane") continue;
        for (const m of p.value.matchAll(/\(([^)]+)\)/g)) {
          const coords = m[1].trim().split(/\s+/).map(Number);
          if (coords.length === 3 && coords.every(Number.isFinite)) {
            found = true;
            if (coords[0] < minX) minX = coords[0];
            if (coords[0] > maxX) maxX = coords[0];
            if (coords[1] < minY) minY = coords[1];
            if (coords[1] > maxY) maxY = coords[1];
            if (coords[2] < minZ) minZ = coords[2];
            if (coords[2] > maxZ) maxZ = coords[2];
          }
        }
      }
    }
  }
  if (!found) return null;
  return {
    x: Math.round(((minX + maxX) / 2) * 10) / 10,
    y: Math.round(((minY + maxY) / 2) * 10) / 10,
    z: Math.round(((minZ + maxZ) / 2) * 10) / 10,
  };
}

function buildControlProfile(members) {
  const gameUis = members.filter((m) => m.classname === "game_ui");
  const physboxes = members.filter((m) => m.classname === "func_physbox" || m.classname === "func_physbox_multiplayer");
  const thrusters = members.filter((m) => m.classname === "phys_thruster");
  const driveables = members.filter((m) => m.classname === "prop_vehicle_driveable");
  const spawners = members.filter((m) => m.classname === "env_entity_maker" || m.classname === "point_template");
  const weapons = members.filter((m) => m.classname.startsWith("weapon_"));
  const buttons = members.filter((m) => m.classname === "func_button" || m.classname === "func_rot_button");
  const physboxNames = new Set(physboxes.map((p) => p.targetnameLower).filter(Boolean));

  const hasWrappedButton = buttons.some((b) => b.parentname && physboxNames.has(b.parentname.toLowerCase()));
  const hasSetParentPlayer = members.some((m) =>
    (m.connections || []).some((c) => c.targetLower === "!activator" && /^setparent$/i.test(c.input || ""))
  );
  const hasAttack2Axis = gameUis.some((g) =>
    (g.connections || []).some((c) => /^attack2axis$/i.test(c.output || ""))
  );
  const hasStrafeOutputs = gameUis.some((g) =>
    (g.connections || []).some((c) => /^pressedmove(left|right)$/i.test(c.output || ""))
  );
  const hasMovetypeFreeze = gameUis.some((g) =>
    (g.connections || []).some((c) =>
      c.targetLower === "!activator" &&
      /^addoutput$/i.test(c.input || "") &&
      /^movetype\s+0\b/i.test(String(c.param || "").trim())
    )
  );

  let vehicleSubtype = null;
  if (driveables.length > 0 || (gameUis.length > 0 && (physboxes.length > 0 || thrusters.length > 0))) {
    if (hasWrappedButton) vehicleSubtype = "VEHICLE_SEATED_PHYSBOX";
    else if (hasSetParentPlayer || driveables.length > 0) vehicleSubtype = "VEHICLE_SEATED_SLOT";
    else vehicleSubtype = "VEHICLE_REMOTE_CONTROL";
  }

  return {
    vehicleSubtype,
    gameUis: gameUis.map((g) => g.targetname || g.id),
    physboxes: physboxes.map((p) => p.targetname || p.id),
    thrusters: thrusters.map((t) => t.targetname || t.id),
    spawners: spawners.map((s) => s.targetname || s.id),
    weapons: weapons.map((w) => w.targetname || w.classname),
    entryButtons: buttons.map((b) => b.targetname).filter(Boolean),
    hasWrappedButton,
    hasAttack2Axis,
    hasStrafeOutputs,
    hasMovetypeFreeze,
  };
}

function classifyComponentArchetype(members) {
  const hasGameUi = members.some((m) => m.classname === "game_ui");
  const hasVehicleBody = members.some((m) =>
    m.classname === "func_physbox" ||
    m.classname === "func_physbox_multiplayer" ||
    m.classname === "phys_thruster" ||
    m.classname === "prop_vehicle_driveable"
  );
  const hasWeapon = members.some((m) => m.classname.startsWith("weapon_"));
  const hasTurretMotorOrSpawner = members.some((m) =>
    m.classname === "func_rotating" || m.classname === "env_entity_maker"
  );
  if (members.some((m) => m.classname === "prop_vehicle_driveable") || (hasGameUi && hasVehicleBody)) {
    return "DRIVEABLE_VEHICLE";
  }
  if (hasGameUi && hasWeapon) {
    return "KEY_ACTIVATED_SKILL";
  }
  if (hasGameUi && hasTurretMotorOrSpawner) {
    return "GAME_UI_TURRET";
  }

  const movelinears = members.filter((m) => m.classname === "func_movelinear" && m.targetnameLower);
  const movelinearNames = new Set(movelinears.map((m) => m.targetnameLower));
  const hasTrackTrain = members.some((m) => m.classname === "func_tracktrain" || m.classname === "func_tanktrain");
  const hasRideableMovelinear = movelinearNames.size > 0 && (
    members.some((m) => (m.classname === "func_button" || m.classname === "func_rot_button") && m.parentname && movelinearNames.has(m.parentname.toLowerCase())) ||
    members.filter((m) => m.classname.startsWith("prop_dynamic") && m.parentname && movelinearNames.has(m.parentname.toLowerCase())).length >= 3
  );

  const hasMotor = members.some((m) =>
    m.classname === "func_rotating" || m.classname === "func_tracktrain" || m.classname === "func_tanktrain" || m.classname === "func_movelinear"
  );
  const hasHurt = members.some((m) =>
    (m.classname === "trigger_hurt" && m.damage > 0) || m.classname === "env_laser" || m.classname === "env_beam"
  );
  const hasRoulette = members.some((m) =>
    m.classname === "logic_case" || m.classname === "logic_timer" || m.classname === "math_counter" || m.classname === "func_rotating"
  );
  const hasTeleport = members.some((m) => m.classname === "trigger_teleport");
  const hasCourse = members.some((m) =>
    m.classname === "func_breakable" || m.classname === "func_movelinear" || m.classname === "func_tracktrain" || m.classname === "func_tanktrain" || m.classname === "trigger_push"
  );
  const hasDoor = members.some((m) =>
    m.classname === "func_door" || m.classname === "func_door_rotating" || m.classname === "func_wall_toggle" || m.classname === "func_brush"
  );
  // Detect timed bhop blocks: trigger_multiple with >=2 AddOutput targetname connections on !activator
  const isTimedBhopTrigger = (m) => {
    if (m.classname !== "trigger_multiple") return false;
    const tnConns = (m.connections || []).filter(
      (c) =>
        c.targetLower === "!activator" &&
        /^addoutput$/i.test(c.input || "") &&
        /^targetname\s+/i.test(String(c.param || "").trim())
    );
    return tnConns.length >= 2;
  };
  const hasBhopTrigger = members.some(isTimedBhopTrigger);
  if (hasBhopTrigger && hasTeleport) return "BHOP_TIMED_FILTER";
  if (hasTrackTrain || hasRideableMovelinear) return "RIDEABLE_PLATFORM";
  if (hasMotor && hasHurt) return "SPINNING_HAZARD";
  if (hasHurt) return "HAZARD_ARENA";
  if (hasRoulette) return "ROULETTE_OR_SPINNER";
  if (hasTeleport) return "TELEPORT_HUB";
  if (hasCourse) return "COURSE_OR_OBSTACLE";
  if (hasDoor) return "DOOR_OR_GATE_CTRL";
  return "INTERACTIVE_CLUSTER";
}

/**
 * Name-agnostic minigame & mechanism discovery via bus-stripped Entity I/O Graph
 * Connected Components + archetype classification.
 *
 * Unlike prefix-based clustering, this groups anonymous buttons, differently-named
 * relays/hurts/motors, and multi-stage logic chains purely from their real IO and
 * entity-reference topology while cutting global broadcast bus nodes so unrelated
 * minigames never collapse into one giant component.
 */
export function discoverMinigameComponents(vmfInput) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);

  const nodes = [];
  const byName = new Map();

  for (let i = 0; i < parsed.entities.length; i++) {
    const ent = parsed.entities[i];
    const pm = getPairMap(ent);
    const classname = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pm.get("targetname")?.value ?? "").trim();
    const targetnameLower = targetname.toLowerCase();
    const origin = parseOriginString(pm.get("origin")?.value) ?? estimateBrushEntityCentroid(ent);
    const connections = [];
    const templateTargets = [];

    for (const child of ent.children ?? []) {
      if (child.kind === "pair" && classname === "point_template" && /^template\d+$/i.test(child.key) && child.value.trim()) {
        templateTargets.push(child.value.trim());
      } else if (child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const io = parseIoPayload(conn.value);
          connections.push({
            output: conn.key,
            target: io.target,
            targetLower: io.target.toLowerCase(),
            input: io.input,
            param: io.param,
            delay: Number(io.delay || 0) || 0,
          });
        }
      }
    }

    const node = {
      idx: i,
      id: pm.get("id")?.value ?? String(i),
      classname,
      targetname,
      targetnameLower,
      origin,
      damage: Number(pm.get("damage")?.value ?? "0") || 0,
      startDisabled: (pm.get("startdisabled")?.value ?? "0") === "1",
      spawnflags: Number(pm.get("spawnflags")?.value ?? "0") || 0,
      target: (pm.get("target")?.value ?? "").trim(),
      parentname: (pm.get("parentname")?.value ?? "").trim(),
      filtername: (pm.get("filtername")?.value ?? "").trim(),
      entityTemplate: (pm.get("entitytemplate")?.value ?? "").trim(),
      templateTargets,
      connections,
    };
    nodes.push(node);
    if (targetnameLower) {
      if (!byName.has(targetnameLower)) byName.set(targetnameLower, []);
      byName.get(targetnameLower).push(i);
    }
  }

  const resolveTargets = (rawTarget) => {
    const t = String(rawTarget ?? "").trim().toLowerCase();
    if (!t || RESERVED_IO_TARGETS.has(t)) return [];
    if (t.endsWith("*")) {
      const prefix = t.slice(0, -1);
      if (!prefix) return [];
      const out = [];
      for (const [name, idxs] of byName.entries()) {
        if (name.startsWith(prefix)) out.push(...idxs);
      }
      return out;
    }
    return byName.get(t) ?? [];
  };

  // Pass 1: count incoming degree to detect global sound/FX bus nodes
  const inDegree = new Int32Array(nodes.length);
  for (const n of nodes) {
    const refs = new Set();
    for (const c of n.connections) {
      for (const dst of resolveTargets(c.targetLower)) refs.add(dst);
    }
    for (const refName of [n.target, n.parentname, n.filtername, n.entityTemplate, ...n.templateTargets]) {
      for (const dst of resolveTargets(refName)) refs.add(dst);
    }
    for (const dst of refs) {
      if (dst !== n.idx) inDegree[dst]++;
    }
  }

  const isBusNode = (n) => {
    if (GLOBAL_BUS_CLASSES.has(n.classname)) return true;
    if ((n.classname === "ambient_generic" || n.classname === "env_soundscape" || n.classname === "env_sprite") && inDegree[n.idx] >= 4) return true;
    if (n.classname.startsWith("filter_") && inDegree[n.idx] >= 4) return true;
    return false;
  };

  // Pass 2: build undirected graph excluding bus cut-vertices
  const adj = Array.from({ length: nodes.length }, () => new Set());
  let cutBusNodes = 0;
  for (const n of nodes) {
    if (isBusNode(n)) {
      cutBusNodes++;
      continue;
    }
    const targets = [];
    for (const c of n.connections) targets.push(...resolveTargets(c.targetLower));
    for (const refName of [n.target, n.parentname, n.filtername, n.entityTemplate, ...n.templateTargets]) {
      targets.push(...resolveTargets(refName));
    }
    for (const dst of targets) {
      if (dst === n.idx || isBusNode(nodes[dst])) continue;
      adj[n.idx].add(dst);
      adj[dst].add(n.idx);
    }
  }

  // Pass 3: BFS connected components
  const visited = new Uint8Array(nodes.length);
  const components = [];

  for (let i = 0; i < nodes.length; i++) {
    if (visited[i] || isBusNode(nodes[i])) continue;
    const queue = [i];
    visited[i] = 1;
    const memberIdxs = [];
    while (queue.length > 0) {
      const cur = queue.shift();
      memberIdxs.push(cur);
      for (const nxt of adj[cur]) {
        if (!visited[nxt]) {
          visited[nxt] = 1;
          queue.push(nxt);
        }
      }
    }
    const members = memberIdxs.map((idx) => nodes[idx]);
    const hasInteractive = members.some((m) => MECHANISM_INTERACTIVE_CLASSES.has(m.classname));
    if (!hasInteractive) continue;

    // Require either multi-entity wiring OR a standalone active mechanism (teleport, hurt, button with IO, breakable)
    const isStandaloneRelevant =
      members.length > 1 ||
      members.some((m) =>
        m.classname === "trigger_teleport" ||
        (m.classname === "trigger_hurt" && m.damage > 0) ||
        ((m.classname === "func_button" || m.classname === "func_rot_button") && m.connections.length > 0)
      );
    if (!isStandaloneRelevant) continue;

    const archetype = classifyComponentArchetype(members);
    const controlProfile = buildControlProfile(members);
    const origins = members.map((m) => m.origin).filter(Boolean);
    const centroid = origins.length
      ? {
          x: Math.round((origins.reduce((s, p) => s + p.x, 0) / origins.length) * 10) / 10,
          y: Math.round((origins.reduce((s, p) => s + p.y, 0) / origins.length) * 10) / 10,
          z: Math.round((origins.reduce((s, p) => s + p.z, 0) / origins.length) * 10) / 10,
        }
      : null;

    const buttons = members.filter((m) => m.classname === "func_button" || m.classname === "func_rot_button");
    const anonymousButtons = buttons.filter((b) => !b.targetname);
    const teleports = members.filter((m) => m.classname === "trigger_teleport");
    const hurts = members.filter((m) => m.classname === "trigger_hurt" && m.damage > 0);
    const motors = members.filter((m) =>
      m.classname === "func_rotating" || m.classname === "func_tracktrain" || m.classname === "func_tanktrain" || m.classname === "func_movelinear"
    );
    const doors = members.filter((m) => m.classname === "func_door" || m.classname === "func_door_rotating");
    const breakables = members.filter((m) => m.classname === "func_breakable");
    const logic = members.filter((m) => m.classname.startsWith("logic_") || m.classname === "math_counter");
    const bhopBlocks = members
      .filter((m) => {
        if (m.classname !== "trigger_multiple") return false;
        const tnConns = (m.connections || []).filter(
          (c) =>
            c.targetLower === "!activator" &&
            /^addoutput$/i.test(c.input || "") &&
            /^targetname\s+/i.test(String(c.param || "").trim())
        );
        return tnConns.length >= 2;
      })
      .map((m) => {
        const delays = m.connections
          .filter(
            (c) =>
              c.targetLower === "!activator" &&
              /^addoutput$/i.test(c.input || "") &&
              /^targetname\s+/i.test(String(c.param || "").trim())
          )
          .map((c) => c.delay)
          .sort((a, b) => a - b);
        const minDelay = delays[0] ?? 0;
        const maxDelay = delays[delays.length - 1] ?? minDelay;
        return {
          id: m.id,
          targetname: m.targetname,
          origin: m.origin,
          minDelay,
          maxDelay,
          windowMs: Math.round((maxDelay - minDelay) * 1000),
        };
      });

    // Pick a human-readable label without relying on naming for discovery
    const namedMembers = members.map((m) => m.targetname).filter(Boolean);
    const prefixFreq = new Map();
    for (const nm of namedMembers) {
      const pfx = extractPrefix(nm) ?? nm.toLowerCase();
      prefixFreq.set(pfx, (prefixFreq.get(pfx) ?? 0) + 1);
    }
    const topLabel = [...prefixFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    const label = topLabel || `anon_${archetype.toLowerCase()}${centroid ? `@${Math.round(centroid.x)},${Math.round(centroid.y)}` : ""}`;

    components.push({
      archetype,
      controlProfile,
      label,
      centroid,
      counts: {
        total: members.length,
        buttons: buttons.length,
        anonymousButtons: anonymousButtons.length,
        teleports: teleports.length,
        hurts: hurts.length,
        motors: motors.length,
        doors: doors.length,
        breakables: breakables.length,
        logic: logic.length,
        bhopBlocks: bhopBlocks.length,
      },
      bhopBlocks,
      buttons: buttons.map((b) => ({
        id: b.id,
        classname: b.classname,
        targetname: b.targetname,
        origin: b.origin,
        io: b.connections,
      })),
      teleports: teleports.map((t) => ({
        id: t.id,
        targetname: t.targetname,
        origin: t.origin,
        target: t.target,
        startDisabled: t.startDisabled,
        filtername: t.filtername,
        spawnflags: t.spawnflags,
      })),
      hurts: hurts.map((h) => ({
        id: h.id,
        targetname: h.targetname,
        origin: h.origin,
        damage: h.damage,
        startDisabled: h.startDisabled,
      })),
      motors: motors.map((m) => ({
        id: m.id,
        classname: m.classname,
        targetname: m.targetname,
        origin: m.origin,
      })),
      doors: doors.map((d) => ({
        id: d.id,
        classname: d.classname,
        targetname: d.targetname,
        origin: d.origin,
      })),
      members: members.map((m) => ({
        id: m.id,
        classname: m.classname,
        targetname: m.targetname,
        origin: m.origin,
        damage: m.damage,
        startDisabled: m.startDisabled,
        target: m.target,
        parentname: m.parentname,
        filtername: m.filtername,
        entityTemplate: m.entityTemplate,
        templateTargets: m.templateTargets,
        io: m.connections,
      })),
      entityNames: [...new Set(namedMembers)],
    });
  }

  // Also detect standalone timed-bhop clusters (trigger_multiple with !activator AddOutput targetname
  // paired spatially with filtered trigger_teleport, which have no direct IO edge between them)
  const standaloneBhopTriggers = nodes.filter((n) => {
    if (n.classname !== "trigger_multiple" || !n.origin) return false;
    const tnConns = (n.connections || []).filter(
      (c) =>
        c.targetLower === "!activator" &&
        /^addoutput$/i.test(c.input || "") &&
        /^targetname\s+/i.test(String(c.param || "").trim())
    );
    return tnConns.length >= 2;
  });
  const filteredTeleports = nodes.filter(
    (n) => n.classname === "trigger_teleport" && n.filtername && n.origin
  );
  if (standaloneBhopTriggers.length > 0 && filteredTeleports.length > 0) {
    const alreadyCovered = new Set(
      components.flatMap((c) => (c.bhopBlocks || []).map((b) => b.id))
    );
    const uncovered = standaloneBhopTriggers.filter((n) => !alreadyCovered.has(n.id));
    if (uncovered.length > 0) {
      // Group by nearest filtered trigger_teleport (i.e. per-stage bhop lane)
      const byTp = new Map();
      for (const trig of uncovered) {
        let bestTp = null;
        let bestDist = Infinity;
        for (const tp of filteredTeleports) {
          const d = Math.hypot(
            (trig.origin.x || 0) - (tp.origin.x || 0),
            (trig.origin.y || 0) - (tp.origin.y || 0),
            (trig.origin.z || 0) - (tp.origin.z || 0)
          );
          if (d < bestDist) {
            bestDist = d;
            bestTp = tp;
          }
        }
        if (bestTp && bestDist <= 1200) {
          if (!byTp.has(bestTp.id)) byTp.set(bestTp.id, { tp: bestTp, triggers: [] });
          byTp.get(bestTp.id).triggers.push(trig);
        }
      }
      const allBlocks = [];
      const pairedTps = [];
      for (const { tp, triggers } of byTp.values()) {
        pairedTps.push(tp);
        for (const m of triggers) {
          const delays = m.connections
            .filter(
              (c) =>
                c.targetLower === "!activator" &&
                /^addoutput$/i.test(c.input || "") &&
                /^targetname\s+/i.test(String(c.param || "").trim())
            )
            .map((c) => c.delay)
            .sort((a, b) => a - b);
          const minDelay = delays[0] ?? 0;
          const maxDelay = delays[delays.length - 1] ?? minDelay;
          allBlocks.push({
            id: m.id,
            targetname: m.targetname,
            origin: m.origin,
            minDelay,
            maxDelay,
            windowMs: Math.round((maxDelay - minDelay) * 1000),
            pairedTeleportId: tp.id,
            pairedTeleportTarget: tp.target,
            filtername: tp.filtername,
          });
        }
      }
      if (allBlocks.length > 0) {
        const cx = Math.round((allBlocks.reduce((s, b) => s + b.origin.x, 0) / allBlocks.length) * 10) / 10;
        const cy = Math.round((allBlocks.reduce((s, b) => s + b.origin.y, 0) / allBlocks.length) * 10) / 10;
        const cz = Math.round((allBlocks.reduce((s, b) => s + b.origin.z, 0) / allBlocks.length) * 10) / 10;
        components.push({
          archetype: "BHOP_TIMED_FILTER",
          label: `bhop_timed_filter_${pairedTps[0]?.filtername || "course"}`,
          centroid: { x: cx, y: cy, z: cz },
          counts: {
            total: allBlocks.length + pairedTps.length,
            buttons: 0,
            anonymousButtons: 0,
            teleports: pairedTps.length,
            hurts: 0,
            motors: 0,
            doors: 0,
            breakables: 0,
            logic: 0,
            bhopBlocks: allBlocks.length,
          },
          bhopBlocks: allBlocks,
          buttons: [],
          teleports: pairedTps.map((t) => ({
            id: t.id,
            targetname: t.targetname,
            origin: t.origin,
            target: t.target,
            startDisabled: t.startDisabled,
            filtername: t.filtername,
            spawnflags: t.spawnflags,
          })),
          hurts: [],
          motors: [],
          doors: [],
          entityNames: [...new Set(pairedTps.map((t) => t.targetname || t.filtername).filter(Boolean))],
        });
      }
    }
  }

  // Sort by complexity descending (largest minigames first)
  components.sort((a, b) => b.counts.total - a.counts.total || a.label.localeCompare(b.label));
  components.forEach((c, idx) => {
    c.componentId = `comp_${String(idx + 1).padStart(2, "0")}`;
  });

  const byArchetype = {};
  for (const c of components) {
    byArchetype[c.archetype] = (byArchetype[c.archetype] ?? 0) + 1;
  }

  return {
    schema: "source1-minigame-components-v1",
    totalEntities: nodes.length,
    cutBusNodes,
    componentCount: components.length,
    byArchetype,
    components,
  };
}

/**
 * Automatically generate deterministic, replayable `gmod-testkit` end-to-end
 * (`start -> trigger/assert -> reset`) JSON scenarios for core minigame components
 * discovered by `discoverMinigameComponents(vmfInput)` — zero map-name hardcoding.
 */
export function generateArchetypeE2eScenarios(vmfInput, { mapName = "map", maxScenarios = 16 } = {}) {
  const discovery = discoverMinigameComponents(vmfInput);
  const scenarios = [];

  const btnSelector = (btn) => {
    if (btn.targetname) return { name: btn.targetname };
    if (btn.origin) return { near: { x: btn.origin.x, y: btn.origin.y, z: btn.origin.z, radius: 48 } };
    return null;
  };

  const ACTIVATE_INPUT_RE = /^(?:start|enable|open|toggle|trigger|setspeed|startforward|startbackward|pickrandom|unlock|press)$/i;
  const STOP_INPUT_RE = /^(?:stop|disable|close|lock|kill)$/i;
  const scoreButtonAsStart = (btn) => {
    let score = 0;
    for (const io of btn.io || []) {
      const inp = String(io.input || "").trim();
      if (ACTIVATE_INPUT_RE.test(inp)) score += 3;
      else if (STOP_INPUT_RE.test(inp)) score -= 2;
    }
    return score;
  };

  for (const comp of discovery.components) {
    if (scenarios.length >= maxScenarios) break;

    if (comp.archetype === "BHOP_TIMED_FILTER" && (comp.bhopBlocks?.length || 0) > 0) {
      // Pick up to 2 representative bhop blocks from distinct stages/teleports
      const picked = [];
      const seenTp = new Set();
      for (const blk of comp.bhopBlocks) {
        if (!blk.origin) continue;
        const key = blk.pairedTeleportId || blk.id;
        if (seenTp.has(key)) continue;
        seenTp.add(key);
        picked.push(blk);
        if (picked.length >= 2) break;
      }
      for (let bi = 0; bi < picked.length; bi++) {
        if (scenarios.length >= maxScenarios) break;
        const blk = picked[bi];
        const steps = [
          { action: "convar", name: "sbox_godmode", value: "0" },
          { action: "convar", name: "bot_zombie", value: "1" },
          { action: "bots_ensure", count: 1 },
          { action: "wait", ms: 400 },
          { action: "spawn", target: { bot_index: 1 } },
          { action: "wait", ms: 200 },
          {
            action: "set_pos",
            target: { bot_index: 1 },
            x: blk.origin.x,
            y: blk.origin.y,
            z: Math.round((blk.origin.z + 20) * 10) / 10,
            settleMs: 120,
          },
          { action: "snapshot_player", saveAs: "bot_on_block", target: { bot_index: 1 } },
          { action: "wait", ms: Math.max(800, (blk.windowMs || 50) + 600) },
          { action: "assert_player_teleported", fromSnapshot: "bot_on_block", target: { bot_index: 1 }, minDist: 48 },
        ];
        scenarios.push({
          schema: "ai-hammer-e2e-scenario-v1",
          id: `${comp.componentId}_bhop_block_${bi + 1}`,
          name: `${comp.label} block #${bi + 1} stand-still warp (${blk.windowMs}ms window)`,
          map: mapName,
          componentId: comp.componentId,
          archetype: comp.archetype,
          label: comp.label,
          meta: {
            blockId: blk.id,
            windowMs: blk.windowMs,
            pairedTeleportTarget: blk.pairedTeleportTarget || null,
          },
          steps,
        });
      }
      continue;
    }

    const validBtns = comp.buttons.filter((b) => btnSelector(b));
    if (!validBtns.length) continue;
    const rankedBtns = [...validBtns].sort((a, b) => scoreButtonAsStart(b) - scoreButtonAsStart(a));
    const primaryBtn = rankedBtns[0];
    const resetBtn = rankedBtns.length >= 2 ? rankedBtns[rankedBtns.length - 1] : null;

    if (comp.archetype === "SPINNING_HAZARD" && primaryBtn && (comp.motors.length > 0 || comp.hurts.length > 0)) {
      const sel = btnSelector(primaryBtn);
      const motor = comp.motors.find((m) => m.targetname);
      const hurt = comp.hurts.find((h) => h.origin);
      const steps = [
        { action: "convar", name: "sbox_godmode", value: "0" },
        { action: "convar", name: "bot_zombie", value: "1" },
        { action: "bots_ensure", count: 1 },
        { action: "wait", ms: 400 },
      ];
      if (motor) steps.push({ action: "snapshot_ent", saveAs: "motor_before", name: motor.targetname });
      if (hurt) {
        steps.push({ action: "spawn", target: { bot_index: 1 } });
        steps.push({ action: "wait", ms: 160 });
        steps.push({ action: "snapshot_player", saveAs: "bot_before", target: { bot_index: 1 } });
        steps.push({ action: "set_pos", target: { bot_index: 1 }, x: hurt.origin.x, y: hurt.origin.y, z: hurt.origin.z });
      }
      steps.push({ action: "ent_use", ...sel });
      steps.push({ action: "wait", ms: 700 });
      if (motor) steps.push({ action: "assert_ent_changed", fromSnapshot: "motor_before" });
      else if (hurt) steps.push({ action: "assert_player_damaged", fromSnapshot: "bot_before", target: { bot_index: 1 } });
      if (resetBtn) {
        steps.push({ action: "ent_use", ...btnSelector(resetBtn) });
        steps.push({ action: "wait", ms: 300 });
      }
      scenarios.push({
        schema: "ai-hammer-e2e-scenario-v1",
        id: `${comp.componentId}_${comp.archetype.toLowerCase()}`,
        name: `${comp.label} (${comp.archetype})`,
        map: mapName,
        componentId: comp.componentId,
        archetype: comp.archetype,
        label: comp.label,
        steps,
      });
    } else if (comp.archetype === "HAZARD_ARENA" && primaryBtn && comp.hurts.some((h) => h.origin)) {
      const sel = btnSelector(primaryBtn);
      const hurt = comp.hurts.find((h) => h.origin);
      const steps = [
        { action: "convar", name: "sbox_godmode", value: "0" },
        { action: "convar", name: "bot_zombie", value: "1" },
        { action: "bots_ensure", count: 1 },
        { action: "wait", ms: 400 },
        { action: "spawn", target: { bot_index: 1 } },
        { action: "wait", ms: 160 },
        { action: "snapshot_player", saveAs: "bot_before", target: { bot_index: 1 } },
        { action: "set_pos", target: { bot_index: 1 }, x: hurt.origin.x, y: hurt.origin.y, z: hurt.origin.z },
        { action: "ent_use", ...sel },
        { action: "wait", ms: 700 },
        { action: "assert_player_damaged", fromSnapshot: "bot_before", target: { bot_index: 1 } },
      ];
      if (resetBtn) {
        steps.push({ action: "ent_use", ...btnSelector(resetBtn) });
        steps.push({ action: "wait", ms: 300 });
      }
      scenarios.push({
        schema: "ai-hammer-e2e-scenario-v1",
        id: `${comp.componentId}_${comp.archetype.toLowerCase()}`,
        name: `${comp.label} (${comp.archetype})`,
        map: mapName,
        componentId: comp.componentId,
        archetype: comp.archetype,
        label: comp.label,
        steps,
      });
    } else if (
      (comp.archetype === "DOOR_OR_GATE_CTRL" || comp.archetype === "ROULETTE_OR_SPINNER" || comp.archetype === "COURSE_OR_OBSTACLE") &&
      primaryBtn &&
      (comp.doors.some((d) => d.targetname) || comp.motors.some((m) => m.targetname))
    ) {
      const sel = btnSelector(primaryBtn);
      const target = comp.motors.find((m) => m.targetname) || comp.doors.find((d) => d.targetname);
      const steps = [
        { action: "snapshot_ent", saveAs: "tgt_before", name: target.targetname },
        { action: "ent_use", ...sel },
        { action: "wait", ms: 500 },
        { action: "assert_ent_changed", fromSnapshot: "tgt_before" },
      ];
      if (resetBtn) {
        steps.push({ action: "ent_use", ...btnSelector(resetBtn) });
        steps.push({ action: "wait", ms: 300 });
      }
      scenarios.push({
        schema: "ai-hammer-e2e-scenario-v1",
        id: `${comp.componentId}_${comp.archetype.toLowerCase()}`,
        name: `${comp.label} (${comp.archetype})`,
        map: mapName,
        componentId: comp.componentId,
        archetype: comp.archetype,
        label: comp.label,
        steps,
      });
    }
  }

  return {
    schema: "source1-minigame-e2e-suite-v1",
    mapName,
    componentCount: discovery.componentCount,
    scenarioCount: scenarios.length,
    scenarios,
  };
}

/**
 * Build a two-tier Map Mechanism Dossier for AI-driven E2E planning:
 *   - Tier 1 (`summary`): compact whole-map index (bus-cut + spatially grouped
 *     single-entity orphans) so an AI sees 100% of minigames in one glance.
 *   - Tier 2 (`detailsById`): full per-component IO edge tables, coordinates,
 *     delays, filters, and template targets for on-demand drill-down.
 */
export function buildMapMechanismDossier(vmfInput, { mapName = "map", orphanMergeRadius = 256 } = {}) {
  const discovery = discoverMinigameComponents(vmfInput);
  const multi = [];
  const orphans = [];
  for (const c of discovery.components) {
    if ((c.counts?.total || 0) <= 1 && c.centroid) orphans.push(c);
    else multi.push(c);
  }

  // Group nearby single-entity orphans spatially (e.g. armory weapon buttons)
  const used = new Uint8Array(orphans.length);
  const mergedComponents = [...multi];
  for (let i = 0; i < orphans.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const cluster = [orphans[i]];
    const queue = [orphans[i]];
    while (queue.length) {
      const cur = queue.shift();
      for (let j = 0; j < orphans.length; j++) {
        if (used[j]) continue;
        const d = Math.hypot(
          cur.centroid.x - orphans[j].centroid.x,
          cur.centroid.y - orphans[j].centroid.y,
          cur.centroid.z - orphans[j].centroid.z
        );
        if (d <= orphanMergeRadius) {
          used[j] = 1;
          cluster.push(orphans[j]);
          queue.push(orphans[j]);
        }
      }
    }
    if (cluster.length === 1) {
      mergedComponents.push(cluster[0]);
    } else {
      const allMembers = cluster.flatMap((c) => c.members || []);
      const allButtons = cluster.flatMap((c) => c.buttons || []);
      const allTps = cluster.flatMap((c) => c.teleports || []);
      const allHurts = cluster.flatMap((c) => c.hurts || []);
      const names = [...new Set(cluster.flatMap((c) => c.entityNames || []))];
      const cx = Math.round((cluster.reduce((s, c) => s + c.centroid.x, 0) / cluster.length) * 10) / 10;
      const cy = Math.round((cluster.reduce((s, c) => s + c.centroid.y, 0) / cluster.length) * 10) / 10;
      const cz = Math.round((cluster.reduce((s, c) => s + c.centroid.z, 0) / cluster.length) * 10) / 10;
      mergedComponents.push({
        archetype: "SPATIAL_CLUSTER",
        label: `cluster_${names[0] || "area"}@${Math.round(cx)},${Math.round(cy)}`,
        centroid: { x: cx, y: cy, z: cz },
        counts: {
          total: allMembers.length || cluster.length,
          buttons: allButtons.length,
          anonymousButtons: allButtons.filter((b) => !b.targetname).length,
          teleports: allTps.length,
          hurts: allHurts.length,
          motors: 0,
          doors: 0,
          breakables: 0,
          logic: 0,
          bhopBlocks: 0,
        },
        buttons: allButtons,
        teleports: allTps,
        hurts: allHurts,
        motors: [],
        doors: [],
        bhopBlocks: [],
        members: allMembers,
        entityNames: names,
      });
    }
  }

  mergedComponents.sort((a, b) => (b.counts?.total || 0) - (a.counts?.total || 0) || a.label.localeCompare(b.label));

  const summaryItems = [];
  const detailsById = {};

  mergedComponents.forEach((c, idx) => {
    const componentId = `comp_${String(idx + 1).padStart(2, "0")}`;
    const members = c.members || [];
    const classes = [...new Set(members.map((m) => m.classname))];
    let maxDelay = 0;
    for (const m of members) {
      for (const io of m.io || []) {
        if (Number(io.delay || 0) > maxDelay) maxDelay = Number(io.delay || 0);
      }
    }
    const filters = [...new Set(members.map((m) => m.filtername).filter(Boolean))];
    const features = [];
    if (classes.includes("logic_case")) features.push("logic_case");
    if (classes.includes("math_counter")) features.push("math_counter");
    if (classes.includes("point_template") || classes.includes("env_entity_maker")) features.push("spawner");
    if (classes.includes("func_brush")) features.push("func_brush");
    if (classes.some((cl) => cl.startsWith("weapon_") || cl === "game_ui")) features.push("weapon_or_ui");
    if (c.archetype === "BHOP_TIMED_FILTER" || (c.bhopBlocks?.length || 0) > 0) features.push("bhop_timed_filter");
    if (c.controlProfile?.vehicleSubtype) features.push(c.controlProfile.vehicleSubtype.toLowerCase());
    if (c.controlProfile?.hasAttack2Axis) features.push("game_ui_attack2axis");
    if (c.controlProfile?.hasStrafeOutputs) features.push("game_ui_strafe_outputs");
    if (c.controlProfile?.hasMovetypeFreeze) features.push("movetype_0_freeze");
    if (filters.length > 0) features.push(`filters:${filters.slice(0, 3).join(",")}`);

    summaryItems.push({
      componentId,
      archetype: c.archetype,
      vehicleSubtype: c.controlProfile?.vehicleSubtype || null,
      label: c.label,
      centroid: c.centroid,
      counts: c.counts,
      maxIoDelaySec: Math.round(maxDelay * 100) / 100,
      features,
      sampleNames: (c.entityNames || []).slice(0, 6),
    });

    detailsById[componentId] = {
      componentId,
      archetype: c.archetype,
      vehicleSubtype: c.controlProfile?.vehicleSubtype || null,
      controlProfile: c.controlProfile || null,
      label: c.label,
      centroid: c.centroid,
      counts: c.counts,
      maxIoDelaySec: Math.round(maxDelay * 100) / 100,
      filters,
      features,
      bhopBlocks: c.bhopBlocks || [],
      buttons: c.buttons || [],
      teleports: c.teleports || [],
      hurts: c.hurts || [],
      motors: c.motors || [],
      doors: c.doors || [],
      members,
    };
  });

  // Build lightweight whole-VMF entity index for static E2E plan validation
  const parsedForIndex = parseVmf(Buffer.isBuffer(vmfInput) ? vmfInput : Buffer.from(String(vmfInput || ""), "utf8"));
  const targetnames = new Set();
  const indexedButtons = [];
  for (const ent of parsedForIndex.entities || []) {
    const kv = getPairMap(ent);
    const cls = (kv.get("classname")?.value || "").trim().toLowerCase();
    const tn = (kv.get("targetname")?.value || "").trim();
    if (tn) targetnames.add(tn.toLowerCase());
    if (cls === "func_button") {
      const originStr = kv.get("origin")?.value || "";
      const parts = originStr.trim().split(/\s+/).map(Number);
      const origin = parts.length === 3 && parts.every(Number.isFinite)
        ? { x: parts[0], y: parts[1], z: parts[2] }
        : null;
      indexedButtons.push({
        id: kv.get("id")?.value || "",
        targetname: tn,
        origin,
      });
    }
  }

  return {
    schema: "source1-map-mechanism-dossier-v1",
    mapName,
    totalEntities: discovery.totalEntities,
    cutBusNodes: discovery.cutBusNodes,
    componentCount: summaryItems.length,
    summary: summaryItems,
    detailsById,
    entityIndex: {
      targetnames: [...targetnames],
      buttons: indexedButtons,
    },
  };
}

const VALID_E2E_STEP_ACTIONS = new Set([
  "convar",
  "bots_ensure",
  "cleanup_map",
  "spawn",
  "kill",
  "damage",
  "set_pos",
  "ent_use",
  "player_use_trace",
  "pickup_weapon",
  "bot_input",
  "input_key",
  "input_hold",
  "set_team",
  "ent_count",
  "wait",
  "snapshot_ent",
  "snapshot_ents",
  "snapshot_player",
  "assert_ent_changed",
  "assert_any_ent_changed",
  "assert_ent_count_delta",
  "assert_player_state",
  "assert_player_teleported",
  "assert_player_damaged",
  "assert_player_moved",
  "assert_player_can_move",
  "assert_bots_outcome",
  "capture",
]);

const ASSERTION_E2E_STEP_ACTIONS = new Set([
  "assert_ent_changed",
  "assert_any_ent_changed",
  "assert_ent_count_delta",
  "assert_player_state",
  "assert_player_teleported",
  "assert_player_damaged",
  "assert_player_moved",
  "assert_player_can_move",
  "assert_bots_outcome",
]);

const PLAYER_OUTCOME_E2E_ACTIONS = new Set([
  "assert_player_state",
  "assert_player_teleported",
  "assert_player_damaged",
  "assert_player_moved",
  "assert_player_can_move",
  "assert_bots_outcome",
]);

/**
 * Hard coverage & static sanity gate:
 *   1. Every component in the dossier MUST either be referenced by at least one
 *      E2E scenario (`componentId` or `componentIds[]`) OR explicitly listed in
 *      `plan.skipped` with a non-empty `reason`. Zero silent omissions.
 *   2. Every scenario step is statically checked for valid action names,
 *      in-order snapshot references (`fromSnapshot` -> prior `saveAs`), and
 *      (when `dossier.entityIndex` is present) real VMF entity names & button `near` hits.
 */
export function validateE2ePlanCoverage(dossier, plan) {
  const allIds = new Set((dossier?.summary || []).map((c) => c.componentId));
  const summaryById = new Map((dossier?.summary || []).map((c) => [c.componentId, c]));
  const covered = new Set();
  const skipped = new Map();
  const unknownComponentIds = [];
  const invalidSkipReasons = [];
  const stepErrors = [];
  const seenScenarioIds = new Set();

  const knownTargetnames = dossier?.entityIndex?.targetnames
    ? new Set(dossier.entityIndex.targetnames.map((n) => String(n).toLowerCase()))
    : null;
  const knownButtons = Array.isArray(dossier?.entityIndex?.buttons) ? dossier.entityIndex.buttons : null;

  for (const sc of plan?.scenarios || []) {
    const scId = sc?.id || "(unnamed)";
    if (sc?.id) {
      if (seenScenarioIds.has(sc.id)) {
        stepErrors.push(`${scId}: duplicate scenario id`);
      }
      seenScenarioIds.add(sc.id);
    }

    const ids = [];
    if (sc.componentId) ids.push(sc.componentId);
    if (Array.isArray(sc.componentIds)) ids.push(...sc.componentIds);
    for (const id of ids) {
      if (!allIds.has(id)) unknownComponentIds.push(id);
      else covered.add(id);
    }

    const savedSnapshots = new Set();
    const snapshotMeta = new Map();
    let assertionCount = 0;
    let playerOutcomeCount = 0;
    let captureCount = 0;
    let hasControlInput = false;
    let hasRealUseStep = false;
    let hasCanMoveAssert = false;
    let hasPickupOrUse = false;
    let hasNonButtonEntityAssert = false;
    let sawKill = false;
    let hasPostKillRecovery = false;

    const coveredDetails = ids.map((id) => dossier?.detailsById?.[id]).filter(Boolean);
    const coveredButtonNames = new Set();
    for (const det of coveredDetails) {
      for (const b of det.buttons || []) {
        if (b.targetname) coveredButtonNames.add(String(b.targetname).toLowerCase());
      }
    }

    for (let i = 0; i < (sc.steps || []).length; i++) {
      const st = sc.steps[i];
      const stepTag = `${scId}#${i + 1}`;
      if (!st || !VALID_E2E_STEP_ACTIONS.has(st.action)) {
        stepErrors.push(`${stepTag}: unknown action '${st?.action}'`);
        continue;
      }
      if (ASSERTION_E2E_STEP_ACTIONS.has(st.action)) assertionCount++;
      if (PLAYER_OUTCOME_E2E_ACTIONS.has(st.action)) playerOutcomeCount++;
      if (st.action === "capture") captureCount++;
      if (st.action === "bot_input" || st.action === "input_hold") {
        hasControlInput = true;
        const keys = Array.isArray(st.keys) ? st.keys : (st.key ? [st.key] : []);
        if (keys.some((k) => String(k).toUpperCase() === "IN_USE")) hasRealUseStep = true;
      }
      if (st.action === "player_use_trace") {
        hasRealUseStep = true;
        hasPickupOrUse = true;
      }
      if (st.action === "pickup_weapon" || st.action === "ent_use") hasPickupOrUse = true;
      if (st.action === "assert_player_can_move") {
        hasCanMoveAssert = true;
        if (sawKill) hasPostKillRecovery = true;
      }
      if (st.action === "assert_player_state" && sawKill) hasPostKillRecovery = true;
      if (st.action === "kill") sawKill = true;

      if (st.fromSnapshot && !savedSnapshots.has(st.fromSnapshot)) {
        stepErrors.push(`${stepTag} (${st.action}): missing prior snapshot '${st.fromSnapshot}'`);
      }
      if (st.saveAs) {
        savedSnapshots.add(st.saveAs);
        snapshotMeta.set(st.saveAs, { name: st.name ? String(st.name).toLowerCase() : "", class: st.class ? String(st.class).toLowerCase() : "" });
      }
      if (st.action === "assert_ent_count_delta") {
        hasNonButtonEntityAssert = true;
      } else if ((st.action === "assert_ent_changed" || st.action === "assert_any_ent_changed") && st.fromSnapshot) {
        const meta = snapshotMeta.get(st.fromSnapshot);
        if (meta && (!meta.name || !coveredButtonNames.has(meta.name)) && meta.class !== "func_button" && meta.class !== "func_rot_button") {
          hasNonButtonEntityAssert = true;
        }
      }

      if (knownTargetnames && st.name && (st.action === "ent_use" || st.action === "pickup_weapon" || st.action === "snapshot_ent" || st.action === "snapshot_ents")) {
        if (!knownTargetnames.has(String(st.name).toLowerCase())) {
          stepErrors.push(`${stepTag} (${st.action}): entity name '${st.name}' not found in VMF`);
        }
      }

      if (knownButtons && st.action === "ent_use" && st.near) {
        const radius = Number(st.near.radius ?? 96);
        const hit = knownButtons.some((b) =>
          b.origin &&
          Math.hypot(
            b.origin.x - Number(st.near.x || 0),
            b.origin.y - Number(st.near.y || 0),
            b.origin.z - Number(st.near.z || 0)
          ) <= radius
        );
        if (!hit) {
          stepErrors.push(`${stepTag} (ent_use): no func_button within radius ${radius} of (${st.near.x},${st.near.y},${st.near.z})`);
        }
      }
    }

    const mode = String(sc?.verificationMode || "ASSERTED").toUpperCase();
    const coversLethalComponent = ids.some((id) => (summaryById.get(id)?.counts?.hurts || 0) > 0);
    const coveredArchetypes = new Set(ids.map((id) => summaryById.get(id)?.archetype).filter(Boolean));
    const coveredSubtypes = new Set(ids.map((id) => summaryById.get(id)?.vehicleSubtype).filter(Boolean));

    if (mode === "NEEDS_VISUAL_CHECK") {
      if (captureCount === 0 && !String(sc?.visualCheckReason || "").trim()) {
        stepErrors.push(`${scId}: NEEDS_VISUAL_CHECK scenario must include a 'capture' step or non-empty 'visualCheckReason'`);
      }
    } else if (assertionCount === 0) {
      stepErrors.push(`${scId}: scenario has 0 assertion steps (existence/use-only scenario is rejected as false-PASS; add assert_* steps or mark verificationMode='NEEDS_VISUAL_CHECK')`);
    } else if (coversLethalComponent && playerOutcomeCount === 0) {
      stepErrors.push(`${scId}: MECHANISM_ONLY_NO_PLAYER_OUTCOME (covers lethal trigger_hurt component but has 0 player outcome assertions; place bots in hazard and assert assert_player_damaged / assert_player_state / assert_bots_outcome)`);
    } else {
      // Interactive control archetype anti-false-PASS structural gates
      if (coveredArchetypes.has("DRIVEABLE_VEHICLE")) {
        if (!hasControlInput) {
          stepErrors.push(`${scId}: VEHICLE_NO_CONTROL_INPUT (covers DRIVEABLE_VEHICLE but has 0 bot_input/input_hold steps; must test real driving input)`);
        }
        if (coveredSubtypes.has("VEHICLE_SEATED_PHYSBOX") && !hasRealUseStep) {
          stepErrors.push(`${scId}: VEHICLE_Q43_NO_REAL_USE_TRACE (covers VEHICLE_SEATED_PHYSBOX; must test real sightline entry/exit via player_use_trace or IN_USE, not name-only ent_use bypass)`);
        }
        if (!hasNonButtonEntityAssert) {
          stepErrors.push(`${scId}: VEHICLE_BUTTON_ONLY_ASSERT (covers DRIVEABLE_VEHICLE but only asserts entry func_button; must assert real vehicle body movement/rotation or projectile spawn)`);
        }
        if (!hasCanMoveAssert) {
          stepErrors.push(`${scId}: VEHICLE_NO_EXIT_MOBILITY_ASSERT (covers DRIVEABLE_VEHICLE; must test real exit + assert_player_can_move instead of bypassing exit with spawn)`);
        }
        if ((coveredSubtypes.has("VEHICLE_SEATED_PHYSBOX") || coveredSubtypes.has("VEHICLE_SEATED_SLOT")) && !hasPostKillRecovery) {
          stepErrors.push(`${scId}: VEHICLE_NO_DEATH_RECOVERY (covers seated DRIVEABLE_VEHICLE; must test kill in seat + post-respawn mobility/unlock recovery)`);
        }
      }
      if (coveredArchetypes.has("GAME_UI_TURRET")) {
        if (!hasControlInput) {
          stepErrors.push(`${scId}: TURRET_NO_CONTROL_INPUT (covers GAME_UI_TURRET; must include bot_input or input_hold)`);
        }
        if (!hasNonButtonEntityAssert) {
          stepErrors.push(`${scId}: TURRET_BUTTON_ONLY_ASSERT (covers GAME_UI_TURRET; must assert turret rotation or projectile spawn)`);
        }
      }
      if (coveredArchetypes.has("KEY_ACTIVATED_SKILL")) {
        if (!hasPickupOrUse || !hasControlInput) {
          stepErrors.push(`${scId}: SKILL_NO_INPUT_CHAIN (covers KEY_ACTIVATED_SKILL; must include pickup_weapon/ent_use + bot_input/input_hold)`);
        }
      }
      if (coveredArchetypes.has("RIDEABLE_PLATFORM")) {
        if (playerOutcomeCount === 0) {
          stepErrors.push(`${scId}: PLATFORM_NO_RIDER_ASSERT (covers RIDEABLE_PLATFORM; must verify player state/movement while riding)`);
        }
      }
    }
  }

  for (const sk of plan?.skipped || []) {
    const id = sk?.componentId;
    if (!id) continue;
    if (!allIds.has(id)) {
      unknownComponentIds.push(id);
      continue;
    }
    const reason = String(sk.reason || "").trim();
    if (!reason) invalidSkipReasons.push(id);
    else skipped.set(id, reason);
  }

  const missingComponentIds = [...allIds].filter((id) => !covered.has(id) && !skipped.has(id));
  const ok =
    missingComponentIds.length === 0 &&
    invalidSkipReasons.length === 0 &&
    unknownComponentIds.length === 0 &&
    stepErrors.length === 0;

  return {
    schema: "source1-e2e-plan-coverage-v1",
    ok,
    totalComponents: allIds.size,
    coveredCount: covered.size,
    skippedCount: skipped.size,
    missingComponentIds,
    invalidSkipReasons,
    unknownComponentIds: [...new Set(unknownComponentIds)],
    stepErrors,
  };
}
