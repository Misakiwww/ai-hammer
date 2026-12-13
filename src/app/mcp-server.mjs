/**
 * AI-Hammer — standard JSON-RPC 2.0 MCP server over stdio (Phase 3, HB-047).
 *
 * The point of this file is that an external agent does not need to know
 * anything about this repository: it speaks Model Context Protocol, reads
 * `tools/list`, and calls `tools/call`. Everything else — the 18 command verbs,
 * batching, session control, help — is a tool.
 *
 * Two invariants the implementation keeps:
 *
 *  1. **The transport is injected.** `createMcpServer({session, input, output})`
 *     defaults to `process.stdin`/`process.stdout`, but accepts any pair of
 *     streams. That is what makes the protocol itself testable in-process with
 *     no child process, which is the only way a stream test can be honest.
 *  2. **Notifications get no reply.** JSON-RPC forbids answering a message with
 *     no `id`; `notifications/initialized` therefore only updates state. A
 *     server that replies anyway breaks strict clients, so this is enforced by
 *     the dispatcher rather than by each handler.
 *
 * Errors are split the MCP way: a protocol fault (unknown method, bad request)
 * is a JSON-RPC `error`; a *tool* fault (the map refused the edit) is a normal
 * `result` with `isError: true` and the self-healing body inside, because an
 * agent has to read the suggestions to recover.
 */
import {createInterface} from "node:readline";
import {HammerSession} from "./hammer-session.mjs";
import {AI_COMMANDS, COMMAND_NAMES, formatSelfHealingError, getCommandHelp,
  listCommands} from "./ai-commands.mjs";

export const MCP_SERVER_SCHEMA = "ai-hammer-mcp-hb047b-v1";
export const MCP_PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2024-11-05"]);
export const SERVER_INFO = Object.freeze({
  name: "ai-hammer",
  title: "AI-Hammer — Source 1 map editor",
  version: "3.0.0-hb047b"
});

const JSONRPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
});

const jsonrpcError = (id, code, message, data = undefined) => ({
  jsonrpc: "2.0", id: id ?? null,
  error: {...{code, message}, ...(data === undefined ? {} : {data})}
});

/* ------------------------------------------------------------------ */
/* tool catalogue                                                       */
/* ------------------------------------------------------------------ */

/** Every AI command becomes `<name with dots kept>` so the mapping is 1:1 and a
 *  reader never has to guess a rename. */
const commandTools = () => AI_COMMANDS.map((command) => ({
  name: command.name,
  description: command.summary,
  inputSchema: command.inputSchema,
  annotations: {
    title: command.title,
    readOnlyHint: command.mutates === false,
    destructiveHint: false,
    idempotentHint: command.mutates === false
  }
}));

const CONTROL_TOOLS = Object.freeze([
  {
    name: "ai_hammer_batch",
    description: "Run several commands as one atomic unit. On any failure the document " +
      "is restored to the exact bytes it had before the batch, and the failure names " +
      "the step index and command that refused.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["steps"],
      properties: {
        steps: {type: "array", minItems: 1, items: {type: "object",
          required: ["command"], properties: {
            command: {type: "string", minLength: 1},
            params: {type: "object"}}}},
        atomic: {type: "boolean"}
      }
    }
  },
  {
    name: "ai_hammer_session",
    description: "Create, open, save, resume or report the editing session. `status` " +
      "lists revision, dirty flag, undo depth, checkpoints and paths.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: {type: "string",
          enum: ["create", "open", "save", "resume", "status", "persist", "discard"]},
        vmf: {type: "string", minLength: 1},
        out: {type: "string", minLength: 1},
        session: {type: "string", minLength: 1},
        game: {type: "string", maxLength: 60},
        skyname: {type: "string", maxLength: 60},
        undo: {type: "boolean"},
        redo: {type: "boolean"},
        checkpoint: {type: "string", maxLength: 80},
        restoreCheckpoint: {type: "string", maxLength: 80},
        autosave: {type: "string", minLength: 1}
      }
    }
  },
  {
    name: "ai_hammer_help",
    description: "The command catalogue, or the full schema and example of one command.",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {name: {type: "string", minLength: 1}}
    }
  }
]);

