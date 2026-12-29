/**
 * Four-Path Artifact/Bomb Discovery Engine & Shared-Kernel Pure-Data Config Generator
 * (`source-artifact-runtime.mjs`).
 *
 * Zero per-map hardcoding. Replaces legacy hand-written per-map compat scripts
 * by deriving a pure data table for the shared `ai_hammer_runtime` kernel directly from VMF/VScript:
 *   1. Sink-First Reverse Anchor Discovery:
 *      `env_explosion`, `game_ui`, `player_speedmod`, `weapon_c4`, high-damage/weapon-parented
 *      `trigger_hurt`, and special `weapon_*` (with `OnPlayerPickup` or parented children).
 *   2. Implicit State Tag Edges:
 *      Connects `!activator AddOutput "targetname <tag>"` to `filter_activator_name` consumers.
 *   3. VScript (`.nut`) Source Audit & Classification:
 *      Classifies simple high-frequency primitives (`AUTO_PORTABLE`: addhp / chatAll) vs complex
 *      dynamic scripts (`NEEDS_MANUAL_PORT`: `CreateByClassname`, loops, dynamic explosions).
 *   4. Pure-Data Runtime Config Emitter (`generateRuntimeMapConfigLua`):
 *      Emits `AIHammerRuntime.RegisterMap(mapName, config)` with zero hand-coded business logic.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseVmf } from "./vmf-lossless.mjs";
import { analyzeMapMechanisms } from "./source-minigame-engine.mjs";

export const ARTIFACT_RUNTIME_SCHEMA = "source1-artifact-runtime-v1";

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

function parseOrigin(raw) {
  if (!raw) return null;
  const parts = String(raw).trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], z: parts[2] };
}

function dist3(a, b) {
  if (!a || !b) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function parseIoPayload(rawValue) {
  const sep = rawValue.includes("\x1b") ? "\x1b" : ",";
  const parts = rawValue.split(sep);
  return {
    target: (parts[0] ?? "").trim(),
    input: (parts[1] ?? "").trim(),
    param: (parts[2] ?? "").trim(),
    delay: Number(parts[3] ?? "0") || 0,
    refire: Number(parts[4] ?? "-1"),
  };
}

function estimateBrushCenter(entBlock) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let count = 0;
  for (const child of entBlock.children ?? []) {
    if (child.kind !== "block" || child.name !== "solid") continue;
    for (const side of child.children ?? []) {
      if (side.kind !== "block" || side.name !== "side") continue;
      const plane = getPairMap(side).get("plane")?.value;
      if (!plane) continue;
      for (const m of plane.matchAll(/\(\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\)/g)) {
        const x = Number(m[1]), y = Number(m[2]), z = Number(m[3]);
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
        count++;
      }
    }
  }
  if (count === 0) return null;
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 };
}

/**
 * Audit a `.nut` VScript file and classify each function as AUTO_PORTABLE or NEEDS_MANUAL_PORT.
 */
