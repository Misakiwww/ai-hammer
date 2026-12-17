<div align="center">
  <h1>AI-Hammer</h1>
  <p>A zero-dependency Source 1 map editor, CLI, and MCP server built for AI agents.</p>

  <p>
    <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="#csgo-to-garrys-mod-map-porting">CS:GO Porting</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#showcase">Showcase</a> ·
    <a href="#commands">Commands</a> ·
    <a href="#how-it-compares">Comparison</a>
  </p>

  <p>
    <a href="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml"><img src="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-339933" alt="Node >=22" />
    <img src="https://img.shields.io/badge/dependencies-0-22D3EE" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/MCP-JSON--RPC%202.0-F59E0B" alt="MCP" />
    <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT" />
  </p>
</div>

---

## Overview

**AI-Hammer** lets AI coding agents (Claude Code, Cursor, Codex, etc.) create, inspect, fix, **port CS:GO maps to Garry's Mod**, render, and compile **Source 1** (Garry's Mod / Counter-Strike: Source) maps directly from the command line or over MCP.

It runs on plain **Node.js `>=22`** with **zero npm dependencies** (`0 node_modules`). Instead of scripting mouse clicks on top of the legacy Hammer GUI, AI-Hammer implements VMF editing, CSG brush math, binary asset parsing, map checks, 2D/3D previews, and `vbsp`/`vvis`/`vrad` orchestration directly in code.

### Key Features

- **Lossless VMF Editing**: Byte-preserving KeyValues parser with atomic batch execution (`execBatch`), named checkpoints, and automatic rollback on failure.
- **CSG Geometry & Parametric Pieces**: Create primitives, clip/carve/hollow brushes, align UVs, and build walls with openings, stairs, floor slabs, counters, and railings.
- **Direct Binary Parsing**: Reads `.vpk` archives, `.vtf` textures, `.mdl`/`.vvd` real mesh vertices, and `.bsp` lumps/pakfiles without relying on guesswork from text fields.
- **Automated Map Checks & Repairs**: Runs all 23 Valve Hammer `Alt+P` checks with 9 auto-fixes, plus checks for 3D brush overlap, coplanar Z-fighting, prop clipping, exposed `NODRAW` faces, floating props, and broken entity I/O chains.
- **Built-in 2D & 3D Previews**: Generates measurable 2D orthographic PNGs (`xy`/`xz`/`yz`) and multi-angle 3D renders so agents can visually verify geometry before compiling.
- **CS:GO -> Garry's Mod Map Porting Pipeline**: End-to-end automated porting (`scripts/port-map-gmod.mjs`) with VTF `7.5 -> 7.4` and MDL `v49 -> v48` downgrade, `csgo_legacy` VPK asset extraction, semantic HD skybox fallback, weapon/66-tick bhop/entity compatibility migration, shared Lua runtime kernel, LZMA repacking, and graph-driven minigame E2E verification.
- **Safe Existing-Map Rebuilds**: Reads baseline `.bsp` lighting flags and cubemaps so re-compiling edited maps preserves baked lighting and reflections.

---

## CS:GO to Garry's Mod Map Porting

AI-Hammer includes a dedicated, zero-dependency **CS:GO -> Garry's Mod porting pipeline** designed so players can play ported maps directly on GMod **without installing or mounting CS:GO**:

- **Binary Asset Porting & Fail-Closed Gate** (`src/source-porting-extensions.mjs`, `src/source-porting-pipeline.mjs`):
  - Downgrades VTF `7.5 -> 7.4` and extracts/patches CS:GO `.mdl` `v49 -> v48` models (plus companion `.vvd`/`.vtx`/`.phy`/`.vmt`/`.vtf`) directly from local `csgo_legacy` VPKs.
  - Replaces CS:GO-only skyboxes (e.g. `nukeblank`) with semantic HD CS:S/GMod skyboxes, recovers missing materials, and blocks compilation on any missing texture, incompatible VTF/MDL, or broken skybox (`enforceStrictAssetGate`).
- **Gameplay & Engine Compatibility Migration** (`src/source-compat-migrator.mjs`):
  - Restores display (`v_* -> w_*`), armory (`game_player_equip`), and outdoor weapons with bbox-aligned placement; promotes ported CS:GO `prop_static` models to `prop_dynamic` so `vbsp` never drops them.
  - Normalizes `TOOLSGRENADECLIP` brushes, widens 10ms CS:GO sub-tick bhop/IO pulses for GMod 66-tick, and emits pure-data configs for the shared `runtime/ai_hammer_runtime` Lua kernel (fixing map artifacts and `func_physbox`-parented `trigger_hurt` detection).
- **Full-Lighting Compile & LZMA Slimming** (`scripts/compile-and-pack-gmod.mjs`):
  - Compiles with full default-range `vvis` and `vrad -both -final` through a compiler game overlay (preventing `SURF_NOLIGHT` unlit faces), strips dead CS:GO pak payloads (`.vhv/.dds/.nut/.kv/.nav/.ain`), and repacks with `bspzip -repack -compress` (achieving up to **~84% size reduction**).
- **Minigame E2E Verification & Localization** (`src/source-minigame-engine.mjs`, `data/jailbreak-localization-glossary.json`):
  - Discovers minigame topology graphs, enforces anti-false-PASS player-outcome gates (`assert_player_moved`, `assert_bots_outcome`, `0` Lua errors, `0` `error.mdl`), and supports dual-layer entity text + VTF sign localization.

```bash
# Run the unified CS:GO -> GMod porting & compile pipeline
node scripts/port-map-gmod.mjs --help
```

---

## Showcase