const TOOLS = Object.freeze([...commandTools(), ...CONTROL_TOOLS]);

const toolByName = new Map(TOOLS.map((tool) => [tool.name, tool]));

/* ------------------------------------------------------------------ */
/* tool dispatch                                                        */
/* ------------------------------------------------------------------ */

/** Errors as `content` blocks with `isError`, which is what an agent reads. */
const toolError = (payload) => ({
  content: [{type: "text", text: JSON.stringify(payload)}],
  structuredContent: payload,
  isError: true
});

const toolOk = (payload) => ({
  content: [{type: "text", text: JSON.stringify(payload)}],
  structuredContent: payload,
  isError: false
});

function sessionAction(state, args) {
  const {action} = args;
  const need = (value, field) => {
    if (typeof value !== "string" || !value.trim()) {
      throw Object.assign(new Error(field + " is required for action " + action),
        {code: "INPUT_INVALID", field: "arguments." + field});
    }
    return value;
  };
  switch (action) {
    case "create": {
      state.session = HammerSession.create({
        game: args.game ?? state.session?.game ?? "garrys-mod",
        skyname: args.skyname ?? undefined,
        workDir: state.workDir,
        compileLauncher: state.compileLauncher,
        assets: state.assets});
      if (args.session) state.session.persist(args.session);
      return {schema: MCP_SERVER_SCHEMA, session: state.session.status()};
    }
    case "open": {
      const vmf = need(args.vmf, "vmf");
      state.session = HammerSession.open(vmf, {
        game: args.game ?? "garrys-mod",
        workDir: state.workDir,
        compileLauncher: state.compileLauncher,
        assets: state.assets});
      if (args.session) state.session.persist(args.session);
      return {schema: MCP_SERVER_SCHEMA, session: state.session.status()};
    }
    case "resume": {
      const file = need(args.session, "session");
      state.session = HammerSession.resume(file, {workDir: state.workDir,
        compileLauncher: state.compileLauncher, assets: state.assets});
      return {schema: MCP_SERVER_SCHEMA, session: state.session.status()};
    }
    case "save": {
      const open = requireSession(state);
      const saved = open.save(args.out ?? null);
      return {schema: MCP_SERVER_SCHEMA, saved, session: open.status()};
    }
    case "persist": {
      const open = requireSession(state);
      const persisted = open.persist(args.session ?? open.sessionPath);
      return {schema: MCP_SERVER_SCHEMA, persisted, session: open.status()};
    }
    case "discard": {
      const open = requireSession(state);
      const discarded = open.discardSession();
      return {schema: MCP_SERVER_SCHEMA, discarded};
    }
    case "status":
    default: {
      const open = requireSession(state);
      const result = {schema: MCP_SERVER_SCHEMA, session: open.status(),
        doc: open.doc.info()};
      if (args.undo === true) result.undo = open.undo();
      if (args.redo === true) result.redo = open.redo();
      if (args.checkpoint) result.checkpoint = open.checkpoint(args.checkpoint);
      if (args.restoreCheckpoint) {
        result.restoreCheckpoint = open.restoreCheckpoint(args.restoreCheckpoint);
      }
      if (args.autosave) result.autosave = open.autosave(args.autosave);
      return result;
    }
  }
}

function requireSession(state) {
  if (!state.session) {
    throw Object.assign(new Error("No map is open; call ai_hammer_session first"),
      {code: "SESSION_MISSING", field: "action",
        autoFixCommand: "ai_hammer_session {\"action\":\"create\"}",
        suggestions: ["ai_hammer_session {\"action\":\"create\"}",
          "ai_hammer_session {\"action\":\"open\",\"vmf\":\"<path>\"}"]});
  }
  return state.session;
}

