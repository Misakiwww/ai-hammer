<div align="center">
  <!-- Drop your project logo here (e.g. <img src="./assets/logo.png" alt="AI-Hammer Logo" width="144" height="144" />) -->
  <h1>AI-Hammer</h1>
  <p><strong>Zero-dependency, AI-native Source 1 map editor engine &amp; MCP server.</strong></p>
  <p>Built from first principles so AI agents can author, audit, fix, render, and compile playable Source / Garry's Mod maps without flying blind.</p>

  <p>
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#why-ai-hammer-vs-hammer-mcp">Why AI-Hammer</a> ·
    <a href="#18-orthogonal-commands">18 Commands</a> ·
    <a href="./examples/demo-room/README.md">Examples</a> ·
    <a href="./docs/ARCHITECTURE.md">Architecture</a>
  </p>

  <p>
    <a href="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml"><img src="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js >=22" />
    <img src="https://img.shields.io/badge/Dependencies-0-22D3EE" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/Protocol-MCP%20%28JSON--RPC%202.0%29-F59E0B" alt="MCP" />
    <img src="https://img.shields.io/badge/License-MIT-blue" alt="MIT License" />
  </p>
</div>

---

## What is AI-Hammer?

**AI-Hammer** is a standalone, headless, **zero-runtime-dependency** (`0 node_modules`, Node.js `>=22`) map editor engine for **Source 1** (Garry's Mod / Counter-Strike: Source).

Instead of wrapping legacy Hammer GUI menus with a thin remote control, AI-Hammer implements the core mapping stack natively in pure JavaScript — **lossless VMF editing, exact CSG brush geometry, binary `.vpk`/`.vtf`/`.mdl`/`.vvd`/`.bsp` parsing, global 3D spatial integrity invariants, 2D/3D inspection viewports, and native `vbsp`/`vvis`/`vrad` orchestration** — exposed through **18 orthogonal commands** via CLI, ESM SDK, and an **MCP (Model Context Protocol)** server.

---

## Why AI-Hammer vs. `hammer-mcp`?

Traditional Hammer / Hammer++ was built for humans who bring 3D spatial intuition and live viewport eyes. Attaching an MCP bridge to a legacy GUI lets an LLM click buttons, but it still flies blind on complex builds or large map edits.

| Dimension | GUI-Bridge `hammer-mcp` | **AI-Hammer** |
| :--- | :--- | :--- |
| **Architecture** | Copilot bridge injecting into an open Hammer / Hammer++ GUI | **Standalone headless engine** (0 runtime deps, atomic batch rollback, self-healing JSON errors) |
| **Ground Truth** | Relies mainly on `.vmf` text / `.fgd` / editor state | **Binary ground truth**: parses real `.vvd` LOD0 vertices + `AngleMatrix`, `.mdl` flags, `.vtf` pixels/mips, `.bsp` lumps & pakfile |
| **Spatial Safety** | Relies on human visual approval & basic leak checks | **Global 3D invariants**: brush 3D overlap, coplanar Z-fighting, rotated `.vvd` prop clipping, exposed `NODRAW` closure, 6-face contact graph |
| **AI Vision** | External viewport screenshots or none | **Built-in 2D ortho PNGs** (XY/XZ/YZ with rotated `.vvd` prop hulls), material contact sheets, and 3D multi-view rendering |
| **Existing Map Edits** | Standard compile calls can drop baked lighting/cubemaps or break I/O | **Lossless byte-level VMF**, baseline BSP `vrad` profile conservation, Cubemap carry-over, and I/O mechanism audit/repair |
| **Human GUI / Source 2** | Native Hammer++ live editing; some read Source 2 | Headless Source 1 engine (outputs standard `.vmf` you can open in Hammer++ anytime) |

---

## Quick Start

### 1. Clone & Verify (Zero `npm install` Needed)

```bash
git clone https://github.com/Misakiwww/ai-hammer.git
cd ai-hammer

# Inspect all 18 orthogonal commands & JSON schemas
node bin/ai-hammer.mjs help

# Check local Windows Source 1 toolchain (Steam / GMod / VPK / FGD / vbsp+vvis+vrad / Chrome)
node bin/ai-hammer.mjs doctor

# Run the headless core test suite (252 tests, no game installation required)
npm test
```

### 2. Connect as an MCP Server (Claude Code / Cursor / Codex / Antigravity)

Add the following to your MCP client configuration:

```json
{
  "mcpServers": {
    "ai-hammer": {
      "command": "node",
      "args": ["/absolute/path/to/ai-hammer/bin/ai-hammer-mcp.mjs"]
    }
  }
}
```

### 3. Build & Inspect Your First Map via CLI

```bash
node bin/ai-hammer.mjs new examples/demo-room/demo-room.vmf
node bin/ai-hammer.mjs batch --vmf examples/demo-room/demo-room.vmf --input-file examples/demo-room/ops.json --save
```

| Top View (`XY` Ortho PNG) | Side Elevation (`XZ` Ortho PNG) |
| :---: | :---: |
| ![Demo Room XY](./examples/demo-room/top-xy.png) | ![Demo Room XZ](./examples/demo-room/side-xz.png) |

> See [`examples/demo-room/README.md`](./examples/demo-room/README.md) for the full batch script and `.vmf` output.

---

## Architecture Overview

```mermaid
flowchart LR
  Agent["AI Agent / MCP Client"] --> Interface["CLI & MCP Server<br/>(18 Orthogonal Commands)"]
  Interface --> Session["HammerSession<br/>(Atomic Batch / Undo / Checkpoints)"]
  Session --> Core["9 Core Kernels (src/core/*)<br/>document · assets · geometry · surface<br/>entities · organization · inspector · compiler · viewport"]
  Core --> GroundTruth["Binary Ground Truth<br/>VPK · VTF · MDL/VVD · BSP · PVS"]
  Core --> Invariants["Spatial & Mechanism Gates<br/>23 Alt+P · 3D Contact Graph · I/O Audit"]
  Core --> Toolchain["Native Source 1 Compilers<br/>vbsp · vvis · vrad (Windows)"]
```

Deep dive into the five engineering axioms: **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)**.

