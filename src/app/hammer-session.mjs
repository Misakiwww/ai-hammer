/**
 * AI-Hammer — the stateful software session (Phase 3, HB-047).
 *
 * A session is the thing an AI actually drives: one open map, one undo history,
 * one set of checkpoints, one place where the working bytes live. It composes
 * the nine `src/core/*` kernels and the 18 commands from `ai-commands.mjs`, and
 * it exists because those kernels disagree about how mutation is expressed:
 *
 *   1. **In place** — `MapDocument.addSolid`, `placeEntity`, `transformObjects`
 *      mutate the document they were handed.
 *   2. **Rebuilt document** — `renameTarget`, `connectEntities`, `createGroup`,
 *      `createVisGroup`, `setCordon`, `collapseInstances` cannot express nested
 *      blocks through `MapDocument`, so they splice text and hand back a *new*
 *      `{document}`.
 *   3. **Bytes in, bytes out** — `surface.*` and `inspector.autoFixMap` take
 *      `Uint8Array` and return `Uint8Array`.
 *
 * `exec()` accepts all three without the caller knowing which one it hit:
 * a result carrying `document` replaces the session document, a result carrying
 * `bytes` is reloaded through `MapDocument.fromText`, and an in-place edit is
 * already visible. History therefore lives on the session, not inside the
 * kernel document, so that mode 2 and mode 3 stay undoable exactly like mode 1
 * — otherwise the first `surface.edit` would silently amputate undo.
 *
 * The one thing a session never does is a compiler process. `runCompile` needs
 * a `compileLauncher` injected by its caller; without one, `compile.map` returns
 * a plan and says so.
 */
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {basename, dirname, isAbsolute, join, resolve} from "node:path";
import {MapDocument} from "../core/document.mjs";
import {AssetRegistry} from "../core/assets.mjs";
import {VmfError, digest} from "../vmf-lossless.mjs";
import {AI_COMMANDS, CommandError, findCommand, formatSelfHealingError,
  getCommandHelp, listCommands, validateCommandInput} from "./ai-commands.mjs";
import {discoverGameConfig, runDoctor} from "./game-config.mjs";

export const SESSION_SCHEMA = "ai-hammer-session-hb047b-v1";
export const SESSION_FILE_NAME = ".ai-hammer-session.json";
const SNAPSHOT_LIMIT = 4 * 1024 * 1024;

const isDocument = (value) => Boolean(value) && typeof value.toVmfText === "function"
  && typeof value.info === "function";

const isBytes = (value) => value instanceof Uint8Array;

/**
 * Find the effect a command result carries.
 *
 * Handlers return `{schema, <noun>: <kernel result>}`, and the kernel result is
 * where `document`/`bytes` live. Two levels is the whole shape of this API, so
 * the scan is explicit rather than a deep walk that could mistake a reported
 * checksum for a new state.
 */
function harvest(result) {
  if (!result || typeof result !== "object") return {document: null, bytes: null};
  if (isDocument(result.document)) return {document: result.document, bytes: null};
  if (isBytes(result.bytes)) return {document: null, bytes: result.bytes};
  for (const value of Object.values(result)) {
    if (!value || typeof value !== "object") continue;
    if (isDocument(value.document)) return {document: value.document, bytes: null};
    if (isBytes(value.bytes)) return {document: null, bytes: value.bytes};
    if (isDocument(value)) return {document: value, bytes: null};
  }
  return {document: null, bytes: null};
}

export class HammerSession {
  #doc;
  #past = [];
  #future = [];
  #checkpoints = new Map();
  #revision = 0;
  #savedText;
  #lastCommand = null;
  #workDir;
  #sessionPath;
  #game;
  #compileLauncher;
  #assets = null;
  #assetOptions;
  #maxHistory;
  #gameConfig = undefined;
  #droppedCheckpoints = [];
  #filePath;
  #allowNativeCompiler;