/** Call one tool. Never throws: the outcome is always an MCP tool result. */
export function callTool(state, name, args = {}) {
  const tool = toolByName.get(String(name));
  if (!tool) {
    return toolError({
      ok: false, code: "TOOL_UNKNOWN",
      message: "No tool named " + JSON.stringify(String(name)),
      suggestions: TOOLS.map((entry) => entry.name),
      autoFixCommand: "ai_hammer_help {}"
    });
  }
  const params = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  try {
    if (name === "ai_hammer_help") {
      const help = getCommandHelp(params.name ?? null);
      if (params.name && help.ok === false) return toolError(help);
      return toolOk({...help, tools: TOOLS.map((entry) => entry.name)});
    }
    if (name === "ai_hammer_batch") {
      const open = requireSession(state);
      const outcome = open.execBatch(params.steps ?? [],
        {atomic: params.atomic !== false});
      // A batch containing a 3D render settles a frame later.
      if (outcome && typeof outcome.then === "function") {
        return outcome.then((settled) => settled.ok ? toolOk(settled) : toolError(settled),
          (error) => toolError(formatSelfHealingError(error, name)));
      }
      return outcome.ok ? toolOk(outcome) : toolError(outcome);
    }
    if (name === "ai_hammer_session") {
      return toolOk(sessionAction(state, params));
    }
    const open = requireSession(state);
    // `exec` is synchronous for the whole catalogue except a 3D render, which
    // waits on the renderer; `execAsync` returns the same value for everything
    // else, so the tool always produces one finished result.
    const outcome = open.execAsync(name, params);
    if (outcome && typeof outcome.then === "function") {
      return outcome.then((settled) => settled.ok ? toolOk(settled) : toolError(settled),
        (error) => toolError(formatSelfHealingError(error, name)));
    }
    return outcome.ok ? toolOk(outcome) : toolError(outcome);
  } catch (error) {
    return toolError(formatSelfHealingError(error, name));
  }
}

/* ------------------------------------------------------------------ */
/* JSON-RPC dispatch                                                    */
/* ------------------------------------------------------------------ */

/**
 * Handle one decoded JSON-RPC message.
 *
 * @returns {object|null} the response envelope, or null when the message was a
 *          notification (no `id`) and therefore must not be answered.
 */
export function handleMessage(state, message) {
  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return jsonrpcError(null, JSONRPC_ERRORS.INVALID_REQUEST,
      "A JSON-RPC message must be an object");
  }
  const {id, method, params} = message;
  const isNotification = id === undefined || id === null;
  if (typeof method !== "string" || !method.length) {
    return isNotification ? null
      : jsonrpcError(id, JSONRPC_ERRORS.INVALID_REQUEST, "A request needs a method");
  }
  const reply = (result) => isNotification ? null
    : {jsonrpc: "2.0", id, result};
  const fail = (code, text, data) => isNotification ? null
    : jsonrpcError(id, code, text, data);

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      const version = MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested : MCP_PROTOCOL_VERSIONS[0];
      state.clientInfo = params?.clientInfo ?? null;
      state.initialized = true;
      return reply({
        protocolVersion: version,
        capabilities: {tools: {listChanged: false}},
        serverInfo: {...SERVER_INFO, schema: MCP_SERVER_SCHEMA},
        instructions: "Open a map with ai_hammer_session, then use the 18 " +
          "ai-hammer commands. Call ai_hammer_help for the catalogue. " +
          "ai_hammer_batch rolls back completely if any step refuses."
      });
    }
    case "notifications/initialized":
      state.ready = true;
      return null;
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list":
      return reply({tools: TOOLS});
    case "tools/call": {
      const name = params?.name;
      if (typeof name !== "string" || !name.length) {
        return fail(JSONRPC_ERRORS.INVALID_PARAMS,
          "tools/call needs params.name");
      }
      const args = params?.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args)) {
        return fail(JSONRPC_ERRORS.INVALID_PARAMS,
          "tools/call params.arguments must be an object");
      }
      const result = callTool(state, name, args);
      // A tool that waits on the renderer answers a frame later; every other
      // tool answers inline. Both shapes are legal JSON-RPC responses.
      return result && typeof result.then === "function"
        ? result.then((settled) => reply(settled))
        : reply(result);
    }
    case "resources/list":
      return reply({resources: []});
    case "prompts/list":
      return reply({prompts: []});
    default:
      return fail(JSONRPC_ERRORS.METHOD_NOT_FOUND,
        "Unknown method " + JSON.stringify(method),
        {known: ["initialize", "notifications/initialized", "ping", "tools/list",
          "tools/call"]});
  }
}