function auditNutSource(scriptRelPath, sourceText) {
  const functions = [];
  const fnRe = /function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*\{([\s\S]*?)\}/g;
  let m;
  while ((m = fnRe.exec(sourceText)) !== null) {
    const fnName = m[1];
    const params = m[2].trim();
    const body = m[3].trim();
    const hasDynamicCreate = /CreateByClassname|SpawnEntityFromTable|env_explosion/i.test(body);
    const hasLoopOrThink = /\b(for|while)\s*\(|Think\b|FindByClassnameWithin/i.test(body);
    let kind = "NEEDS_MANUAL_PORT";
    let autoSpec = null;

    if (!hasDynamicCreate && !hasLoopOrThink) {
      const setModelMatch = /SetModel\s*\(\s*"([^"]+)"\s*\)/i.exec(body);
      const setMaxHpNum = /SetMaxHealth\s*\(\s*(\d+)\s*\)/i.exec(body);
      const setHpNum = /SetHealth\s*\(\s*(\d+)\s*\)/i.exec(body);
      const entFireMatch = /EntFire\s*\(\s*"([^"]+)"\s*,\s*"([^"]+)"(?:\s*,\s*"([^"]*)")?(?:\s*,\s*([0-9.]+))?\s*\)/i.exec(body);
      const chatAllMatch = /ScriptPrintMessageChatAll\s*\(\s*"([^"]*)"\s*\)/i.exec(body);

      if (setModelMatch && /activator/i.test(body)) {
        kind = "AUTO_PORTABLE";
        autoSpec = { op: "activator_model_swap", model: setModelMatch[1] };
      } else if (setHpNum && /activator/i.test(body)) {
        kind = "AUTO_PORTABLE";
        autoSpec = setMaxHpNum
          ? { op: "set_max_health", value: Number(setMaxHpNum[1]), setHealth: Number(setHpNum[1]) }
          : { op: "set_health", value: Number(setHpNum[1]) };
      } else if (/SetHealth\s*\(/i.test(body) && /activator/i.test(body)) {
        kind = "AUTO_PORTABLE";
        autoSpec = {
          op: "add_health",
          setMaxHealth: /SetMaxHealth\s*\(/i.test(body),
        };
      } else if (chatAllMatch) {
        kind = "AUTO_PORTABLE";
        autoSpec = { op: "chat_all", message: chatAllMatch[1] };
      } else if (entFireMatch) {
        kind = "AUTO_PORTABLE";
        autoSpec = {
          op: "ent_fire",
          target: entFireMatch[1],
          input: entFireMatch[2],
          param: entFireMatch[3] ?? "",
          delay: entFireMatch[4] ? Number(entFireMatch[4]) : 0,
        };
      }
    }

    functions.push({
      script: scriptRelPath,
      name: fnName,
      params,
      classification: kind,
      hasDynamicCreate,
      hasLoopOrThink,
      autoSpec,
    });
  }

  const hasUnparsedDynamic = functions.length === 0 && /CreateByClassname|env_explosion/i.test(sourceText);
  return {
    script: scriptRelPath,
    found: true,
    functions,
    needsManualPort: hasUnparsedDynamic || functions.some((f) => f.classification === "NEEDS_MANUAL_PORT"),
  };
}

/**
 * Four-path discovery + runtime config derivation from a VMF.
 */
export function discoverArtifactsAndAnchors(vmfInput, { vscriptDir = null } = {}) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput), "utf8");
  const parsed = parseVmf(buf);
  const baseAnalysis = analyzeMapMechanisms(buf);

  const entities = [];
  const byName = new Map();
  const childrenByParent = new Map();
  const incomingByTarget = new Map();

  for (const entBlock of parsed.entities) {
    const pm = getPairMap(entBlock);
    const id = Number(pm.get("id")?.value ?? "0") || 0;
    const classname = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pm.get("targetname")?.value ?? "").trim();
    const targetnameLower = targetname.toLowerCase();
    const parentname = (pm.get("parentname")?.value ?? "").trim();
    const filtername = (pm.get("filtername")?.value ?? "").trim();
    const origin = parseOrigin(pm.get("origin")?.value) || estimateBrushCenter(entBlock);
    const damage = Number(pm.get("damage")?.value ?? "0") || 0;
    const filterteam = pm.get("filterteam")?.value != null ? Number(pm.get("filterteam").value) : null;
    const negated = pm.get("negated")?.value === "1";
    const iMagnitude = Number(pm.get("imagnitude")?.value ?? "0") || 0;
    const iRadiusOverride = Number(pm.get("iradiusoverride")?.value ?? "0") || 0;
    const attach1 = (pm.get("attach1")?.value ?? "").trim();
    const laserTarget = (pm.get("lasertarget")?.value ?? "").trim();
    const vscripts = (pm.get("vscripts")?.value ?? "").trim().split(/\s+/).filter(Boolean);

    const connections = [];
    for (const child of entBlock.children ?? []) {
      if (child.kind !== "block" || child.name !== "connections") continue;
      for (const conn of child.children ?? []) {
        if (conn.kind !== "pair") continue;
        const io = parseIoPayload(conn.value);
        connections.push({
          output: conn.key,
          outputLower: conn.key.toLowerCase(),
          target: io.target,
          targetLower: io.target.toLowerCase(),
          input: io.input,
          inputLower: io.input.toLowerCase(),
          param: io.param,
          delay: io.delay,
          refire: io.refire,
        });
      }
    }

    const rec = {
      id, classname, targetname, targetnameLower, parentname, parentnameLower: parentname.toLowerCase(),
      filtername, filternameLower: filtername.toLowerCase(), origin, damage,
      filterteam, negated, iMagnitude, iRadiusOverride, attach1, attach1Lower: attach1.toLowerCase(), laserTarget, vscripts, connections,
    };
    entities.push(rec);
    if (targetnameLower) {
      if (!byName.has(targetnameLower)) byName.set(targetnameLower, []);
      byName.get(targetnameLower).push(rec);
    }
    if (rec.parentnameLower) {
      if (!childrenByParent.has(rec.parentnameLower)) childrenByParent.set(rec.parentnameLower, []);
      childrenByParent.get(rec.parentnameLower).push(rec);
    }
  }

  for (const ent of entities) {
    for (const c of ent.connections) {
      if (!c.targetLower) continue;
      if (!incomingByTarget.has(c.targetLower)) incomingByTarget.set(c.targetLower, []);
      incomingByTarget.get(c.targetLower).push({ from: ent, edge: c });
    }
  }

  const resolveTeamFilter = (filterNameLower) => {
    if (!filterNameLower) return null;
    const fEnts = byName.get(filterNameLower) ?? [];
    const tf = fEnts.find((e) => e.classname === "filter_activator_team" && Number.isFinite(e.filterteam));
    return tf ? { team: tf.filterteam, negated: tf.negated } : null;
  };

  // --- Path 1: Sink-First Reverse Anchor Discovery ---
  const sinkAnchors = [];
  const traceDrivers = (startNameLower, maxDepth = 4) => {
    const visited = new Set([startNameLower]);
    const drivers = [];
    const queue = [{ name: startNameLower, depth: 0 }];
    while (queue.length > 0) {
      const { name, depth } = queue.shift();
      if (depth >= maxDepth) continue;
      for (const { from, edge } of incomingByTarget.get(name) ?? []) {
        drivers.push({
          id: from.id,
          classname: from.classname,
          targetname: from.targetname,
          output: edge.output,
          input: edge.input,
          delay: edge.delay,
        });
        if (from.targetnameLower && !visited.has(from.targetnameLower)) {
          visited.add(from.targetnameLower);
          queue.push({ name: from.targetnameLower, depth: depth + 1 });
        }
      }
    }
    return drivers;
  };

  for (const ent of entities) {
    const isExplosion = ent.classname === "env_explosion";
    const isGameUi = ent.classname === "game_ui";
    const isSpeedmod = ent.classname === "player_speedmod";
    const isC4 = ent.classname === "weapon_c4";
    const isHighHurt = ent.classname === "trigger_hurt" && (ent.damage >= 500 || Boolean(ent.parentnameLower));
    const isSpecialWeapon = ent.classname.startsWith("weapon_") && (
      ent.connections.some((c) => c.outputLower === "onplayerpickup") ||
      (ent.targetnameLower && (childrenByParent.get(ent.targetnameLower)?.length ?? 0) > 0)
    );

    if (isExplosion || isGameUi || isSpeedmod || isC4 || isHighHurt || isSpecialWeapon) {
      const drivers = ent.targetnameLower ? traceDrivers(ent.targetnameLower) : [];
      sinkAnchors.push({
        id: ent.id,
        classname: ent.classname,
        targetname: ent.targetname,
        parentname: ent.parentname || null,
        origin: ent.origin,
        driverCount: drivers.length,
        drivers: drivers.slice(0, 12),
      });
    }
  }

  // --- Path 2: Implicit State Tag Edges (`AddOutput targetname <tag>` <-> `filter_activator_name`) ---
  const tagSetters = new Map();
  for (const ent of entities) {
    for (const c of ent.connections) {
      if (c.inputLower === "addoutput") {
        const m = /^targetname\s+(\S+)$/i.exec(c.param);
        if (m) {
          const tag = m[1].toLowerCase();
          if (!tagSetters.has(tag)) tagSetters.set(tag, []);
          tagSetters.get(tag).push({ ent, edge: c, rawTag: m[1] });
        }
      }
    }
  }

  const implicitTagEdges = [];
  for (const ent of entities) {
    if (ent.classname !== "filter_activator_name" || !ent.filternameLower) continue;
    const setters = tagSetters.get(ent.filternameLower) ?? [];
    const consumers = entities
      .filter((e) => e.filternameLower === ent.targetnameLower)
      .map((e) => ({ id: e.id, classname: e.classname, targetname: e.targetname }));
    for (const s of setters) {
      implicitTagEdges.push({
        tag: s.rawTag,
        setterId: s.ent.id,
        setterClass: s.ent.classname,
        setterName: s.ent.targetname,
        setterOutput: s.edge.output,
        filterId: ent.id,
        filterName: ent.targetname,
        consumers,
      });
    }
  }

  // --- Path 3: VScript `.nut` Source Audit & Classification ---
  const uniqueScripts = [...new Set(entities.flatMap((e) => e.vscripts))].sort();
  const vscriptAudit = [];
  const autoVscriptFuncs = {};
  for (const sc of uniqueScripts) {
    const full = vscriptDir ? path.join(vscriptDir, "scripts", "vscripts", sc) : null;
    if (full && existsSync(full)) {
      const src = readFileSync(full, "utf8");
      const audited = auditNutSource(sc, src);
      vscriptAudit.push(audited);
      for (const fn of audited.functions) {
        if (fn.classification === "AUTO_PORTABLE" && fn.autoSpec) {
          autoVscriptFuncs[fn.name] = fn.autoSpec;
        }
      }
    } else {
      vscriptAudit.push({ script: sc, found: false, functions: [], needsManualPort: true });
    }
  }

  // --- Path 4: Derive Pure-Data Runtime Config for `ai_hammer_runtime` ---
  const triggerHurts = {};
  for (const e of baseAnalysis.engineDiffs.triggerHurtEnableEdges) {
    if (!e.triggerHurtName || e.isWeaponParented) continue;
    const key = e.triggerHurtName.toLowerCase();
    if (!Object.hasOwn(triggerHurts, key)) {
      triggerHurts[key] = Number.isFinite(e.filterTeam)
        ? { team: e.filterTeam, negated: Boolean(e.filterNegated) }
        : true;
    }
  }

  const speedmodNames = [...new Set(
    entities.filter((e) => e.classname === "player_speedmod" && e.targetname).map((e) => e.targetname.toLowerCase()),
  )].sort();

  // Weapon OnPlayerPickup actions (matched by exact weapon targetname)
  const weaponPickups = {};
  for (const ent of entities) {
    if (!ent.classname.startsWith("weapon_") || !ent.targetname) continue;
    const pickupConns = ent.connections.filter((c) => c.outputLower === "onplayerpickup");
    if (pickupConns.length === 0) continue;
    const actions = [];
    for (const c of pickupConns) {
      if (c.targetLower === "!activator" && c.inputLower === "addoutput") {
        const hm = /^(health|max_health)\s+(\d+)$/i.exec(c.param);
        if (hm) {
          actions.push({ op: hm[1].toLowerCase() === "max_health" ? "set_max_health" : "set_health", value: Number(hm[2]), delay: c.delay });
          continue;
        }
        const tm = /^targetname\s+(\S+)$/i.exec(c.param);
        if (tm) {
          actions.push({ op: "set_name", value: tm[1], delay: c.delay });
          continue;
        }
      }
      const tgtEnts = byName.get(c.targetLower) ?? [];
      if (c.inputLower === "modifyspeed" && tgtEnts.some((t) => t.classname === "player_speedmod")) {
        actions.push({ op: "speedmod", multiplier: Number(c.param) || 1, delay: c.delay });
      } else {
        actions.push({ op: "ent_fire", target: c.target, input: c.input, param: c.param, delay: c.delay });
      }
    }
    weaponPickups[ent.targetname] = { classname: ent.classname, actions };
  }

  // GameUI PressedAttack2 anti-SWEP-steal bindings (associated with weapon via nearby trigger_once or shared parent)
  const gameUiAttack2 = {};
  const weaponEntities = entities.filter((e) => e.classname.startsWith("weapon_") && e.targetname);
  for (const ui of entities) {
    if (ui.classname !== "game_ui" || !ui.targetname) continue;
    const atk2Conns = ui.connections.filter((c) => c.outputLower === "pressedattack2");
    if (atk2Conns.length === 0) continue;

    // Find which weapon activates this game_ui (via trigger_once activating ui & near/parented to weapon)
    const activators = (incomingByTarget.get(ui.targetnameLower) ?? [])
      .filter(({ edge }) => edge.inputLower === "activate")
      .map(({ from }) => from);

    let boundWeapon = null;
    for (const act of activators) {
      if (act.parentnameLower) {
        const pw = weaponEntities.find((w) => w.targetnameLower === act.parentnameLower);
        if (pw) { boundWeapon = pw; break; }
      }
      if (act.origin) {
        let best = null, bestD = 96;
        for (const w of weaponEntities) {
          const d = dist3(act.origin, w.origin);
          if (d < bestD) { bestD = d; best = w; }
        }
        if (best) { boundWeapon = best; break; }
      }
    }
    if (!boundWeapon) continue;

    const actions = [];
    let isOnce = false;
    for (const c of atk2Conns) {
      if (c.targetLower === ui.targetnameLower && c.inputLower === "deactivate") {
        isOnce = true;
        continue;
      }
      const tgtEnts = byName.get(c.targetLower) ?? [];
      const expEnt = tgtEnts.find((t) => t.classname === "env_explosion");
      if (expEnt && c.inputLower === "explode") {
        actions.push({
          op: "detonate",
          target: c.target,
          delay: c.delay,
          magnitude: expEnt.iMagnitude || 512,
          radius: expEnt.iRadiusOverride || 384,
        });
        isOnce = true;
      } else {
        actions.push({ op: "ent_fire", target: c.target, input: c.input, param: c.param, delay: c.delay });
      }
    }

    // Collect any player_weaponstrip.Strip fired by the same trigger_once so kernel can block stripping the weapon
    const blockStrips = [];
    for (const act of activators) {
      for (const c of act.connections) {
        if (c.inputLower === "strip") blockStrips.push(c.target.toLowerCase());
      }
    }

    gameUiAttack2[boundWeapon.targetname] = {
      uiName: ui.targetname,
      once: isOnce,
      blockStrips: [...new Set(blockStrips)],
      actions,
    };
  }

  // Weapon-parented trigger_hurt auras (e.g. deathround knife)
  const weaponAuras = {};
  for (const hurt of entities) {
    if (hurt.classname !== "trigger_hurt" || !hurt.targetname || !hurt.parentnameLower) continue;
    const pw = weaponEntities.find((w) => w.targetnameLower === hurt.parentnameLower);
    if (!pw) continue;
    const tf = resolveTeamFilter(hurt.filternameLower);
    const activators = (incomingByTarget.get(hurt.targetnameLower) ?? [])
      .filter(({ edge }) => edge.inputLower === "enable")
      .map(({ from }) => from);
    const blockStrips = [];
    for (const act of activators) {
      for (const c of act.connections) {
        if (c.inputLower === "strip") blockStrips.push(c.target.toLowerCase());
      }
    }
    weaponAuras[pw.targetname] = {
      hurtName: hurt.targetname,
      weaponClass: pw.classname,
      damage: hurt.damage || 9999,
      radius: 150,
      interval: 0.5,
      filterTeam: tf ? tf.team : null,
      filterNegated: tf ? tf.negated : false,
      blockStrips: [...new Set(blockStrips)],
    };
  }

  const THROWABLE_EQUIP_CLASSES = new Set([
    "weapon_hegrenade",
    "weapon_flashbang",
    "weapon_smokegrenade",
    "weapon_molotov",
    "weapon_incgrenade",
    "weapon_decoy",
  ]);
    const grenadeEquips = {};
  for (const entBlock of parsed.entities) {
    const pm = getPairMap(entBlock);
    const cls = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    if (cls !== "game_player_equip") continue;
    const tn = (pm.get("targetname")?.value ?? "").trim().toLowerCase();
    if (!tn) continue;
    const list = [];
    for (const [k, pair] of pm.entries()) {
      const kl = String(k || "").toLowerCase();
      if (THROWABLE_EQUIP_CLASSES.has(kl) && Number(pair?.value ?? "0") > 0) {
        list.push(kl);
      }
    }
    if (list.length > 0) {
      grenadeEquips[tn] = list.sort();
    }
  }

  // Q43 + Q40: Map-agnostic data-driven game_ui physbox vehicles (buttons parented under func_physbox)
  const gameUiVehicles = {};
  const thrusterNames = new Set(
    entities.filter((e) => e.classname === "phys_thruster" && e.targetnameLower).map((e) => e.targetnameLower),
  );
  const thrustersByAttach = new Map();
  for (const e of entities) {
    if (e.classname !== "phys_thruster") continue;
    const att = e.attach1Lower || "";
    if (!att) continue;
    if (!thrustersByAttach.has(att)) thrustersByAttach.set(att, []);
    thrustersByAttach.get(att).push(e);
  }
  const findTriggeredGameUi = (startEnt) => {
    let relayName = null;
    const activatedUis = [];
    const activatedThrusters = [];
    const visited = new Set();
    const walk = (e, depth) => {
      if (!e || depth > 2 || visited.has(e.id)) return;
      visited.add(e.id);
      for (const c of e.connections || []) {
        const targets = byName.get(c.targetLower) ?? [];
        for (const t of targets) {
          if (t.classname === "game_ui" && c.inputLower === "activate") {
            activatedUis.push(t);
          } else if (t.classname === "phys_thruster" && (c.inputLower === "activate" || c.inputLower === "scale")) {
            activatedThrusters.push(t);
          } else if (t.classname === "logic_relay" && c.inputLower === "trigger") {
            if (depth === 0 && !relayName) relayName = t.targetname;
            walk(t, depth + 1);
          } else if (t.classname === "logic_compare" || t.classname === "logic_case") {
            walk(t, depth + 1);
          }
        }
      }
    };
    walk(startEnt, 0);
    return { relayName, ui: activatedUis[0] ?? null, activatedThrusters };
  };

  for (const phys of entities) {
    if ((phys.classname !== "func_physbox" && phys.classname !== "func_physbox_multiplayer") || !phys.targetname) {
      continue;
    }
    const directChildren = childrenByParent.get(phys.targetnameLower) ?? [];
    const childBtns = directChildren.filter(
      (e) => (e.classname === "func_button" || e.classname === "func_rot_button") && e.targetname,
    );
    const childTrigs = directChildren.filter(
      (e) => (e.classname === "trigger_multiple" || e.classname === "trigger_once") && e.targetname,
    );
    const candidateEntries = childBtns.length > 0 ? childBtns : childTrigs;
    if (candidateEntries.length === 0) continue;

    let driveSpec = null;
    const turrets = [];
    for (const btn of candidateEntries) {
      const entryKind =
        btn.classname === "trigger_multiple" || btn.classname === "trigger_once" ? "trigger" : "button";
      const res = findTriggeredGameUi(btn);
      if (!res.ui || !res.ui.targetname) continue;
      const ui = res.ui;
      const hasSetParent =
        (btn.connections || []).some((c) => c.targetLower === "!activator" && c.inputLower === "setparent") ||
        (ui.connections || []).some((c) => c.targetLower === "!activator" && c.inputLower === "setparent");
      const uiDrivesThruster = (ui.connections || []).some((c) => {
        if (thrusterNames.has(c.targetLower)) return true;
        const targets = byName.get(c.targetLower) ?? [];
        return targets.some((t) =>
          (t.connections || []).some((tc) => thrusterNames.has(tc.targetLower)),
        );
      });
      const hasAttack2Axis = (ui.connections || []).some((c) => c.outputLower === "attack2axis");

      if (!driveSpec && (hasSetParent || uiDrivesThruster)) {
        const blockThrusters = new Set();
        if (hasAttack2Axis) {
          for (const th of res.activatedThrusters) {
            if (/up|boost|lift/i.test(th.targetname)) blockThrusters.add(th.targetname);
          }
          for (const c of ui.connections || []) {
            if (c.outputLower !== "attack2axis") continue;
            for (const cmp of byName.get(c.targetLower) ?? []) {
              for (const cc of cmp.connections || []) {
                if (thrusterNames.has(cc.targetLower)) {
                  const thEnt = (byName.get(cc.targetLower) ?? [])[0];
                  if (thEnt?.targetname) blockThrusters.add(thEnt.targetname);
                }
              }
            }
          }
        }
        const hatchDoors = new Set();
        const blockLoopingUis = new Set();
        for (const c of ui.connections || []) {
          if (c.inputLower === "close" || c.inputLower === "lock" || c.inputLower === "unlock") {
            for (const t of byName.get(c.targetLower) ?? []) {
              if ((t.classname === "func_door" || t.classname === "func_door_rotating") && t.targetname) {
                hatchDoors.add(t.targetname);
              }
            }
          }
          if (c.outputLower === "playeron" && c.inputLower === "activate" && c.targetLower !== ui.targetnameLower) {
            for (const t of byName.get(c.targetLower) ?? []) {
              if (t.classname !== "game_ui" || !t.targetname) continue;
              const selfLoops = (t.connections || []).some(
                (tc) =>
                  tc.outputLower === "playeron" &&
                  tc.inputLower === "activate" &&
                  (tc.targetLower === "!self" || tc.targetLower === t.targetnameLower),
              );
              const hasControlOutputs = (t.connections || []).some(
                (tc) => tc.outputLower.startsWith("pressed") || tc.outputLower.startsWith("unpressed") || tc.outputLower.includes("axis"),
              );
              if (selfLoops && !hasControlOutputs) {
                blockLoopingUis.add(t.targetname);
              }
            }
          }
        }
        let lockBranchName = null;
        for (const c of [...(btn.connections || []), ...(ui.connections || [])]) {
          if (c.inputLower === "setvalue" || c.inputLower === "setvaluetest" || c.inputLower === "toggle" || c.inputLower === "test") {
            const lb = (byName.get(c.targetLower) ?? []).find((t) => t.classname === "logic_branch" && t.targetname);
            if (lb) {
              lockBranchName = lb.targetname;
              break;
            }
          }
        }
        if (!lockBranchName) {
          for (const { from, edge } of [
            ...(incomingByTarget.get(btn.targetnameLower) ?? []),
            ...(incomingByTarget.get(ui.targetnameLower) ?? []),
          ]) {
            if (
              from.classname === "logic_branch" &&
              from.targetname &&
              (edge.inputLower === "lock" || edge.inputLower === "unlock" || edge.inputLower === "disable" || edge.inputLower === "enable")
            ) {
              lockBranchName = from.targetname;
              break;
            }
          }
        }
        driveSpec = {
          physboxName: phys.targetname,
          driveButton: btn.targetname,
          entryKind,
          driveRelay: res.relayName || "",
          driveUi: ui.targetname,
          ...(lockBranchName ? { lockBranchName } : {}),
          flightLift: hasAttack2Axis,
          anchorDriver: !hasAttack2Axis,
          blockThrusters: [...blockThrusters].sort(),
          blockLoopingUis: [...blockLoopingUis].sort(),
          hatchDoors: [...hatchDoors].sort(),
          turrets: [],
        };
      } else if (entryKind === "button") {
        turrets.push({
          buttonName: btn.targetname,
          uiName: ui.targetname,
        });
      }
    }
    if (driveSpec) {
      driveSpec.turrets = turrets;
      gameUiVehicles[phys.targetnameLower] = driveSpec;
    }
  }

  // Generic physics projectile discovery: func_physbox with OnBreak -> env_explosion.Explode
  const projectileExplode = [];
  const seenProjectileNames = new Set();
  for (const phys of entities) {
    if ((phys.classname !== "func_physbox" && phys.classname !== "func_physbox_multiplayer") || !phys.targetname) {
      continue;
    }
    if (seenProjectileNames.has(phys.targetnameLower)) continue;
    let expEnt = null;
    for (const c of phys.connections || []) {
      if (c.outputLower !== "onbreak" || c.inputLower !== "explode") continue;
      for (const t of byName.get(c.targetLower) ?? []) {
        if (t.classname === "env_explosion") {
          expEnt = t;
          break;
        }
      }
      if (expEnt) break;
    }
    if (!expEnt) continue;
    const childBreakTrig = (childrenByParent.get(phys.targetnameLower) ?? []).some(
      (ch) =>
        (ch.classname === "trigger_once" || ch.classname === "trigger_multiple") &&
        (ch.connections || []).some((c) => c.targetLower === phys.targetnameLower && c.inputLower === "break"),
    );
    const attachedThrusters = thrustersByAttach.get(phys.targetnameLower) ?? [];
    if (!childBreakTrig && attachedThrusters.length === 0) continue;
    seenProjectileNames.add(phys.targetnameLower);
    const radius = expEnt.iRadiusOverride > 0 ? expEnt.iRadiusOverride : 200;
    const damage = expEnt.iMagnitude > 0 ? expEnt.iMagnitude : 120;
    const escaped = phys.targetnameLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const thrusterNamesUniq = [...new Set(attachedThrusters.map((t) => t.targetname).filter(Boolean))];
    projectileExplode.push({
      namePattern: `^${escaped}(&%d+)?$`,
      radius,
      damage,
      graceTime: 0.08,
      minSpeed: 20,
      ...(thrusterNamesUniq.length === 1 ? { thrusterPrefix: thrusterNamesUniq[0] } : {}),
      ...(thrusterNamesUniq.length > 1 ? { relatedPatterns: thrusterNamesUniq } : {}),
    });
  }

  // Q40: Map-agnostic game_ui PressedMoveLeft/PressedMoveRight/PressedForward/PressedBack strafe bridge discovery
  const gameUiStrafeBridges = {};
  for (const ui of entities) {
    if (ui.classname !== "game_ui" || !ui.targetname) continue;
    const leftActions = [];
    const rightActions = [];
    const forwardActions = [];
    const backActions = [];
    for (const c of ui.connections || []) {
      if (c.outputLower === "pressedmoveleft") {
        leftActions.push({ target: c.target, input: c.input, param: c.param, delay: c.delay });
      } else if (c.outputLower === "pressedmoveright") {
        rightActions.push({ target: c.target, input: c.input, param: c.param, delay: c.delay });
      } else if (c.outputLower === "pressedforward") {
        forwardActions.push({ target: c.target, input: c.input, param: c.param, delay: c.delay });
      } else if (c.outputLower === "pressedback") {
        backActions.push({ target: c.target, input: c.input, param: c.param, delay: c.delay });
      }
    }
    if (leftActions.length > 0 || rightActions.length > 0 || forwardActions.length > 0 || backActions.length > 0) {
      const bridge = {
        uiName: ui.targetname,
        leftActions,
        rightActions,
      };
      if (forwardActions.length > 0) bridge.forwardActions = forwardActions;
      if (backActions.length > 0) bridge.backActions = backActions;
      if (ui.parentname) bridge.seatTarget = ui.parentname;
      gameUiStrafeBridges[ui.targetnameLower] = bridge;
    }
  }

  // Declarative env_laser damage bridge discovery (for CS:GO env_laser entities with damage > 0)
  const laserDamageBridges = [];
  const seenLaserNames = new Set();
  for (const ent of entities) {
    if (ent.classname !== "env_laser" || !ent.targetname) continue;
    const rawDmg = Number(ent.damage ?? 0);
    const targetName = (ent.laserTarget || "").trim();
    if (!(rawDmg > 0) || !targetName) continue;
    if (seenLaserNames.has(ent.targetnameLower)) continue;
    seenLaserNames.add(ent.targetnameLower);
    laserDamageBridges.push({
      laserName: ent.targetname,
      targetName,
      damage: rawDmg,
      radius: 6,
    });
  }

  const unresolvedVscriptFunctions = [];
  for (const scAudit of vscriptAudit) {
    for (const fn of scAudit.functions ?? []) {
      if (fn.classification !== "AUTO_PORTABLE") {
        unresolvedVscriptFunctions.push({ script: scAudit.script, functionName: fn.name });
      }
    }
  }

  return {
    schema: ARTIFACT_RUNTIME_SCHEMA,
    summary: {
      sinkAnchorCount: sinkAnchors.length,
      explosionCount: sinkAnchors.filter((a) => a.classname === "env_explosion").length,
      gameUiCount: sinkAnchors.filter((a) => a.classname === "game_ui").length,
      implicitTagEdgeCount: implicitTagEdges.length,
      vscriptFileCount: vscriptAudit.length,
      vscriptNeedsManualPort: vscriptAudit.filter((v) => v.needsManualPort).length,
      weaponPickupCount: Object.keys(weaponPickups).length,
      gameUiAttack2Count: Object.keys(gameUiAttack2).length,
      weaponAuraCount: Object.keys(weaponAuras).length,
      triggerHurtCount: Object.keys(triggerHurts).length,
      grenadeEquipCount: Object.keys(grenadeEquips).length,
      gameUiVehicleCount: Object.keys(gameUiVehicles).length,
      gameUiStrafeBridgeCount: Object.keys(gameUiStrafeBridges).length,
      projectileExplodeCount: projectileExplode.length,
      laserDamageBridgeCount: laserDamageBridges.length,
    },
    sinkAnchors,
    implicitTagEdges,
    vscriptAudit,
    unresolvedVscriptFunctions,
    runtimeConfig: {
      triggerHurts,
      speedmodNames,
      weaponPickups,
      gameUiAttack2,
      weaponAuras,
      grenadeEquips,
      gameUiVehicles,
      gameUiStrafeBridges,
      projectileExplode,
      ...(laserDamageBridges.length > 0 ? { laserDamageBridges } : {}),
      vscripts: autoVscriptFuncs,
      ...(Object.keys(autoVscriptFuncs).length > 0 ? { scriptedFunctions: autoVscriptFuncs } : {}),
    },
  };
}