  constructor(document, options = {}) {
    if (!isDocument(document)) {
      throw new VmfError("SESSION_DOCUMENT",
        "A session needs a MapDocument; use HammerSession.create/open/fromText");
    }
    this.#doc = document;
    this.#filePath = document.filePath;
    this.#savedText = document.toVmfText();
    this.#workDir = resolve(options.workDir ?? process.cwd());
    this.#sessionPath = options.sessionPath ? this.resolvePath(options.sessionPath) : null;
    this.#game = options.game ?? "garrys-mod";
    this.#compileLauncher = typeof options.compileLauncher === "function"
      ? options.compileLauncher : null;
    this.#assetOptions = options.assets ?? {};
    this.#maxHistory = options.maxHistory ?? 200;
    // Real compilation is the product default: an agent that asks to compile
    // must get a BSP, not a lecture about injecting launchers. Tests and
    // sandboxes opt out explicitly with `allowNativeCompiler:false`, which turns
    // the same call into a coded refusal instead of a process spawn.
    this.#allowNativeCompiler = options.allowNativeCompiler !== false;
  }

  /* ------------------------------------------------------------ factories */

  static create(options = {}) {
    const document = MapDocument.create({
      skyname: options.skyname ?? undefined,
      gridSize: options.gridSize ?? undefined,
      versioninfo: options.versioninfo ?? null});
    return new HammerSession(document, options);
  }

  static open(vmfPath, options = {}) {
    const document = MapDocument.open(vmfPath);
    return new HammerSession(document, {...options,
      sessionPath: options.sessionPath ?? join(dirname(resolve(vmfPath)), SESSION_FILE_NAME)});
  }

  static fromText(text, options = {}) {
    if (typeof text !== "string" || !text.trim()) {
      throw new VmfError("DOCUMENT_OPEN",
        "fromText expects VMF text; use open(vmfPath) for a file");
    }
    return new HammerSession(MapDocument.fromVmfText(text), options);
  }

