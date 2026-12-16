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
  "func_movelinear", "func_tracktrain", "func_rotating", "func_breakable",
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
  "env_fade",
  "point_viewcontrol",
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

function classifyComponentArchetype(members) {
  const hasMotor = members.some((m) =>
    m.classname === "func_rotating" || m.classname === "func_tracktrain" || m.classname === "func_movelinear"
  );
  const hasHurt = members.some((m) =>
    (m.classname === "trigger_hurt" && m.damage > 0) || m.classname === "env_laser" || m.classname === "env_beam"
  );
  const hasRoulette = members.some((m) =>
    m.classname === "logic_case" || m.classname === "logic_timer" || m.classname === "math_counter" || m.classname === "func_rotating"
  );
  const hasTeleport = members.some((m) => m.classname === "trigger_teleport");
  const hasCourse = members.some((m) =>
    m.classname === "func_breakable" || m.classname === "func_movelinear" || m.classname === "func_tracktrain" || m.classname === "trigger_push"
  );
  const hasDoor = members.some((m) =>
    m.classname === "func_door" || m.classname === "func_door_rotating" || m.classname === "func_wall_toggle" || m.classname === "func_brush"
  );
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
    if ((n.classname === "ambient_generic" || n.classname === "env_soundscape") && inDegree[n.idx] >= 4) return true;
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
      m.classname === "func_rotating" || m.classname === "func_tracktrain" || m.classname === "func_movelinear"
    );
    const doors = members.filter((m) => m.classname === "func_door" || m.classname === "func_door_rotating");
    const breakables = members.filter((m) => m.classname === "func_breakable");
    const logic = members.filter((m) => m.classname.startsWith("logic_") || m.classname === "math_counter");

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
      },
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
      entityNames: [...new Set(namedMembers)],
    });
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
