/**
 * L1 Zero-Business-Assumption VMF Entity I/O Control Flow Graph & Coverage Reconciler
 * (`source-io-coverage.mjs`, ADR 0004).
 *
 * Design principles (inspired by tree-sitter-glua L1 methodology):
 *   1. Zero map-specific, minigame-specific, or gamemode-specific hardcoding.
 *      Operates purely on Source 1 VMF entity syntax, brush geometry, and
 *      standard engine I/O / event semantics.
 *   2. Deterministic geometry supply: computes unobstructed candidate `standPos`
 *      for brush buttons (`func_button` / `func_rot_button`) and per-solid
 *      interior `samplePos` for `trigger_*` brush entities (avoiding the
 *      multi-solid bounding-box centroid void pitfall).
 *   3. Three-layer coverage reconciliation (`Entry x Guard x Sink`):
 *      - Entry: every live player-interactive entry must be triggered.
 *      - Guard: every `(filter_activator_team, guardedEntry)` pair must observe
 *        BOTH a rejected attempt with ZERO downstream sink propagation AND an
 *        allowed attempt with >= 1 downstream sink propagation.
 *      - Sink: every triggered entry must propagate within its causal window to
 *        >= 1 downstream effect sink (for `logic_case` multi-choice hubs, >= 1
 *        valid downstream branch satisfies the branch group).
 */

import { parseVmf } from "./vmf-lossless.mjs";
import { buildMapMechanismDossier } from "./source-minigame-engine.mjs";

export const IO_GRAPH_SCHEMA = "source1-io-graph-v1";
export const IO_COVERAGE_SCHEMA = "source1-io-coverage-v1";
export const PLAYBOOK_PLAN_SCHEMA = "ai-hammer-e2e-playbook-plan-v1";
export const YELLOW_CATEGORIES = new Set([
  "manual_gunfire_or_grenade",
  "long_random_window",
  "physics_prop_manual",
  "visual_only_unobservable",
]);
export const MAX_UNCOUPLED_MERGE_DIST_U = 1200;

const BUTTON_CLASSES = new Set(["func_button", "func_rot_button"]);

const IMPLICIT_SINK_TRIGGER_CLASSES = new Map([
  ["trigger_hurt", "damage"],
  ["trigger_teleport", "teleport"],
  ["trigger_push", "push"],
  ["trigger_gravity", "gravity"],
  ["trigger_remove", "remove"],
]);

const TRIGGER_ENTRY_CLASSES = new Set([
  "trigger_once",
  "trigger_multiple",
  "trigger_hurt",
  "trigger_teleport",
  "trigger_push",
  "trigger_gravity",
  "trigger_remove",
]);

const BREAKABLE_ENTRY_CLASSES = new Set([
  "func_breakable",
  "func_physbox",
  "func_physbox_multiplayer",
]);

const PURE_ROUTING_CLASSES = new Set([
  "logic_relay",
  "logic_branch",
  "logic_case",
  "logic_compare",
  "logic_timer",
  "math_counter",
  "trigger_relay",
  "logic_auto",
]);

const FILTER_CLASSES = new Set([
  "filter_activator_team",
  "filter_activator_name",
  "filter_activator_class",
  "filter_damage_type",
  "filter_multi",
]);

const ENABLE_INPUTS = new Set(["enable", "toggle", "unlock", "enablemotion"]);
const DESTRUCTIVE_INPUTS = new Set(["kill", "killhierarchy", "break"]);
const BUTTON_TRIGGER_INPUTS = new Set(["use", "press", "pressin", "pressout"]);
const GAME_UI_TRIGGER_INPUTS = new Set(["activate"]);
const BREAKABLE_TRIGGER_INPUTS = new Set(["break", "removehealth", "sethealth"]);

const WORLD_NON_SOLID_TOOL_MATERIALS = new Set([
  "tools/toolstrigger",
  "tools/toolsskybox",
  "tools/toolsskybox2d",
  "tools/toolsareaportal",
  "tools/toolsoccluder",
  "tools/toolshint",
  "tools/toolsskip",
  "tools/toolsinvisibleladder",
  "tools/toolsfog",
]);

const PLAYER_HALF_WIDTH = 16;
const PLAYER_HEIGHT = 72;
const PLAYER_EYE_HEIGHT = 64;
const BUTTON_STAND_OFFSET = 38;
const DEFAULT_CAUSAL_WINDOW_SEC = 2.0;

function round1(n) {
  return Math.round(n * 10) / 10;
}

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
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    return { x: round1(parts[0]), y: round1(parts[1]), z: round1(parts[2]) };
  }
  return null;
}

function parseIoPayload(rawValue) {
  const sep = rawValue.includes("\x1b") ? "\x1b" : ",";
  const parts = rawValue.split(sep);
  return {
    target: (parts[0] ?? "").trim(),
    input: (parts[1] ?? "").trim(),
    param: (parts[2] ?? "").trim(),
    delay: Number.parseFloat((parts[3] ?? "0").trim()) || 0,
    refire: Number.parseInt((parts[4] ?? "-1").trim(), 10),
  };
}

function computeSolidAabb(solidBlock) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let found = false;
  let nonSolidMaterialCount = 0;
  let sideCount = 0;

  for (const side of solidBlock.children ?? []) {
    if (side.kind !== "block" || side.name !== "side") continue;
    sideCount++;
    for (const p of side.children ?? []) {
      if (p.kind !== "pair") continue;
      const k = p.key.toLowerCase();
      if (k === "material") {
        if (WORLD_NON_SOLID_TOOL_MATERIALS.has(p.value.trim().toLowerCase())) {
          nonSolidMaterialCount++;
        }
      } else if (k === "plane") {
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
  const dx = Math.max(0, maxX - minX);
  const dy = Math.max(0, maxY - minY);
  const dz = Math.max(0, maxZ - minZ);
  return {
    min: { x: round1(minX), y: round1(minY), z: round1(minZ) },
    max: { x: round1(maxX), y: round1(maxY), z: round1(maxZ) },
    center: {
      x: round1((minX + maxX) / 2),
      y: round1((minY + maxY) / 2),
      z: round1((minZ + maxZ) / 2),
    },
    size: { x: round1(dx), y: round1(dy), z: round1(dz) },
    volume: dx * dy * dz,
    isSolidWorldObstacle: sideCount > 0 && nonSolidMaterialCount < sideCount,
  };
}

function extractEntitySolids(entBlock) {
  const solids = [];
  for (const child of entBlock.children ?? []) {
    if (child.kind !== "block" || child.name !== "solid") continue;
    const box = computeSolidAabb(child);
    if (box) solids.push(box);
  }
  if (!solids.length) return { solids: [], bbox: null };
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const s of solids) {
    if (s.min.x < minX) minX = s.min.x;
    if (s.min.y < minY) minY = s.min.y;
    if (s.min.z < minZ) minZ = s.min.z;
    if (s.max.x > maxX) maxX = s.max.x;
    if (s.max.y > maxY) maxY = s.max.y;
    if (s.max.z > maxZ) maxZ = s.max.z;
  }
  return {
    solids,
    bbox: {
      min: { x: round1(minX), y: round1(minY), z: round1(minZ) },
      max: { x: round1(maxX), y: round1(maxY), z: round1(maxZ) },
      center: {
        x: round1((minX + maxX) / 2),
        y: round1((minY + maxY) / 2),
        z: round1((minZ + maxZ) / 2),
      },
      size: {
        x: round1(maxX - minX),
        y: round1(maxY - minY),
        z: round1(maxZ - minZ),
      },
    },
  };
}

function aabbOverlaps(a, b, epsilon = 0.5) {
  return (
    a.min.x + epsilon < b.max.x &&
    a.max.x - epsilon > b.min.x &&
    a.min.y + epsilon < b.max.y &&
    a.max.y - epsilon > b.min.y &&
    a.min.z + epsilon < b.max.z &&
    a.max.z - epsilon > b.min.z
  );
}

function segmentIntersectsAabb(p0, p1, box) {
  let tmin = 0;
  let tmax = 1;
  for (const axis of ["x", "y", "z"]) {
    const d = p1[axis] - p0[axis];
    if (Math.abs(d) < 1e-6) {
      if (p0[axis] < box.min[axis] || p0[axis] > box.max[axis]) return false;
    } else {
      let t1 = (box.min[axis] - p0[axis]) / d;
      let t2 = (box.max[axis] - p0[axis]) / d;
      if (t1 > t2) {
        const tmp = t1;
        t1 = t2;
        t2 = tmp;
      }
      tmin = Math.max(tmin, t1);
      tmax = Math.min(tmax, t2);
      if (tmin > tmax) return false;
    }
  }
  return tmax >= 0 && tmin <= 1;
}

function buildSpatialGrid(boxes, cellSize = 256) {
  const grid = new Map();
  for (const box of boxes) {
    const x0 = Math.floor(box.min.x / cellSize);
    const x1 = Math.floor(box.max.x / cellSize);
    const y0 = Math.floor(box.min.y / cellSize);
    const y1 = Math.floor(box.max.y / cellSize);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const key = `${gx},${gy}`;
        let list = grid.get(key);
        if (!list) {
          list = [];
          grid.set(key, list);
        }
        list.push(box);
      }
    }
  }
  return { grid, cellSize };
}

function querySpatialGrid(spatial, queryBox) {
  const { grid, cellSize } = spatial;
  const x0 = Math.floor(queryBox.min.x / cellSize);
  const x1 = Math.floor(queryBox.max.x / cellSize);
  const y0 = Math.floor(queryBox.min.y / cellSize);
  const y1 = Math.floor(queryBox.max.y / cellSize);
  const seen = new Set();
  const out = [];
  for (let gx = x0; gx <= x1; gx++) {
    for (let gy = y0; gy <= y1; gy++) {
      const list = grid.get(`${gx},${gy}`);
      if (!list) continue;
      for (const b of list) {
        if (!seen.has(b)) {
          seen.add(b);
          out.push(b);
        }
      }
    }
  }
  return out;
}

