/**
 * AI-Hammer — the 18 orthogonal AI-first command verbs (Phase 3, HB-047).
 *
 * This module is the *software's* interface, not a bag of helpers. Every one of
 * the nine `src/core/*` kernels is reachable through exactly one verb here, each
 * with a strict input schema, a one-line example and a self-healing failure
 * shape. An agent that has never seen this repository can read
 * `getCommandHelp()` and drive a whole map.
 *
 * Design rules the file keeps:
 *
 *  1. **Nothing is inferred.** Every command takes explicit ids, tags or
 *     descriptors. There is no "current selection" and no ambient state, because
 *     an AI has no mouse to establish one.
 *  2. **Failures are data, never stack traces.** A refusal becomes
 *     `{ok:false, code, message, field?, expected?, suggestions[], autoFixCommand?}`
 *     where `suggestions` names the legal values and `autoFixCommand` names the
 *     command that re-establishes the missing precondition.
 *  3. **The kernel owns the truth.** A handler validates only what the kernel
 *     cannot: shape, required keys, legal discriminant values. Geometry, plane legality,
 *     ID allocation and VMF splicing stay in `src/core`.
 *
 * Mutation is expressed by the *result*, not by trust: a command that returns
 * `{document}` replaces the session document, one that returns `{bytes}`
 * re-loads it, and one that only reports leaves it alone. See
 * `HammerSession.exec`.
 */
import {MapDocument} from "../core/document.mjs";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {basename, dirname, join} from "node:path";
import * as geometryKernel from "../core/geometry.mjs";
import * as surfaceKernel from "../core/surface.mjs";
import * as entitiesKernel from "../core/entities.mjs";
import * as organizationKernel from "../core/organization.mjs";
import * as inspectorKernel from "../core/inspector.mjs";
import * as compilerKernel from "../core/compiler.mjs";
import * as viewportKernel from "../core/viewport.mjs";
import {inspectLargeMapPerf, verifyModificationContract} from "../large-map-contract.mjs";
import {analyzeBspPvs5Dim, diffBspProfiles} from "../bsp-pvs-analyzer.mjs";
import {auditSpatialIntegrity} from "../spatial-integrity-audit.mjs";
import {renderBspVisualDiff} from "../source-bsp-visual-diff.mjs";
import {cropVmfToCordon, compileCordonRegion} from "../cordon-compile-bridge.mjs";
import * as mapRootOptimizer from "../map-root-optimizer.mjs";
import {
  auditGmaAssets,
  optimizeVmtText,
  downscaleDxtVtfByMipStrip,
  recompressUncompressedVtfToDxt,
  repairCompatAssetDirectory,
} from "../asset-vmt-vtf-lod.mjs";
import {decompileBspToVmf} from "../source-bsp-decompile.mjs";
import {auditBranchCompatibility, migrateVmfCompatibility} from "../source-compat-migrator.mjs";
import {
  analyzeMapMechanisms,
  repairMinigameMechanisms,
  generateGmodLuaBridge,
} from "../source-minigame-engine.mjs";
import {
  indexAssetSources,
  queryAssetIndex,
  exportDependencyBundle,
} from "../asset-corpus-indexer.mjs";
import {
  clusterMapBuildings,
  extractVmfPrefab,
  placeVmfPrefab,
  extractEntityTemplates,
} from "../vmf-prefab-engine.mjs";
import {discoverGameConfig, runDoctor} from "./game-config.mjs";

export const COMMAND_SCHEMA = "ai-hammer-ai-commands-hb047b-v1";

/** A refusal that carries the repair, not just the reason. */
export class CommandError extends Error {
  constructor(code, message, {field = null, expected = null, suggestions = null,
    autoFixCommand = null} = {}) {
    super(message);
    this.name = "CommandError";
    this.code = code;
    this.field = field;
    this.expected = expected;
    this.suggestions = suggestions ?? [];
    this.autoFixCommand = autoFixCommand;
  }
}

/* ------------------------------------------------------------------ */
/* validation: a small, explicit JSON-Schema subset                     */
/* ------------------------------------------------------------------ */

const TYPE_NAME = {object: "object", string: "string", number: "number",
  integer: "integer", boolean: "boolean", array: "array"};

function received(value) {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array(" + value.length + ")";
  return typeof value;
}

function matchesType(type, value) {
  switch (type) {
    case "object": return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    default: return true;
  }
}

/** Collect problems depth-first; the first one is the most actionable. */
function collect(schema, value, path, problems) {
  if (!schema || problems.length) return;
  if (schema.const !== undefined && value !== schema.const) {
    problems.push({path, expected: "const " + JSON.stringify(schema.const),
      received: value});
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    problems.push({path, expected: "one of " + schema.enum.map((item) =>
      JSON.stringify(item)).join(", "), received: value});
    return;
  }
  const type = schema.type;
  if (type && !matchesType(type, value)) {
    problems.push({path, expected: TYPE_NAME[type] ?? type, received: received(value)});
    return;
  }
  if (type === "object") {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) {
        problems.push({path: path + "." + key, expected: "required", received: "missing"});
        return;
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      if (properties[key]) collect(properties[key], entry, path + "." + key, problems);
      else if (schema.additionalProperties === false) {
        problems.push({path: path + "." + key, expected: "no such parameter",
          received: Object.keys(properties).join(", ") || "none"});
        return;
      }
      if (problems.length) return;
    }
  }
  if (type === "array") {
    if (schema.minItems != null && value.length < schema.minItems) {
      problems.push({path, expected: "at least " + schema.minItems + " items",
        received: value.length});
      return;
    }
    if (schema.maxItems != null && value.length > schema.maxItems) {
      problems.push({path, expected: "at most " + schema.maxItems + " items",
        received: value.length});
      return;
    }
    if (schema.items) {
      for (let index = 0; index < value.length; index += 1) {
        collect(schema.items, value[index], path + "[" + index + "]", problems);
        if (problems.length) return;
      }
    }
  }
  if (type === "string") {
    if (schema.minLength != null && value.length < schema.minLength) {
      problems.push({path, expected: "at least " + schema.minLength + " characters",
        received: value.length});
      return;
    }
    if (schema.maxLength != null && value.length > schema.maxLength) {
      problems.push({path, expected: "at most " + schema.maxLength + " characters",
        received: value.length});
      return;
    }
  }
  if (type === "number" || type === "integer") {
    if (schema.minimum != null && value < schema.minimum) {
      problems.push({path, expected: ">= " + schema.minimum, received: value});
      return;
    }
    if (schema.maximum != null && value > schema.maximum) {
      problems.push({path, expected: "<= " + schema.maximum, received: value});
    }
  }
}

const vec3 = Object.freeze({type: "array", items: Object.freeze({type: "number"}),
  minItems: 3, maxItems: 3});

/** Reused by every command that takes a brush or room box. */
const BOUNDS = Object.freeze({type: "object", additionalProperties: false,
  required: Object.freeze(["min", "max"]),
  properties: Object.freeze({min: vec3, max: vec3})});

/* ------------------------------------------------------------------ */
/* command descriptors                                                  */
/* ------------------------------------------------------------------ */

const registry = new Map();

function define(command) {
  if (typeof command.name !== "string" || !command.name.includes(".")) {
    throw new Error("A command name must be dotted, e.g. geo.primitive");
  }
  if (registry.has(command.name)) throw new Error("Duplicate command " + command.name);
  registry.set(command.name, Object.freeze({
    mutates: false, inputSchema: Object.freeze({type: "object",
      properties: Object.freeze({})}), example: Object.freeze({}), ...command}));
}

const sessionOf = (session) => {
  if (!session || typeof session.docText !== "function") {
    throw new CommandError("SESSION_MISSING",
      "No map is open. Create or open one first.", {
        suggestions: ["ai_hammer_session {\"action\":\"create\"}",
          "ai_hammer_session {\"action\":\"open\",\"vmf\":\"<path>\"}"],
        autoFixCommand: "ai_hammer_session {\"action\":\"create\"}"});
  }
  return session;
};

/* ------------------------------------------------------------------ */
/* 1. doc.info                                                          */
/* ------------------------------------------------------------------ */

define({
  name: "doc.info",
  title: "Document status",
  summary: "Brush/entity/material counts, bounds, ids, revision, undo depth and session paths.",
  inputSchema: {type: "object", additionalProperties: false, properties: {}},
  example: {},
  handler: (session) => {
    const open = sessionOf(session);
    // The kernel document is replaced whenever a command returns a rebuilt
    // document or fresh bytes, so its own `revision`/`undoDepth` restart at zero
    // even though the session's history did not. Report the session's values:
    // they are the ones an agent can act on.
    const info = open.doc.info();
    return {schema: COMMAND_SCHEMA,
      info: {...info, revision: open.revision, dirty: open.dirty,
        undoDepth: open.undoDepth, redoDepth: open.redoDepth,
        checkpoints: open.checkpointNames(),
        doc: {docId: info.docId, byteLength: info.byteLength, sha256: info.sha256}},
      session: open.status()};
  }
});

/* ------------------------------------------------------------------ */
/* 2. doc.checkpoint                                                    */
/* ------------------------------------------------------------------ */

define({
  name: "doc.checkpoint",
  title: "Checkpoint / rollback",
  summary: "Name the current byte state, or roll the map back to a named checkpoint. Rollback is an undoable edit.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["label"],
    properties: {label: {type: "string", minLength: 1, maxLength: 80},
      restore: {type: "boolean"}}},
  example: {label: "before-lighting", restore: false},
  handler: (session, params) => {
    const open = sessionOf(session);
    const result = params.restore === true
      ? open.restoreCheckpoint(params.label)
      : open.checkpoint(params.label);
    return {schema: COMMAND_SCHEMA, checkpoint: result,
      checkpoints: open.checkpointNames()};
  }
});

/* ------------------------------------------------------------------ */
/* 3. assets.materials                                                  */
/* ------------------------------------------------------------------ */