  /**
   * Restore a session from its `.ai-hammer-session.json`.
   *
   * The undo history is deliberately *not* persisted: a cross-process undo would
   * mean shipping every intermediate map in a file whose whole purpose is to be
   * small. Checkpoints are persisted (bounded), because a checkpoint is exactly
   * the state you want back after a restart.
   */
  static resume(sessionPath, options = {}) {
    const absolute = resolve(sessionPath);
    if (!existsSync(absolute)) {
      throw new VmfError("SESSION_PATH", "No session file at " + absolute);
    }
    let record;
    try { record = JSON.parse(readFileSync(absolute, "utf8")); }
    catch (error) {
      throw new VmfError("SESSION_CORRUPT",
        "Cannot read session " + absolute + ": " + (error?.message ?? error));
    }
    if (!record || typeof record !== "object" || record.schema !== SESSION_SCHEMA) {
      throw new VmfError("SESSION_CORRUPT",
        "Not an AI-Hammer session file: " + absolute);
    }
    const workingDir = dirname(absolute);
    let document;
    if (record.dirty === true && typeof record.workingPath === "string") {
      const working = isAbsolute(record.workingPath)
        ? record.workingPath : join(workingDir, record.workingPath);
      if (!existsSync(working)) {
        throw new VmfError("SESSION_CORRUPT",
          "The session says it has unsaved work at " + working + ", which is gone");
      }
      document = MapDocument.open(working);
    } else if (typeof record.vmfPath === "string") {
      document = MapDocument.open(record.vmfPath);
    } else {
      throw new VmfError("SESSION_CORRUPT",
        "The session names neither a saved map nor a working copy");
    }
    const session = new HammerSession(document, {...options,
      workDir: options.workDir ?? record.workDir ?? workingDir,
      game: options.game ?? record.game ?? "garrys-mod",
      sessionPath: absolute});
    session.#revision = Number.isInteger(record.revision) ? record.revision : 0;
    session.#lastCommand = record.lastCommand ?? null;
    const dropped = [];
    for (const entry of Array.isArray(record.checkpoints) ? record.checkpoints : []) {
      if (!entry || typeof entry.label !== "string") continue;
      if (typeof entry.text === "string") {
        session.#checkpoints.set(entry.label,
          Object.freeze({label: entry.label, text: entry.text,
            revision: entry.revision ?? 0}));
      } else if (typeof entry.file === "string") {
        const ckptPath = isAbsolute(entry.file) ? entry.file : join(workingDir, entry.file);
        if (existsSync(ckptPath)) {
          const raw = readFileSync(ckptPath);
          if (!entry.sha256 || digest(raw) === entry.sha256) {
            session.#checkpoints.set(entry.label,
              Object.freeze({label: entry.label, text: raw.toString("utf8"),
                revision: entry.revision ?? 0}));
          } else dropped.push(entry.label);
        } else dropped.push(entry.label);
      } else dropped.push(entry.label);
    }
    session.#droppedCheckpoints = dropped;
    return session;
  }

  /* ------------------------------------------------------------- readers */

  get doc() { return this.#doc; }
  get revision() { return this.#revision; }
  get undoDepth() { return this.#past.length; }
  get redoDepth() { return this.#future.length; }
  get lastCommand() { return this.#lastCommand; }
  get workDir() { return this.#workDir; }
  get sessionPath() { return this.#sessionPath; }
  get game() { return this.#game; }
  get compileLauncher() { return this.#compileLauncher; }
  /** Whether `compile.map {execute:true}` may run this machine's real
   *  `vbsp`/`vvis`/`vrad`. True unless the session was built in a sandbox. */
  get allowNativeCompiler() { return this.#allowNativeCompiler; }
  /** The session owns the map's path: a command that rebuilds the document must
   *  not make the map look like an unsaved scratch buffer. */
  get vmfPath() { return this.#filePath; }
  get dirty() { return this.#doc.toVmfText() !== this.#savedText; }
  get droppedCheckpoints() { return Object.freeze([...this.#droppedCheckpoints]); }

  /** The game configuration, discovered once and cached. */
  get gameConfig() {
    if (this.#gameConfig === undefined) {
      try { this.#gameConfig = discoverGameConfig({game: this.#game}); }
      catch { this.#gameConfig = null; }
    }
    return this.#gameConfig;
  }

  /** Lazily built asset registry: a session that never touches assets never
   *  pays for VPK indexing. */
  get assets() {
    if (!this.#assets) {
      this.#assets = new AssetRegistry({
        projectDir: this.#assetOptions.projectDir ?? null,
        sources: this.#assetOptions.sources ?? undefined});
    }
    return this.#assets;
  }

  docText() { return this.#doc.toVmfText(); }
  docBytes() { return new Uint8Array(Buffer.from(this.#doc.toVmfText(), "utf8")); }
  checkpointNames() { return Object.freeze([...this.#checkpoints.keys()]); }

  /** Resolve a caller-supplied path against the session's working directory. */
  resolvePath(value) {
    if (typeof value !== "string" || !value.trim()) {
      throw new VmfError("SESSION_PATH", "A path is required");
    }
    return isAbsolute(value) ? resolve(value) : resolve(this.#workDir, value);
  }

  status() {
    return {
      schema: SESSION_SCHEMA,
      docId: this.#doc.docId,
      vmfPath: this.#filePath,
      workDir: this.#workDir,
      sessionPath: this.#sessionPath,
      game: this.#game,
      revision: this.#revision,
      dirty: this.dirty,
      undoDepth: this.#past.length,
      redoDepth: this.#future.length,
      checkpoints: [...this.#checkpoints.keys()],
      droppedCheckpoints: [...this.#droppedCheckpoints],
      lastCommand: this.#lastCommand,
      commands: AI_COMMANDS.length,
      allowNativeCompiler: this.#allowNativeCompiler,
      compiledLauncherInjected: this.#compileLauncher !== null,
      byteLength: this.#doc.byteLength,
      sha256: digest(Buffer.from(this.#doc.toVmfText(), "utf8"))
    };
  }

  /* -------------------------------------------------------------- history */

  #pushHistory(label, textBefore) {
    this.#past.push(Object.freeze({label, text:textBefore, revision: this.#revision}));
    if (this.#past.length > this.#maxHistory) this.#past.shift();
    this.#future.length = 0;
  }

  /** Adopt the effect a command result carries, keeping history continuous. */
  #adopt(result) {
    const effect = harvest(result);
    if (effect.document) {
      const text = effect.document.toVmfText();
      if (text !== this.#doc.toVmfText()) this.#doc = effect.document;
      return;
    }
    if (effect.bytes) {
      const text = Buffer.from(effect.bytes).toString("utf8");
      if (text !== this.#doc.toVmfText()) this.#doc = MapDocument.fromVmfText(text);
    }
  }

  #restoreTo(text) {
    this.#doc = MapDocument.fromVmfText(text);
  }

  undo() {
    if (!this.#past.length) {
      return {ok: false, code: "SESSION_UNDO_EMPTY",
        message: "Nothing to undo", suggestions: ["doc.info shows undoDepth"],
        undoDepth: 0};
    }
    const entry = this.#past.pop();
    this.#future.push(Object.freeze({label: entry.label,
      text: this.#doc.toVmfText(), revision: this.#revision}));
    this.#restoreTo(entry.text);
    this.#revision += 1;
    return {ok: true, undone: entry.label, revision: this.#revision,
      undoDepth: this.#past.length, redoDepth: this.#future.length};
  }

  redo() {
    if (!this.#future.length) {
      return {ok: false, code: "SESSION_REDO_EMPTY",
        message: "Nothing to redo", suggestions: ["undo something first"],
        redoDepth: 0};
    }
    const entry = this.#future.pop();
    this.#past.push(Object.freeze({label: entry.label,
      text: this.#doc.toVmfText(), revision: this.#revision}));
    this.#restoreTo(entry.text);
    this.#revision += 1;
    return {ok: true, redone: entry.label, revision: this.#revision,
      undoDepth: this.#past.length, redoDepth: this.#future.length};
  }

  checkpoint(label) {
    if (typeof label !== "string" || !label.trim()) {
      throw new VmfError("CHECKPOINT_NAME", "A checkpoint needs a non-empty name");
    }
    if (/[\u0000-\u001f"]/.test(label)) {
      throw new VmfError("CHECKPOINT_NAME",
        "A checkpoint name may not contain quotes or control characters");
    }
    const text = this.#doc.toVmfText();
    this.#checkpoints.set(label, Object.freeze({label, text, revision: this.#revision}));
    return {name: label, revision: this.#revision,
      sha256: digest(Buffer.from(text, "utf8")), byteLength: this.#doc.byteLength};
  }

  restoreCheckpoint(label) {
    if (typeof label !== "string" || !this.#checkpoints.has(label)) {
      throw new VmfError("CHECKPOINT_MISSING",
        "No checkpoint named " + JSON.stringify(String(label)) + "; known: " +
        (this.checkpointNames().join(", ") || "none"));
    }
    const target = this.#checkpoints.get(label);
    const before = this.#doc.toVmfText();
    if (target.text === before) {
      return {name: label, restored: false, revision: this.#revision};
    }
    this.#pushHistory("restoreCheckpoint:" + label, before);
    this.#restoreTo(target.text);
    this.#revision += 1;
    return {name: label, restored: true, revision: this.#revision,
      sha256: digest(Buffer.from(target.text, "utf8"))};
  }

  /* ------------------------------------------------------------ execution */

  /** Invoke a handler and classify the result without subscribing to it.
   *
   *  A handler may return a *lazy* thenable (`viewport.render {mode:"views3d"}`),
   *  which only starts the renderer when somebody awaits it. Subscribing here
   *  would start work that the synchronous `exec` is about to refuse, so the
   *  decision to wait is left to the caller. */
  #invoke(name, descriptor, params) {
    const before = this.#doc.toVmfText();
    let raw;
    try {
      raw = descriptor.handler(this, params);
    } catch (error) {
      if (this.#doc.toVmfText() !== before) this.#restoreTo(before);
      return {kind: "error", value: formatSelfHealingError(error, name)};
    }
    if (raw && typeof raw.then === "function") {
      return {kind: "deferred", raw, before};
    }
    return {kind: "value", raw, before};
  }

  /** Fold a settled handler result into the session. */
  #settle(name, raw, before) {
    try { this.#adopt(raw); }
    catch (error) { this.#restoreTo(before); return formatSelfHealingError(error, name); }
    const after = this.#doc.toVmfText();
    // History follows the bytes, not the declared flag: a command that says it
    // only reports but still changed the text must stay undoable.
    if (after !== before) {
      this.#pushHistory(name, before);
      this.#revision += 1;
    }
    this.#lastCommand = name;
    return {ok: true, command: name, revision: this.#revision,
      changed: after !== before, mutated: after !== before, result: raw};
  }

  /** Turn a refusal raised while awaiting a deferred handler into a value. */
  #settleFailure(name, before, error) {
    if (this.#doc.toVmfText() !== before) this.#restoreTo(before);
    return formatSelfHealingError(error, name);
  }

  /** Shared prologue: name lookup plus schema validation. */
  #prepare(name, params) {
    const descriptor = findCommand(name);
    if (!descriptor) {
      return {error: formatSelfHealingError(new CommandError("COMMAND_UNKNOWN",
        "No command named " + JSON.stringify(name),
        {suggestions: ["known commands: " + listCommands().map((row) => row.name).join(", ")],
          autoFixCommand: "getCommandHelp()"}), name)};
    }
    const validation = validateCommandInput(name, params);
    if (!validation.ok) return {error: {...validation, command: name}};
    return {descriptor, params: validation.value};
  }

  /**
   * Run one synchronous command.
   *
   * Always resolves — a refusal is a value, never a thrown stack trace, because
   * an AI that receives an exception has nothing to correct itself with.
   */
  exec(command, params = {}) {
    const name = String(command ?? "");
    const prepared = this.#prepare(name, params);
    if (prepared.error) return prepared.error;
    const invoked = this.#invoke(name, prepared.descriptor, prepared.params);
    if (invoked.kind === "error") return invoked.value;
    if (invoked.kind === "deferred") {
      // Nothing was started: the lazy thenable is dropped unawaited, so a
      // refused call leaves no files and no half-rendered state behind.
      return {ok: false, command: name, code: "COMMAND_NEEDS_AWAIT",
        message: "This command waits on the renderer, so it must be awaited",
        field: "command",
        expected: "session.execAsync(name, params) — or the MCP/CLI entry, which await",
        suggestions: ['await session.execAsync("viewport.render", {mode:"views3d", ...})',
          "exec() stays synchronous for every other command"],
        autoFixCommand: 'execAsync("viewport.render")'};
    }
    return this.#settle(name, invoked.raw, invoked.before);
  }

  /** Awaiting variant of `exec`; identical results for synchronous commands. */
  async execAsync(command, params = {}) {
    const name = String(command ?? "");
    const prepared = this.#prepare(name, params);
    if (prepared.error) return prepared.error;
    const invoked = this.#invoke(name, prepared.descriptor, prepared.params);
    if (invoked.kind === "error") return invoked.value;
    if (invoked.kind !== "deferred") {
      return this.#settle(name, invoked.raw, invoked.before);
    }
    try {
      return this.#settle(name, await invoked.raw, invoked.before);
    } catch (error) {
      return this.#settleFailure(name, invoked.before, error);
    }
  }

  /**
   * Run steps as one unit.
   *
   * With `atomic` (the default) any failure restores the *exact* text that was
   * current before the batch — a byte snapshot, not a recomputed inverse — so
   * "three brushes and then a refusal" can never leave two brushes behind.
   *
   * Steps run synchronously unless one of them waits on the renderer; in that
   * case the whole batch continues as a Promise resolving to the same shape, so
   * no caller ever receives a half-settled result.
   */
  execBatch(steps, {atomic = true, stopOnError = true} = {}) {
    if (!Array.isArray(steps) || !steps.length) {
      return {ok: false, code: "BATCH_EMPTY",
        message: "execBatch needs a non-empty array of steps",
        suggestions: ['steps: [{"command":"geo.primitive","params":{...}}]']};
    }
    // An atomic batch ends at its first refusal by definition: continuing after
    // a rollback would apply steps against a state the caller did not design for.
    const context = {atomic, stopOnError,
      halt: atomic !== false || stopOnError !== false,
      snapshot: this.#doc.toVmfText(), revisionBefore: this.#revision,
      pastBefore: [...this.#past], results: []};
    for (let index = 0; index < steps.length; index += 1) {
      const outcome = this.#runStep(steps, index, context);
      if (outcome && typeof outcome.then === "function") {
        // Resume the remaining steps once this one settles, preserving order.
        return outcome.then((settled) => this.#continueBatch(
          steps, index + 1, context, settled));
      }
      if (outcome.done) return outcome.value;
    }
    return this.#batchSuccess(context);
  }

  /** Run step `index`; returns `{done, value}` or a Promise of the settled step. */
  #runStep(steps, index, context) {
    const step = steps[index] ?? {};
    const name = step.command ?? step.name ?? step.cmd;
    const params = step.params ?? step.input ?? {};
    const invalid = typeof name !== "string" || !name.length;
    if (invalid) {
      return {done: true, value: this.#failBatch({...context, index,
        name: name ?? null, error: {ok: false, code: "BATCH_STEP_INVALID",
          message: "Step " + index + " has no command name",
          field: "steps[" + index + "].command",
          suggestions: ['each step is {"command": "<name>", "params": {...}}']}})};
    }
    // Steps stay synchronous when they can. A step that only a renderer can
    // settle reports COMMAND_NEEDS_AWAIT from `exec`, and is then re-run through
    // `execAsync` — the same command, the same result, one frame later.
    const outcome = this.exec(name, params);
    if (outcome.ok === false && outcome.code === "COMMAND_NEEDS_AWAIT") {
      const deferred = this.execAsync(name, params);
      if (deferred && typeof deferred.then === "function") {
        return deferred.then((settled) => this.#recordStep(settled, index, name, context));
      }
      return this.#recordStep(deferred, index, name, context);
    }
    return this.#recordStep(outcome, index, name, context);
  }

  /** Fold one settled step into the batch result. */
  #recordStep(outcome, index, name, context) {
    context.results.push(outcome);
    if (!outcome.ok) {
      const failed = this.#failBatch({...context, index, name, error: outcome});
      if (context.halt) return {done: true, value: failed};
      return {done: false};
    }
    return {done: false};
  }

  #continueBatch(steps, from, context, settled) {
    if (settled.done) return settled.value;
    for (let index = from; index < steps.length; index += 1) {
      const next = this.#runStep(steps, index, context);
      if (next && typeof next.then === "function") {
        return next.then((resolved) => this.#continueBatch(steps, index + 1, context, resolved));
      }
      if (next.done) return next.value;
    }
    return this.#batchSuccess(context);
  }

  #batchSuccess(context) {
    return {ok: true, steps: context.results.length, revision: this.#revision,
      changed: this.#doc.toVmfText() !== context.snapshot, results: context.results};
  }

  #failBatch({index, name, snapshot, revisionBefore, pastBefore, atomic, results, error}) {
    const rolledBack = atomic !== false;
    if (rolledBack) {
      // Restore the byte snapshot and the exact history stack: a failed batch
      // must not leave either the map or the undo list in a state nobody asked
      // for. Restoring the array (not just its length) also puts back any entry
      // the batch's own history-limit pruning had dropped.
      this.#restoreTo(snapshot);
      this.#revision = revisionBefore;
      this.#past = pastBefore;
      this.#future = [];
    }
    return {ok: false, failedIndex: index, failedCommand: name ?? null,
      error, rolledBack,
      ...(rolledBack ? {} : {appliedBeforeFailure: results.filter((row) => row.ok).length}),
      revision: this.#revision};
  }

  /* --------------------------------------------------------- persistence */

  save(outPath = null) {
    const target = outPath == null ? this.#filePath : this.resolvePath(outPath);
    if (typeof target !== "string" || !target.trim()) {
      throw new VmfError("DOCUMENT_PATH",
        "save() needs a target path: pass outPath or open the map from a file");
    }
    const written = this.#doc.save(target);
    this.#savedText = this.#doc.toVmfText();
    this.#filePath = written.filePath;
    return written;
  }

  autosave(dir = null) {
    const directory = dir == null
      ? join(dirname(this.#filePath ?? join(this.#workDir, "untitled.vmf")), "autosave")
      : this.resolvePath(dir);
    return this.#doc.autosave(directory, {maxFiles: 10});
  }

  /**
   * Write the lightweight session record.
   *
   * `workingPath` is only written when the map has unsaved edits, so `resume`
   * restores the real state instead of silently reopening the old file.
   */
  persist(sessionPath = this.#sessionPath) {
    if (typeof sessionPath !== "string" || !sessionPath.trim()) {
      throw new VmfError("SESSION_PATH", "persist() needs a session file path");
    }
    const absolute = this.resolvePath(sessionPath);
    mkdirSync(dirname(absolute), {recursive: true});
    const base = basename(absolute).replace(/\.json$/i, "");
    let workingPath = null;
    if (this.dirty) {
      workingPath = join(dirname(absolute), base + ".working.vmf");
      writeFileSync(workingPath, Buffer.from(this.#doc.toVmfText(), "utf8"));
    }
    const checkpoints = [];
    let budget = SNAPSHOT_LIMIT;
    for (const entry of this.#checkpoints.values()) {
      const buf = Buffer.from(entry.text, "utf8");
      if (buf.length <= budget) {
        budget -= buf.length;
        checkpoints.push({label: entry.label, revision: entry.revision, text: entry.text});
      } else {
        // Large-map checkpoint: persist as a content-addressed sidecar VMF so 20+ MiB maps never drop checkpoints.
        const sha = digest(buf);
        const sidecarName = `${base}.ckpt.${sha.slice(0, 12)}.vmf`;
        const sidecarPath = join(dirname(absolute), sidecarName);
        if (!existsSync(sidecarPath)) writeFileSync(sidecarPath, buf);
        checkpoints.push({label: entry.label, revision: entry.revision, file: sidecarName, sha256: sha, bytes: buf.length});
      }
    }
    const record = {
      schema: SESSION_SCHEMA,
      vmfPath: this.#filePath,
      workingPath: workingPath ? basename(workingPath) : null,
      dirty: this.dirty,
      revision: this.#revision,
      lastCommand: this.#lastCommand,
      game: this.#game,
      workDir: this.#workDir,
      checkpoints,
      writtenAt: new Date().toISOString()
    };
    writeFileSync(absolute, JSON.stringify(record, null, 1) + "\n", "utf8");
    this.#sessionPath = absolute;
    return {sessionPath: absolute, workingPath, dirty: this.dirty,
      checkpointsPersisted: checkpoints.length,
      checkpointsDropped: this.#checkpoints.size - checkpoints.length};
  }

  /** Remove the session record and the working copy this session wrote. */
  discardSession() {
    if (!this.#sessionPath) return {removed: []};
    const removed = [];
    if (existsSync(this.#sessionPath)) {
      rmSync(this.#sessionPath, {force: true});
      removed.push(this.#sessionPath);
    }
    const working = this.#sessionPath.replace(/\.json$/i, ".working.vmf");
    if (existsSync(working)) { rmSync(working, {force: true}); removed.push(working); }
    return {removed};
  }

  /* --------------------------------------------------------------- tools */

  doctor() {
    const config = discoverGameConfig({game: this.#game});
    this.#gameConfig = config;
    return runDoctor(config);
  }

  /** The command catalogue plus this session's live status. */
  help(name = null) {
    const help = getCommandHelp(name);
    return {...help, session: this.status()};
  }

  /** Validate without running, so a caller can pre-flight a whole batch. */
  validate(command, params = {}) { return validateCommandInput(command, params); }
}

/** Convenience: a session over this repository's own small test map. */
export function openFixtureSession(options = {}) {
  return HammerSession.open(join(options.root ?? process.cwd(),
    "fixtures/residential-living.vmf"), options);
}

export default HammerSession;