function computeButtonStandCandidates(bbox, worldSpatial) {
  if (!bbox) return [];
  const c = bbox.center;
  const aim = { x: c.x, y: c.y, z: c.z };
  const baseZ = round1(c.z - 52);
  const altZ = round1(bbox.min.z - 8);
  const zLevels = Math.abs(baseZ - altZ) > 12 ? [baseZ, altZ] : [baseZ];

  const directions = [
    { dir: "+x", x: round1(bbox.max.x + BUTTON_STAND_OFFSET), y: c.y },
    { dir: "-x", x: round1(bbox.min.x - BUTTON_STAND_OFFSET), y: c.y },
    { dir: "+y", x: c.x, y: round1(bbox.max.y + BUTTON_STAND_OFFSET) },
    { dir: "-y", x: c.x, y: round1(bbox.min.y - BUTTON_STAND_OFFSET) },
  ];

  const candidates = [];
  for (const d of directions) {
    for (const z of zLevels) {
      const stand = { x: d.x, y: d.y, z };
      const playerBox = {
        min: { x: stand.x - PLAYER_HALF_WIDTH, y: stand.y - PLAYER_HALF_WIDTH, z: stand.z },
        max: { x: stand.x + PLAYER_HALF_WIDTH, y: stand.y + PLAYER_HALF_WIDTH, z: stand.z + PLAYER_HEIGHT },
      };
      const eye = { x: stand.x, y: stand.y, z: stand.z + PLAYER_EYE_HEIGHT };
      const floorProbe = {
        min: { x: stand.x - 12, y: stand.y - 12, z: stand.z - 48 },
        max: { x: stand.x + 12, y: stand.y + 12, z: stand.z + 2 },
      };
      const queryBox = {
        min: {
          x: Math.min(playerBox.min.x, aim.x) - 4,
          y: Math.min(playerBox.min.y, aim.y) - 4,
          z: Math.min(floorProbe.min.z, aim.z) - 4,
        },
        max: {
          x: Math.max(playerBox.max.x, aim.x) + 4,
          y: Math.max(playerBox.max.y, aim.y) + 4,
          z: Math.max(playerBox.max.z, aim.z) + 4,
        },
      };
      const nearby = querySpatialGrid(worldSpatial, queryBox);
      let blockedBody = false;
      let blockedSight = false;
      let hasFloor = false;
      for (const solid of nearby) {
        if (aabbOverlaps(playerBox, solid, 1)) blockedBody = true;
        if (aabbOverlaps(floorProbe, solid, 0)) hasFloor = true;
        if (segmentIntersectsAabb(eye, aim, solid)) blockedSight = true;
      }
      const dist = round1(Math.hypot(eye.x - aim.x, eye.y - aim.y, eye.z - aim.z));
      let score = 100;
      if (blockedBody) score -= 70;
      if (blockedSight) score -= 45;
      if (!hasFloor) score -= 10;
      if (dist > 92) score -= 25;
      candidates.push({
        dir: d.dir,
        pos: stand,
        aimTarget: aim,
        eyeDist: dist,
        clearBody: !blockedBody,
        clearSight: !blockedSight,
        hasFloor,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.eyeDist - b.eyeDist);
  const bestByDir = new Map();
  for (const cand of candidates) {
    if (!bestByDir.has(cand.dir)) bestByDir.set(cand.dir, cand);
  }
  return [...bestByDir.values()].sort((a, b) => b.score - a.score || a.eyeDist - b.eyeDist);
}

function matchTargetPattern(targetLower, nodeNameLower) {
  if (!targetLower || !nodeNameLower) return false;
  if (targetLower === nodeNameLower) return true;
  if (targetLower.endsWith("*")) {
    const prefix = targetLower.slice(0, -1);
    return prefix.length > 0 && nodeNameLower.startsWith(prefix);
  }
  return false;
}

function extractWorldSpatialIndex(parsed) {
  const worldSolids = [];
  if (parsed.world) {
    for (const child of parsed.world.children ?? []) {
      if (child.kind !== "block" || child.name !== "solid") continue;
      const box = computeSolidAabb(child);
      if (box && box.isSolidWorldObstacle) worldSolids.push(box);
    }
  }
  return { worldSolids, worldSpatial: buildSpatialGrid(worldSolids, 256) };
}

function toVmfBuffer(vmfInput) {
  if (Buffer.isBuffer(vmfInput)) return vmfInput;
  if (vmfInput instanceof Uint8Array) {
    return Buffer.from(vmfInput.buffer, vmfInput.byteOffset, vmfInput.byteLength);
  }
  return Buffer.from(String(vmfInput ?? ""), "utf8");
}

function buildDossierComponentMap(buf, mapName, includeDossierMapping, existingDossier = null) {
  const componentByEntId = new Map();
  const componentByName = new Map();
  let dossierWarning = null;
  if (!includeDossierMapping) {
    return { componentByEntId, componentByName, dossierWarning };
  }
  try {
    const dossier = existingDossier || buildMapMechanismDossier(buf, { mapName });
    for (const [compId, det] of Object.entries(dossier.detailsById || {})) {
      for (const m of det.members || []) {
        if (m.id) componentByEntId.set(String(m.id), compId);
        if (m.targetname) componentByName.set(String(m.targetname).toLowerCase(), compId);
      }
    }
  } catch (err) {
    dossierWarning = String(err?.message || err);
  }
  return { componentByEntId, componentByName, dossierWarning };
}

function extractEntityNodes(parsed, componentByEntId, componentByName) {
  const nodes = [];
  const nodeById = new Map();
  const nodesByName = new Map();
  const filtersByName = new Map();
  let parseWarnings = 0;

  for (let i = 0; i < (parsed.entities || []).length; i++) {
    const ent = parsed.entities[i];
    const pm = getPairMap(ent);
    const id = String(pm.get("id")?.value ?? `ent_${i + 1}`);
    const classname = (pm.get("classname")?.value ?? "").trim().toLowerCase();
    const targetname = (pm.get("targetname")?.value ?? "").trim();
    const targetnameLower = targetname.toLowerCase();
    const filtername = (pm.get("filtername")?.value ?? "").trim();
    const parentname = (pm.get("parentname")?.value ?? "").trim();
    const startDisabled = (pm.get("startdisabled")?.value ?? "0").trim() === "1";
    const spawnflags = Number.parseInt(pm.get("spawnflags")?.value ?? "0", 10) || 0;
    const rawDamage = pm.get("damage")?.value;
    const parsedDamage = rawDamage !== undefined && String(rawDamage).trim() !== "" ? Number(rawDamage) : null;
    const damage = Number.isFinite(parsedDamage) ? parsedDamage : null;
    const { solids, bbox } = extractEntitySolids(ent);
    const origin = parseOrigin(pm.get("origin")?.value) || bbox?.center || null;

    const connections = [];
    const templateTargets = [];
    const entityTemplate = (pm.get("entitytemplate")?.value ?? "").trim();
    const teleportTarget = (pm.get("target")?.value ?? "").trim();

    for (const child of ent.children ?? []) {
      if (child.kind === "pair") {
        const kl = child.key.toLowerCase();
        if (classname === "point_template" && /^template\d+$/i.test(kl) && child.value.trim()) {
          templateTargets.push(child.value.trim());
        }
      } else if (child.kind === "block" && child.name === "connections") {
        for (const conn of child.children ?? []) {
          if (conn.kind !== "pair") continue;
          const io = parseIoPayload(conn.value);
          if (!io.target && !io.input) {
            parseWarnings++;
            continue;
          }
          connections.push({
            output: conn.key,
            outputLower: conn.key.toLowerCase(),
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

    const componentId =
      componentByEntId.get(id) ||
      (targetnameLower ? componentByName.get(targetnameLower) : null) ||
      null;

    const node = {
      id,
      classname,
      targetname,
      targetnameLower,
      filtername,
      filternameLower: filtername.toLowerCase(),
      parentname,
      startDisabled,
      spawnflags,
      damage,
      origin,
      bbox,
      solidCount: solids.length,
      solidCenters: solids.map((s) => s.center),
      largestSolidCenter: solids.length
        ? [...solids].sort((a, b) => b.volume - a.volume)[0].center
        : origin,
      connections,
      templateTargets,
      entityTemplate,
      teleportTarget,
      componentId,
      filterTeam: classname === "filter_activator_team"
        ? Number.parseInt(pm.get("filterteam")?.value ?? "0", 10)
        : null,
      filterNegated: FILTER_CLASSES.has(classname)
        ? (pm.get("negated")?.value ?? "0").trim() === "1"
        : false,
    };

    nodes.push(node);
    nodeById.set(id, node);
    if (targetnameLower) {
      let arr = nodesByName.get(targetnameLower);
      if (!arr) {
        arr = [];
        nodesByName.set(targetnameLower, arr);
      }
      arr.push(node);
      if (FILTER_CLASSES.has(classname)) {
        filtersByName.set(targetnameLower, node);
      }
    }
  }
  return { nodes, nodeById, nodesByName, filtersByName, parseWarnings };
}

function buildIoEdges(nodes, nodesByName) {
  const edges = [];
  const outgoingByNodeId = new Map();
  const incomingByNodeId = new Map();

  function addEdge(edge) {
    edges.push(edge);
    let out = outgoingByNodeId.get(edge.fromId);
    if (!out) {
      out = [];
      outgoingByNodeId.set(edge.fromId, out);
    }
    out.push(edge);
    for (const tid of edge.resolvedTargetIds) {
      let inc = incomingByNodeId.get(tid);
      if (!inc) {
        inc = [];
        incomingByNodeId.set(tid, inc);
      }
      inc.push(edge);
    }
  }

  function resolveTargetNodes(targetLower, sourceNode) {
    if (!targetLower) return { ids: [], isReserved: false, isWildcard: false };
    if (targetLower === "!self" || targetLower === "!caller") {
      return { ids: [sourceNode.id], isReserved: true, isWildcard: false };
    }
    if (targetLower.startsWith("!")) {
      return { ids: [], isReserved: true, isWildcard: false };
    }
    if (targetLower.endsWith("*")) {
      const matched = [];
      for (const [name, list] of nodesByName.entries()) {
        if (matchTargetPattern(targetLower, name)) {
          for (const n of list) matched.push(n.id);
        }
      }
      return { ids: matched, isReserved: false, isWildcard: true };
    }
    const exact = nodesByName.get(targetLower);
    return {
      ids: exact ? exact.map((n) => n.id) : [],
      isReserved: false,
      isWildcard: false,
    };
  }

  let edgeSeq = 0;
  for (const node of nodes) {
    for (const conn of node.connections) {
      const res = resolveTargetNodes(conn.targetLower, node);
      addEdge({
        edgeId: `e_${++edgeSeq}`,
        kind: "io",
        fromId: node.id,
        fromName: node.targetname,
        fromClass: node.classname,
        output: conn.output,
        target: conn.target,
        targetLower: conn.targetLower,
        input: conn.input,
        inputLower: conn.inputLower,
        param: conn.param,
        delay: conn.delay,
        resolvedTargetIds: res.ids,
        isReserved: res.isReserved,
        isWildcard: res.isWildcard,
      });
    }
    if (node.classname === "env_entity_maker" && node.entityTemplate) {
      const res = resolveTargetNodes(node.entityTemplate.toLowerCase(), node);
      addEdge({
        edgeId: `e_${++edgeSeq}`,
        kind: "template_ref",
        fromId: node.id,
        fromName: node.targetname,
        fromClass: node.classname,
        output: "EntityTemplate",
        target: node.entityTemplate,
        targetLower: node.entityTemplate.toLowerCase(),
        input: "ForceSpawn",
        inputLower: "forcespawn",
        param: "",
        delay: 0,
        resolvedTargetIds: res.ids,
        isReserved: false,
        isWildcard: res.isWildcard,
      });
    }
    if (node.classname === "point_template" && node.templateTargets.length > 0) {
      for (const tpl of node.templateTargets) {
        const res = resolveTargetNodes(tpl.toLowerCase(), node);
        addEdge({
          edgeId: `e_${++edgeSeq}`,
          kind: "template_spawn",
          fromId: node.id,
          fromName: node.targetname,
          fromClass: node.classname,
          output: "Template",
          target: tpl,
          targetLower: tpl.toLowerCase(),
          input: "Spawn",
          inputLower: "spawn",
          param: "",
          delay: 0,
          resolvedTargetIds: res.ids,
          isReserved: false,
          isWildcard: res.isWildcard,
        });
      }
    }
  }
  return { edges, outgoingByNodeId, incomingByNodeId };
}

function collectDownstreamSinks(entryNode, nodeById, outgoingByNodeId) {
  const sinks = [];
  const sinkKeySet = new Set();
  const visited = new Set([entryNode.id]);
  const queue = [{ nodeId: entryNode.id, branchGroupId: null, depth: 0, cumDelay: 0 }];
  let maxDelaySec = 0;

  const implicitKind = IMPLICIT_SINK_TRIGGER_CLASSES.get(entryNode.classname);
  if (implicitKind) {
    const key = `implicit:${entryNode.id}:${implicitKind}`;
    sinkKeySet.add(key);
    sinks.push({
      sinkId: key,
      kind: "implicit_trigger_effect",
      effect: implicitKind,
      nodeId: entryNode.id,
      targetname: entryNode.targetname,
      classname: entryNode.classname,
      input: implicitKind,
      inputLower: implicitKind,
      branchGroupId: null,
      delaySec: 0,
      teleportTarget: entryNode.teleportTarget || null,
    });
  }

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth > 10) continue;
    const outEdges = outgoingByNodeId.get(cur.nodeId) || [];
    for (const edge of outEdges) {
      const nextDelay = cur.cumDelay + Math.max(0, Number(edge.delay || 0));
      if (nextDelay > maxDelaySec) maxDelaySec = nextDelay;

      if (edge.isReserved && edge.targetLower === "!activator") {
        const key = `activator:${edge.fromId}:${edge.inputLower}`;
        if (!sinkKeySet.has(key)) {
          sinkKeySet.add(key);
          sinks.push({
            sinkId: key,
            kind: "activator_input",
            nodeId: null,
            targetname: "!activator",
            classname: "player",
            input: edge.input,
            inputLower: edge.inputLower,
            branchGroupId: cur.branchGroupId,
            delaySec: round1(nextDelay),
          });
        }
        continue;
      }

      for (const tid of edge.resolvedTargetIds) {
        const targetNode = nodeById.get(tid);
        if (!targetNode) continue;
        const nextBranchGroup =
          targetNode.classname === "logic_case"
            ? targetNode.id
            : cur.branchGroupId;

        if (!PURE_ROUTING_CLASSES.has(targetNode.classname)) {
          const key = `ent:${targetNode.id}:${edge.inputLower}`;
          if (!sinkKeySet.has(key)) {
            sinkKeySet.add(key);
            sinks.push({
              sinkId: key,
              kind: "entity_input",
              nodeId: targetNode.id,
              targetname: targetNode.targetname,
              classname: targetNode.classname,
              origin: targetNode.origin,
              bbox: targetNode.bbox,
              input: edge.input,
              inputLower: edge.inputLower,
              branchGroupId: nextBranchGroup,
              delaySec: round1(nextDelay),
            });
          }
        }

        if (
          !visited.has(tid) &&
          (PURE_ROUTING_CLASSES.has(targetNode.classname) ||
            targetNode.classname === "point_template" ||
            targetNode.classname === "env_entity_maker")
        ) {
          visited.add(tid);
          queue.push({ nodeId: tid, branchGroupId: nextBranchGroup, depth: cur.depth + 1, cumDelay: nextDelay });
        }
      }
    }
  }
  return { sinks, maxDelaySec: round1(maxDelaySec) };
}

const NON_ENABLING_PARENT_INPUTS = new Set([
  "disable",
  "lock",
  "kill",
  "killhierarchy",
  "cancelpending",
  "disablemotion",
  "stop",
  "close",
  "turnoff",
  "stopsound",
  "fadeout",
]);

function collectUpstreamEnablers(targetNodeId, nodeById, incomingByNodeId) {
  const directIncoming = (incomingByNodeId.get(targetNodeId) || []).filter((e) =>
    ENABLE_INPUTS.has(e.inputLower)
  );
  const directDetails = directIncoming.map((e) => {
    const src = nodeById.get(e.fromId);
    return {
      id: e.fromId,
      classname: src?.classname || e.fromClass || "",
      targetname: src?.targetname || e.fromName || "",
      input: e.input,
      delay: e.delay || 0,
    };
  });

  const enablerEntryIds = new Set();
  let autoEnabled = false;
  const visited = new Set([targetNodeId]);
  const queue = directIncoming.map((e) => ({ nodeId: e.fromId, depth: 1 }));

  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.depth > 8 || visited.has(cur.nodeId)) continue;
    visited.add(cur.nodeId);
    const n = nodeById.get(cur.nodeId);
    if (!n) continue;

    if (n.classname === "logic_auto" || (n.classname === "logic_timer" && !n.startDisabled)) {
      autoEnabled = true;
    }
    if (
      BUTTON_CLASSES.has(n.classname) ||
      TRIGGER_ENTRY_CLASSES.has(n.classname) ||
      n.classname === "game_ui" ||
      BREAKABLE_ENTRY_CLASSES.has(n.classname)
    ) {
      enablerEntryIds.add(n.id);
      continue;
    }

    if (PURE_ROUTING_CLASSES.has(n.classname) || n.classname === "point_template" || n.classname === "env_entity_maker") {
      const parentEdges = incomingByNodeId.get(n.id) || [];
      for (const pe of parentEdges) {
        if (NON_ENABLING_PARENT_INPUTS.has(pe.inputLower)) continue;
        if (!visited.has(pe.fromId)) {
          queue.push({ nodeId: pe.fromId, depth: cur.depth + 1 });
        }
      }
    }
  }

  return {
    directIds: directIncoming.map((e) => e.fromId),
    directDetails,
    enablerEntryIds: [...enablerEntryIds],
    autoEnabled,
  };
}

function classifyEntriesAndGuards(nodes, nodeById, filtersByName, outgoingByNodeId, incomingByNodeId, worldSpatial) {
  const liveEntries = [];
  const inertEntries = [];
  const unreachableEntries = [];
  const guardMap = new Map();

  for (const node of nodes) {
    const isButton = BUTTON_CLASSES.has(node.classname);
    const isTrigger = TRIGGER_ENTRY_CLASSES.has(node.classname);
    const isGameUi = node.classname === "game_ui";
    const isBreakable = BREAKABLE_ENTRY_CLASSES.has(node.classname);

    if (!isButton && !isTrigger && !isGameUi && !isBreakable) continue;

    const outEdges = outgoingByNodeId.get(node.id) || [];
    const hasImplicitSink = IMPLICIT_SINK_TRIGGER_CLASSES.has(node.classname);

    if (isBreakable && outEdges.length === 0) continue;

    if ((isButton || isTrigger || isGameUi) && outEdges.length === 0 && !hasImplicitSink) {
      inertEntries.push({
        entryId: node.id,
        classname: node.classname,
        targetname: node.targetname,
        componentId: node.componentId,
        origin: node.origin,
        reason: "no_outgoing_io_and_no_implicit_sink",
      });
      continue;
    }

    const upstreamEnablers = collectUpstreamEnablers(node.id, nodeById, incomingByNodeId);
    const enabledBy = upstreamEnablers.directIds;
    if (node.startDisabled && enabledBy.length === 0) {
      unreachableEntries.push({
        entryId: node.id,
        classname: node.classname,
        targetname: node.targetname,
        componentId: node.componentId,
        origin: node.origin,
        reason: "start_disabled_with_no_enabler",
      });
      continue;
    }

    const { sinks, maxDelaySec } = collectDownstreamSinks(node, nodeById, outgoingByNodeId);
    if (sinks.length === 0) {
      inertEntries.push({
        entryId: node.id,
        classname: node.classname,
        targetname: node.targetname,
        componentId: node.componentId,
        origin: node.origin,
        reason: "no_reachable_sink",
      });
      continue;
    }

    const candidateStandPositions = isButton
      ? computeButtonStandCandidates(node.bbox, worldSpatial)
      : [];
    const samplePos = isTrigger ? node.largestSolidCenter : node.origin;

    const interactionKind = isButton
      ? "button_use"
      : isTrigger
        ? "trigger_touch"
        : isGameUi
          ? "game_ui_control"
          : "breakable_io";

    const filterNode = node.filternameLower ? filtersByName.get(node.filternameLower) || null : null;
    let guardId = null;
    if (filterNode && filterNode.classname === "filter_activator_team") {
      guardId = `guard:${filterNode.targetnameLower}`;
      let g = guardMap.get(guardId);
      if (!g) {
        g = {
          guardId,
          filterName: filterNode.targetname,
          filterClass: filterNode.classname,
          filterTeam: filterNode.filterTeam,
          negated: filterNode.filterNegated,
          entryIds: [],
        };
        guardMap.set(guardId, g);
      }
      g.entryIds.push(node.id);
    }

    const isHealTrigger = node.classname === "trigger_hurt" && node.damage !== null && node.damage < 0;
    const isPhysicsOnlyTrigger = isTrigger && (node.spawnflags & 8) !== 0 && (node.spawnflags & 1) === 0;
    const directConnections = node.connections.slice(0, 8).map((c) => ({
      output: c.output,
      target: c.target,
      input: c.input,
      param: c.param,
      delay: c.delay,
    }));

    liveEntries.push({
      entryId: node.id,
      classname: node.classname,
      targetname: node.targetname,
      componentId: node.componentId,
      interactionKind,
      initiallyDisabled: node.startDisabled,
      enabledBy,
      enabledByDetails: upstreamEnablers.directDetails,
      enablerEntryIds: upstreamEnablers.enablerEntryIds,
      autoEnabled: upstreamEnablers.autoEnabled,
      spawnflags: node.spawnflags,
      damage: node.damage,
      parentname: node.parentname || null,
      isHealTrigger,
      isPhysicsOnlyTrigger,
      filtername: node.filtername || null,
      guardId,
      origin: node.origin,
      bbox: node.bbox,
      samplePos,
      solidCount: node.solidCount,
      maxDelaySec,
      candidateStandPositions,
      directConnections,
      sinks,
    });
  }

  return { liveEntries, inertEntries, unreachableEntries, guards: [...guardMap.values()] };
}

/**
 * Build the L1 zero-business-assumption Entity I/O Control Flow Graph from a VMF.
 */
export function buildMapIoGraph(vmfInput, { mapName = "map", includeDossierMapping = true, dossier = null } = {}) {
  const buf = toVmfBuffer(vmfInput);
  const parsed = parseVmf(buf);

  const { worldSolids, worldSpatial } = extractWorldSpatialIndex(parsed);
  const { componentByEntId, componentByName, dossierWarning } = buildDossierComponentMap(
    buf,
    mapName,
    includeDossierMapping,
    dossier
  );
  const { nodes, nodeById, nodesByName, filtersByName, parseWarnings: entWarnings } = extractEntityNodes(
    parsed,
    componentByEntId,
    componentByName
  );
  const parseWarnings = entWarnings + (dossierWarning ? 1 : 0);
  const { edges, outgoingByNodeId, incomingByNodeId } = buildIoEdges(nodes, nodesByName);
  const { liveEntries, inertEntries, unreachableEntries, guards } = classifyEntriesAndGuards(
    nodes,
    nodeById,
    filtersByName,
    outgoingByNodeId,
    incomingByNodeId,
    worldSpatial
  );

  const buttonsWithClearStandPos = liveEntries.filter(
    (e) => e.interactionKind === "button_use" && e.candidateStandPositions.some((c) => c.clearBody && c.clearSight)
  ).length;
  const totalLiveButtons = liveEntries.filter((e) => e.interactionKind === "button_use").length;
  const totalLiveTriggers = liveEntries.filter((e) => e.interactionKind === "trigger_touch").length;
  const triggersWithSamplePos = liveEntries.filter(
    (e) => e.interactionKind === "trigger_touch" && e.samplePos !== null
  ).length;

  return {
    schema: IO_GRAPH_SCHEMA,
    mapName,
    stats: {
      totalEntities: nodes.length,
      worldSolidsCount: worldSolids.length,
      totalEdges: edges.length,
      liveEntriesCount: liveEntries.length,
      inertEntriesCount: inertEntries.length,
      unreachableEntriesCount: unreachableEntries.length,
      guardsCount: guards.length,
      totalLiveButtons,
      buttonsWithClearStandPos,
      buttonClearStandRatePct: totalLiveButtons
        ? round1((buttonsWithClearStandPos / totalLiveButtons) * 100)
        : 100,
      totalLiveTriggers,
      triggersWithSamplePos,
      parseWarnings,
      ...(dossierWarning ? { dossierWarning } : {}),
    },
    liveEntries,
    guards,
    inertEntries,
    unreachableEntries,
    edges,
  };
}

function normalizePos(pos) {
  if (!pos || typeof pos !== "object") return null;
  const x = Number(pos.x);
  const y = Number(pos.y);
  const z = Number(pos.z);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
    return { x, y, z };
  }
  return null;
}

function posNearGeometry(pos, geom, tolerance = 96) {
  if (!pos || !geom) return false;
  if (geom.bbox) {
    const pad = 32;
    if (
      pos.x >= geom.bbox.min.x - pad && pos.x <= geom.bbox.max.x + pad &&
      pos.y >= geom.bbox.min.y - pad && pos.y <= geom.bbox.max.y + pad &&
      pos.z >= geom.bbox.min.z - pad && pos.z <= geom.bbox.max.z + pad
    ) {
      return true;
    }
  }
  const ref = geom.origin || geom.samplePos;
  if (!ref) return false;
  return Math.hypot(pos.x - ref.x, pos.y - ref.y, pos.z - ref.z) <= tolerance;
}

function normalizeEvent(ev, idx) {
  const rawTs = ev?.ts;
  const hasTs = typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs >= 0;
  return {
    idx,
    kind: String(ev?.kind || "").toLowerCase(),
    ts: hasTs ? rawTs : null,
    entName: String(ev?.ent_name ?? ev?.entName ?? "").toLowerCase(),
    entClass: String(ev?.ent_class ?? ev?.entClass ?? "").toLowerCase(),
    entPos: normalizePos(ev?.ent_pos ?? ev?.entPos),
    input: String(ev?.input ?? "").toLowerCase(),
    activatorTeam: ev?.activator_team ?? ev?.activatorTeam ?? null,
    targetTeam: ev?.target_team ?? ev?.targetTeam ?? null,
    callerName: String(ev?.caller_name ?? ev?.callerName ?? "").toLowerCase(),
    callerClass: String(ev?.caller_class ?? ev?.callerClass ?? "").toLowerCase(),
    callerPos: normalizePos(ev?.caller_pos ?? ev?.callerPos),
    value: String(ev?.value ?? ""),
    weaponClass: String(ev?.weapon_class ?? ev?.weaponClass ?? "").toLowerCase(),
    attackerName: String(ev?.attacker_name ?? ev?.attackerName ?? "").toLowerCase(),
    attackerClass: String(ev?.attacker_class ?? ev?.attackerClass ?? "").toLowerCase(),
    inflictorName: String(ev?.inflictor_name ?? ev?.inflictorName ?? "").toLowerCase(),
    inflictorClass: String(ev?.inflictor_class ?? ev?.inflictorClass ?? "").toLowerCase(),
    inflictorPos: normalizePos(ev?.inflictor_pos ?? ev?.inflictorPos),
    entryId: ev?.entryId ? String(ev.entryId) : null,
  };
}

function matchesEntryTriggerEvent(entry, ev) {
  if (ev.entryId && ev.entryId === entry.entryId) return { matched: true, isDerivedCaller: false };
  const nameLower = (entry.targetname || "").toLowerCase();
  const clsLower = entry.classname.toLowerCase();

  if (ev.kind === "trigger_touch_attempt" && TRIGGER_ENTRY_CLASSES.has(clsLower)) {
    if (nameLower && ev.entName === nameLower && ev.entClass === clsLower) {
      return { matched: true, isDerivedCaller: false };
    }
    if (!nameLower && ev.entClass === clsLower && posNearGeometry(ev.entPos, entry)) {
      return { matched: true, isDerivedCaller: false };
    }
  }

  if (ev.kind === "accept_input") {
    const inputOk = BUTTON_CLASSES.has(clsLower)
      ? BUTTON_TRIGGER_INPUTS.has(ev.input)
      : clsLower === "game_ui"
        ? GAME_UI_TRIGGER_INPUTS.has(ev.input)
        : BREAKABLE_ENTRY_CLASSES.has(clsLower)
          ? BREAKABLE_TRIGGER_INPUTS.has(ev.input)
          : false; // trigger_* control inputs (Enable/Disable/Kill) are NOT player triggers

    if (inputOk) {
      if (nameLower && ev.entName === nameLower && ev.entClass === clsLower) {
        return { matched: true, isDerivedCaller: false };
      }
      if (!nameLower && ev.entClass === clsLower && posNearGeometry(ev.entPos, entry)) {
        return { matched: true, isDerivedCaller: false };
      }
    }

    // Derived caller evidence (e.g. trigger_once/trigger_multiple firing downstream outputs)
    if (nameLower && ev.callerName === nameLower && ev.callerClass === clsLower) {
      return { matched: true, isDerivedCaller: true };
    }
    if (!nameLower && ev.callerClass === clsLower && posNearGeometry(ev.callerPos, entry)) {
      return { matched: true, isDerivedCaller: true };
    }
  }

  if (ev.kind === "entity_take_damage") {
    if (clsLower === "trigger_hurt") {
      if (nameLower && (ev.inflictorName === nameLower || ev.attackerName === nameLower)) {
        return { matched: true, isDerivedCaller: false };
      }
      if (!nameLower && (ev.inflictorClass === "trigger_hurt" || ev.attackerClass === "trigger_hurt")) {
        if (posNearGeometry(ev.inflictorPos, entry)) return { matched: true, isDerivedCaller: false };
      }
    }
    if (BREAKABLE_ENTRY_CLASSES.has(clsLower)) {
      if (nameLower && ev.entName === nameLower) return { matched: true, isDerivedCaller: false };
      if (!nameLower && ev.entClass === clsLower && posNearGeometry(ev.entPos, entry)) {
        return { matched: true, isDerivedCaller: false };
      }
    }
  }
  if (ev.kind === "entity_removed") {
    if (BREAKABLE_ENTRY_CLASSES.has(clsLower) || clsLower === "trigger_remove") {
      if (nameLower && ev.entName === nameLower) return { matched: true, isDerivedCaller: false };
      if (!nameLower && ev.entClass === clsLower && posNearGeometry(ev.entPos, entry)) {
        return { matched: true, isDerivedCaller: false };
      }
    }
  }
  if (ev.kind === "player_teleport" && clsLower === "trigger_teleport") {
    if (nameLower && ev.entName === nameLower) return { matched: true, isDerivedCaller: false };
    if (!nameLower && ev.entClass === "trigger_teleport" && posNearGeometry(ev.entPos, entry)) {
      return { matched: true, isDerivedCaller: false };
    }
  }
  if (ev.kind === "player_push" && clsLower === "trigger_push") {
    if (nameLower && ev.entName === nameLower) return { matched: true, isDerivedCaller: false };
    if (!nameLower && ev.entClass === "trigger_push" && posNearGeometry(ev.entPos, entry)) {
      return { matched: true, isDerivedCaller: false };
    }
  }
  if (ev.kind === "player_gravity" && clsLower === "trigger_gravity") {
    if (nameLower && ev.entName === nameLower) return { matched: true, isDerivedCaller: false };
    if (!nameLower && ev.entClass === "trigger_gravity" && posNearGeometry(ev.entPos, entry)) {
      return { matched: true, isDerivedCaller: false };
    }
  }
  return { matched: false, isDerivedCaller: false };
}

function collectEntryHits(entry, events) {
  const hits = [];
  for (const ev of events) {
    const m = matchesEntryTriggerEvent(entry, ev);
    if (!m.matched) continue;
    // Do not split a single activation into duplicate hits when derived caller outputs fire right after
    if (m.isDerivedCaller && hits.length > 0) {
      const prev = hits[hits.length - 1];
      const sameBurst = (prev.ts !== null && ev.ts !== null)
        ? Math.abs(ev.ts - prev.ts) <= 0.25
        : (ev.idx - prev.idx) <= 4;
      if (sameBurst) continue;
    }
    hits.push(ev);
  }
  return hits;
}

function matchesSinkEvent(sink, entry, ev) {
  const sinkName = (sink.targetname || "").toLowerCase();
  const sinkClass = (sink.classname || "").toLowerCase();
  const sinkInput = (sink.inputLower || sink.input || "").toLowerCase();

  if (sink.kind === "implicit_trigger_effect") {
    if (sink.effect === "damage" && ev.kind === "entity_take_damage") {
      if (sinkName) return ev.inflictorName === sinkName || ev.attackerName === sinkName;
      return (ev.inflictorClass === "trigger_hurt" || ev.attackerClass === "trigger_hurt")
        && posNearGeometry(ev.inflictorPos, entry);
    }
    if (sink.effect === "damage" && entry?.isHealTrigger) {
      if (ev.kind === "player_heal") {
        if (sinkName && ev.entName) return ev.entName === sinkName;
        if (ev.entPos) return posNearGeometry(ev.entPos, entry);
        return true;
      }
      // Legacy fallback for unguarded heal triggers when player is already at full HP (no delta)
      if (ev.kind === "trigger_touch_attempt" && !entry.guardId) {
        if (sinkName) return ev.entName === sinkName;
        return ev.entClass === "trigger_hurt" && posNearGeometry(ev.entPos, entry);
      }
    }
    if (sink.effect === "teleport" && ev.kind === "player_teleport") {
      if (sinkName) return ev.entName === sinkName;
      return ev.entClass === "trigger_teleport" && posNearGeometry(ev.entPos, entry);
    }
    if (sink.effect === "push" && ev.kind === "player_push") {
      if (sinkName) return ev.entName === sinkName;
      return ev.entClass === "trigger_push" && posNearGeometry(ev.entPos, entry);
    }
    if (sink.effect === "gravity" && ev.kind === "player_gravity") {
      if (sinkName) return ev.entName === sinkName;
      return ev.entClass === "trigger_gravity" && posNearGeometry(ev.entPos, entry);
    }
    if (sink.effect === "remove" && ev.kind === "entity_removed") {
      if (sinkName) return ev.entName === sinkName;
      return posNearGeometry(ev.entPos, entry);
    }
    return false;
  }

  if (sink.kind === "activator_input") {
    return ev.kind === "accept_input" && ev.entClass === "player" && (!sinkInput || ev.input === sinkInput);
  }

  // Standard entity_input sink (evaluated strictly inside the triggering entry's causal window)
  if (ev.kind === "accept_input") {
    if (sinkName) {
      return ev.entName === sinkName && (!sinkInput || ev.input === sinkInput);
    }
    return ev.entClass === sinkClass && posNearGeometry(ev.entPos, sink) && (!sinkInput || ev.input === sinkInput);
  }
  if (ev.kind === "weapon_equip") {
    if (sinkClass === "game_player_equip") return true;
    if (sinkClass.startsWith("weapon_")) return ev.weaponClass === sinkClass;
    return false;
  }
  if (ev.kind === "entity_take_damage" && (sinkClass === "trigger_hurt" || sinkClass === "env_explosion")) {
    if (sinkName) return ev.inflictorName === sinkName || ev.attackerName === sinkName;
    return posNearGeometry(ev.inflictorPos, sink);
  }
  if (ev.kind === "entity_removed") {
    const allowsRemove = DESTRUCTIVE_INPUTS.has(sinkInput) || BREAKABLE_ENTRY_CLASSES.has(sinkClass);
    if (!allowsRemove) return false;
    if (sinkName) return ev.entName === sinkName;
    return ev.entClass === sinkClass && posNearGeometry(ev.entPos, sink);
  }
  return false;
}

/**
 * Select events inside the causal window following a specific entry trigger event.
 * Bounds by the next trigger of the same entry (if any) and `maxDelaySec + 1.5s`.
 */
function selectCausalWindowEvents(entryEv, nextSameEntryEv, allEvents, maxDelaySec, { ignoreNextCutoff = false } = {}) {
  const windowSec = Math.max(DEFAULT_CAUSAL_WINDOW_SEC, Number(maxDelaySec || 0) + 1.5);
  const endIdx = (!ignoreNextCutoff && nextSameEntryEv) ? nextSameEntryEv.idx : allEvents.length;
  const out = [];
  for (let i = entryEv.idx; i < endIdx; i++) {
    const ev = allEvents[i];
    if (entryEv.ts !== null && ev.ts !== null) {
      if (ev.ts < entryEv.ts - 0.05) continue;
      if (ev.ts > entryEv.ts + windowSec) break;
    } else if (i - entryEv.idx > 24) {
      break;
    }
    out.push(ev);
  }
  return out;
}

/**
 * Pure reconciliation engine: compare static L1 I/O graph against runtime engine trace events.
 */
export function reconcileIoCoverage(staticGraph, runtimeTrace = {}, manualWaivers = []) {
  const rawEvents = Array.isArray(runtimeTrace) ? runtimeTrace : (runtimeTrace?.events || []);
  const events = rawEvents.map((ev, idx) => normalizeEvent(ev, idx));
  const traceTruncated = Boolean(!Array.isArray(runtimeTrace) && runtimeTrace?.truncated === true);
  const traceDropped = Number(!Array.isArray(runtimeTrace) ? (runtimeTrace?.dropped || 0) : 0);

  const waiverByEntryId = new Map();
  const waiverByName = new Map();
  for (const w of manualWaivers || []) {
    const reason = String(w?.reason || "").trim();
    if (!reason) continue;
    if (w.entryId) waiverByEntryId.set(String(w.entryId), reason);
    if (w.targetname) waiverByName.set(String(w.targetname).toLowerCase(), reason);
  }

  const liveEntries = staticGraph?.liveEntries || [];
  const guards = staticGraph?.guards || [];

  const coveredEntryIds = new Set();
  const entryHitsById = new Map();
  const waivedEntries = [];
  const uncoveredEntries = [];
  const uncoveredSinks = [];
  let totalExpectedSinkGroups = 0;
  let totalCoveredSinkGroups = 0;
  let entriesReachingAnySink = 0;

  for (const entry of liveEntries) {
    const waiverReason =
      waiverByEntryId.get(entry.entryId) ||
      (entry.targetname ? waiverByName.get(entry.targetname.toLowerCase()) : null) ||
      null;

    if (waiverReason) {
      waivedEntries.push({
        entryId: entry.entryId,
        classname: entry.classname,
        targetname: entry.targetname,
        componentId: entry.componentId,
        reason: waiverReason,
      });
      continue;
    }

    const entryHits = collectEntryHits(entry, events);
    entryHitsById.set(entry.entryId, entryHits);

    if (entryHits.length === 0) {
      uncoveredEntries.push({
        entryId: entry.entryId,
        classname: entry.classname,
        targetname: entry.targetname,
        componentId: entry.componentId,
        interactionKind: entry.interactionKind,
        origin: entry.origin,
        samplePos: entry.samplePos,
        recommendedStandPos: entry.candidateStandPositions?.[0]?.pos || null,
        reason: "entry_never_triggered_in_runtime_trace",
      });
      continue;
    }

    coveredEntryIds.add(entry.entryId);

    // Collect causal-window events across all triggers of this entry
    const causalEvents = [];
    for (let h = 0; h < entryHits.length; h++) {
      const win = selectCausalWindowEvents(entryHits[h], entryHits[h + 1] || null, events, entry.maxDelaySec);
      for (const we of win) causalEvents.push(we);
    }

    const directSinks = [];
    const branchGroups = new Map();
    for (const s of entry.sinks || []) {
      if (s.branchGroupId) {
        let arr = branchGroups.get(s.branchGroupId);
        if (!arr) {
          arr = [];
          branchGroups.set(s.branchGroupId, arr);
        }
        arr.push(s);
      } else {
        directSinks.push(s);
      }
    }

    const entrySinkGroups = [
      ...directSinks.map((s) => ({ groupId: s.sinkId, sinks: [s] })),
      ...[...branchGroups.entries()].map(([gid, list]) => ({ groupId: `logic_case:${gid}`, sinks: list })),
    ];

    let entryHitAnySink = false;
    for (const grp of entrySinkGroups) {
      totalExpectedSinkGroups++;
      const hit = grp.sinks.some((s) => causalEvents.some((ev) => matchesSinkEvent(s, entry, ev)));
      if (hit) {
        totalCoveredSinkGroups++;
        entryHitAnySink = true;
      }
    }

    if (entrySinkGroups.length === 0 || entryHitAnySink) {
      entriesReachingAnySink++;
    } else {
      uncoveredSinks.push({
        entryId: entry.entryId,
        classname: entry.classname,
        targetname: entry.targetname,
        componentId: entry.componentId,
        expectedSinks: entry.sinks.map((s) => `${s.classname}:${s.targetname || "(anon)"}.${s.input || s.effect}`),
        reason: "entry_triggered_but_zero_downstream_sinks_observed_in_causal_window",
      });
    }
  }

  // Reconcile team filter guards per (guardId, entryId):
  //   - Rejected attempt MUST NOT propagate to any downstream sink in its causal window
  //   - Allowed attempt MUST propagate to >= 1 downstream sink in its causal window
  const uncoveredGuards = [];
  let totalGuardChecks = 0;
  let coveredGuardChecks = 0;
  const guardById = new Map(guards.map((gg) => [gg.guardId, gg]));

  function getEventTeam(ev) {
    const raw = ev.kind === "entity_take_damage" ? (ev.targetTeam ?? ev.activatorTeam) : ev.activatorTeam;
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  // When two anonymous trigger_* volumes occupy the exact same space with complementary team filters
  // (e.g. co-located Filter_T + Filter_CT teleport entryways), an implicit teleport/push/gravity event
  // for `teamNum` belongs to the sibling guard that explicitly allows `teamNum`, not a breach of the
  // sibling guard that rejects `teamNum`.
  function isEventOwnedByColocatedAllowedSibling(entry, ev, teamNum) {
    if (entry.targetname) return false;
    if (ev.kind !== "player_teleport" && ev.kind !== "player_push" && ev.kind !== "player_gravity") return false;
    return liveEntries.some((other) => {
      if (other.entryId === entry.entryId) return false;
      if (other.classname !== entry.classname) return false;
      if (!other.guardId || other.guardId === entry.guardId) return false;
      const og = guardById.get(other.guardId);
      if (!og) return false;
      const otherAllowsTeam = og.negated ? teamNum !== og.filterTeam : teamNum === og.filterTeam;
      if (!otherAllowsTeam) return false;
      return posNearGeometry(ev.entPos, other);
    });
  }

  for (const g of guards) {
    const guardedEntries = liveEntries.filter((e) => e.guardId === g.guardId);
    const activeGuarded = guardedEntries.filter(
      (e) =>
        !waiverByEntryId.has(e.entryId) &&
        !(e.targetname && waiverByName.has(e.targetname.toLowerCase()))
    );
    if (activeGuarded.length === 0) continue;

    for (const entry of activeGuarded) {
      totalGuardChecks++;
      const entryHits = entryHitsById.get(entry.entryId) || [];
      let sawAllowedPropagated = false;
      let sawRejectedBlocked = false;
      let guardBreached = false;

      for (let h = 0; h < entryHits.length; h++) {
        const hitEv = entryHits[h];
        if (hitEv.activatorTeam === null || hitEv.activatorTeam === undefined || hitEv.activatorTeam === "") continue;
        const teamNum = Number(hitEv.activatorTeam);
        if (!Number.isFinite(teamNum)) continue;
        const isAllowedTeam = g.negated ? teamNum !== g.filterTeam : teamNum === g.filterTeam;

        if (isAllowedTeam) {
          const win = selectCausalWindowEvents(hitEv, entryHits[h + 1] || null, events, entry.maxDelaySec);
          const propagated = (entry.sinks || []).some((s) =>
            win.some((ev) => {
              if (!matchesSinkEvent(s, entry, ev)) return false;
              const evTeam = getEventTeam(ev);
              return evTeam === null || evTeam === teamNum;
            })
          );
          if (propagated) sawAllowedPropagated = true;
        } else {
          // For rejected attempts, check both immediate window and delayed same-team breach across full delay window
          const immWin = selectCausalWindowEvents(hitEv, entryHits[h + 1] || null, events, entry.maxDelaySec);
          const fullWin = selectCausalWindowEvents(hitEv, null, events, entry.maxDelaySec, { ignoreNextCutoff: true });
          const matchesOwnBreach = (s, ev) => {
            if (!matchesSinkEvent(s, entry, ev)) return false;
            const evTeam = getEventTeam(ev);
            if (evTeam !== null && evTeam !== teamNum) return false;
            if (isEventOwnedByColocatedAllowedSibling(entry, ev, teamNum)) return false;
            return true;
          };
          const breachedImmediate = (entry.sinks || []).some((s) => immWin.some((ev) => matchesOwnBreach(s, ev)));
          const breachedDelayedSameTeam = (entry.sinks || []).some((s) =>
            fullWin.some((ev) => {
              if (!matchesOwnBreach(s, ev)) return false;
              const evTeam = getEventTeam(ev);
              return evTeam !== null && evTeam === teamNum;
            })
          );
          if (breachedImmediate || breachedDelayedSameTeam) {
            guardBreached = true;
          } else {
            sawRejectedBlocked = true;
          }
        }
      }

      if (!guardBreached && sawAllowedPropagated && sawRejectedBlocked) {
        coveredGuardChecks++;
      } else {
        const missingBranches = [];
        if (guardBreached) missingBranches.push("rejected_breached_downstream_propagated");
        if (!sawRejectedBlocked) missingBranches.push("rejected_blocked");
        if (!sawAllowedPropagated) missingBranches.push("allowed_propagated");
        uncoveredGuards.push({
          guardId: g.guardId,
          entryId: entry.entryId,
          entryName: entry.targetname || "(anon)",
          filterName: g.filterName,
          filterTeam: g.filterTeam,
          negated: g.negated,
          guardBreached,
          missingBranches,
        });
      }
    }
  }

  // Reconcile L1.5 StartDisabled precondition causal chains:
  // Any non-auto-enabled StartDisabled=1 entry with player-interactive enablerEntryIds must observe
  // either an Enable/Unlock/Toggle AcceptInput targeting the entry OR a trigger hit of >= 1 upstream
  // enabler entry BEFORE the entry itself is exercised.
  const uncoveredPreconditions = [];
  let totalPreconditionChecks = 0;
  let coveredPreconditionChecks = 0;

  function matchesEnableInputForEntry(entry, ev) {
    if (ev.kind !== "accept_input" || !ENABLE_INPUTS.has(ev.input)) return false;
    const nameLower = (entry.targetname || "").toLowerCase();
    const clsLower = (entry.classname || "").toLowerCase();
    if (nameLower && ev.entName === nameLower) return true;
    if (!nameLower && ev.entClass === clsLower && posNearGeometry(ev.entPos, entry)) return true;
    return false;
  }

  for (const entry of liveEntries) {
    if (!entry.initiallyDisabled || entry.autoEnabled) continue;
    const enablerIds = Array.isArray(entry.enablerEntryIds) ? entry.enablerEntryIds : [];
    const directEnabledBy = Array.isArray(entry.enabledBy) ? entry.enabledBy : [];
    if (enablerIds.length === 0 && directEnabledBy.length === 0) continue;
    if (
      waiverByEntryId.has(entry.entryId) ||
      (entry.targetname && waiverByName.has(entry.targetname.toLowerCase()))
    ) {
      continue;
    }

    totalPreconditionChecks++;
    const effectiveEnablerIds = enablerIds.length > 0 ? enablerIds : directEnabledBy;
    const entryHits = entryHitsById.get(entry.entryId) || [];
    if (entryHits.length === 0) {
      uncoveredPreconditions.push({
        entryId: entry.entryId,
        classname: entry.classname,
        targetname: entry.targetname,
        componentId: entry.componentId,
        enablerEntryIds: effectiveEnablerIds,
        reason: "start_disabled_entry_never_triggered",
      });
      continue;
    }

    const enableCandidates = [];
    for (const ev of events) {
      if (matchesEnableInputForEntry(entry, ev)) enableCandidates.push(ev);
    }
    for (const eid of enablerIds) {
      for (const eh of (entryHitsById.get(String(eid)) || [])) {
        enableCandidates.push(eh);
      }
    }

    const enabledBeforeHit = entryHits.some((hitEv) =>
      enableCandidates.some((enEv) => {
        if (enEv.ts !== null && hitEv.ts !== null) return enEv.ts <= hitEv.ts + 0.05;
        return enEv.idx <= hitEv.idx;
      })
    );

    if (enabledBeforeHit) {
      coveredPreconditionChecks++;
    } else {
      uncoveredPreconditions.push({
        entryId: entry.entryId,
        classname: entry.classname,
        targetname: entry.targetname,
        componentId: entry.componentId,
        enablerEntryIds: effectiveEnablerIds,
        reason: "start_disabled_triggered_without_prior_enabler",
      });
    }
  }

  const activeEntriesTotal = liveEntries.length - waivedEntries.length;
  const entryCoveragePct = activeEntriesTotal > 0
    ? round1((coveredEntryIds.size / activeEntriesTotal) * 100)
    : 100;
  const guardCoveragePct = totalGuardChecks > 0
    ? round1((coveredGuardChecks / totalGuardChecks) * 100)
    : 100;
  const preconditionCoveragePct = totalPreconditionChecks > 0
    ? round1((coveredPreconditionChecks / totalPreconditionChecks) * 100)
    : 100;
  const entrySinkReachPct = coveredEntryIds.size > 0
    ? round1((entriesReachingAnySink / coveredEntryIds.size) * 100)
    : (activeEntriesTotal === 0 ? 100 : 0);
  const sinkGroupsCoveragePct = totalExpectedSinkGroups > 0
    ? round1((totalCoveredSinkGroups / totalExpectedSinkGroups) * 100)
    : 100;

  return {
    schema: IO_COVERAGE_SCHEMA,
    ok:
      !traceTruncated &&
      uncoveredEntries.length === 0 &&
      uncoveredGuards.length === 0 &&
      uncoveredSinks.length === 0 &&
      uncoveredPreconditions.length === 0,
    summary: {
      liveEntriesTotal: liveEntries.length,
      liveEntriesWaived: waivedEntries.length,
      liveEntriesActive: activeEntriesTotal,
      liveEntriesCovered: coveredEntryIds.size,
      guardsTotal: totalGuardChecks,
      guardsCovered: coveredGuardChecks,
      preconditionsTotal: totalPreconditionChecks,
      preconditionsCovered: coveredPreconditionChecks,
      entriesReachingAnySink,
      sinkGroupsTotal: totalExpectedSinkGroups,
      sinkGroupsCovered: totalCoveredSinkGroups,
      entryCoveragePct,
      guardCoveragePct,
      preconditionCoveragePct,
      entrySinkReachPct,
      sinkCoveragePct: entrySinkReachPct,
      sinkGroupsCoveragePct,
      runtimeEventCount: events.length,
      traceTruncated,
      traceDropped,
    },
    uncoveredEntries,
    uncoveredGuards,
    uncoveredSinks,
    uncoveredPreconditions,
    waivedEntries,
  };
}

/**
 * Build a grouped, state-machine-oriented E2E Playbook Blueprint from a VMF.
 * Surfaces StartDisabled=1 enabler chains, team guards, heal/physics-only triggers,
 * and direct I/O connections per component so an AI writes real playbooks instead of flat entry sweeps.
 */
export function buildPlaybookBlueprint(vmfInput, { mapName = "map" } = {}) {
  const buf = toVmfBuffer(vmfInput);
  const dossier = buildMapMechanismDossier(buf, { mapName });
  const ioGraph = buildMapIoGraph(buf, { mapName, includeDossierMapping: true, dossier });

  const entriesByComp = new Map();
  const unmappedEntries = [];
  for (const e of ioGraph.liveEntries || []) {
    if (e.componentId) {
      if (!entriesByComp.has(e.componentId)) entriesByComp.set(e.componentId, []);
      entriesByComp.get(e.componentId).push(e);
    } else {
      unmappedEntries.push(e);
    }
  }

  const entryById = new Map((ioGraph.liveEntries || []).map((e) => [String(e.entryId), e]));
  const guardById = new Map((ioGraph.guards || []).map((g) => [g.guardId, g]));

  const formatEntryBrief = (e) => {
    const stand = e.candidateStandPositions?.[0]?.pos || null;
    const guard = e.guardId ? guardById.get(e.guardId) : null;
    return {
      entryId: e.entryId,
      classname: e.classname,
      targetname: e.targetname || "(anon)",
      componentId: e.componentId || null,
      interactionKind: e.interactionKind,
      initiallyDisabled: Boolean(e.initiallyDisabled),
      autoEnabled: Boolean(e.autoEnabled),
      enablerEntryIds: e.enablerEntryIds || [],
      enablerNames: (e.enablerEntryIds || []).map((id) => {
        const src = entryById.get(String(id));
        return src ? `#${id}:${src.targetname || src.classname}` : `#${id}`;
      }),
      enabledByDetails: e.enabledByDetails || [],
      isHealTrigger: Boolean(e.isHealTrigger),
      isPhysicsOnlyTrigger: Boolean(e.isPhysicsOnlyTrigger),
      damage: e.damage ?? null,
      spawnflags: e.spawnflags ?? 0,
      parentname: e.parentname || null,
      guard: guard
        ? { guardId: guard.guardId, filterName: guard.filterName, filterTeam: guard.filterTeam, negated: guard.negated }
        : null,
      standPos: stand,
      samplePos: e.samplePos || e.origin || null,
      maxDelaySec: e.maxDelaySec || 0,
      directConnections: (e.directConnections || []).slice(0, 5),
      sinkPreview: (e.sinks || []).slice(0, 5).map((s) => `${s.classname}:${s.targetname || "(anon)"}.${s.input || s.effect}`),
    };
  };

  const components = (dossier.summary || []).map((c) => {
    const entries = (entriesByComp.get(c.componentId) || []).map(formatEntryBrief);
    const preconditions = entries.filter((e) => e.initiallyDisabled && !e.autoEnabled && e.enablerEntryIds.length > 0);
    const guards = entries.filter((e) => e.guard !== null);
    const healTriggers = entries.filter((e) => e.isHealTrigger);
    const physicsOnlyTriggers = entries.filter((e) => e.isPhysicsOnlyTrigger);
    return {
      componentId: c.componentId,
      archetype: c.archetype,
      label: c.label,
      centroid: c.centroid,
      counts: c.counts,
      features: c.features || [],
      maxIoDelaySec: c.maxIoDelaySec || 0,
      sampleNames: c.sampleNames || [],
      entries,
      preconditionCount: preconditions.length,
      guardCount: guards.length,
      healTriggerCount: healTriggers.length,
      physicsOnlyCount: physicsOnlyTriggers.length,
    };
  });

  const preconditionChecklist = (ioGraph.liveEntries || [])
    .filter((e) => e.initiallyDisabled && !e.autoEnabled && (e.enablerEntryIds || []).length > 0)
    .map((e) => ({
      entryId: e.entryId,
      componentId: e.componentId || null,
      classname: e.classname,
      targetname: e.targetname || "(anon)",
      enablerEntryIds: e.enablerEntryIds,
      enablerNames: e.enablerEntryIds.map((id) => {
        const src = entryById.get(String(id));
        return src ? `#${id}:${src.targetname || src.classname}` : `#${id}`;
      }),
    }));

  return {
    schema: "source1-playbook-blueprint-v1",
    map: mapName,
    stats: {
      componentCount: components.length,
      liveEntriesCount: (ioGraph.liveEntries || []).length,
      unmappedLiveEntriesCount: unmappedEntries.length,
      guardsCount: (ioGraph.guards || []).length,
      preconditionsCount: preconditionChecklist.length,
      healTriggersCount: (ioGraph.liveEntries || []).filter((e) => e.isHealTrigger).length,
      physicsOnlyTriggersCount: (ioGraph.liveEntries || []).filter((e) => e.isPhysicsOnlyTrigger).length,
    },
    components,
    unmappedEntries: unmappedEntries.map(formatEntryBrief),
    preconditionChecklist,
    guards: ioGraph.guards || [],
  };
}

export function formatPlaybookBlueprint(blueprint) {
  const s = blueprint.stats;
  const lines = [
    `=== E2E Playbook Blueprint: ${blueprint.map} ===`,
    `components=${s.componentCount} | liveEntries=${s.liveEntriesCount} (unmapped=${s.unmappedLiveEntriesCount}) | StartDisabledPreconditions=${s.preconditionsCount} | teamGuards=${s.guardsCount} | healTriggers=${s.healTriggersCount} | physicsOnly=${s.physicsOnlyTriggersCount}`,
    "",
  ];

  for (const c of blueprint.components) {
    const pos = c.centroid ? `(${Math.round(c.centroid.x)},${Math.round(c.centroid.y)},${Math.round(c.centroid.z)})` : "(?)";
    const flags = [];
    if (c.preconditionCount > 0) flags.push(`PRECOND=${c.preconditionCount}`);
    if (c.guardCount > 0) flags.push(`GUARD=${c.guardCount}`);
    if (c.healTriggerCount > 0) flags.push(`HEAL=${c.healTriggerCount}`);
    if (c.physicsOnlyCount > 0) flags.push(`PHYS_ONLY=${c.physicsOnlyCount}`);
    if (c.features.length > 0) flags.push(...c.features);
    lines.push(
      `[${c.componentId}] ${c.archetype} | ${c.label} | pos=${pos} | entries=${c.entries.length}${flags.length ? ` | ${flags.join(", ")}` : ""}`
    );
    for (const e of c.entries) {
      const tags = [];
      if (e.initiallyDisabled) {
        tags.push(
          e.autoEnabled
            ? "StartDisabled(auto)"
            : `StartDisabled(enabledBy:${e.enablerNames.join(",") || "direct"})`
        );
      }
      if (e.isHealTrigger) tags.push(`HEAL(dmg=${e.damage})`);
      if (e.isPhysicsOnlyTrigger) tags.push(`PHYSICS_ONLY(sf=${e.spawnflags})`);
      if (e.guard) tags.push(`GUARD(${e.guard.filterName}:team=${e.guard.filterTeam}${e.guard.negated ? ",neg" : ""})`);
      if (e.parentname) tags.push(`parent=${e.parentname}`);
      const coord = e.standPos
        ? `stand=(${e.standPos.x},${e.standPos.y},${e.standPos.z})`
        : e.samplePos
          ? `sample=(${e.samplePos.x},${e.samplePos.y},${e.samplePos.z})`
          : "";
      const connStr = e.directConnections.length > 0
        ? ` io=[${e.directConnections.slice(0, 3).map((x) => `${x.output}->${x.target}.${x.input}${x.delay ? `(+${x.delay}s)` : ""}`).join("; ")}]`
        : (e.sinkPreview.length > 0 ? ` sinks=[${e.sinkPreview.slice(0, 2).join("; ")}]` : "");
      lines.push(
        `  - #${e.entryId} ${e.classname} "${e.targetname}" ${coord}${tags.length ? ` [${tags.join(" | ")}]` : ""}${connStr}`
      );
    }
  }

  if (blueprint.unmappedEntries.length > 0) {
    lines.push("", `=== Unmapped Live Entries (${blueprint.unmappedEntries.length}) ===`);
    for (const e of blueprint.unmappedEntries) {
      const tags = [];
      if (e.initiallyDisabled) tags.push(`StartDisabled(enabledBy:${e.enablerNames.join(",") || "auto"})`);
      if (e.isHealTrigger) tags.push(`HEAL(dmg=${e.damage})`);
      if (e.isPhysicsOnlyTrigger) tags.push(`PHYSICS_ONLY(sf=${e.spawnflags})`);
      if (e.guard) tags.push(`GUARD(${e.guard.filterName}:team=${e.guard.filterTeam})`);
      const coord = e.standPos
        ? `stand=(${e.standPos.x},${e.standPos.y},${e.standPos.z})`
        : e.samplePos
          ? `sample=(${e.samplePos.x},${e.samplePos.y},${e.samplePos.z})`
          : "";
      lines.push(`  - #${e.entryId} ${e.classname} "${e.targetname}" ${coord}${tags.length ? ` [${tags.join(" | ")}]` : ""}`);
    }
  }

  if (blueprint.preconditionChecklist.length > 0) {
    lines.push("", `=== Mandatory StartDisabled=1 Precondition Chains (${blueprint.preconditionChecklist.length}) ===`);
    for (const p of blueprint.preconditionChecklist) {
      lines.push(`  - #${p.entryId} (${p.componentId || "unmapped"}) ${p.classname} "${p.targetname}" <- MUST unlock via [${p.enablerNames.join(", ")}] BEFORE testing`);
    }
  }

  return lines.join("\n");
}

/**
 * Validate a structured `e2e-playbook-plan.json` (schema `ai-hammer-e2e-playbook-plan-v1`)
 * against the map's mechanism dossier and L1 I/O graph.
 */
function containsEntityId(text, rawId) {
  const id = String(rawId || "").trim();
  if (!id || !text) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^0-9A-Za-z_])#?${escaped}(?:$|[^0-9A-Za-z_])`).test(String(text));
}

function containsTargetnameToken(text, rawName) {
  const name = String(rawName || "").trim().toLowerCase();
  if (!name || !text) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^0-9a-z_])${escaped}(?:$|[^0-9a-z_])`, "i").test(String(text));
}

export function validatePlaybookPlan({
  plan,
  dossier,
  ioGraph,
  deadLeftovers = [],
  expectedMapName = null,
  maxUncoupledDistU = MAX_UNCOUPLED_MERGE_DIST_U,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { ok: false, errors: ["Plan must be a JSON object"], warnings, stats: null };
  }
  if (String(plan.schema || "").trim() !== PLAYBOOK_PLAN_SCHEMA) {
    errors.push(`Plan schema must be '${PLAYBOOK_PLAN_SCHEMA}' (got '${plan.schema ?? ""}')`);
  }
  if (expectedMapName) {
    const planMap = String(plan.map || "").trim();
    if (!planMap || planMap.toLowerCase() !== String(expectedMapName).trim().toLowerCase()) {
      errors.push(`Plan map mismatch: expected '${expectedMapName}', got '${plan.map ?? ""}'`);
    }
  }
  const playbooks = Array.isArray(plan.playbooks) ? plan.playbooks : [];
  if (playbooks.length === 0) {
    errors.push("Plan must declare a non-empty playbooks[] array");
  }

  const summaryById = new Map((dossier?.summary || []).map((c) => [c.componentId, c]));
  const deadSet = new Set(
    (deadLeftovers || []).map((d) => String(typeof d === "string" ? d : d?.componentId || "").trim()).filter(Boolean)
  );
  // Fail-Closed: plan.deadLeftovers CANNOT self-exempt live components absent from objective integrity-triage deadLeftovers
  for (const s of (Array.isArray(plan.deadLeftovers) ? plan.deadLeftovers : [])) {
    const cid = String(typeof s === "string" ? s : s?.componentId || "").trim();
    if (cid && !deadSet.has(cid)) {
      errors.push(
        `Plan declares unverified deadLeftover componentId '${cid}' not present in objective integrity-triage.json`
      );
    }
  }

  // Build component-level undirected adjacency from I/O edges so genuinely coupled components can merge cleanly
  const entryById = new Map((ioGraph?.liveEntries || []).map((e) => [String(e.entryId), e]));
  const compByNodeId = new Map();
  for (const [cid, det] of Object.entries(dossier?.detailsById || {})) {
    for (const m of det?.members || []) {
      if (m?.id) compByNodeId.set(String(m.id), cid);
    }
  }
  const compAdj = new Map();
  const addCompEdge = (a, b) => {
    if (!a || !b || a === b) return;
    if (!compAdj.has(a)) compAdj.set(a, new Set());
    if (!compAdj.has(b)) compAdj.set(b, new Set());
    compAdj.get(a).add(b);
    compAdj.get(b).add(a);
  };
  for (const e of (ioGraph?.liveEntries || [])) {
    if (!e.componentId) continue;
    for (const eid of (e.enablerEntryIds || [])) {
      const src = entryById.get(String(eid));
      if (src?.componentId) addCompEdge(e.componentId, src.componentId);
    }
    for (const s of (e.sinks || [])) {
      const targetId = s?.nodeId ?? s?.targetId;
      const targetComp = targetId
        ? (entryById.get(String(targetId))?.componentId || compByNodeId.get(String(targetId)) || null)
        : null;
      if (targetComp) addCompEdge(e.componentId, targetComp);
    }
  }

  const seenIds = new Set();
  const coveredComponents = new Set();
  const compToPlaybooks = new Map();
  let multiCompCount = 0;

  for (let i = 0; i < playbooks.length; i++) {
    const pb = playbooks[i];
    const pid = String(pb?.id || "").trim();
    if (!pid) {
      errors.push(`playbooks[${i}] missing non-empty id`);
      continue;
    }
    if (seenIds.has(pid)) {
      errors.push(`Duplicate playbook id '${pid}' in plan`);
    }
    seenIds.add(pid);

    if (!String(pb?.name || "").trim()) {
      errors.push(`Playbook '${pid}' missing non-empty name`);
    }
    if (!String(pb?.roomOrUnit || "").trim()) {
      errors.push(`Playbook '${pid}' missing non-empty roomOrUnit (must identify the independent room/minigame)`);
    }
    const phases = Array.isArray(pb?.stateMachinePhases) ? pb.stateMachinePhases.filter((x) => String(x || "").trim()) : [];
    if (phases.length === 0) {
      errors.push(`Playbook '${pid}' missing non-empty stateMachinePhases[]`);
    }

    const cids = Array.isArray(pb?.componentIds)
      ? [...new Set(pb.componentIds.map((x) => String(x || "").trim()).filter(Boolean))]
      : [];
    for (const cid of cids) {
      if (!summaryById.has(cid)) {
        errors.push(`Playbook '${pid}' references unknown componentId '${cid}'`);
      } else {
        coveredComponents.add(cid);
        if (!compToPlaybooks.has(cid)) compToPlaybooks.set(cid, []);
        compToPlaybooks.get(cid).push(pb);
      }
    }

    if (cids.length > 1) {
      multiCompCount++;
      let maxDist = 0;
      let anyUncoupledFarPair = false;
      for (let a = 0; a < cids.length; a++) {
        for (let b = a + 1; b < cids.length; b++) {
          const ca = summaryById.get(cids[a]);
          const cb = summaryById.get(cids[b]);
          const coupled = Boolean(compAdj.get(cids[a])?.has(cids[b]));
          if (coupled) continue;
          if (ca?.centroid && cb?.centroid) {
            const d = Math.hypot(
              ca.centroid.x - cb.centroid.x,
              ca.centroid.y - cb.centroid.y,
              ca.centroid.z - cb.centroid.z
            );
            if (d > maxDist) maxDist = d;
            if (d > maxUncoupledDistU) anyUncoupledFarPair = true;
          }
        }
      }
      if (anyUncoupledFarPair && !String(pb?.mergeReason || "").trim()) {
        errors.push(
          `Playbook '${pid}' merges uncoupled components [${cids.join(",")}] spanning ${Math.round(maxDist)}u (> ${maxUncoupledDistU}u) without mergeReason — split into independent units or justify`
        );
      }
    }
  }

  const allLiveComponents = (dossier?.summary || [])
    .map((c) => c.componentId)
    .filter((cid) => !deadSet.has(cid));
  const uncoveredComponents = allLiveComponents.filter((cid) => !coveredComponents.has(cid));
  if (uncoveredComponents.length > 0) {
    errors.push(`Plan leaves ${uncoveredComponents.length} live component(s) uncovered: ${uncoveredComponents.slice(0, 8).join(", ")}`);
  }

  // Validate preDeclaredWaivers (Fail-Closed: require non-empty reason and valid entryId or targetname)
  const waivedEntryIds = new Set();
  const waivedNames = new Set();
  for (let i = 0; i < (Array.isArray(plan.preDeclaredWaivers) ? plan.preDeclaredWaivers.length : 0); i++) {
    const w = plan.preDeclaredWaivers[i];
    const wid = String(w?.entryId || "").trim();
    const wname = String(w?.targetname || "").trim().toLowerCase();
    const wreason = String(w?.reason || "").trim();
    if (!wid && !wname) {
      errors.push(`plan.preDeclaredWaivers[${i}] must specify entryId or targetname`);
      continue;
    }
    if (!wreason) {
      errors.push(`plan.preDeclaredWaivers[${i}] ('${wid || wname}') is missing a non-empty reason`);
      continue;
    }
    if (wid) waivedEntryIds.add(wid);
    if (wname) waivedNames.add(wname);
  }

  // Verify every non-auto StartDisabled=1 entry with enablers is acknowledged in its playbook's preconditions
  const missingPreconditions = [];
  for (const e of (ioGraph?.liveEntries || [])) {
    if (!e.initiallyDisabled || e.autoEnabled) continue;
    const enablerIds = Array.isArray(e.enablerEntryIds) ? e.enablerEntryIds.map(String) : [];
    const directIds = Array.isArray(e.enabledBy) ? e.enabledBy.map(String) : [];
    const effectiveEnablers = enablerIds.length > 0 ? enablerIds : directIds;
    if (effectiveEnablers.length === 0) continue;
    if (waivedEntryIds.has(String(e.entryId))) continue;
    if (e.targetname && waivedNames.has(e.targetname.toLowerCase())) continue;
    if (e.componentId && deadSet.has(e.componentId)) continue;

    const candidatePlaybooks = e.componentId ? (compToPlaybooks.get(e.componentId) || []) : playbooks;
    const acknowledged = candidatePlaybooks.some((pb) => {
      const preList = Array.isArray(pb.preconditions) ? pb.preconditions : [];
      if (preList.some((p) => {
        if (p && typeof p === "object") {
          const peid = String(p.entryId || "").trim();
          const pen = String(p.enablerEntryId || "").trim();
          if (peid && peid === String(e.entryId)) return true;
          if (pen && effectiveEnablers.includes(pen)) return true;
        }
        const text = typeof p === "string" ? p : JSON.stringify(p);
        return containsEntityId(text, e.entryId)
          || containsTargetnameToken(text, e.targetname)
          || effectiveEnablers.some((eid) => containsEntityId(text, eid));
      })) {
        return true;
      }
      const phasesText = (Array.isArray(pb.stateMachinePhases) ? pb.stateMachinePhases : []).join(" ");
      return effectiveEnablers.some((eid) => {
        const src = entryById.get(eid);
        return containsEntityId(phasesText, eid) || containsTargetnameToken(phasesText, src?.targetname);
      });
    });

    if (!acknowledged) {
      missingPreconditions.push({
        entryId: e.entryId,
        componentId: e.componentId || null,
        targetname: e.targetname || "(anon)",
        enablerEntryIds: effectiveEnablers,
      });
    }
  }
  if (missingPreconditions.length > 0) {
    const preview = missingPreconditions
      .slice(0, 5)
      .map((p) => `#${p.entryId}(${p.targetname}<-${p.enablerEntryIds.join("/")})`)
      .join(", ");
    errors.push(
      `Plan omits ${missingPreconditions.length} StartDisabled=1 precondition chain(s): ${preview}`
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      playbooksCount: playbooks.length,
      multiComponentPlaybooks: multiCompCount,
      totalLiveComponents: allLiveComponents.length,
      coveredLiveComponents: allLiveComponents.length - uncoveredComponents.length,
      missingPreconditionsCount: missingPreconditions.length,
    },
  };
}
