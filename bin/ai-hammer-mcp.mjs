#!/usr/bin/env node
/**
 * `ai-hammer-mcp` — the stdio MCP server entry point (Phase 3, HB-047).
 *
 * All of the protocol lives in `src/app/mcp-server.mjs`, because a server that
 * can only be tested by spawning a process is a server nobody tests. This file
 * is the process boundary: parse two optional arguments, build a session,
 * hand `stdin`/`stdout` to the server, and keep the event loop alive.
 *
 * Contract kept here:
 *  - stdout carries newline-delimited JSON-RPC frames and nothing else;
 *  - a startup failure is printed to **stderr** as one JSON line and exits `1`,
 *    so a client that is mid-handshake sees a protocol error rather than a
 *    half-written response frame;
 *  - `--vmf` pre-opens a map, `--session` resumes a saved session, and with
 *    neither the server starts with no document open — `ai_hammer_session`
 *    then creates or opens one. That keeps the handshake legal in every case.
 */
import {existsSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {HammerSession} from "../src/app/hammer-session.mjs";
import {createMcpServer} from "../src/app/mcp-server.mjs";

const USAGE = "ai-hammer-mcp [--vmf <path>] [--session <path>] [--game <profile>]";

function fail(payload) {
  process.stderr.write(JSON.stringify(payload) + "\n");
  process.exitCode = 1;
}

function parse(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--help" || token === "-h") return {help: true};
    if (!token.startsWith("--")) {
      throw Object.assign(new Error("Unexpected argument " + JSON.stringify(token)),
        {code: "CLI_USAGE", field: "argv", expected: USAGE});
    }
    const key = token.slice(2);
    if (!["vmf", "session", "game"].includes(key)) {
      throw Object.assign(new Error("Unknown option --" + key),
        {code: "CLI_USAGE", field: key, expected: USAGE});
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw Object.assign(new Error("--" + key + " needs a value"),
        {code: "CLI_USAGE", field: key, expected: USAGE});
    }
    options[key] = next;
    index += 1;
  }
  return options;
}

/**
 * Build the server this process will serve.
 *
 * Exported so the same wiring can be driven in tests without spawning.
 */
export function buildServer({session = null, input = process.stdin,
  output = process.stdout, workDir = process.cwd()} = {}) {
  return createMcpServer({session, input, output, workDir});
}

function main(argv) {
  let options;
  try { options = parse(argv); }
  catch (error) {
    fail({ok: false, code: error.code ?? "CLI_USAGE", message: error.message,
      field: error.field ?? null, expected: error.expected ?? null, usage: USAGE});
    return;
  }
  if (options.help) {
    process.stdout.write(JSON.stringify({ok: true, usage: USAGE,
      protocol: "JSON-RPC 2.0 over stdio", tools: 21,
      note: "stdout is reserved for JSON-RPC frames; pass --vmf or use " +
        "ai_hammer_session to open a map"}) + "\n");
    return;
  }
  let session = null;
  try {
    if (options.session) {
      const path = resolve(options.session);
      if (!existsSync(path)) {
        fail({ok: false, code: "SESSION_PATH", message: "No session file at " + path,
          field: "session", expected: "an existing .ai-hammer-session.json"});
        return;
      }
      session = HammerSession.resume(path, {game: options.game});
    } else if (options.vmf) {
      const path = resolve(options.vmf);
      if (!existsSync(path)) {
        fail({ok: false, code: "DOCUMENT_PATH", message: "No such map: " + path,
          field: "vmf", expected: "an existing .vmf file"});
        return;
      }
      session = HammerSession.open(path, {game: options.game});
    }
  } catch (error) {
    fail({ok: false, code: error?.code ?? "SERVER_START",
      message: String(error?.message ?? error)});
    return;
  }
  const server = buildServer({session});
  server.start();
  // Keep a well-defined shutdown so a client closing stdin ends the process
  // instead of leaving it spinning on an empty readline interface.
  process.stdin.on("end", () => { void server.stop(); });
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  try { return resolve(entry) === resolve(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedDirectly()) main(process.argv.slice(2));

export {main, parse, USAGE};
export default main;