/**
 * Build a server over injected streams.
 *
 * The returned object exposes the state, a synchronous `handle` for tests and
 * `start()`/`stop()` for the real stdio loop — the protocol never depends on
 * which of those a caller chose.
 */
export function createMcpServer({session = null, input = process.stdin,
  output = process.stdout, workDir = process.cwd(), compileLauncher = undefined,
  assets = undefined} = {}) {
  if (!input || typeof input.on !== "function") {
    throw new TypeError("createMcpServer needs a readable input stream");
  }
  if (!output || typeof output.write !== "function") {
    throw new TypeError("createMcpServer needs a writable output stream");
  }
  const state = {session, workDir, compileLauncher, assets, initialized: false,
    ready: false, clientInfo: null, requests: 0, errors: 0};
  let reader = null;

  const write = (payload) => {
    output.write(JSON.stringify(payload) + "\n");
    return payload;
  };

  /** Decode one line; a parse failure is answered, never thrown. A tool that
   *  resolves asynchronously writes its frame when it settles, so the `line`
   *  handler can accept either a response or a Promise of one. */
  const consume = (line) => {
    const text = String(line ?? "").trim();
    if (!text.length) return null;
    let message;
    try { message = JSON.parse(text); }
    catch (error) {
      state.errors += 1;
      return write(jsonrpcError(null, JSONRPC_ERRORS.PARSE_ERROR,
        "Invalid JSON: " + (error?.message ?? error)));
    }
    state.requests += 1;
    const response = handleMessage(state, message);
    if (response && typeof response.then === "function") {
      return response.then((settled) => {
        if (settled && settled.error) state.errors += 1;
        if (settled) write(settled);
        return settled;
      });
    }
    if (response && response.error) state.errors += 1;
    if (response) write(response);
    return response;
  };

  return {
    state,
    handle(message) { return handleMessage(state, message); },
    consume,
    /** Drain newline-delimited messages (test/one-shot helper). An array is a
     *  list of frames; a string is a stream chunk that may hold several. Returns
     *  the synchronous responses; async ones are awaited by `consumeAllAsync`. */
    consumeAll(chunks) {
      const out = [];
      const text = Array.isArray(chunks) ? chunks.join("\n") : String(chunks ?? "");
      for (const line of text.split(/\r?\n/)) {
        const result = consume(line);
        if (result && typeof result.then !== "function") out.push(result);
      }
      return out;
    },
    /** Same as `consumeAll` but waits for tools that answer asynchronously. */
    async consumeAllAsync(chunks) {
      const text = Array.isArray(chunks) ? chunks.join("\n") : String(chunks ?? "");
      const pending = text.split(/\r?\n/).filter((line) => line.trim().length)
        .map((line) => consume(line));
      return (await Promise.all(pending)).filter(Boolean);
    },
    start() {
      if (reader) return this;
      reader = createInterface({input, crlfDelay: Infinity, terminal: false});
      reader.on("line", consume);
      return this;
    },
    async stop() {
      if (reader) { reader.close(); reader = null; }
      return this;
    }
  };
}

/** Tool list, for documentation and tests that do not want a server instance. */
export function listTools() { return TOOLS; }

export {COMMAND_NAMES, TOOLS as MCP_TOOLS};

export default createMcpServer;
