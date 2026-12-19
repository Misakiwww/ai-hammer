# Architecture

AI-Hammer is a standalone, zero-dependency Node.js (`>=22`) map editor engine for Source 1. It is designed around a simple observation: human mappers rely on visual intuition inside a GUI, whereas AI agents need deterministic math, real binary data, visual previews, and strict validation checks.

## Module Layout

```text
bin/
  ai-hammer.mjs           # JSON CLI entry (doctor, help, new, open, exec, batch, mcp)
  ai-hammer-mcp.mjs       # JSON-RPC 2.0 stdio MCP server
src/
  index.mjs               # Public ESM SDK entry
  steam-paths.mjs         # Cross-drive Steam & libraryfolders.vdf auto-discovery
  formats/                # Authoritative single-source-of-truth binary/text codecs (leaf DAG, zero internal deps)
    lzma.mjs              # Valve Source 1 LZMA stream decoder (python/7z/xz fallback)
    vtf.mjs               # VTF 7.0..7.5 header/range parser, cubemap-safe 7.5->7.4 downgrade, pixel alpha proof
  app/
    game-config.mjs       # Steam / GMod / CS:S / HL2 / VPK / FGD / compiler discovery
    hammer-session.mjs    # Session state, checkpoints, atomic batch rollback
    ai-commands.mjs       # 18 commands with JSON Schema validation & error hints
    mcp-server.mjs        # MCP tool exposure over stdio
  core/
    document.mjs          # Byte-preserving VMF KeyValues model & monotonic ID allocator
    assets.mjs            # VPK/VMT/VTF pixel decoding, contact sheets, MDL inspection
    geometry.mjs          # Exact clipWinding CSG, primitives, parametric assemblies
    surface.mjs           # Material/UV alignment, lightmap scale, displacements, overlays
    entities.mjs          # Point entities, semantic prop orientation, I/O graph & rename
    organization.mjs      # Transforms, Paste-Special arrays, visgroups, prefabs, instances
    inspector.mjs         # 23 Valve Alt+P checks + 9 auto-fixes, leak & spatial audits
    compiler.mjs          # vbsp/vvis/vrad presets, baseline BSP conservation & cubemaps
    viewport.mjs          # 2D orthographic PNG renderer & 3D multi-view renderer bridge
```

## Directory Modularity & Incremental Extraction Standard

To keep module boundaries focused for both human engineers and hierarchical AI context databases (directory-level L0/L1/L2 progressive disclosure):
1. **Single Source of Truth in `src/formats/`**: Every binary/text engine format (`vtf`, `lzma`, and incrementally `vmt`, `bsp`, `vmf`, `mdl`, `vpk`, `audio`) owns exactly one leaf module with zero internal dependencies. Downstream porting passes and CLI scripts import from `src/formats/*` instead of duplicating header offsets or regexes.
2. **Incremental Boy-Scout Extraction (No Big-Bang Rewrites)**: Legacy flat files in `src/` (such as `source-porting-extensions.mjs`) are extracted domain-by-domain into `src/formats/` or `src/porting/` whenever touched, leaving thin compatibility re-exports behind so existing SDK imports and tests never break.
3. **Unidirectional Dependency DAG**: `src/formats/` <- `src/core/` & `src/porting/` <- `src/app/` & `scripts/`. Circular imports are forbidden.
4. **Tests Guard Eternal Physical Invariants**: Automated unit tests enforce binary format correctness, lossless round-trips, and zero-privacy/genericization boundaries; evolving engineering experience and workflow rules live in external memory/rules rather than brittle custom lint blacklists.

## Core Design Choices

### 1. Real Binary Data Over Text Guesswork
VMF text only describes intent; the Source engine consumes compiled binary assets. AI-Hammer reads real `.vpk` archives, `.vtf` pixel data, `.mdl`/`.vvd` LOD0 mesh vertices (with `AngleMatrix` rotation), and `.bsp` lumps/pakfiles directly in pure JavaScript.

### 2. Whole-Map Spatial & Integrity Checks
Edits are validated against the full map rather than isolated diffs:
- **3D Brush Overlap**: detects intersecting solid brushes.
- **Coplanar Z-Fighting**: flags overlapping visible faces on the same plane.
- **Prop Clipping**: checks rotated `.vvd` prop meshes against structural brushes.
- **Exposed `NODRAW` Closure**: catches hidden faces exposed when walls or blockers are removed.
- **6-Face Contact Graph**: identifies floating props and unanchored structural geometry.
- **23 Official `Alt+P` Checks**: implements Valve Hammer's map checks with 9 deterministic auto-fixes.

### 3. Visual Verification Built In
AI agents can inspect their own work before and after compiling:
- **2D Orthographic PNGs (`xy` / `xz` / `yz`)**: pure-Node PNG output with world-unit grids, brush outlines, and rotated `.vvd` prop silhouettes.
- **3D Multi-View Renders**: textured 3D viewport renders reading real compiled BSP lightmaps and VPK textures/models.

### 4. Safe Re-Compilation of Existing Maps
When modifying an existing compiled map, `compile.map` can inspect the baseline `.bsp` to preserve its VRAD lighting profile (`-ldr` / `-hdr` / `-both`, static-prop lighting) and carry over baked cubemaps from the baseline pakfile.

### 5. Entity I/O & Mechanism Auditing
For complex gameplay maps, `inspect.check` analyzes the full entity I/O graph to surface broken links, missing teleport targets, and engine-branch compatibility pitfalls (such as `trigger_hurt` enable semantics or VScript dependencies).