function luaQuote(str) {
  return JSON.stringify(String(str ?? ""));
}

function toLuaLiteral(val, indent = 0) {
  const pad = "    ".repeat(indent);
  const nextPad = "    ".repeat(indent + 1);
  if (val === null || val === undefined) return "nil";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (typeof val === "string") return luaQuote(val);
  if (Array.isArray(val)) {
    if (val.length === 0) return "{}";
    const items = val.map((v) => `${nextPad}${toLuaLiteral(v, indent + 1)},`);
    return `{\n${items.join("\n")}\n${pad}}`;
  }
  const entries = Object.entries(val);
  if (entries.length === 0) return "{}";
  const lines = entries.map(([k, v]) => `${nextPad}[${luaQuote(k)}] = ${toLuaLiteral(v, indent + 1)},`);
  return `{\n${lines.join("\n")}\n${pad}}`;
}

/**
 * Emit a pure-data map configuration file for the shared `ai_hammer_runtime` kernel.
 * Contains zero map-specific business logic.
 */
export function generateRuntimeMapConfigLua(audit, { mapName = "ported_map" } = {}) {
  const safeMap = String(mapName || "ported_map").replace(/\.bsp$/i, "").replace(/\.vmf$/i, "").toLowerCase();
  const manualScripts = (audit.vscriptAudit ?? []).filter((v) => v.needsManualPort);
  const lines = [
    `-- Auto-generated pure-data map configuration for ai_hammer_runtime`,
    `-- Map: ${safeMap} | Schema: ${ARTIFACT_RUNTIME_SCHEMA}`,
    `-- Anchors: ${audit.summary.sinkAnchorCount} | Pickups: ${audit.summary.weaponPickupCount} | Attack2: ${audit.summary.gameUiAttack2Count} | Auras: ${audit.summary.weaponAuraCount} | Hurts: ${audit.summary.triggerHurtCount}`,
    ``,
    `if not SERVER then return end`,
    ``,
  ];
  if (manualScripts.length > 0) {
    lines.push(`-- [NEEDS_MANUAL_PORT] Complex VScripts detected that require dedicated review:`);
    for (const ms of manualScripts) {
      lines.push(`--   - ${ms.script}`);
    }
    lines.push(``);
  }
  lines.push(`AIHammerRuntime = AIHammerRuntime or {}`);
  lines.push(`AIHammerRuntime.PendingConfigs = AIHammerRuntime.PendingConfigs or {}`);
  lines.push(`local CONFIG = ${toLuaLiteral(audit.runtimeConfig, 0)}`);
  lines.push(``);
  lines.push(`if isfunction(AIHammerRuntime.RegisterMap) then`);
  lines.push(`    AIHammerRuntime.RegisterMap(${luaQuote(safeMap)}, CONFIG)`);
  lines.push(`else`);
  lines.push(`    AIHammerRuntime.PendingConfigs[${luaQuote(safeMap)}] = CONFIG`);
  lines.push(`end`);
  lines.push(``);
  return {
    schema: ARTIFACT_RUNTIME_SCHEMA,
    mapName: safeMap,
    luaText: lines.join("\n"),
    manualPortScripts: manualScripts.map((m) => m.script),
  };
}