All images below were generated directly from [`examples/courtyard-pavilion/build.mjs`](./examples/courtyard-pavilion/build.mjs) (authored by **Gemini 4 Neon, Medium reasoning** using AI-Hammer) — a playable two-storey modern courtyard pavilion with a reflecting pool, cantilevered roof, panoramic glass walls, open-riser stairs, glass-railed mezzanine, 13 real VPK static props, and golden-hour sunlight (`0 Alt+P errors`, compiled with native `vbsp`/`vvis`/`vrad`).

### 1. In-Game Renders (Garry's Mod, Compiled with Native `vbsp`/`vvis`/`vrad`)
| Double-Height Lounge & Stairs (In-Game) | Courtyard & Glass Facade (In-Game) |
| :---: | :---: |
| ![In-Game Interior](./examples/courtyard-pavilion/in-game-interior.jpg) | ![In-Game Exterior](./examples/courtyard-pavilion/in-game-exterior.jpg) |

### 2. AI-Hammer 3D Viewport Renders (Offline BSP Lightmaps + Real VPK Assets)
| Aerial Three-Quarter | Double-Height Lounge Interior |
| :---: | :---: |
| ![Courtyard Pavilion Aerial](./examples/courtyard-pavilion/exterior-aerial.png) | ![Courtyard Pavilion Interior](./examples/courtyard-pavilion/interior-lounge.png) |

| Courtyard Entry & Stairs | South Elevation |
| :---: | :---: |
| ![Courtyard Entry](./examples/courtyard-pavilion/exterior-entry.png) | ![South Elevation](./examples/courtyard-pavilion/exterior-south.png) |

### 3. AI-Hammer 2D Orthographic Engineering Views
| Floor Plan (`XY` with `.vvd` Prop Silhouettes) | Side Elevation (`XZ`) |
| :---: | :---: |
| ![Courtyard Pavilion XY](./examples/courtyard-pavilion/top-xy.png) | ![Courtyard Pavilion XZ](./examples/courtyard-pavilion/side-xz.png) |

---

## Quick Start

### 1. Clone and test (no `npm install` needed)

```bash
git clone https://github.com/Misakiwww/ai-hammer.git
cd ai-hammer

# List all 18 commands and their JSON schemas
node bin/ai-hammer.mjs help

# Check local Windows Source 1 setup (Steam, GMod, VPK, FGD, vbsp/vvis/vrad, Chrome)
node bin/ai-hammer.mjs doctor

# Run the headless test suite (287 tests, works on Windows & Linux without a game install)
npm test
```

### 2. Add to your MCP client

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

### 3. Build the example pavilion map

```bash
node examples/courtyard-pavilion/build.mjs
```

---

## Commands

All 18 commands return structured JSON and clear error payloads (`code`, `field`, `expected`, `suggestions`).

| Group | Commands | What they do |
| :--- | :--- | :--- |
| **Document** | `doc.info`, `doc.checkpoint` | Inspect map stats, create checkpoints, roll back edits |
| **Assets** | `assets.materials`, `assets.contact_sheet`, `assets.model` | Search VPK materials, render texture sheets, inspect `.mdl` hulls & front axis |
| **Geometry** | `geo.primitive`, `geo.csg`, `geo.construct` | Create primitives, clip/carve/hollow brushes, assemble openings/stairs/slabs/counters |
| **Surface** | `surface.edit`, `surface.detail` | Edit materials, align UVs, set lightmap scale, displacements, overlays & decals |
| **Entities** | `entity.place`, `entity.logic` | Place point entities, orient props against walls/targets, wire entity I/O graphs |
| **Organization** | `org.transform`, `org.structure` | Move/rotate/snap, Paste-Special arrays, visgroups, cordon, prefabs & `func_instance` |
| **Inspection** | `inspect.check` | Run 23 `Alt+P` checks + auto-fixes, leak probes, 3D clipping & minigame I/O audits |
| **Compile & Render** | `compile.map`, `viewport.render`, `system.doctor` | Run `vbsp`/`vvis`/`vrad` presets, render 2D/3D previews, diagnose local environment |

---

## How It Compares

| | Traditional Hammer / Hammer++ | GUI-Bridge `hammer-mcp` | **AI-Hammer** |
| :--- | :--- | :--- | :--- |
| **Designed for** | Human mappers | Human mapper + AI assistant | Autonomous AI agents & scripts |
| **Requires Hammer GUI** | Yes | Yes | No (headless Node.js CLI & MCP) |
| **Binary `.vvd`/`.vtf`/`.bsp` checks** | Editor-internal | Usually VMF/FGD text only | Built-in pure JS parsers |
| **3D overlap & prop-clipping checks** | Manual visual check | Manual visual check | Automated spatial audit |
| **Batch undo & self-healing errors** | Manual Ctrl+Z | Depends on host GUI | Atomic batch rollback + JSON schema hints |
| **Manual 3D editing / Source 2** | Best for manual polish | Live Hammer++ / some Source 2 read | Source 1 only (open output `.vmf` in Hammer++ anytime) |

---

## Limitations

- **Source 1 only**: Tested on Garry's Mod and Counter-Strike: Source. Source 2 (`.vmap` / CS2) is not supported.
- **No desktop GUI**: Designed for headless automation. Open the generated `.vmf` in Hammer++ whenever you want to do manual fine-tuning.
- **Compiling requires Windows + Source SDK**: Headless editing, checks, 2D rendering, and all 287 tests run on Windows, Linux, and macOS. Running `vbsp`/`vvis`/`vrad` requires a local Windows game installation.

---

## License

[MIT](./LICENSE). This repository includes no third-party dependencies, Valve binaries, or copyrighted game assets. Valve, Source, Hammer, Counter-Strike, and Garry's Mod are trademarks of their respective owners.
