# Demo Room Example

A reproducible two-zone sealed Source 1 room generated entirely from a single atomic batch (`ops.json`) using **AI-Hammer** — with a framed interior doorway (`wall_aperture`), a counter unit (`counter_run`), spawn & dual-tone lighting, official `Alt+P` map inspection (`0 errors, 0 warnings, sealed: true`), and 2D orthographic renders.

## Reproduce in 2 Commands

Run from the repository root:

```bash
node bin/ai-hammer.mjs new examples/demo-room/demo-room.vmf
node bin/ai-hammer.mjs batch --vmf examples/demo-room/demo-room.vmf --input-file examples/demo-room/ops.json --save
```

## Outputs

| Top View (`XY`) | Side Elevation (`XZ`) |
| :---: | :---: |
| ![Top XY](./top-xy.png) | ![Side XZ](./side-xz.png) |

- Generated map: [`demo-room.vmf`](./demo-room.vmf) (can be opened directly in Hammer / Hammer++ or compiled with `compile.map`)
- Batch operations: [`ops.json`](./ops.json)

> **In-Game Screenshot Placeholder**: Once compiled via `vbsp` / `vvis` / `vrad` and launched in Garry's Mod / CS:S, drop your in-game capture as `examples/demo-room/in-game.png` and link it here.