---

## 18 Orthogonal Commands

Every operation returns compact, deterministic JSON with self-healing error payloads (`code`, `field`, `expected`, `suggestions`).

| Domain | Commands | Highlights |
| :--- | :--- | :--- |
| **Document** | `doc.info`, `doc.checkpoint` | Lossless VMF model, monotonic IDs, named checkpoints & rollback |
| **Assets** | `assets.materials`, `assets.contact_sheet`, `assets.model` | Real VPK/VMT/VTF pixel stats, PNG contact sheets, MDL `frontAxis` & static-prop legality |
| **Geometry** | `geo.primitive`, `geo.csg`, `geo.construct` | Exact `clipWinding` CSG, Clip/Carve/Hollow, parametric walls with openings, stairs, slabs, counters, railings |
| **Surface** | `surface.edit`, `surface.detail` | Face/world UV alignment (`dot == 0`), lightmap scale, smoothing groups, displacements, overlays/decals |
| **Entities** | `entity.place`, `entity.logic` | Semantic prop placement (`backAgainst`/`faceTarget`), deterministic sprinkle, lighting rigs, I/O graph & cascade rename |
| **Organization** | `org.transform`, `org.structure` | Grid snap, Paste-Special arrays, groups/visgroups, cordon, prefabs & `func_instance` expansion |
| **Inspection** | `inspect.check` | All 23 Valve `Alt+P` checks + 9 deterministic auto-fixes, leak/portal parsing, spatial integrity & minigame I/O audit |
| **Compile & Vision** | `compile.map`, `viewport.render`, `system.doctor` | Draft/Standard/Final-Art presets, baseline BSP VRAD/Cubemap conservation, 2D ortho PNGs & 3D multi-view renders |

---

## Scope & Honest Boundaries

- **What works everywhere (Windows / Linux / macOS, Node `>=22`)**: All headless VMF editing, CSG geometry, binary format parsing, 23 `Alt+P` checks, spatial integrity audits, 2D orthographic PNG rendering, MCP server, and the 252-test core suite.
- **What requires local Windows Source 1 installation**: Reading your local Steam VPK/FGD assets and invoking native `vbsp.exe` / `vvis.exe` / `vrad.exe` to compile `.bsp` files (tested on Garry's Mod & Counter-Strike: Source).
- **What is intentionally out of scope**: Source 2 (`.vmap` / CS2), real-time 3D GUI editing (open the output `.vmf` in Hammer++ for manual polish), and redistributing Valve binaries or game assets.

---

## License & Notice

Released under the **[MIT License](./LICENSE)**.

This repository contains **zero third-party runtime dependencies** and redistributes no game assets or Valve SDK binaries. Valve, Source, Hammer, Counter-Strike, and Garry's Mod are trademarks of their respective owners.
