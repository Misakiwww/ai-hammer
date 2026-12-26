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

function buildDossierComponentMap(buf, mapName, includeDossierMapping) {
  const componentByEntId = new Map();
  const componentByName = new Map();
  let dossierWarning = null;
  if (!includeDossierMapping) {
    return { componentByEntId, componentByName, dossierWarning };
  }
  try {
    const dossier = buildMapMechanismDossier(buf, { mapName });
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

    const incoming = incomingByNodeId.get(node.id) || [];
    const enabledBy = incoming
      .filter((e) => ENABLE_INPUTS.has(e.inputLower))
      .map((e) => e.fromId);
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

    liveEntries.push({
      entryId: node.id,
      classname: node.classname,
      targetname: node.targetname,
      componentId: node.componentId,
      interactionKind,
      initiallyDisabled: node.startDisabled,
      enabledBy,
      filtername: node.filtername || null,
      guardId,
      origin: node.origin,
      bbox: node.bbox,
      samplePos,
      solidCount: node.solidCount,
      maxDelaySec,
      candidateStandPositions,
      sinks,
    });
  }

  return { liveEntries, inertEntries, unreachableEntries, guards: [...guardMap.values()] };
}

/**
 * Build the L1 zero-business-assumption Entity I/O Control Flow Graph from a VMF.
 */
export function buildMapIoGraph(vmfInput, { mapName = "map", includeDossierMapping = true } = {}) {
  const buf = vmfInput instanceof Uint8Array ? vmfInput : Buffer.from(String(vmfInput ?? ""), "utf8");
  const parsed = parseVmf(buf);

  const { worldSolids, worldSpatial } = extractWorldSpatialIndex(parsed);
  const { componentByEntId, componentByName, dossierWarning } = buildDossierComponentMap(
    buf,
    mapName,
    includeDossierMapping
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

  const activeEntriesTotal = liveEntries.length - waivedEntries.length;
  const entryCoveragePct = activeEntriesTotal > 0
    ? round1((coveredEntryIds.size / activeEntriesTotal) * 100)
    : 100;
  const guardCoveragePct = totalGuardChecks > 0
    ? round1((coveredGuardChecks / totalGuardChecks) * 100)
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
      uncoveredSinks.length === 0,
    summary: {
      liveEntriesTotal: liveEntries.length,
      liveEntriesWaived: waivedEntries.length,
      liveEntriesActive: activeEntriesTotal,
      liveEntriesCovered: coveredEntryIds.size,
      guardsTotal: totalGuardChecks,
      guardsCovered: coveredGuardChecks,
      entriesReachingAnySink,
      sinkGroupsTotal: totalExpectedSinkGroups,
      sinkGroupsCovered: totalCoveredSinkGroups,
      entryCoveragePct,
      guardCoveragePct,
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
    waivedEntries,
  };
}
