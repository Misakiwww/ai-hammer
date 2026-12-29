#!/usr/bin/env node
/**
 * Generic Source 1 VMF I/O Mechanism & Playbook Blueprint Inspector.
 * Zero gamemode or workspace-layout hardcoding; operates on any `--vmf <path>`.
 *
 * Usage:
 *   node scripts/inspect-map-mechanisms.mjs --vmf <path/to/map.vmf> [--playbook-blueprint] [--detail <compId>] [--json]
 */

import fs from "node:fs";
import path from "node:path";
import { buildMapIoGraph, buildPlaybookBlueprint, formatPlaybookBlueprint } from "../src/source-io-coverage.mjs";

function parseArgs(argv) {
  const args = { vmf: null, detail: null, blueprint: false, json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vmf" && argv[i + 1]) args.vmf = argv[++i];
    else if (a === "--detail" && argv[i + 1]) args.detail = argv[++i];
    else if (a === "--playbook-blueprint") args.blueprint = true;
    else if (a === "--json") args.json = true;
    else if (!a.startsWith("--") && !args.vmf) args.vmf = a;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  if (!args.vmf) {
    console.error("Usage: node scripts/inspect-map-mechanisms.mjs --vmf <map.vmf> [--playbook-blueprint] [--detail <compId>] [--json]");
    process.exit(1);
  }
  const vmfPath = path.resolve(args.vmf);
  if (!fs.existsSync(vmfPath)) {
    console.error(`VMF not found: ${vmfPath}`);
    process.exit(1);
  }

  const mapName = path.basename(vmfPath).replace(/(\.decompiled)?\.vmf$/i, "");
  const vmfBuf = fs.readFileSync(vmfPath);
  const ioGraph = buildMapIoGraph(vmfBuf, { mapName });

  if (args.blueprint) {
    const bp = buildPlaybookBlueprint(vmfBuf, { mapName });
    if (args.json) {
      console.log(JSON.stringify(bp, null, 2));
    } else {
      console.log(formatPlaybookBlueprint(bp));
    }
    return;
  }

  if (args.detail) {
    const entries = (ioGraph.liveEntries || []).filter((e) => String(e.componentId) === String(args.detail));
    const guards = (ioGraph.guards || []).filter((g) => entries.some((e) => e.guardId === g.guardId));
    console.log(JSON.stringify({ mapName, componentId: args.detail, entryCount: entries.length, entries, guards }, null, 2));
    return;
  }

  const summary = {
    mapName,
    vmfPath,
    liveEntryCount: (ioGraph.liveEntries || []).length,
    guardCount: (ioGraph.guards || []).length,
    deadComponentCount: (ioGraph.deadComponents || []).length,
    preconditionEntryCount: (ioGraph.liveEntries || []).filter((e) => e.initiallyDisabled).length,
    healTriggerCount: (ioGraph.liveEntries || []).filter((e) => e.isHealTrigger).length,
  };
  console.log(JSON.stringify(args.json ? { summary, ioGraph } : summary, null, 2));
}

main();
