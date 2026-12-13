# Demo Room Example

A reproducible two-zone sealed Source 1 room generated from a single batch script (`ops.json`) using **AI-Hammer** — with a framed interior doorway (`wall_aperture`), a counter (`counter_run`), spawn & lighting, zero `Alt+P` errors, and both 2D and 3D renders.

## Reproduce

```bash
node bin/ai-hammer.mjs new examples/demo-room/demo-room.vmf
node bin/ai-hammer.mjs batch --vmf examples/demo-room/demo-room.vmf --input-file examples/demo-room/ops.json --save
```

## Visual Gallery

### 1. 2D Orthographic Views (AI-Hammer)
| Top View (`XY`) | Side Elevation (`XZ`) |
| :---: | :---: |
| ![Top XY](./top-xy.png) | ![Side XZ](./side-xz.png) |

### 2. 3D Multi-View Renders (AI-Hammer)
| 3D View A | 3D View B |
| :---: | :---: |
| ![3D View 1](./view3d-1.png) | ![3D View 2](./view3d-2.png) |

### 3. Hammer / Hammer++ & In-Game Screenshots
| Hammer / Hammer++ Editor | Garry's Mod / CS:S In-Game |
| :---: | :---: |
| *Save your Hammer++ screenshot as `hammer-editor.png`* | *Save your in-game screenshot as `in-game.png`* |

- Map source: [`demo-room.vmf`](./demo-room.vmf)
- Batch script: [`ops.json`](./ops.json)