define({
  name: "assets.materials",
  title: "Search materials",
  summary: "Search installed VMT names with decoded pixel statistics; optionally list the curated modern palettes.",
  inputSchema: {type: "object", additionalProperties: false,
    properties: {op: {type: "string", enum: ["search", "corpus_index", "corpus_query", "corpus_export", "audit_gma", "optimize_vmt", "optimize_vtf", "repair_compat_assets"]},
      query: {type: "string", maxLength: 120},
      category: {type: "string", maxLength: 120},
      cleanOnly: {type: "boolean"},
      maxResults: {type: "integer", minimum: 1, maximum: 64},
      palettes: {type: "boolean"},
      sources: {type: "array", items: {type: "object"}},
      corpusPath: {type: "string", minLength: 5, maxLength: 400},
      kind: {type: "string", enum: ["material", "model"]},
      tags: {type: "array", items: {type: "string", minLength: 1}},
      sourceId: {type: "string", maxLength: 120},
      supportsStaticProp: {type: "boolean"},
      dependencies: {type: "object"},
      outDir: {type: "string", minLength: 1, maxLength: 400},
      preferredSources: {type: "array", items: {type: "string", minLength: 1}},
      optimizeVtf: {type: "boolean"},
      vtfMaxDim: {type: "integer", minimum: 64, maximum: 4096},
      gmaPath: {type: "string", minLength: 5, maxLength: 400},
      relPath: {type: "string", minLength: 1, maxLength: 260},
      vmtText: {type: "string", minLength: 1},
      vmtOptions: {type: "object"},
      vtfPath: {type: "string", minLength: 5, maxLength: 400},
      outPath: {type: "string", minLength: 5, maxLength: 400},
      vtfMode: {type: "string", enum: ["mip_strip", "recompress_dxt"]},
      assetDir: {type: "string", minLength: 1, maxLength: 400},
      targetMapName: {type: "string", maxLength: 120},
      stripOrphanModelFragments: {type: "boolean"},
      dryRun: {type: "boolean"}}},
  example: {query: "plaster", cleanOnly: true, maxResults: 6},
  handler: (session, params) => {
    const open = sessionOf(session);
    if (params.op === "repair_compat_assets") {
      if (!params.assetDir || !existsSync(open.resolvePath(params.assetDir))) {
        throw new CommandError("ASSET_DIR_MISSING", "assets.materials repair_compat_assets requires an existing assetDir", {
          field: "params.assetDir", expected: "an existing extracted asset directory"});
      }
      return {schema: COMMAND_SCHEMA, compatAssetRepair: repairCompatAssetDirectory(open.resolvePath(params.assetDir), {
        targetMapName: params.targetMapName ?? null,
        stripOrphanModelFragments: params.stripOrphanModelFragments !== false,
        dryRun: params.dryRun === true,
      })};
    }
    if (params.op === "audit_gma") {
      if (!params.gmaPath || !existsSync(open.resolvePath(params.gmaPath))) {
        throw new CommandError("GMA_MISSING", "assets.materials audit_gma requires an existing gmaPath", {
          field: "params.gmaPath", expected: "an existing .gma path"});
      }
      return {schema: COMMAND_SCHEMA, gmaAudit: auditGmaAssets(open.resolvePath(params.gmaPath), open.docBytes())};
    }
    if (params.op === "optimize_vmt") {
      if (!params.relPath || !params.vmtText) {
        throw new CommandError("INPUT_INVALID", "assets.materials optimize_vmt requires relPath and vmtText", {
          field: !params.relPath ? "params.relPath" : "params.vmtText"});
      }
      const vmtOpts = {...(params.vmtOptions ?? {})};
      if (params.vtfPath && existsSync(open.resolvePath(params.vtfPath))) {
        vmtOpts.vtfBuffer = readFileSync(open.resolvePath(params.vtfPath));
      }
      return {schema: COMMAND_SCHEMA, vmtOptimization: optimizeVmtText(params.relPath, params.vmtText, vmtOpts)};
    }
    if (params.op === "optimize_vtf") {
      if (!params.vtfPath || !existsSync(open.resolvePath(params.vtfPath))) {
        throw new CommandError("VTF_MISSING", "assets.materials optimize_vtf requires an existing vtfPath", {
          field: "params.vtfPath", expected: "an existing .vtf path"});
      }
      const rawBuf = readFileSync(open.resolvePath(params.vtfPath));
      const maxDim = params.vtfMaxDim ?? 1024;
      const res = params.vtfMode === "recompress_dxt"
        ? recompressUncompressedVtfToDxt(rawBuf, {maxDim})
        : downscaleDxtVtfByMipStrip(rawBuf, maxDim);
      if (params.outPath && res?.buffer) {
        writeFileSync(open.resolvePath(params.outPath), res.buffer);
      }
      const {buffer: _omitBuf, ...summary} = res ?? {};
      return {schema: COMMAND_SCHEMA, vtfOptimization: {...summary, wroteOutPath: Boolean(params.outPath && res?.buffer)}};
    }
    if (params.op === "corpus_index") {
      if (!Array.isArray(params.sources) || !params.sources.length) {
        throw new CommandError("INPUT_INVALID", "assets.materials corpus_index requires sources", {
          field: "params.sources", expected: "array of {id,type,path,priority?}"});
      }
      const resolved = params.sources.map((s) => ({...s, path: open.resolvePath(s.path)}));
      return {schema: COMMAND_SCHEMA, corpus: indexAssetSources(resolved)};
    }
    if (params.op === "corpus_query") {
      if (!params.corpusPath || !existsSync(open.resolvePath(params.corpusPath))) {
        throw new CommandError("CORPUS_MISSING", "corpus_query requires an existing corpusPath JSON", {
          field: "params.corpusPath"});
      }
      const idx = JSON.parse(readFileSync(open.resolvePath(params.corpusPath), "utf8"));
      return {schema: COMMAND_SCHEMA, results: queryAssetIndex(idx, {
        kind: params.kind ?? "material",
        query: params.query ?? "",
        tags: params.tags ?? [],
        category: params.category ?? null,
        sourceId: params.sourceId ?? null,
        supportsStaticProp: params.supportsStaticProp ?? null,
        limit: params.maxResults ?? 32,
      })};
    }
    if (params.op === "corpus_export") {
      if (!params.corpusPath || !existsSync(open.resolvePath(params.corpusPath)) || !params.outDir) {
        throw new CommandError("CORPUS_EXPORT_INPUT", "corpus_export requires corpusPath and outDir", {
          field: "params.corpusPath"});
      }
      const idx = JSON.parse(readFileSync(open.resolvePath(params.corpusPath), "utf8"));
      return {schema: COMMAND_SCHEMA, bundle: exportDependencyBundle(idx, params.dependencies ?? {}, {
        outDir: open.resolvePath(params.outDir),
        preferredSources: params.preferredSources ?? [],
        optimizeVtf: params.optimizeVtf === true,
        vtfMaxDim: params.vtfMaxDim ?? 1024,
      })};
    }
    const registryAssets = open.assets;
    const search = registryAssets.searchMaterials({
      query: params.query ?? "",
      category: params.category ?? null,
      cleanOnly: params.cleanOnly === true,
      maxResults: params.maxResults ?? 8});
    const result = {schema: COMMAND_SCHEMA, sources: registryAssets.describe(), search};
    if (params.palettes === true) {
      result.palettes = registryAssets.getCuratedPalettes({verify: true});
    }
    return result;
  }
});

/* ------------------------------------------------------------------ */
/* 4. assets.contact_sheet                                              */
/* ------------------------------------------------------------------ */

define({
  name: "assets.contact_sheet",
  title: "Material contact sheet",
  summary: "Render one numbered PNG of decoded textures so a multimodal model can pick a material by looking.",
  inputSchema: {type: "object", additionalProperties: false,
    required: ["materials", "outPath"],
    properties: {materials: {type: "array", minItems: 1, maxItems: 48,
        items: {type: "string", minLength: 1}},
      outPath: {type: "string", minLength: 5, maxLength: 400},
      tileSize: {type: "integer", minimum: 32, maximum: 256},
      cols: {type: "integer", minimum: 1, maximum: 8}}},
  example: {materials: ["PLASTER/PLASTERWALL017A", "CONCRETE/CONCRETECEILING001A"],
    outPath: "tmp/materials.png"},
  handler: (session, params) => {
    const open = sessionOf(session);
    const sheet = open.assets.buildMaterialContactSheet({
      materials: params.materials,
      outPath: open.resolvePath(params.outPath),
      tileSize: params.tileSize ?? 96,
      cols: params.cols ?? 4});
    return {schema: COMMAND_SCHEMA, sheet};
  }
});

/* ------------------------------------------------------------------ */
/* 5. assets.model                                                      */
/* ------------------------------------------------------------------ */

define({
  name: "assets.model",
  title: "Inspect a model",
  summary: "Studio hull, static-prop legality (`flags & 16`), .phy presence and the canonical front axis with its evidence.",
  inputSchema: {type: "object", additionalProperties: false,
    required: ["model"],
    properties: {model: {type: "string", minLength: 6, maxLength: 260}}},
  example: {model: "models/props/cs_office/sofa.mdl"},
  handler: (session, params) => {
    const open = sessionOf(session);
    return {schema: COMMAND_SCHEMA, model: open.assets.inspectModel(params.model)};
  }
});

/* ------------------------------------------------------------------ */
/* 6. geo.primitive                                                     */
/* ------------------------------------------------------------------ */

define({
  name: "geo.primitive",
  title: "Create a brush primitive",
  summary: "Block, wedge, cylinder, arch or torus from one bounds form, with legal in-plane UVs on every generated face.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["kind", "bounds"],
    properties: {kind: {type: "string",
        enum: ["block", "wedge", "cylinder", "arch", "torus"]},
      bounds: BOUNDS,
      material: {type: "string", minLength: 1, maxLength: 200},
      detail: {type: "boolean"},
      segments: {type: "integer", minimum: 4, maximum: 64},
      thickness: {type: "number"}}},
  example: {kind: "block", bounds: {min: [-128, -128, 0], max: [128, 128, 128]},
    material: "DEV/DEV_MEASUREGENERIC01"},
  handler: (session, params) => {
    const open = sessionOf(session);
    const built = geometryKernel.createPrimitive(open.doc, {
      kind: params.kind, bounds: params.bounds, material: params.material,
      detail: params.detail === true, segments: params.segments,
      thickness: params.thickness});
    return {schema: COMMAND_SCHEMA, primitive: built};
  }
});

/* ------------------------------------------------------------------ */
/* 7. geo.csg                                                           */
/* ------------------------------------------------------------------ */

const CSG_OPS = Object.freeze(["clip", "carve", "hollow", "tie", "move_to_world"]);

