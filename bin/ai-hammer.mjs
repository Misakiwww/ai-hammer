#!/usr/bin/env node
/**
 * `ai-hammer` — the AI-Hammer command line (Phase 3, HB-047).
 *
 * The CLI exists for the same reason the MCP server does: an agent should be
 * able to drive this software with no wrapper, and a human debugging an agent
 * should get the same bytes the agent saw. So:
 *
 *  - **stdout is JSON and nothing else.** Progress notes never land on stdout,
 *    because a caller that parses one line of prose as JSON is a caller that
 *    has to special-case this tool.
 *  - **Exit codes are a contract**, not a mood: `0` the operation succeeded,
 *    `1` the map or the arguments refused this specific request (and a
 *    self-healing JSON body says how to fix it), `2` the invocation itself was
 *    malformed (unknown subcommand, missing operand).
 *  - **`runCli(argv, io)` is exported and free of global state**, so a test can
 *    drive the whole CLI in-process with injected streams and no `spawn`.
 *
 * Session handling is deliberately thin: `--vmf` opens a map, `--save` writes
 * the working document back, and an `exec`/`batch` that edited a map opened
 * from a file leaves the file alone unless `--save` was asked for. That is the
 * same rule Hammer follows with "Save" versus "Save As", and it is what keeps
 * an agent's exploratory edits from destroying a source map.
 */
import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {HammerSession} from "../src/app/hammer-session.mjs";
import {createMcpServer} from "../src/app/mcp-server.mjs";
import {COMMAND_NAMES, formatSelfHealingError, getCommandHelp,
  listCommands} from "../src/app/ai-commands.mjs";

const EXIT_OK = 0;
const EXIT_BUSINESS = 1;
const EXIT_USAGE = 2;

const USAGE = [
  "ai-hammer — Source 1 map editor for AI agents",
  "",
  "  ai-hammer doctor [--game <profile>]",
  "  ai-hammer help [<command>]",
  "  ai-hammer commands",
  "  ai-hammer new <vmf> [--skyname <name>] [--game <profile>]",
  "  ai-hammer open <vmf>",
  "  ai-hammer exec <command> [--input <json> | --input-file <path>]",
  "                 [--vmf <path>] [--save [<path>]] [--session <path>]",
  "  ai-hammer batch [--input <json> | --input-file <path>]",
  "                  [--vmf <path>] [--save [<path>]] [--session <path>]",
  "  ai-hammer mcp [--vmf <path>] [--session <path>] [--game <profile>]",
  "",
  "Exit codes: 0 success, 1 business/parameter refusal (self-healing JSON on",
  "stdout), 2 usage error."
].join("\n");

/* ------------------------------------------------------------------ */
/* argv parsing                                                        */
/* ------------------------------------------------------------------ */

const FLAGS = Object.freeze({
  doctor: {values: ["game"], booleans: []},
  help: {values: [], booleans: []},
  commands: {values: [], booleans: []},
  new: {values: ["skyname", "game"], booleans: []},
  open: {values: [], booleans: []},
  exec: {values: ["input", "input-file", "vmf", "session", "save"], booleans: []},
  batch: {values: ["input", "input-file", "vmf", "session", "save"], booleans: []},
  mcp: {values: ["vmf", "session", "game"], booleans: []}
});

class UsageError extends Error {
  constructor(message, {field = null, expected = null} = {}) {
    super(message);
    this.name = "UsageError";
    this.code = "CLI_USAGE";
    this.field = field;
    this.expected = expected;
  }
}

export function parseArgv(argv) {
  const args = [...argv];
  if (!args.length) {
    throw new UsageError("No subcommand given",
      {field: "argv", expected: Object.keys(FLAGS).join(" | ")});
  }
  const subcommand = String(args.shift());
  const spec = FLAGS[subcommand];
  if (!spec) {
    throw new UsageError("Unknown subcommand " + JSON.stringify(subcommand),
      {field: "argv[0]", expected: Object.keys(FLAGS).join(" | ")});
  }
  const positionals = [];
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith("--")) { positionals.push(token); continue; }
    const body = token.slice(2);
    const equals = body.indexOf("=");
    const key = equals >= 0 ? body.slice(0, equals) : body;
    if (!spec.values.includes(key) && !spec.booleans.includes(key)) {
      throw new UsageError("Unknown option --" + key + " for " + subcommand,
        {field: key,
          expected: [...spec.values, ...spec.booleans].join(" | ") || "none"});
    }
    if (equals >= 0) { options[key] = body.slice(equals + 1); continue; }
    if (spec.booleans.includes(key)) { options[key] = true; continue; }
    const next = args[index + 1];
    // `--save` alone means "write back to the map's own file".
    if (key === "save" && (next === undefined || next.startsWith("--"))) {
      options.save = true;
      continue;
    }
    if (next === undefined || next.startsWith("--")) {
      throw new UsageError("--" + key + " needs a value",
        {field: key, expected: "a value after --" + key});
    }
    options[key] = next;
    index += 1;
  }
  return {subcommand, positionals, options};
}

