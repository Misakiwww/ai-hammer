# Release Notes — `v0.2.0`

## Highlights

- **Standalone Zero-Dependency Engine**: Pure Node.js (`>=22`, `0 node_modules`) Source 1 map editor split into 9 core modules (`src/core/*`) and 4 application modules (`src/app/*`), with automatic cross-drive Steam library discovery (`src/steam-paths.mjs`).
- **18 Commands (CLI + MCP + ESM SDK)**: Compact JSON I/O, atomic batch execution with rollback (`execBatch`), named checkpoints, and structured error payloads.
- **Direct Binary Parsing & Automated Map Checks**:
  - Reads `.vpk` archives, `.vtf` pixel data, `.mdl`/`.vvd` real mesh vertices, and `.bsp` lumps/pakfiles directly in pure JavaScript.
  - Implements all 23 official Valve Hammer `Alt+P` checks with 9 auto-fixes.
  - Audits 3D brush overlaps, coplanar Z-fighting, rotated `.vvd` prop clipping, exposed `NODRAW` faces, floating props, and entity I/O chains.
  - Preserves baseline `.bsp` VRAD lighting flags and cubemaps when re-compiling existing maps.
- **Built-in 2D & 3D Previews**: Pure-Node 2D orthographic PNG renderer (`xy`/`xz`/`yz` with real `.vvd` prop silhouettes) and textured 3D multi-view renderer.
- **Reproducible Showcase & Dual-OS CI**: Includes [`examples/courtyard-pavilion/`](./examples/courtyard-pavilion/README.md) (authored by Gemini 4 Neon, Medium reasoning) with real Garry's Mod in-game renders, plus a 252-test headless core suite verified on Windows and Ubuntu.