define({
  name: "geo.csg",
  title: "Boolean / brush ownership",
  summary: "Clip a brush by a plane, carve it with a cutter, hollow a shell, tie brushes to an entity, or move brushes back to the world.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op"],
    properties: {op: {type: "string", enum: [...CSG_OPS]},
      solidId: {type: "string", minLength: 1},
      solidIds: {type: "array", items: {type: "string", minLength: 1}, minItems: 1},
      cutterId: {type: "string", minLength: 1},
      targetIds: {type: "array", items: {type: "string", minLength: 1}, minItems: 1},
      entityId: {type: "string", minLength: 1},
      plane: {},
      keep: {type: "string", enum: ["front", "back", "both"]},
      wallThickness: {type: "number", minimum: 0.001},
      faces: {type: "array", items: {type: "string",
        enum: ["+x", "-x", "+y", "-y", "+z", "-z"]}},
      classname: {type: "string", maxLength: 64},
      keyvalues: {type: "object"},
      maxPieces: {type: "integer", minimum: 1, maximum: 512}}},
  example: {op: "clip", solidId: "12", plane: [0, 0, 0, 0, 1, 0, 1, 0, 0], keep: "front"},
  handler: (session, params) => {
    const open = sessionOf(session);
    switch (params.op) {
      case "clip": {
        if (params.solidId == null || params.plane == null) {
          throw new CommandError("INPUT_INVALID",
            "geo.csg clip needs solidId and plane", {
              field: params.solidId == null ? "params.solidId" : "params.plane",
              expected: "solidId plus a plane (three points or a normal/d pair)",
              suggestions: ["call doc.info then listSolids ids",
                "plane: [[0,0,0],[0,1,0],[0,0,1]] or [nx,ny,nz,d]"]});
        }
        return {schema: COMMAND_SCHEMA, csg: geometryKernel.clipSolid(open.doc,
          params.solidId, params.plane, {keep: params.keep ?? "front"})};
      }
      case "carve": {
        if (params.cutterId == null || !Array.isArray(params.targetIds)) {
          throw new CommandError("INPUT_INVALID",
            "geo.csg carve needs cutterId and targetIds", {
              field: params.cutterId == null ? "params.cutterId" : "params.targetIds",
              expected: "cutterId plus a non-empty targetIds array",
              suggestions: ["create the cutter with geo.primitive first"]});
        }
        return {schema: COMMAND_SCHEMA, csg: geometryKernel.carveSolids(open.doc,
          params.targetIds, params.cutterId,
          {maxPieces: params.maxPieces ?? 64})};
      }
      case "hollow":
        if (params.solidId == null || params.wallThickness == null) {
          throw new CommandError("INPUT_INVALID",
            "geo.csg hollow needs solidId and wallThickness",
            {field: "params.wallThickness", expected: "a positive number",
              suggestions: ["16 is Hammer's default shell"]});
        }
        return {schema: COMMAND_SCHEMA, csg: geometryKernel.makeHollow(open.doc,
          params.solidId, params.wallThickness, {faces: params.faces ?? null})};
      case "tie":
        if (!Array.isArray(params.solidIds)) {
          throw new CommandError("INPUT_INVALID", "geo.csg tie needs solidIds",
            {field: "params.solidIds", expected: "a non-empty array of brush ids",
              suggestions: ["geo.csg move_to_world reverses this"]});
        }
        return {schema: COMMAND_SCHEMA, csg: geometryKernel.tieToEntity(open.doc,
          params.solidIds, params.classname ?? "func_detail",
          params.keyvalues ?? {})};
      default: {
        if (params.entityId == null) {
          throw new CommandError("INPUT_INVALID",
            "geo.csg move_to_world needs entityId", {
              field: "params.entityId", expected: "the brush entity id",
              suggestions: ["doc.info lists entities through entity.logic graph"]});
        }
        return {schema: COMMAND_SCHEMA, csg: geometryKernel.moveToWorld(open.doc,
          params.entityId)};
      }
    }
  }
});

/* ------------------------------------------------------------------ */
/* 8. geo.construct                                                     */
/* ------------------------------------------------------------------ */

const ASSEMBLIES = Object.freeze(["wall_aperture", "stair_flight", "storey_slab",
  "counter_run", "railing"]);

define({
  name: "geo.construct",
  title: "Architectural assembly",
  summary: "A parametric building node: a wall with a real opening, a stair flight, a floor slab with stairwells, a counter run or a railing — world and func_detail split correctly.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["kind", "spec"],
    properties: {kind: {type: "string", enum: [...ASSEMBLIES]},
      spec: {type: "object"}}},
  example: {kind: "wall_aperture", spec: {bounds: {min: [-256, -4, 0],
    max: [256, 4, 128]}, axis: "x", min: -48, max: 48, bottom: 0, top: 96,
    frame: true}},
  handler: (session, params) => {
    const open = sessionOf(session);
    return {schema: COMMAND_SCHEMA, assembly: geometryKernel.constructAssembly(
      open.doc, params.kind, params.spec)};
  }
});

/* ------------------------------------------------------------------ */
/* 9. surface.edit                                                      */
/* ------------------------------------------------------------------ */

const SURFACE_EDITS = Object.freeze(["material", "replace", "uv", "lightmap",
  "smoothing"]);

define({
  name: "surface.edit",
  title: "Face material / UV / lightmap",
  summary: "Apply a material, replace a material map-wide, align UVs, set lightmap scale or smoothing groups on explicit face targets.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op", "targets"],
    properties: {op: {type: "string", enum: [...SURFACE_EDITS]},
      targets: {type: "object"},
      material: {type: "string", minLength: 1, maxLength: 200},
      fromMaterial: {type: "string", minLength: 1, maxLength: 200},
      mode: {type: "string", enum: ["face", "world", "fit"]},
      justify: {type: "string", maxLength: 20},
      scaleU: {type: "number"},
      scaleV: {type: "number"},
      shiftU: {type: "number"},
      shiftV: {type: "number"},
      rotation: {type: "number"},
      scale: {type: "integer", minimum: 1, maximum: 32},
      mask: {type: "integer", minimum: 0, maximum: 65535}}},
  example: {op: "material", targets: {all: true},
    material: "PLASTER/PLASTERWALL017A"},
  handler: (session, params) => {
    const open = sessionOf(session);
    const bytes = open.docBytes();
    switch (params.op) {
      case "material": {
        if (params.material == null) {
          throw new CommandError("INPUT_INVALID",
            "surface.edit material needs a material name",
            {field: "params.material", expected: "a VMT name such as PLASTER/PLASTERWALL017A",
              suggestions: ["search names with assets.materials"]});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.applyMaterial(
          bytes, params.targets, params.material)};
      }
      case "replace":
        if (!params.fromMaterial || !params.material) {
          throw new CommandError("INPUT_INVALID",
            "surface.edit replace needs fromMaterial and material",
            {field: "params.fromMaterial", expected: "two material names"});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.replaceTextures(
          bytes, params.fromMaterial, params.material)};
      case "uv":
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.alignUv(
          bytes, params.targets, {mode: params.mode ?? "face",
            justify: params.justify ?? null, scaleU: params.scaleU ?? 0.25,
            scaleV: params.scaleV ?? 0.25, shiftU: params.shiftU ?? 0,
            shiftV: params.shiftV ?? 0, rotation: params.rotation ?? 0})};
      case "lightmap":
        if (params.scale == null) {
          throw new CommandError("INPUT_INVALID",
            "surface.edit lightmap needs scale",
            {field: "params.scale", expected: "an integer 1..32 (16 is stock)",
              suggestions: ["4..8 for hero surfaces, 16 for bulk geometry"]});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.setLightmapScale(
          bytes, params.targets, params.scale)};
      default:
        if (params.mask == null) {
          throw new CommandError("INPUT_INVALID",
            "surface.edit smoothing needs mask", {
              field: "params.mask", expected: "an integer bitmask 0..65535"});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.setSmoothingGroups(
          bytes, params.targets, params.mask)};
    }
  }
});

/* ------------------------------------------------------------------ */
/* 10. surface.detail                                                   */
/* ------------------------------------------------------------------ */

const DETAIL_OPS = Object.freeze(["displacement.create", "displacement.paint",
  "displacement.alpha", "displacement.sew", "overlay", "decal"]);

define({
  name: "surface.detail",
  title: "Displacement / overlay / decal",
  summary: "Create and paint displacements, set alpha weights, sew neighbours, or project overlays and decals.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op"],
    properties: {op: {type: "string", enum: [...DETAIL_OPS]},
      sideId: {type: "string", minLength: 1},
      sideIds: {type: "array", items: {type: "string", minLength: 1},
        minItems: 2, maxItems: 2},
      power: {type: "integer", minimum: 2, maximum: 4},
      elevation: {type: "number"},
      amount: {type: "number"},
      operation: {type: "string",
        enum: ["raise", "lower", "smooth", "noise"]},
      row: {type: "integer", minimum: 0, maximum: 64},
      column: {type: "integer", minimum: 0, maximum: 64},
      radius: {type: "number"},
      seed: {type: "integer"},
      weights: {type: "array", items: {type: "number"}},
      material: {type: "string", minLength: 1, maxLength: 200},
      origin: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      sides: {type: "array", items: {type: "string", minLength: 1}},
      uStart: {type: "number"},
      uEnd: {type: "number"},
      vStart: {type: "number"},
      vEnd: {type: "number"}}},
  example: {op: "displacement.create", sideId: "1043", power: 3, elevation: 0},
  handler: (session, params) => {
    const open = sessionOf(session);
    const bytes = open.docBytes();
    const needSide = (what) => {
      if (params.sideId == null) {
        throw new CommandError("INPUT_INVALID",
          "surface.detail " + what + " needs sideId", {
            field: "params.sideId", expected: "one face id",
            suggestions: ["targets resolve to sideId through surface.edit {all:true}"]});
      }
    };
    switch (params.op) {
      case "displacement.create":
        needSide(params.op);
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.createDisplacement(
          bytes, params.sideId, {power: params.power ?? 3,
            elevation: params.elevation ?? 0})};
      case "displacement.paint":
        needSide(params.op);
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.paintDisplacement(
          bytes, params.sideId, {op: params.operation ?? "raise",
            amount: params.amount ?? 8, row: params.row ?? null,
            column: params.column ?? null, radius: params.radius ?? null,
            seed: params.seed ?? 0})};
      case "displacement.alpha":
        needSide(params.op);
        if (!Array.isArray(params.weights)) {
          throw new CommandError("INPUT_INVALID",
            "surface.detail displacement.alpha needs weights", {
              field: "params.weights", expected: "an array of 0..1 alpha weights",
              suggestions: ["a power 3 displacement has (2^3+1)^2 = 81 rows"]});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.paintDisplacementAlpha(
          bytes, params.sideId, params.weights)};
      case "displacement.sew":
        if (!Array.isArray(params.sideIds) || params.sideIds.length !== 2) {
          throw new CommandError("INPUT_INVALID",
            "surface.detail displacement.sew needs exactly two sideIds", {
              field: "params.sideIds", expected: "two face ids that share an edge"});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.sewDisplacements(
          bytes, params.sideIds)};
      case "overlay":
        if (!params.material || !Array.isArray(params.sides) || !params.origin) {
          throw new CommandError("INPUT_INVALID",
            "surface.detail overlay needs material, origin and sides", {
              field: "params.sides", expected: "material + origin + the faces it projects onto"});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.createOverlay(bytes,
          {material: params.material, origin: params.origin,
            sides: params.sides, uStart: params.uStart ?? 0,
            uEnd: params.uEnd ?? 1, vStart: params.vStart ?? 0,
            vEnd: params.vEnd ?? 1})};
      default:
        if (!params.material || !params.origin) {
          throw new CommandError("INPUT_INVALID",
            "surface.detail decal needs material and origin", {
              field: "params.origin", expected: "a decal material and a world origin"});
        }
        return {schema: COMMAND_SCHEMA, edit: surfaceKernel.createDecal(bytes,
          {material: params.material, origin: params.origin})};
    }
  }
});