/* ------------------------------------------------------------------ */
/* io                                                                  */
/* ------------------------------------------------------------------ */

function makeIo(io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  const line = String;
  return {
    stdout(text) {
      const value = line(text);
      out.write(value.endsWith("\n") ? value : value + "\n");
    },
    stderr(text) {
      const value = line(text);
      err.write(value.endsWith("\n") ? value : value + "\n");
    },
    readInput: typeof io.readInput === "function" ? io.readInput : null,
    stdin: io.stdin ?? process.stdin,
    stdoutStream: out
  };
}

const emit = (io, payload) => { io.stdout(JSON.stringify(payload)); return payload; };

function readJson({options, io, kind}) {
  if (options["input-file"] !== undefined) {
    const path = resolve(options["input-file"]);
    if (!existsSync(path)) {
      throw new UsageError("No such input file: " + path,
        {field: "--input-file", expected: "an existing path containing JSON"});
    }
    const text = readFileSync(path, "utf8");
    try { return JSON.parse(text); }
    catch (error) {
      throw new UsageError("--input-file is not valid JSON: " + (error?.message ?? error),
        {field: "--input-file", expected: "JSON text"});
    }
  }
  if (options.input !== undefined) {
    try { return JSON.parse(options.input); }
    catch (error) {
      throw new UsageError("--input is not valid JSON: " + (error?.message ?? error),
        {field: "--input", expected: "inline JSON"});
    }
  }
  if (io.readInput) {
    const text = io.readInput();
    if (typeof text === "string" && text.trim().length) {
      try { return JSON.parse(text); }
      catch (error) {
        throw new UsageError("stdin is not valid JSON: " + (error?.message ?? error),
          {field: "stdin", expected: "JSON text"});
      }
    }
  }
  if (kind === "exec") {
    throw new UsageError("exec needs --input or --input-file",
      {field: "--input", expected: 'JSON params, e.g. --input "{\\"kind\\":\\"block\\",\\"bounds\\":{...}}"',
        });
  }
  throw new UsageError("batch needs --input or --input-file",
    {field: "--input", expected: 'JSON {"steps":[{"command":"...","params":{}}]}'});
}

function assertMapExists(path, field) {
  const absolute = resolve(path);
  if (!existsSync(absolute)) {
    throw new UsageError("No such map: " + absolute,
      {field, expected: "an existing .vmf file"});
  }
  return absolute;
}

/** Open a session from `--session`/`--vmf`, or create an empty one.
 *
 *  `--session` alone resumes the recorded state; `--session` *and* `--vmf`
 *  reopens that map instead of the recorded one, which is how a caller says
 *  "same settings, different map" without deleting the session file. */
function openSession({options, base}) {
  if (options.session !== undefined) {
    const absolute = resolve(options.session);
    if (!existsSync(absolute)) {
      throw new UsageError("No session file at " + absolute,
        {field: "--session", expected: "an existing .ai-hammer-session.json"});
    }
    if (options.vmf !== undefined) {
      return {session: HammerSession.open(assertMapExists(options.vmf, "--vmf"), base),
        resumed: false};
    }
    return {session: HammerSession.resume(absolute, base), resumed: true};
  }
  if (options.vmf !== undefined) {
    return {session: HammerSession.open(assertMapExists(options.vmf, "--vmf"), base),
      resumed: false};
  }
  // No map named: an empty in-memory document is the honest default for an
  // editing command, because `new` needs a target path but `exec` does not.
  return {session: HammerSession.create(base), resumed: false};
}

/* ------------------------------------------------------------------ */
/* subcommands                                                         */
/* ------------------------------------------------------------------ */

function helpPayload(help) {
  return {ok: true, commandCount: COMMAND_NAMES.length, usage: USAGE, ...help};
}

