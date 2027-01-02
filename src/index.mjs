/**
 * AI-Hammer — the unified JavaScript SDK entry point (Phase 3, HB-047).
 *
 * One import path for the whole software. Everything below is a *stable*
 * surface: the nine kernels, the three application modules and the two bins all
 * publish through here, so a caller never has to know that `document.mjs` and
 * `geometry.mjs` live in different folders or that the session wraps them.
 *
 * ```js
 * import {HammerSession, AI_COMMANDS, createMcpServer} from "ai-native-source-editor";
 *
 * const session = HammerSession.create({skyname: "sky_day01_01"});
 * session.exec("geo.primitive", {kind: "block", bounds: {min: [-256,-256,0], max: [256,256,128]}});
 * session.exec("doc.info");
 * ```
 *
 * The namespace exports (`document`, `geometry`, …) are the kernels themselves,
 * re-exported under their short names; the named exports are the pieces callers
 * use most. Nothing here reaches the network, spawns a process or touches a
 * game install at import time.
 */
import * as documentKernel from "./core/document.mjs";
import * as assetsKernel from "./core/assets.mjs";
import * as geometryKernel from "./core/geometry.mjs";
import * as surfaceKernel from "./core/surface.mjs";
import * as entitiesKernel from "./core/entities.mjs";
import * as organizationKernel from "./core/organization.mjs";
import * as inspectorKernel from "./core/inspector.mjs";
import * as compilerKernel from "./core/compiler.mjs";
import * as viewportKernel from "./core/viewport.mjs";
import * as gameConfigModule from "./app/game-config.mjs";
import * as aiCommandsModule from "./app/ai-commands.mjs";
import * as hammerSessionModule from "./app/hammer-session.mjs";
import * as mcpServerModule from "./app/mcp-server.mjs";

export const SDK_SCHEMA = "ai-hammer-sdk-hb047b-v1";

/* ------------------------------------------------------- the nine kernels */

export * as document from "./core/document.mjs";
export * as assets from "./core/assets.mjs";
export * as geometry from "./core/geometry.mjs";
export * as surface from "./core/surface.mjs";
export * as entities from "./core/entities.mjs";
export * as organization from "./core/organization.mjs";
export * as inspector from "./core/inspector.mjs";
export * as compiler from "./core/compiler.mjs";
export * as viewport from "./core/viewport.mjs";

/** One object holding every kernel, for callers that iterate modules. */
export const kernels = Object.freeze({
  document: documentKernel,
  assets: assetsKernel,
  geometry: geometryKernel,
  surface: surfaceKernel,
  entities: entitiesKernel,
  organization: organizationKernel,
  inspector: inspectorKernel,
  compiler: compilerKernel,
  viewport: viewportKernel
});

/* ------------------------------------------------------- the session layer */

export {HammerSession, SESSION_SCHEMA, SESSION_FILE_NAME, openFixtureSession}
  from "./app/hammer-session.mjs";

export {AI_COMMANDS, COMMAND_NAMES, COMMAND_SCHEMA, CommandError, findCommand,
  formatSelfHealingError, getCommandHelp, listCommands,
  validateCommandInput} from "./app/ai-commands.mjs";

export {MCP_SERVER_SCHEMA, MCP_PROTOCOL_VERSIONS, MCP_TOOLS, SERVER_INFO,
  callTool, createMcpServer, handleMessage, listTools} from "./app/mcp-server.mjs";

export {DEFAULT_GAME, GAME_ALIASES, GAME_CONFIG_SCHEMA, DOCTOR_SCHEMA,
  discoverGameConfig, discoverSteamRoots, formatDoctorReport, resolveGameProfile,
  runDoctor} from "./app/game-config.mjs";

/* -------------------------------------------------------- document re-exports */

export {MapDocument, IdAllocator, DOCUMENT_SCHEMA, ID_KINDS, brushBounds,
  inspectDocument} from "./core/document.mjs";
export {AssetRegistry, ASSETS_SCHEMA, CANONICAL_MODEL_ORIENTATIONS,
  CURATED_PALETTES, createAssetRegistry} from "./core/assets.mjs";
export {HAMMER_CHECK_CATALOG} from "./core/inspector.mjs";
export {COMPILE_PRESETS} from "./core/compiler.mjs";
export {
  CSGO_DEAD_PAK_EXTENSIONS,
  CSGO_DEAD_PAK_PREFIXES,
  DEFAULT_COMPILER_CPU_CAP_RATIO,
  appendCompilerThreadArgs,
  auditUncompressedBspLightingAndEntities,
  collectCleanPackEntries,
  isCsgoDeadPakAsset,
  packAndCompressBsp,
  prepareGmodCompileDir,
  resolveCompilerThreadLimit,
  validateDemoteSidecarForVmf,
  writePackListFile,
} from "./source-porting-pipeline.mjs";
export {
  inspectMp3Header,
  inspectWavHeader,
  resolveTargetMp3BitrateKbps,
  VALID_SOURCE_AUDIO_RATES,
} from "./formats/audio.mjs";
export {
  auditEmbeddedModelsIntegrity,
  inspectMdlHeader,
  isMultiBoneV49Mdl,
} from "./formats/mdl.mjs";
export { repairEmptyBrushEntities } from "./porting/empty-brush-repair.mjs";
export {
  decodeVisRow,
  encodeVisRow,
  reprojectBspVisibilityConservative,
} from "./porting/bsp-vis-reproject.mjs";
export {
  auditAndPruneOversizedVisclusters,
  demoteTranslucentWorldBrushesToFuncDetail,
} from "./porting/vvis-geometry-optimizer.mjs";

/**
 * The software's own one-screen description: what it can do, which kernels and
 * commands are wired, and where the entries live. Deliberately data, so a
 * health check or an MCP `initialize` can publish it verbatim.
 */
export function describeSoftware() {
  return {
    schema: SDK_SCHEMA,
    name: "AI-Hammer",
    version: "3.0.0-hb047b",
    description: "A Source 1 map editor built for AI agents: stateful session, " +
      "18 orthogonal commands, JSON-RPC MCP server, CLI and SDK.",
    entries: {
      sdk: "src/index.mjs",
      cli: "bin/ai-hammer.mjs",
      mcp: "bin/ai-hammer-mcp.mjs",
      session: "src/app/hammer-session.mjs",
      commands: "src/app/ai-commands.mjs"
    },
    kernels: Object.entries(kernels).map(([name, module]) => ({
      name,
      file: "src/core/" + name + ".mjs",
      exportCount: Object.keys(module).length
    })),
    commandCount: aiCommandsModule.AI_COMMANDS.length,
    commands: aiCommandsModule.COMMAND_NAMES,
    tools: mcpServerModule.MCP_TOOLS.map((tool) => tool.name),
    session: {open: typeof hammerSessionModule.HammerSession.open === "function",
      resume: typeof hammerSessionModule.HammerSession.resume === "function"},
    game: gameConfigModule.DEFAULT_GAME
  };
}

export default {
  schema: SDK_SCHEMA,
  HammerSession: hammerSessionModule.HammerSession,
  AI_COMMANDS: aiCommandsModule.AI_COMMANDS,
  createMcpServer: mcpServerModule.createMcpServer,
  discoverGameConfig: gameConfigModule.discoverGameConfig,
  runDoctor: gameConfigModule.runDoctor,
  kernels,
  describeSoftware
};