/* ------------------------------------------------------------------ */
/* 11. entity.place                                                     */
/* ------------------------------------------------------------------ */

const PLACE_MODES = Object.freeze(["point", "semantic", "sprinkle", "path",
  "lighting"]);

define({
  name: "entity.place",
  title: "Place entities",
  summary: "One point entity, a semantically oriented prop (backAgainst / faceTarget / groundOn), a deterministic sprinkle, a path chain, or a full lighting rig.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["mode"],
    properties: {mode: {type: "string", enum: [...PLACE_MODES]},
      classname: {type: "string", maxLength: 64},
      origin: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      angles: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      keyvalues: {type: "object"},
      model: {type: "string", minLength: 6, maxLength: 260},
      modelInfo: {type: "object"},
      supportZ: {type: "number"},
      position: {type: "array", items: {type: "number"}, minItems: 2, maxItems: 2},
      backAgainst: {type: "object"},
      faceTarget: {type: "array", items: {type: "number"}, minItems: 2, maxItems: 2},
      faceDir: {type: "array", items: {type: "number"}, minItems: 2, maxItems: 2},
      wallGap: {type: "number"},
      roomBounds: {type: "object"},
      avoidAabbs: {type: "array", items: {type: "object"}},
      bounds: BOUNDS,
      surfaceZ: {type: "number"},
      count: {type: "integer", minimum: 1, maximum: 512},
      seed: {type: "integer"},
      minSpacing: {type: "number"},
      templates: {type: "array", items: {type: "object"}, minItems: 1},
      baseName: {type: "string", maxLength: 60},
      points: {type: "array", items: {type: "array", items: {type: "number"},
        minItems: 3, maxItems: 3}, minItems: 2},
      closed: {type: "boolean"},
      environment: {type: "object"},
      lamps: {type: "array", items: {type: "object"}},
      cubemaps: {type: "array", items: {type: "object"}}}},
  example: {mode: "point", classname: "info_player_start", origin: [0, -128, 16],
    angles: [0, 90, 0]},
  handler: (session, params) => {
    const open = sessionOf(session);
    switch (params.mode) {
      case "point":
        if (!params.classname || !params.origin) {
          throw new CommandError("INPUT_INVALID",
            "entity.place point needs classname and origin", {
              field: params.classname ? "params.origin" : "params.classname",
              expected: "a valid classname and a three-number origin"});
        }
        return {schema: COMMAND_SCHEMA, entity: entitiesKernel.placeEntity(open.doc,
          {classname: params.classname, origin: params.origin,
            angles: params.angles ?? [0, 0, 0],
            keyvalues: params.keyvalues ?? {}})};
      case "semantic":
        if (!params.model || !params.modelInfo || params.supportZ == null) {
          throw new CommandError("INPUT_INVALID",
            "entity.place semantic needs model, modelInfo and supportZ", {
              field: "params.modelInfo",
              expected: "{hullMin, hullMax, frontAxis} — or call assets.model first",
              suggestions: ["assets.model {model} returns the hull and frontAxis",
                "modelInfo: {hullMin: [-40,-20,0], hullMax: [40,20,32], frontAxis: \"+x\"}"]});
        }
        return {schema: COMMAND_SCHEMA, entity: entitiesKernel.placePropSemantic(
          open.doc, {...params, classname: params.classname})};
      case "sprinkle":
        if (!params.bounds || params.surfaceZ == null || !params.templates) {
          throw new CommandError("INPUT_INVALID",
            "entity.place sprinkle needs bounds, surfaceZ and templates", {
              field: "params.templates",
              expected: "bounds {min,max}, a floor height and non-empty templates",
              suggestions: ["count 1..512, deterministic for a fixed seed"]});
        }
        return {schema: COMMAND_SCHEMA, entity: entitiesKernel.sprinkleEntities(
          open.doc, {bounds: params.bounds, surfaceZ: params.surfaceZ,
            count: params.count ?? 8, seed: params.seed ?? 1,
            minSpacing: params.minSpacing ?? 24,
            templates: params.templates,
            avoidAabbs: params.avoidAabbs ?? []})};
      case "path":
        if (!params.baseName || !Array.isArray(params.points)) {
          throw new CommandError("INPUT_INVALID",
            "entity.place path needs baseName and points", {
              field: "params.points", expected: "baseName plus at least two [x,y,z] points"});
        }
        return {schema: COMMAND_SCHEMA, entity: entitiesKernel.createPathChain(
          open.doc, {classname: params.classname ?? "path_track",
            baseName: params.baseName, points: params.points,
            closed: params.closed === true})};
      default:
        if (!params.environment && !Array.isArray(params.lamps)) {
          throw new CommandError("INPUT_INVALID",
            "entity.place lighting needs environment or lamps", {
              field: "params.lamps",
              expected: "an environment object and/or a lamps array",
              suggestions: ["_light is always r g b brightness; light_spot also needs cone > innerCone"]});
        }
        return {schema: COMMAND_SCHEMA, entity: entitiesKernel.createLightingRig(
          open.doc, {environment: params.environment ?? null,
            lamps: params.lamps ?? [], cubemaps: params.cubemaps ?? []})};
    }
  }
});

/* ------------------------------------------------------------------ */
/* 12. entity.logic                                                     */
/* ------------------------------------------------------------------ */

define({
  name: "entity.logic",
  title: "Entity I/O",
  summary: "Add one output→input connection, or walk the connection graph from an entity (connected / cascading).",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op"],
    properties: {op: {type: "string", enum: ["connect", "graph"]},
      fromId: {type: "string", minLength: 1},
      output: {type: "string", minLength: 1, maxLength: 40},
      target: {type: "string", minLength: 1, maxLength: 80},
      input: {type: "string", minLength: 1, maxLength: 40},
      param: {type: "string", maxLength: 120},
      delay: {type: "number", minimum: 0},
      once: {type: "boolean"},
      startId: {type: "string", minLength: 1},
      mode: {type: "string", enum: ["connected", "cascading"]}}},
  example: {op: "connect", fromId: "31", output: "OnTrigger", target: "door_1",
    input: "Open"},
  handler: (session, params) => {
    const open = sessionOf(session);
    if (params.op === "connect") {
      for (const [field, value] of [["fromId", params.fromId], ["output", params.output],
        ["target", params.target], ["input", params.input]]) {
        if (value == null) {
          throw new CommandError("INPUT_INVALID",
            "entity.logic connect needs fromId, output, target and input", {
              field: "params." + field, expected: "a non-empty string",
              suggestions: ["target is a targetname, not an entity id"]});
        }
      }
      return {schema: COMMAND_SCHEMA, logic: entitiesKernel.connectEntities(open.doc, {
        fromId: params.fromId, output: params.output, target: params.target,
        input: params.input, param: params.param ?? "", delay: params.delay ?? 0,
        once: params.once === true})};
    }
    if (params.startId == null) {
      throw new CommandError("INPUT_INVALID", "entity.logic graph needs startId", {
        field: "params.startId", expected: "the entity id to start from"});
    }
    return {schema: COMMAND_SCHEMA, logic: entitiesKernel.queryConnectionGraph(
      open.doc, {startId: params.startId, mode: params.mode ?? "connected"})};
  }
});

/* ------------------------------------------------------------------ */
/* 13. org.transform                                                    */
/* ------------------------------------------------------------------ */

define({
  name: "org.transform",
  title: "Transform / arrange",
  summary: "Translate, rotate and scale point entities; align, flip, snap to grid; or Paste-Special an array with target-name increments.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op", "ids"],
    properties: {op: {type: "string",
        enum: ["transform", "align", "flip", "snap", "paste_special"]},
      ids: {type: "array", items: {type: "string", minLength: 1}, minItems: 1},
      translate: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      rotateZ: {type: "number"},
      scale: {type: "number"},
      pivot: {type: "array", items: {type: "number"}, minItems: 2, maxItems: 2},
      axis: {type: "string", enum: ["x", "y", "z"]},
      edge: {type: "string", enum: ["min", "max", "center"]},
      gridSize: {type: "integer", minimum: 1, maximum: 512},
      individual: {type: "boolean"},
      count: {type: "integer", minimum: 1, maximum: 64},
      offset: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      incrementTargetnames: {type: "boolean"}}},
  example: {op: "paste_special", ids: ["44"], count: 3, offset: [64, 0, 0]},
  handler: (session, params) => {
    const open = sessionOf(session);
    switch (params.op) {
      case "transform":
        return {schema: COMMAND_SCHEMA, transform: organizationKernel.transformObjects(
          open.doc, params.ids, {translate: params.translate ?? null,
            rotateZ: params.rotateZ ?? 0, scale: params.scale ?? 1,
            pivot: params.pivot ?? null})};
      case "align":
        return {schema: COMMAND_SCHEMA, transform: organizationKernel.alignObjects(
          open.doc, params.ids, {axis: params.axis ?? "x",
            edge: params.edge ?? "min"})};
      case "flip":
        return {schema: COMMAND_SCHEMA, transform: organizationKernel.flipObjects(
          open.doc, params.ids, {axis: params.axis ?? "x"})};
      case "snap":
        if (params.gridSize == null) {
          throw new CommandError("INPUT_INVALID",
            "org.transform snap needs gridSize", {
              field: "params.gridSize", expected: "an integer 1..512 (16 is default)"});
        }
        return {schema: COMMAND_SCHEMA, transform: organizationKernel.snapToGrid(
          open.doc, params.ids, params.gridSize,
          {individual: params.individual === true})};
      default:
        return {schema: COMMAND_SCHEMA, transform: organizationKernel.pasteSpecial(
          open.doc, params.ids, {count: params.count ?? 1,
            offset: params.offset ?? [0, 0, 0], rotateZ: params.rotateZ ?? 0,
            incrementTargetnames: params.incrementTargetnames !== false})};
    }
  }
});

/* ------------------------------------------------------------------ */
/* 14. org.structure                                                    */
/* ------------------------------------------------------------------ */

const STRUCTURE_OPS = Object.freeze(["group", "ungroup", "visgroup",
  "assign_visgroup", "cordon", "prefab_export", "prefab_insert", "instance",
  "collapse", "cluster_buildings", "extract_prefab", "place_prefab", "extract_templates",
  "decompile_bsp"]);