async function dispatch({subcommand, positionals, options}, io, base) {
  switch (subcommand) {
    case "doctor": {
      const session = HammerSession.create({...base, game: options.game ?? "garrys-mod"});
      const report = session.doctor();
      return {exitCode: report.ok ? EXIT_OK : EXIT_BUSINESS,
        payload: {ok: report.ok, code: report.ok ? undefined : "ENVIRONMENT_BLOCKED",
          report, session: session.status(),
          ...(report.ok ? {} : {suggestions: report.blockers.map((id) =>
            "fix [" + id + "] — see report.checks"),
            autoFixCommand: "ai-hammer doctor"})}};
    }
    case "help": {
      const help = getCommandHelp(positionals[0] ?? null);
      if (help.ok === false) return {exitCode: EXIT_BUSINESS, payload: help};
      return {exitCode: EXIT_OK, payload: helpPayload(help)};
    }
    case "commands":
      return {exitCode: EXIT_OK, payload: {ok: true, usage: USAGE,
        commandCount: listCommands().length, commands: listCommands()}};
    case "new": {
      const target = positionals[0];
      if (!target) {
        throw new UsageError("new needs a target path",
          {field: "argv[1]", expected: "a .vmf path to create"});
      }
      const session = HammerSession.create({...base, skyname: options.skyname,
        game: options.game ?? "garrys-mod"});
      const saved = session.save(session.resolvePath(target));
      return {exitCode: EXIT_OK,
        payload: {ok: true, command: "new", saved, session: session.status()}};
    }
    case "open": {
      const target = positionals[0];
      if (!target) {
        throw new UsageError("open needs a map path",
          {field: "argv[1]", expected: "an existing .vmf"});
      }
      const session = HammerSession.open(assertMapExists(target, "argv[1]"), base);
      return {exitCode: EXIT_OK,
        payload: {ok: true, command: "open", doc: session.doc.info(),
          session: session.status()}};
    }
    case "exec": {
      const command = positionals[0];
      if (!command) {
        throw new UsageError("exec needs a command name",
          {field: "argv[1]", expected: COMMAND_NAMES.join(" | ")});
      }
      const params = readJson({options, io, kind: "exec"});
      const {session, resumed} = openSession({options, base});
      // execAsync returns the same value for every synchronous command and
      // actually waits for the 3D renderer, so the CLI never prints a Promise.
      const outcome = await session.execAsync(command, params);
      if (!outcome.ok) return {exitCode: EXIT_BUSINESS, payload: outcome};
      let saved = null;
      if (options.save) {
        saved = session.save(typeof options.save === "string" ? options.save : null);
      }
      if (options.session !== undefined) session.persist(options.session);
      return {exitCode: EXIT_OK,
        payload: {...outcome, resumed, ...(saved ? {saved} : {}),
          session: session.status()}};
    }
    case "batch": {
      const body = readJson({options, io, kind: "batch"});
      const steps = Array.isArray(body) ? body : body?.steps;
      const atomic = Array.isArray(body) ? true : body?.atomic !== false;
      const {session, resumed} = openSession({options, base});
      const outcome = await session.execBatch(steps, {atomic});
      if (!outcome.ok) return {exitCode: EXIT_BUSINESS, payload: outcome};
      let saved = null;
      if (options.save) {
        saved = session.save(typeof options.save === "string" ? options.save : null);
      }
      if (options.session !== undefined) session.persist(options.session);
      return {exitCode: EXIT_OK,
        payload: {...outcome, resumed, ...(saved ? {saved} : {}),
          session: session.status()}};
    }
    default: {
      const {session} = openSession({options, base});
      const server = createMcpServer({session, input: io.stdin,
        output: io.stdoutStream, workDir: base.workDir,
        compileLauncher: base.compileLauncher, assets: base.assets});
      server.start();
      // stdout now belongs to the protocol: the banner goes to stderr, because a
      // single JSON line on stdout would be read as a (malformed) frame.
      io.stderr(JSON.stringify({ok: true, command: "mcp", transport: "stdio",
        protocol: "JSON-RPC 2.0", tools: 21,
        vmfPath: session.doc.filePath}));
      return {exitCode: EXIT_OK, server,
        payload: {ok: true, command: "mcp", transport: "stdio",
          protocol: "JSON-RPC 2.0", tools: 21, vmfPath: session.doc.filePath}};
    }
  }
}

function usagePayload(error) {
  return {ok: false, code: "CLI_USAGE", message: error.message,
    ...(error.field ? {field: "cli." + error.field} : {}),
    ...(error.expected ? {expected: error.expected} : {}),
    suggestions: ["ai-hammer help", "ai-hammer commands"], usage: USAGE};
}

/**
 * Drive the CLI.
 *
 * @param {string[]} argv arguments after the executable (no `node`, no script)
 * @param {{stdout?:object, stderr?:object, stdin?:object, readInput?:Function,
 *          workDir?:string, assets?:object, compileLauncher?:Function}} io
 * @returns {Promise<{exitCode:number, payload:object|null}>}
 */
export async function runCli(argv = [], io = {}) {
  const streams = makeIo(io);
  const base = {workDir: io.workDir ?? process.cwd(),
    compileLauncher: io.compileLauncher, assets: io.assets};
  let request;
  try { request = parseArgv(argv); }
  catch (error) {
    const payload = usagePayload(error);
    emit(streams, payload);
    return {exitCode: EXIT_USAGE, payload};
  }
  try {
    const outcome = await dispatch(request, streams, base);
    // `mcp` has already claimed stdout for the protocol (and printed its banner
    // on stderr), so it must not emit an extra JSON document.
    if (!outcome.server) emit(streams, outcome.payload);
    return outcome.server
      ? {exitCode: outcome.exitCode, payload: outcome.payload, server: outcome.server}
      : {exitCode: outcome.exitCode, payload: outcome.payload};
  } catch (error) {
    if (error instanceof UsageError) {
      const payload = usagePayload(error);
      emit(streams, payload);
      return {exitCode: EXIT_USAGE, payload};
    }
    const payload = formatSelfHealingError(error);
    emit(streams, payload);
    return {exitCode: EXIT_BUSINESS, payload};
  }
}

/* Only run when this file is the process entry point. */
function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return resolve(entry) === resolve(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedDirectly()) {
  const {exitCode} = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}

export default runCli;
