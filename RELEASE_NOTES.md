# Release Notes — `v0.2.0`

## Highlights

- **Standalone Zero-Dependency Core**: Pure Node.js (`>=22`, `0 node_modules`) Source 1 map editor engine extracted cleanly into 9 core kernels (`src/core/*`) and 4 application modules (`src/app/*`).
- **18 Orthogonal Commands (CLI + MCP + ESM SDK)**: Uniform compact JSON I/O, atomic batch execution with rollback (`execBatch`), named checkpoints, and self-healing error payloads.
- **First-Principles Safety Gates**:
  - Binary ground truth parsers for `.vpk`, `.vtf`, `.mdl`/`.vvd` (LOD0 vertices + `AngleMatrix`), and `.bsp` lumps/pakfiles.
  - All 23 official Valve Hammer `Alt+P` checks + 9 deterministic auto-repairs.
  - Global 3D spatial integrity audit (3D overlap, Z-fight, rotated `.vvd` prop clipping, exposed `NODRAW` closure, 6-face contact graph).
  - Baseline BSP `vrad` flag conservation & lossless Cubemap carry-over.
- **Built-in 2D/3D AI Vision**: Pure-Node 2D orthographic PNG renderer (`xy`/`xz`/`yz`) and 3D multi-view renderer.
- **Reproducible Example & Dual-OS CI**: Includes `examples/demo-room/` generated live via `bin/ai-hammer.mjs` and a 252-test headless core suite running on Windows and Ubuntu.
