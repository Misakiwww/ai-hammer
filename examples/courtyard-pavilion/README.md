# Modern Courtyard Pavilion Example

A playable two-storey modern courtyard pavilion authored by **Gemini 4 Neon (Medium reasoning)** using **AI-Hammer**'s API ([`build.mjs`](./build.mjs)) — featuring a walled courtyard with a reflecting pool, deep cantilevered roof overhang, panoramic glass curtain walls, a double-height living room, open-riser timber stairs, a glass-railed mezzanine study, a lounge counter, 13 grounded VPK static props (real `.vvd` mesh placement), golden-hour `light_environment`, interior warm lights, and `env_cubemap` probes.

- **0 `Alt+P` errors, 0 warnings**
- **108 brushes, 13 real VPK `.mdl`/`.vvd` static props**
- **Compiles cleanly** with native `vbsp` / `vvis` / `vrad` into a playable `.bsp`

## Reproduce

```bash
# 1. Generate courtyard-pavilion.vmf + 2D orthographic plans (works on Windows/Linux/macOS)
node examples/courtyard-pavilion/build.mjs

# 2. (Windows with Source 1 installed) Compile to .bsp
node bin/ai-hammer.mjs exec compile.map --vmf examples/courtyard-pavilion/courtyard-pavilion.vmf --input '{"preset":"standard","execute":true}'
```

## Visual Gallery

### 1. AI-Hammer 3D Viewport Renders (Compiled BSP Lightmaps + Real VPK Textures & Props)
| Aerial Three-Quarter | Double-Height Lounge Interior |
| :---: | :---: |
| ![Aerial](./exterior-aerial.png) | ![Interior Lounge](./interior-lounge.png) |

| Courtyard Entry & Stairs | South Elevation |
| :---: | :---: |
| ![Entry](./exterior-entry.png) | ![South Elevation](./exterior-south.png) |

### 2. AI-Hammer 2D Orthographic Engineering Views
| Floor Plan (`XY`) | Side Elevation (`XZ`) |
| :---: | :---: |
| ![Top XY](./top-xy.png) | ![Side XZ](./side-xz.png) |

### 3. Hammer / Hammer++ & In-Game Screenshots
| Hammer / Hammer++ Editor | Garry's Mod / CS:S In-Game |
| :---: | :---: |
| *Open `courtyard-pavilion.vmf` in Hammer++ and save screenshot as `hammer-editor.png`* | *Load the compiled `.bsp` in GMod / CS:S and save screenshot as `in-game.png`* |