define({
  name: "org.structure",
  title: "Groups, visgroups, cordon, prefab, instance",
  summary: "Hammer's organizational layer: group/ungroup, visgroups and assignment, cordon bounds, prefab export/insert, func_instance insert, AutoInstance collapse, and building prefab clustering/extraction/placement.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    required: ["op"],
    properties: {op: {type: "string", enum: [...STRUCTURE_OPS]},
      ids: {type: "array", items: {type: "string", minLength: 1}, minItems: 1},
      name: {type: "string", maxLength: 80},
      groupId: {type: "string", minLength: 1},
      visgroupId: {type: "string", minLength: 1},
      color: {type: "array", items: {type: "integer"}, minItems: 3, maxItems: 3},
      active: {type: "boolean"},
      mins: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      maxs: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      prefabText: {type: "string", minLength: 1},
      prefabPath: {type: "string", minLength: 5, maxLength: 400},
      offset: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      rotateZ: {type: "number"},
      file: {type: "string", minLength: 1, maxLength: 260},
      origin: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      angles: {type: "array", items: {type: "number"}, minItems: 3, maxItems: 3},
      fixupName: {type: "string", maxLength: 64},
      instanceFiles: {type: "object"},
      box: {type: "object"},
      prefabId: {type: "string", maxLength: 80},
      category: {type: "string", maxLength: 48},
      granularity: {type: "string", enum: ["building", "submodule"]},
      sourceMap: {type: "string", maxLength: 120},
      prefix: {type: "string", maxLength: 64},
      runSpatialAudit: {type: "boolean"},
      contentDirs: {type: "array", items: {type: "string", minLength: 1}},
      maxClusters: {type: "integer", minimum: 1, maximum: 100},
      bspPath: {type: "string", minLength: 5, maxLength: 400},
      extractPakDir: {type: "string", minLength: 1, maxLength: 400},
      includeStaticProps: {type: "boolean"},
      loadIntoSession: {type: "boolean"}}},
  example: {op: "visgroup", name: "Structural"},
  handler: (session, params) => {
    const open = sessionOf(session);
    switch (params.op) {
      case "group":
        if (!Array.isArray(params.ids)) {
          throw new CommandError("INPUT_INVALID", "org.structure group needs ids", {
            field: "params.ids", expected: "at least two distinct entity ids"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.createGroup(
          open.doc, params.ids, {name: params.name ?? null})};
      case "ungroup":
        if (params.groupId == null) {
          throw new CommandError("INPUT_INVALID", "org.structure ungroup needs groupId", {
            field: "params.groupId", expected: "decimal digits"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.ungroup(
          open.doc, params.groupId)};
      case "visgroup":
        if (params.name == null) {
          throw new CommandError("INPUT_INVALID", "org.structure visgroup needs name", {
            field: "params.name", expected: "a unique plain name"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.createVisGroup(
          open.doc, params.name, {color: params.color ?? null})};
      case "assign_visgroup":
        if (params.visgroupId == null || !Array.isArray(params.ids)) {
          throw new CommandError("INPUT_INVALID",
            "org.structure assign_visgroup needs visgroupId and ids", {
              field: "params.visgroupId", expected: "an existing visgroup id plus ids"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.assignVisGroup(
          open.doc, params.ids, params.visgroupId)};
      case "cordon":
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.setCordon(
          open.doc, {active: params.active === true, mins: params.mins,
            maxs: params.maxs})};
      case "prefab_export": {
        if (!Array.isArray(params.ids)) {
          throw new CommandError("INPUT_INVALID",
            "org.structure prefab_export needs ids", {
              field: "params.ids", expected: "a non-empty array of entity ids"});
        }
        const exported = organizationKernel.exportPrefab(open.doc, params.ids,
          {name: params.name ?? "prefab"});
        return {schema: COMMAND_SCHEMA, structure: exported};
      }
      case "prefab_insert":
        if (params.prefabText == null) {
          throw new CommandError("INPUT_INVALID",
            "org.structure prefab_insert needs prefabText", {
              field: "params.prefabText",
              expected: "the vmfText returned by prefab_export"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.insertPrefab(
          open.doc, params.prefabText, {offset: params.offset ?? [0, 0, 0],
            rotateZ: params.rotateZ ?? 0})};
      case "instance":
        if (params.file == null) {
          throw new CommandError("INPUT_INVALID",
            "org.structure instance needs file", {
              field: "params.file", expected: "the instance .vmf path"});
        }
        return {schema: COMMAND_SCHEMA, structure: organizationKernel.insertInstance(
          open.doc, {file: params.file, origin: params.origin ?? [0, 0, 0],
            angles: params.angles ?? [0, 0, 0],
            fixupName: params.fixupName ?? null})};
      case "cluster_buildings":
        return {schema: COMMAND_SCHEMA, clusters: clusterMapBuildings(open.docBytes(), {
          maxClusters: params.maxClusters ?? 40})};
      case "extract_prefab":
        if (!params.box || typeof params.box !== "object") {
          throw new CommandError("INPUT_INVALID", "org.structure extract_prefab needs box", {
            field: "params.box", expected: "{minX,maxX,minY,maxY,minZ,maxZ}"});
        }
        return {schema: COMMAND_SCHEMA, prefab: extractVmfPrefab(open.docBytes(), {
          box: params.box,
          id: params.prefabId ?? "prefab_01",
          name: params.name ?? "Extracted Building",
          category: params.category ?? "building",
          granularity: params.granularity ?? "building",
          sourceMap: params.sourceMap ?? "session",
          rotateYawDeg: params.rotateZ ?? 0,
          contentDirs: (params.contentDirs ?? []).map((d) => open.resolvePath(d)),
        })};
      case "place_prefab": {
        const prefSource = params.prefabText
          ?? (params.prefabPath && existsSync(open.resolvePath(params.prefabPath))
            ? readFileSync(open.resolvePath(params.prefabPath), "utf8") : null);
        if (!prefSource) {
          throw new CommandError("INPUT_INVALID", "org.structure place_prefab needs prefabText or existing prefabPath", {
            field: "params.prefabPath"});
        }
        const placed = placeVmfPrefab(open.docBytes(), prefSource, {
          origin: params.origin ?? params.offset ?? [0, 0, 0],
          yawDeg: params.rotateZ ?? 0,
          prefix: params.prefix ?? "inst_1_",
          runSpatialAudit: params.runSpatialAudit !== false,
          contentDirs: (params.contentDirs ?? []).map((d) => open.resolvePath(d)),
        });
        return {schema: COMMAND_SCHEMA, bytes: Buffer.from(placed.vmfText, "utf8"),
          placed: {stats: placed.stats, spatialAudit: placed.spatialAudit}};
      }
      case "extract_templates":
        return {schema: COMMAND_SCHEMA, templates: extractEntityTemplates(open.docBytes(), {
          sourceMap: params.sourceMap ?? "session"})};
      case "decompile_bsp": {
        if (!params.bspPath || !existsSync(open.resolvePath(params.bspPath))) {
          throw new CommandError("BSP_MISSING", "org.structure decompile_bsp requires an existing bspPath", {
            field: "params.bspPath", expected: "an existing Source 1 .bsp path (v19/v20/v21)"});
        }
        const bspAbs = open.resolvePath(params.bspPath);
        const res = decompileBspToVmf(readFileSync(bspAbs), {
          sourceName: basename(bspAbs),
          includeStaticProps: params.includeStaticProps !== false,
          extractPakDir: params.extractPakDir ? open.resolvePath(params.extractPakDir) : null,
        });
        return params.loadIntoSession === false
          ? {schema: COMMAND_SCHEMA, decompile: res.report}
          : {schema: COMMAND_SCHEMA, bytes: res.vmf, decompile: res.report};
      }
      default: {
        const map = params.instanceFiles ?? {};
        return {schema: COMMAND_SCHEMA,
          structure: organizationKernel.collapseInstances(open.doc, {
            instanceResolver: (file) => {
              if (!Object.hasOwn(map, file)) {
                throw new CommandError("ORG_COLLAPSE",
                  "No instance content supplied for " + file, {
                    field: "params.instanceFiles",
                    expected: "an object mapping instance path → VMF text",
                    suggestions: ["collapsing needs the referenced file, and this "
                      + "software never reads it behind your back"]});
              }
              return map[file];
            }})};
      }
    }
  }
});

/* ------------------------------------------------------------------ */
/* 15. inspect.check                                                    */
/* ------------------------------------------------------------------ */

define({
  name: "inspect.check",
  title: "Alt+P map check / auto-repair",
  summary: "Run all 23 official Hammer check rows plus leak and spatial diagnostics, or apply the deterministic repairs.",
  mutates: true,
  inputSchema: {type: "object", additionalProperties: false,
    properties: {op: {type: "string", enum: ["check", "autofix", "perf", "contract", "pvs_report", "pvs_diff", "spatial_audit", "optimize", "compat_audit", "compat_migrate", "minigame_audit", "minigame_repair", "visual_diff"]},
      checkSpatial: {type: "boolean"},
      fgd: {type: "string"},
      vpkIndexes: {type: "array", items: {type: "string", minLength: 1}},
      pointfilePath: {type: "string"},
      portalfilePath: {type: "string"},
      bspPath: {type: "string"},
      baselineBspPath: {type: "string"},
      targetBspPath: {type: "string"},
      probes: {type: "array", items: {type: "object"}},
      baselineVmfPath: {type: "string"},
      contractOptions: {type: "object"},
      contentDirs: {type: "array", items: {type: "string", minLength: 1}},
      regionBox: {type: "object"},
      propPenetrationThreshold: {type: "number"},
      brushOverlapThreshold: {type: "number"},
      flagFloatingProps: {type: "boolean"},
      contactTolerance: {type: "number"},
      optimizePass: {type: "string", enum: ["fog_farz_water", "downgrade_dynamic_props", "sprites", "static_prop_fade", "lightmap_scales", "disp_collision", "nodraw_hidden", "inject_brushes"]},
      optimizeOptions: {type: "object"},
      brushSpecs: {type: "array", items: {type: "object"}},
      targetBranch: {type: "string", maxLength: 40},
      migrateOptions: {type: "object"},
      repairOptions: {type: "object"},
      mapName: {type: "string", maxLength: 120},
      vscriptDir: {type: "string", minLength: 1, maxLength: 400},
      luaOutPath: {type: "string", minLength: 5, maxLength: 400},
      outDir: {type: "string", minLength: 1, maxLength: 400},
      width: {type: "integer", minimum: 120, maximum: 1024},
      height: {type: "integer", minimum: 90, maximum: 768},
      maxMeanDiffPct: {type: "number", minimum: 0, maximum: 100},
      maxAnomalyPct: {type: "number", minimum: 0, maximum: 100},
      dryRun: {type: "boolean"},
      codes: {type: "array", items: {type: "string", minLength: 1}}}},
  example: {op: "check", checkSpatial: true},
  handler: (session, params) => {
    const open = sessionOf(session);
    const bytes = open.docBytes();
    if (params.op === "visual_diff") {
      if (typeof params.baselineBspPath !== "string" || typeof params.targetBspPath !== "string") {
        throw new CommandError("VISUAL_DIFF_INPUT",
          "op:'visual_diff' requires baselineBspPath (source BSP) and targetBspPath (compiled BSP)", {
            field: "params.baselineBspPath",
            suggestions: ['{"op":"visual_diff","baselineBspPath":"src.bsp","targetBspPath":"compiled.bsp"}']});
      }
      const srcBsp = open.resolvePath(params.baselineBspPath);
      const dstBsp = open.resolvePath(params.targetBspPath);
      const fidelity = compilerKernel.verifyBspPortFidelity({
        sourceBspPath: srcBsp,
        compiledBspPath: dstBsp,
      });
      const visualDiff = renderBspVisualDiff({
        sourceBspPath: srcBsp,
        compiledBspPath: dstBsp,
        outDir: params.outDir ? open.resolvePath(params.outDir) : null,
        width: params.width ?? 360,
        height: params.height ?? 225,
        maxMeanDiffPct: params.maxMeanDiffPct ?? 12.0,
        maxAnomalyPct: params.maxAnomalyPct ?? 2.0,
      });
      return {schema: COMMAND_SCHEMA, ok: fidelity.ok && visualDiff.ok, fidelity, visualDiff};
    }
    if (params.op === "minigame_audit") {
      return {schema: COMMAND_SCHEMA, minigameAudit: analyzeMapMechanisms(bytes)};
    }
    if (params.op === "minigame_repair") {
      const dryRun = params.dryRun === true;
      const rep = repairMinigameMechanisms(bytes, {
        ...(params.repairOptions ?? {}),
        dryRun,
      });
      const luaBridge = generateGmodLuaBridge(rep.analysis, {
        mapName: params.mapName ?? (open.vmfPath ? basename(open.vmfPath) : "ported_map"),
        vscriptDir: params.vscriptDir ? open.resolvePath(params.vscriptDir) : null,
      });
      let wroteLuaPath = null;
      if (!dryRun && params.luaOutPath && luaBridge.needed) {
        const absLua = open.resolvePath(params.luaOutPath);
        writeFileSync(absLua, luaBridge.luaText, "utf8");
        wroteLuaPath = absLua;
      }
      const {bytes: outBytes, ...summary} = rep;
      const payload = {
        schema: COMMAND_SCHEMA,
        minigameRepair: summary,
        luaBridge: {
          needed: luaBridge.needed,
          mapName: luaBridge.mapName,
          counts: luaBridge.counts,
          wroteLuaPath,
        },
      };
      return dryRun ? payload : {...payload, bytes: outBytes};
    }
    if (params.op === "compat_audit") {
      return {schema: COMMAND_SCHEMA, compatAudit: auditBranchCompatibility(bytes, {
        targetBranch: params.targetBranch ?? "gmod-css",
        contentDirs: (params.contentDirs ?? []).map((d) => open.resolvePath(d)),
      })};
    }
    if (params.op === "compat_migrate") {
      const dryRun = params.dryRun === true;
      const mig = migrateVmfCompatibility(bytes, {
        targetBranch: params.targetBranch ?? "gmod-css",
        ...(params.migrateOptions ?? {}),
        dryRun,
      });
      const {bytes: outBytes, ...summary} = mig;
      return dryRun
        ? {schema: COMMAND_SCHEMA, compatMigration: summary}
        : {schema: COMMAND_SCHEMA, bytes: outBytes, compatMigration: summary};
    }
    if (params.op === "optimize") {
      if (!params.optimizePass) {
        throw new CommandError("INPUT_INVALID", "inspect.check op:'optimize' requires optimizePass", {
          field: "params.optimizePass",
          expected: "one of fog_farz_water, downgrade_dynamic_props, sprites, static_prop_fade, lightmap_scales, disp_collision, nodraw_hidden, inject_brushes"});
      }
      const dryRun = params.dryRun === true;
      const resolvedContentDirs = (params.contentDirs ?? []).map((d) => open.resolvePath(d));
      const opts = {...(params.optimizeOptions ?? {}), dryRun};
      let optRes;
      switch (params.optimizePass) {
        case "fog_farz_water":
          optRes = mapRootOptimizer.configureFogFarZAndWaterLod(bytes, opts);
          break;
        case "downgrade_dynamic_props":
          optRes = mapRootOptimizer.downgradeSafeDynamicProps(bytes, {...opts, contentDirs: resolvedContentDirs});
          break;
        case "sprites":
          optRes = mapRootOptimizer.optimizeUncontrolledSprites(bytes, opts);
          break;
        case "static_prop_fade":
          optRes = mapRootOptimizer.applyFiveTierStaticPropPolicy(bytes, opts);
          break;
        case "lightmap_scales":
          optRes = mapRootOptimizer.tuneLightmapScales(bytes, opts);
          break;
        case "disp_collision":
          optRes = mapRootOptimizer.disableUnreachableDispCollision(bytes, opts);
          break;
        case "nodraw_hidden":
          optRes = mapRootOptimizer.nodrawHiddenDetailFaces(bytes, opts);
          break;
        case "inject_brushes":
          optRes = mapRootOptimizer.injectOptimizationBrushes(bytes, params.brushSpecs ?? [], opts);
          break;
      }
      const {bytes: outBytes, ...summary} = optRes;
      return dryRun
        ? {schema: COMMAND_SCHEMA, optimization: summary}
        : {schema: COMMAND_SCHEMA, bytes: outBytes, optimization: summary};
    }
    if (params.op === "spatial_audit") {
      const preBuf = params.baselineVmfPath && existsSync(open.resolvePath(params.baselineVmfPath))
        ? readFileSync(open.resolvePath(params.baselineVmfPath)) : null;
      return {schema: COMMAND_SCHEMA, spatialAudit: auditSpatialIntegrity(bytes, {
        preVmfInput: preBuf,
        contentDirs: (params.contentDirs ?? []).map((d) => open.resolvePath(d)),
        regionBox: params.regionBox ?? null,
        propPenetrationThreshold: params.propPenetrationThreshold ?? 1.5,
        brushOverlapThreshold: params.brushOverlapThreshold ?? 0.05,
        flagFloatingProps: params.flagFloatingProps === true,
        contactTolerance: params.contactTolerance ?? 2.0,
      })};
    }
    if (params.op === "pvs_report") {
      if (typeof params.bspPath !== "string" || !params.bspPath.length) {
        throw new CommandError("PVS_BSP_MISSING", "op:'pvs_report' requires bspPath", {
          field: "params.bspPath", expected: "an existing compiled .bsp path"});
      }
      const bspAbs = open.resolvePath(params.bspPath);
      if (!existsSync(bspAbs)) {
        throw new CommandError("PVS_BSP_MISSING", "BSP not found: " + bspAbs, {field: "params.bspPath"});
      }
      return {schema: COMMAND_SCHEMA, pvsReport: analyzeBspPvs5Dim({
        bspPath: bspAbs, vmfBytes: bytes, probes: params.probes ?? null})};
    }
    if (params.op === "pvs_diff") {
      if (typeof params.baselineBspPath !== "string" || typeof params.targetBspPath !== "string") {
        throw new CommandError("PVS_DIFF_INPUT", "op:'pvs_diff' requires baselineBspPath and targetBspPath", {
          field: "params.baselineBspPath", expected: "two existing compiled .bsp paths"});
      }
      const baseBsp = open.resolvePath(params.baselineBspPath);
      const tgtBsp = open.resolvePath(params.targetBspPath);
      if (!existsSync(baseBsp) || !existsSync(tgtBsp)) {
        throw new CommandError("PVS_DIFF_INPUT", "Baseline or target BSP file not found", {
          field: !existsSync(baseBsp) ? "params.baselineBspPath" : "params.targetBspPath"});
      }
      const baseVmf = params.baselineVmfPath ? open.resolvePath(params.baselineVmfPath) : null;
      const before = analyzeBspPvs5Dim({
        bspPath: baseBsp, vmfPath: baseVmf && existsSync(baseVmf) ? baseVmf : null, probes: params.probes ?? null});
      const after = analyzeBspPvs5Dim({
        bspPath: tgtBsp, vmfBytes: bytes, probes: params.probes ?? null});
      return {schema: COMMAND_SCHEMA, pvsDiff: diffBspProfiles(before, after), before, after};
    }
    if (params.op === "perf") {
      const bspPath = params.bspPath ? open.resolvePath(params.bspPath) : null;
      return {schema: COMMAND_SCHEMA, perf: inspectLargeMapPerf({vmfBytes: bytes, bspPath})};
    }
    if (params.op === "contract") {
      if (typeof params.baselineVmfPath !== "string" || !params.baselineVmfPath.length) {
        throw new CommandError("CONTRACT_BASELINE_MISSING",
          "op:'contract' requires baselineVmfPath to compare against", {
            field: "params.baselineVmfPath", expected: "an existing baseline .vmf path",
            suggestions: ['{"op":"contract","baselineVmfPath":"path/to/original.vmf"}']});
      }
      const baseAbs = open.resolvePath(params.baselineVmfPath);
      if (!existsSync(baseAbs)) {
        throw new CommandError("CONTRACT_BASELINE_MISSING",
          "Baseline VMF not found: " + baseAbs, {field: "params.baselineVmfPath"});
      }
      return {schema: COMMAND_SCHEMA,
        contract: verifyModificationContract(readFileSync(baseAbs), bytes, params.contractOptions ?? {})};
    }
    if (params.op === "autofix") {
      const fixed = inspectorKernel.autoFixMap(bytes,
        {codes: params.codes ?? null, fgd: params.fgd ?? null});
      return {schema: COMMAND_SCHEMA, autofix: fixed};
    }
    return {schema: COMMAND_SCHEMA, check: inspectorKernel.inspectMap(bytes, {
      checkSpatial: params.checkSpatial !== false,
      fgd: params.fgd ?? null,
      vpkIndexes: params.vpkIndexes ?? [],
      pointfilePath: params.pointfilePath ?? null,
      portalfilePath: params.portalfilePath ?? null})};
  }
});

/* ------------------------------------------------------------------ */
/* 16. compile.map                                                      */
/* ------------------------------------------------------------------ */

define({
  name: "compile.map",
  title: "F9 compile plan / run",
  summary: "Draft / Standard / Final-Art plan for vbsp-vvis-vrad. `execute:true` runs this machine's real compilers, " +
    "or an injected launcher when a caller supplied one.",
  inputSchema: {type: "object", additionalProperties: false,
    properties: {preset: {type: "string", enum: ["draft", "standard", "final-art"]},
      vmfPath: {type: "string", minLength: 5, maxLength: 400},
      outputDir: {type: "string", maxLength: 400},
      execute: {type: "boolean"},
      cordon: {type: "object"},
      stages: {type: "array", items: {type: "string", enum: ["vbsp", "vvis", "vrad"]}},
      name: {type: "string", maxLength: 48},
      baselineBspPath: {type: "string", minLength: 5, maxLength: 400},
      carryOverCubemaps: {type: "boolean"},
      bspzipPath: {type: "string", minLength: 5, maxLength: 400},
      packAssetDir: {type: "string", minLength: 1, maxLength: 400},
      extraArgs: {type: "object"}}},
  example: {preset: "final-art", execute: false},
  handler: (session, params) => {
    const open = sessionOf(session);
    const vmfPath = params.vmfPath ?? open.vmfPath;
    if (typeof vmfPath !== "string" || !vmfPath.length) {
      throw new CommandError("COMPILE_SOURCE_MISSING",
        "No VMF path is known: save the map first or pass vmfPath", {
          field: "params.vmfPath", expected: "an existing .vmf path",
          suggestions: ["doc.info shows whether the session has a path",
            "session.save writes the working document"]});
    }
    const baselineBspAbs = params.baselineBspPath ? open.resolvePath(params.baselineBspPath) : null;
    const baselineProfile = baselineBspAbs && existsSync(baselineBspAbs)
      ? compilerKernel.inspectBspCompileProfile(baselineBspAbs) : null;
    // Axiom 4 (Lossless Compiler State Conservation): automatically merge baseline
    // recommendedVradFlags into extraArgs.vrad unless the caller explicitly overrode them.
    let effectiveExtraArgs = params.extraArgs ? {...params.extraArgs} : null;
    let conservedVradFlags = [];
    if (baselineProfile && Array.isArray(baselineProfile.recommendedVradFlags) && baselineProfile.recommendedVradFlags.length) {
      const callerVrad = Array.isArray(effectiveExtraArgs?.vrad) ? [...effectiveExtraArgs.vrad] : [];
      const callerLower = new Set(callerVrad.map((f) => String(f).toLowerCase()));
      const callerHasLightDomain = callerLower.has("-hdr") || callerLower.has("-ldr") || callerLower.has("-both");
      for (const flag of baselineProfile.recommendedVradFlags) {
        const fl = String(flag).toLowerCase();
        if (callerLower.has(fl)) continue;
        if (callerHasLightDomain && (fl === "-hdr" || fl === "-ldr" || fl === "-both")) continue;
        callerVrad.push(flag);
        conservedVradFlags.push(flag);
      }
      if (callerVrad.length) {
        effectiveExtraArgs = {...(effectiveExtraArgs ?? {}), vrad: callerVrad};
      }
    }
    if (params.cordon && typeof params.cordon === "object") {
      if (params.execute !== true) {
        const preview = cropVmfToCordon(readFileSync(open.resolvePath(vmfPath)), params.cordon);
        const {bytes: _omit, ...summary} = preview;
        return {schema: COMMAND_SCHEMA, cordonPlan: summary,
          ...(baselineProfile ? {baselineProfile, conservedVradFlags} : {}),
          boundary: {runsRealCompiler: false, note: "cordon crop plan only: no vbsp/vvis/vrad process started"}};
      }
      const launcher = open.compileLauncher;
      if (launcher === null && open.allowNativeCompiler === false) {
        throw new CommandError("COMPILE_LAUNCHER_MISSING",
          "This session forbids running native compilers (allowNativeCompiler:false) and no launcher was injected",
          {field: "params.execute"});
      }
      const outDir = params.outputDir ? open.resolvePath(params.outputDir) : join(open.workDir, "tmp", "cordon-compile");
      const cordonCompile = compileCordonRegion({
        vmfPath: open.resolvePath(vmfPath), cordon: params.cordon, outDir,
        name: params.name ?? "cordon-check", game: open.game,
        stages: params.stages ?? ["vbsp"], extraArgs: effectiveExtraArgs ?? {},
        ...(launcher ? {launch: launcher} : {})});
      let cubemapCarryOver = null;
      if (params.carryOverCubemaps === true && baselineBspAbs && existsSync(baselineBspAbs)) {
        const targetBsp = cordonCompile.bspPath ?? null;
        if (targetBsp && existsSync(targetBsp)) {
          cubemapCarryOver = compilerKernel.carryOverBspCubemaps({
            sourceBspPath: baselineBspAbs,
            targetBspPath: targetBsp,
            bspzipPath: params.bspzipPath ? open.resolvePath(params.bspzipPath) : null,
            workDir: join(open.workDir, "tmp", "cubemap-carryover"),
          });
        }
      }
      return {schema: COMMAND_SCHEMA, cordonCompile,
        ...(baselineProfile ? {baselineProfile, conservedVradFlags} : {}),
        ...(cubemapCarryOver ? {cubemapCarryOver} : {})};
    }
    const preset = params.preset ?? "standard";
    const plan = compilerKernel.buildCompilePlan({vmfPath,
      gameConfig: open.gameConfig, preset, extraArgs: effectiveExtraArgs});
    if (params.execute !== true) {
      return {schema: COMMAND_SCHEMA, plan,
        ...(baselineProfile ? {baselineProfile, conservedVradFlags} : {}),
        boundary: {runsRealCompiler: false,
          note: "a plan only: no vbsp/vvis/vrad process was started"}};
    }
    // Three ways to execute, in this order: an injected launcher (a caller that
    // owns the process boundary), a refuse-fast sandbox, then the real pipeline.
    const launcher = open.compileLauncher;
    if (launcher === null && open.allowNativeCompiler === false) {
      throw new CommandError("COMPILE_LAUNCHER_MISSING",
        "This session forbids running native compilers " +
          "(allowNativeCompiler:false) and no launcher was injected", {
          field: "params.execute",
          expected: "a session built with allowNativeCompiler:true, " +
            "or new HammerSession({compileLauncher})",
          suggestions: ["{execute:false} still returns the full plan",
            "a sandbox passes allowNativeCompiler:false so no process can start"]});
    }
    const compile = compilerKernel.compileMap({
      vmfPath, gameConfig: open.gameConfig, preset,
      outputDir: params.outputDir ?? undefined,
      launcher: launcher ?? undefined,
      callerExtraArgs: effectiveExtraArgs, root: open.workDir});
    let cubemapCarryOver = null;
    if (params.carryOverCubemaps === true && baselineBspAbs && existsSync(baselineBspAbs)) {
      const targetBsp = compile.outputBsp?.path ?? findBspFor(open.resolvePath(vmfPath));
      if (targetBsp && existsSync(targetBsp)) {
        cubemapCarryOver = compilerKernel.carryOverBspCubemaps({
          sourceBspPath: baselineBspAbs,
          targetBspPath: targetBsp,
          bspzipPath: params.bspzipPath ? open.resolvePath(params.bspzipPath) : null,
          workDir: join(open.workDir, "tmp", "cubemap-carryover"),
        });
      }
    }
    let assetPack = null;
    if (params.packAssetDir) {
      const targetBsp = compile.outputBsp?.path ?? findBspFor(open.resolvePath(vmfPath));
      if (targetBsp && existsSync(targetBsp)) {
        assetPack = compilerKernel.packAssetDirectoryIntoBsp({
          bspPath: targetBsp,
          assetDir: open.resolvePath(params.packAssetDir),
        });
      }
    }
    return {schema: COMMAND_SCHEMA, compile,
      ...(baselineProfile ? {baselineProfile, conservedVradFlags} : {}),
      ...(cubemapCarryOver ? {cubemapCarryOver} : {}),
      ...(assetPack ? {assetPack} : {})};
  }
});

/* ------------------------------------------------------------------ */
/* 17. viewport.render                                                  */
/* ------------------------------------------------------------------ */

/**
 * Where a compiled BSP for `vmfPath` would legitimately live, in the order this
 * repository actually uses: beside the VMF, then its `compiled/` sibling
 * directory (the fixture convention), then that directory's `compiled/` child.
 * Returns the first that exists, or the primary candidate for the error message.
 */
function findBspFor(vmfPath) {
  if (typeof vmfPath !== "string" || !vmfPath.length) return null;
  const base = vmfPath.replace(/\.vmf$/i, "");
  const candidates = [base + ".bsp", join(dirname(base), "compiled", basename(base) + ".bsp")];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

/**
 * A promise that does not start its work until somebody awaits it.
 *
 * This is what keeps `viewport.render` honest: the synchronous `exec` can
 * answer `COMMAND_NEEDS_AWAIT` without a rejected call having already written
 * PNGs to disk, while `execAsync`/MCP/CLI get the real result by awaiting.
 */
function lazyRender(start) {
  return {then(resolve, reject) { return start().then(resolve, reject); },
    catch(reject) { return start().catch(reject); },
    finally(fn) { return start().finally(fn); }};
}

const VIEW_MODES = Object.freeze(["ortho2d", "auto_views", "views3d"]);

define({
  name: "viewport.render",
  title: "Viewport snapshot (2D / cameras / 3D)",
  summary: "`ortho2d` writes a measurable 2D PNG (xy/xz/yz) of the live document; " +
    "`auto_views` returns the bounds-relative review camera set; `views3d` renders " +
    "those cameras through the 3D kernel (dryRun writes scene/page/manifest, no browser).",
  mutates: false,
  inputSchema: {type: "object", additionalProperties: false,
    properties: {
      mode: {type: "string", enum: [...VIEW_MODES]},
      // ortho2d
      outPath: {type: "string", minLength: 5, maxLength: 400},
      plane: {type: "string", enum: ["xy", "xz", "yz"]},
      sliceZ: {type: "number"},
      width: {type: "integer", minimum: 128, maximum: 4096},
      height: {type: "integer", minimum: 128, maximum: 4096},
      margin: {type: "integer", minimum: 8, maximum: 256},
      showGrid: {type: "boolean"},
      showEntities: {type: "boolean"},
      showPropBounds: {type: "boolean"},
      contentDirs: {type: "array", items: {type: "string", minLength: 1}},
      label: {type: "string", maxLength: 80},
      pointfile: {type: "string"},
      portalfile: {type: "string"},
      // auto_views
      fovDeg: {type: "number", minimum: 1, maximum: 179},
      // views3d
      vmfPath: {type: "string", minLength: 5, maxLength: 400},
      bspPath: {type: "string", minLength: 5, maxLength: 400},
      outDir: {type: "string", minLength: 1, maxLength: 400},
      cameras: {type: "array", minItems: 1, maxItems: 32,
        items: {type: "object"}},
      vpkIndexes: {type: "array", items: {type: "string", minLength: 1}},
      renderMode: {type: "string", enum: ["textured", "flat"]},
      renderWidth: {type: "integer", minimum: 128, maximum: 4096},
      renderHeight: {type: "integer", minimum: 128, maximum: 4096},
      labels: {type: "boolean"},
      hud: {type: "boolean"},
      dryRun: {type: "boolean"}},
    },
  example: {mode: "ortho2d", plane: "xy", sliceZ: 64, width: 1024,
    height: 1024, outPath: "tmp/plan.png"},
  // Synchronous for ortho2d/auto_views (the original contract, unchanged) and a
  // Promise only for views3d, which waits on the renderer. The session's `exec`
  // refuses that one by name; `execAsync`/MCP/CLI await it.
  handler: (session, params) => {
    const open = sessionOf(session);
    const mode = params.mode ?? "ortho2d";

    if (mode === "auto_views") {
      return {schema: COMMAND_SCHEMA, mode,
        cameras: viewportKernel.autoGenerateViews(open.docText(),
          {fovDeg: params.fovDeg ?? undefined})};
    }

    if (mode === "views3d") {
      const stated = params.vmfPath ?? open.vmfPath;
      if (typeof stated !== "string" || !stated.length) {
        throw new CommandError("VIEWPORT_VMF_PATH",
          "views3d needs a saved .vmf: this session has no path yet", {
            field: "params.vmfPath", expected: "an existing .vmf on disk",
            suggestions: ["save the map first: session.save(outPath)",
              "doc.checkpoint marks the state before you save",
              "mode:ortho2d renders the live document without saving"]});
      }
      // Resolve against the session directory, so a repo-relative or CLI-relative
      // path means the same thing here as it does to `save()` and `open()`.
      const vmfPath = open.resolvePath(stated);
      const bspPath = params.bspPath
        ? open.resolvePath(params.bspPath) : findBspFor(vmfPath);
      if (!(typeof bspPath === "string" && existsSync(bspPath))) {
        throw new CommandError("VIEWPORT_BSP_PATH",
          "views3d needs a compiled BSP; none sits beside " + vmfPath + " or in its " +
            "compiled/ directory", {
            field: "params.bspPath",
            expected: "a .bsp from compile.map, or an explicit bspPath",
            suggestions: ['compile.map {preset:"draft", execute:true}',
              "mode:auto_views still gives you the camera set for free"]});
      }
      // `dryRun` defaults to the kernel's own default (false = real capture), so
      // a caller that wants pictures gets pictures; a sandbox passes true.
      // The `.then` that wraps the kernel result lives *inside* the lazy start,
      // so returning this object starts nothing by itself.
      return lazyRender(() => viewportKernel.renderView3D({
        root: open.workDir,
        bspPath,
        vmfPath,
        vpkIndexes: params.vpkIndexes ?? null,
        views: params.cameras ?? null,
        outDir: params.outDir ? open.resolvePath(params.outDir) : null,
        width: params.renderWidth ?? undefined,
        height: params.renderHeight ?? undefined,
        mode: params.renderMode ?? "textured",
        labels: params.labels === true,
        hud: params.hud !== false,
        dryRun: params.dryRun === true
      }).then((view3d) => ({schema: COMMAND_SCHEMA, mode, view3d})));
    }

    if (params.outPath == null) {
      throw new CommandError("INPUT_INVALID",
        "ortho2d needs outPath for the PNG it writes", {
          field: "params.outPath", expected: "a .png path",
          suggestions: ['{"mode":"ortho2d","outPath":"tmp/plan.png"}']});
    }
    return {schema: COMMAND_SCHEMA, mode,
      view: viewportKernel.renderOrtho2D({
        vmfBytesOrText: open.docText(),
        plane: params.plane ?? "xy",
        sliceZ: params.sliceZ ?? null,
        width: params.width ?? 1024,
        height: params.height ?? 1024,
        margin: params.margin ?? 56,
        showGrid: params.showGrid !== false,
        showEntities: params.showEntities !== false,
        showPropBounds: params.showPropBounds !== false,
        contentDirs: (params.contentDirs ?? []).map((d) => open.resolvePath(d)),
        outPath: open.resolvePath(params.outPath),
        label: params.label ?? null,
        pointfile: params.pointfile ?? null,
        portalfile: params.portalfile ?? null})};
  }
});

/* ------------------------------------------------------------------ */
/* 18. system.doctor                                                    */
/* ------------------------------------------------------------------ */

define({
  name: "system.doctor",
  title: "Environment doctor",
  summary: "Discover Steam/GMod/CS:S/HL2 install, VPK index, FGD, vbsp/vvis/vrad and Chrome, then grade every dependency as blocker or degrade.",
  mutates: false,
  inputSchema: {type: "object", additionalProperties: false,
    properties: {game: {type: "string", maxLength: 60},
      overrides: {type: "object"},
      includeConfig: {type: "boolean"}}},
  example: {game: "garrys-mod"},
  handler: (session, params) => {
    const game = params.game ?? session?.game ?? "garrys-mod";
    const config = discoverGameConfig({game, overrides: params.overrides ?? {}});
    const report = runDoctor(config);
    return {schema: COMMAND_SCHEMA, report,
      ...(params.includeConfig === true ? {config} : {})};
  }
});

/* ------------------------------------------------------------------ */
/* public surface                                                       */
/* ------------------------------------------------------------------ */

/** Every command, in the documented order. */
export const AI_COMMANDS = Object.freeze([...registry.values()]);

export const COMMAND_NAMES = Object.freeze(AI_COMMANDS.map((command) => command.name));

/** Serializable catalogue entry: never exposes handler code to an AI. */
const describe = (command, {full = false} = {}) => ({
  name: command.name,
  title: command.title,
  summary: command.summary,
  mutates: command.mutates,
  ...(full ? {inputSchema: command.inputSchema, example: command.example} : {})
});

export function listCommands() {
  return AI_COMMANDS.map((command) => describe(command));
}

/** Help for one command, or the whole catalogue when `name` is omitted. */
export function getCommandHelp(name = null) {
  if (name == null) {
    return {schema: COMMAND_SCHEMA, commandCount: AI_COMMANDS.length,
      usage: "session.exec(<name>, <params>) — every command returns compact JSON",
      commands: listCommands()};
  }
  const command = registry.get(String(name));
  if (!command) {
    return {ok: false, code: "COMMAND_UNKNOWN",
      message: "No command named " + JSON.stringify(String(name)),
      suggestions: ["known commands: " + COMMAND_NAMES.join(", ")],
      autoFixCommand: null,
      commands: COMMAND_NAMES};
  }
  return {ok: true, command: describe(command, {full: true})};
}

/**
 * Validate params against a command's schema without running anything.
 *
 * @returns {{ok:true, value:object}|{ok:false, code:string, message:string,
 *           field:string|null, expected:string|null, suggestions:string[]}}
 */
export function validateCommandInput(name, params = {}) {
  const command = registry.get(String(name));
  if (!command) {
    return {ok: false, code: "COMMAND_UNKNOWN",
      message: "No command named " + JSON.stringify(String(name)),
      field: "command", expected: "one of " + COMMAND_NAMES.join(", "),
      suggestions: ["call getCommandHelp() for the catalogue"]};
  }
  if (params === null || params === undefined) params = {};
  if (typeof params !== "object" || Array.isArray(params)) {
    return {ok: false, code: "INPUT_INVALID",
      message: "Params must be a JSON object", field: "params",
      expected: "object", suggestions: ["pass {} when a command takes no parameters"]};
  }
  const problems = [];
  collect(command.inputSchema, params, "params", problems);
  if (problems.length) {
    const problem = problems[0];
    return {ok: false, code: "INPUT_INVALID",
      message: "Invalid " + problem.path + ": expected " + problem.expected +
        ", received " + JSON.stringify(problem.received),
      field: problem.path, expected: problem.expected,
      suggestions: ["getCommandHelp(" + JSON.stringify(command.name) +
        ") shows the schema and an example"]};
  }
  return {ok: true, value: params};
}

const CANNED = Object.freeze([
  {test: /^ASSET_/,
    suggestions: ["material and model names are case-sensitive VPK paths",
      "list real names with assets.materials {query, maxResults}"]},
  {test: /^(GEOMETRY|SURFACE|ENTITY|ORG|PROP|LIGHT|SPRINKLE|PATH|CONNECTION)/,
    suggestions: ["read the numeric detail in message: it names the measured fact",
      "doc.info reports the current counts and revision"]},
  {test: /NOT_FOUND|_MISSING$|NO_SUCH/,
    suggestions: ["ids are decimal strings, not array indices",
      "doc.info lists solids/entities; org.structure prefab_export shows ids too"]},
  {test: /INPUT_INVALID|COMMAND_UNKNOWN|INPUT_LIMIT/,
    suggestions: ["call getCommandHelp(name) and copy its example shape"]},
  {test: /SESSION_/,
    suggestions: ["create or open a map before editing"]}
]);

/** Turn any thrown value into the one refusal shape this software promises. */
export function formatSelfHealingError(error, commandName = null) {
  const code = typeof error?.code === "string" && error.code.length
    ? error.code
    : "COMMAND_FAILED";
  let message = String(error?.message ?? error ?? "unknown failure");
  // `VmfError` prefixes its message with the code; the code is already a field.
  if (message.startsWith(code + ":")) message = message.slice(code.length + 1).trim();
  const suggestions = [...(error?.suggestions ?? [])];
  if (!suggestions.length) {
    for (const canned of CANNED) {
      if (canned.test.test(code)) { suggestions.push(...canned.suggestions); break; }
    }
  }
  if (!suggestions.length) {
    suggestions.push("doc.info shows the document revision; doc.checkpoint lets you roll back");
  }
  const autoFixCommand = error?.autoFixCommand
    ?? (code === "SESSION_MISSING" ? "ai_hammer_session {\"action\":\"create\"}"
      : /NOT_FOUND|_MISSING$/.test(code) ? "doc.info {}"
        : code === "INPUT_INVALID" && commandName
          ? "getCommandHelp(" + JSON.stringify(commandName) + ")"
          : null);
  return {
    ok: false,
    ...(commandName ? {command: commandName} : {}),
    code,
    message,
    ...(error?.field != null ? {field: error.field} : {}),
    ...(error?.expected != null ? {expected: error.expected} : {}),
    suggestions,
    ...(autoFixCommand ? {autoFixCommand} : {})
  };
}

/** Look up a command descriptor (used by the session dispatcher). */
export function findCommand(name) {
  return registry.get(String(name)) ?? null;
}

export default {
  schema: COMMAND_SCHEMA,
  commands: AI_COMMANDS,
  names: COMMAND_NAMES,
  /** Which kernel each command family is wired to, so a reader can trace a verb
   *  to the module that owns its rules. */
  wiring: Object.freeze({
    "doc.*": "src/core/document.mjs",
    "assets.*": "src/core/assets.mjs",
    "geo.*": "src/core/geometry.mjs",
    "surface.*": "src/core/surface.mjs",
    "entity.*": "src/core/entities.mjs",
    "org.*": "src/core/organization.mjs",
    "inspect.*": "src/core/inspector.mjs",
    "compile.*": "src/core/compiler.mjs",
    "viewport.*": "src/core/viewport.mjs",
    "system.*": "src/app/game-config.mjs"
  }),
  listCommands,
  getCommandHelp,
  validateCommandInput,
  formatSelfHealingError,
  findCommand
};
