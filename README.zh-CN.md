<div align="center">
  <h1>AI-Hammer</h1>
  <p>面向 AI Agent 的零依赖 Source 1 地图编辑引擎、CLI 工具与 MCP 服务器。</p>

  <p>
    <a href="./README.md">English</a> ·
    <a href="#csgo--garrys-mod-地图移植">CS:GO 地图移植</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#效果展示">效果展示</a> ·
    <a href="#命令一览">命令一览</a> ·
    <a href="#与其他方案对比">对比</a>
  </p>

  <p>
    <a href="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml"><img src="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22-339933" alt="Node >=22" />
    <img src="https://img.shields.io/badge/dependencies-0-22D3EE" alt="零依赖" />
    <img src="https://img.shields.io/badge/MCP-JSON--RPC%202.0-F59E0B" alt="MCP" />
    <img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT" />
  </p>
</div>

---

## 简介

**AI-Hammer** 让 AI 编程助手（Claude Code、Cursor、Codex 等）能够通过命令行或 MCP 协议，直接创建、检查、修复、**将 CS:GO 地图移植到 Garry's Mod**、渲染并编译 **Source 1**（Garry's Mod / Counter-Strike: Source）地图。

项目基于纯 **Node.js `>=22`** 编写，**零第三方运行时依赖**（不需要 `node_modules`）。它不是给旧版 Hammer GUI 套一层点击脚本，而是直接用代码实现了 VMF 读写、CSG 笔刷运算、二进制资产解析、地图错误检查、2D/3D 预览渲染以及 `vbsp`/`vvis`/`vrad` 编译调用。

### 主要功能

- **无损 VMF 编辑**：按字节保留原文件格式，支持原子批处理（`execBatch`）、命名检查点与出错自动回滚。
- **CSG 几何与参数化构件**：支持基础几何体、切割/挖空/中空、UV 对齐，以及开洞墙、楼梯、楼板、台面和栏杆等常用建筑构件。
- **直接解析二进制资产**：直接读取 `.vpk` 压缩包、`.vtf` 贴图像素、`.mdl`/`.vvd` 真实模型顶点和 `.bsp` 内部数据，不靠猜文本字段。
- **自动查错与修复**：覆盖 Valve Hammer 官方 23 项 `Alt+P` 检查与 9 类自动修复，同时检测 3D 笔刷重叠、共面闪烁（Z-fighting）、模型穿模、拆墙暴露 `NODRAW` 面、悬空道具和断链实体 I/O。
- **内置 2D / 3D 预览图**：自动生成带刻度的 2D 正交三视图（`xy`/`xz`/`yz`）和多视角 3D 渲染图，方便 AI 在编译前看图核对结构。
- **CS:GO → Garry's Mod 地图移植流水线**：内置端到端自动化移植工具（`scripts/port-map-gmod.mjs`），支持 VTF `7.5 -> 7.4` 与 MDL `v49 -> v48` 降级、`csgo_legacy` VPK 资产提取、语义高清天空盒替换、三类武器与 66-tick 连跳兼容迁移、共享 Lua 运行时内核、LZMA 瘦身打包以及图谱驱动的小游戏实机 E2E 验收。
- **老图安全二改**：重新编译现有地图时，自动读取原 `.bsp` 的光照参数和 Cubemap，避免烘焙光照和环境反射丢失。

---

## CS:GO → Garry's Mod 地图移植

AI-Hammer 已完整支持 **CS:GO 地图向 Garry's Mod 的零依赖自动化移植**，成品地图所有依赖均内嵌打包，**玩家端无需安装或挂载 CS:GO 即可直接游玩**：

- **二进制资产降级与严格门禁**（`src/source-porting-extensions.mjs`、`src/source-porting-pipeline.mjs`）：
  - 自动完成 VTF `7.5 -> 7.4` 降级，并直接从本机 `csgo_legacy` VPK 提取和修补 `.mdl` `v49 -> v48` 模型及配套 `.vvd`/`.vtx`/`.phy`/`.vmt`/`.vtf`。
  - 将 CS:GO 专属天空盒（如 `nukeblank`）按语义替换为高清 CS:S/GMod 天空盒，自动补齐缺失材质，编译前经 `enforceStrictAssetGate` 硬门禁拦截任何缺失贴图、不兼容版本或损坏天空盒（杜绝 `error.mdl` 与紫黑格）。
- **玩法与引擎底层兼容迁移**（`src/source-compat-migrator.mjs`）：
  - 恢复展示枪（`v_* -> w_*`）、军械库（`game_player_equip`）与室外斜放武器并做包围盒对齐；自动将移植的 CS:GO `prop_static` 升格为 `prop_dynamic`，避免被 `vbsp` 静默丢弃。
  - 规范化 `TOOLSGRENADECLIP` 笔刷，将 CS:GO 10ms 子帧连跳/IO 脉冲适配为 GMod 66-tick，并生成纯数据配置挂载至共享内核 `runtime/ai_hammer_runtime`（统一支持地图神器与 `func_physbox` 父级 `trigger_hurt` 伤害修复）。
- **全视距光照编译与 LZMA 瘦身打包**（`scripts/compile-and-pack-gmod.mjs`）：
  - 通过编译器覆盖层执行默认全视距 `vvis` 与 `vrad -both -final`（防止 `SURF_NOLIGHT` 全亮失光），清理 CS:GO 死载荷（`.vhv/.dds/.nut/.kv/.nav/.ain`）并用 `bspzip -repack -compress` 压缩打包（实测体积可缩减至原图约 **15%–20%**，最高缩减 **84.5%**）。
- **小游戏实机 E2E 验收与标牌汉化**（`src/source-minigame-engine.mjs`、`data/jailbreak-localization-glossary.json`）：
  - 自动发现地图小游戏拓扑图并执行防假 PASS 实机校验（要求真实玩家位移或假人击杀结果、`0` Lua 报错、`0` `error.mdl`），同时支持实体文本与 VTF 标牌双层中文化。

```bash
# 查看 CS:GO -> GMod 一键移植与编译打包命令行参数
node scripts/port-map-gmod.mjs --help
```

---

## 效果展示

以下所有画面均由 [`examples/courtyard-pavilion/build.mjs`](./examples/courtyard-pavilion/build.mjs) 一键生成（由 **Gemini 4 Neon，思考度 Medium** 驱动 AI-Hammer 制作）——一座完整的双层现代庭院展馆，包含围墙水景庭院、深挑檐平屋顶、双层落地玻璃幕墙、挑高客厅、悬挑木楼梯、二层玻璃护栏书房、吧台、13 件真实 VPK 静态家具与黄金时刻自然光照（`Alt+P` 零错误，经原生 `vbsp`/`vvis`/`vrad` 实机编译）。

### 1. 游戏内实机渲染（Garry's Mod，经原生 `vbsp`/`vvis`/`vrad` 编译）
| 挑高客厅与悬挑楼梯（游戏内实机） | 庭院与落地玻璃幕墙（游戏内实机） |
| :---: | :---: |
| ![游戏内室内实机](./examples/courtyard-pavilion/in-game-interior.jpg) | ![游戏内室外实机](./examples/courtyard-pavilion/in-game-exterior.jpg) |

### 2. AI-Hammer 内置 3D 视口渲染（离线 BSP 光照 + VPK 材质与模型）
| 鸟瞰三分位 | 挑高客厅室内 |
| :---: | :---: |
| ![鸟瞰](./examples/courtyard-pavilion/exterior-aerial.png) | ![挑高客厅](./examples/courtyard-pavilion/interior-lounge.png) |

| 庭院入口与楼梯 | 南立面全景 |
| :---: | :---: |
| ![庭院入口](./examples/courtyard-pavilion/exterior-entry.png) | ![南立面](./examples/courtyard-pavilion/exterior-south.png) |

### 3. AI-Hammer 2D 正交工程图
| 平面图（`XY`，含 `.vvd` 真实家具轮廓） | 侧立面（`XZ`） |
| :---: | :---: |
| ![平面图 XY](./examples/courtyard-pavilion/top-xy.png) | ![侧立面 XZ](./examples/courtyard-pavilion/side-xz.png) |

---

## 快速开始

### 1. 克隆即用（无需 `npm install`）

```bash
git clone https://github.com/Misakiwww/ai-hammer.git
cd ai-hammer

# 查看全部 18 个命令与参数 Schema
node bin/ai-hammer.mjs help

# 检查本机 Windows Source 1 环境（Steam、GMod、VPK、FGD、vbsp/vvis/vrad、Chrome）
node bin/ai-hammer.mjs doctor

# 运行无游戏依赖测试套件（287 项测试，Windows 与 Linux 均可直接跑通）
npm test
```

### 2. 接入 MCP 客户端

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

### 3. 一键生成双层现代庭院展馆示例

```bash
node examples/courtyard-pavilion/build.mjs
```

---

## 命令一览

全部 18 个命令均输出紧凑 JSON，参数或校验不通过时返回具体错误码和修正建议。

| 分组 | 命令 | 说明 |
| :--- | :--- | :--- |
| **文档** | `doc.info`, `doc.checkpoint` | 查看地图统计、打检查点、回滚修改 |
| **资产** | `assets.materials`, `assets.contact_sheet`, `assets.model` | 搜索 VPK 材质、生成贴图色卡、检查 `.mdl` 包围盒与朝向 |
| **几何** | `geo.primitive`, `geo.csg`, `geo.construct` | 创建笔刷、切割/挖空/中空、生成开洞墙/楼梯/楼板/台面 |
| **表面** | `surface.edit`, `surface.detail` | 换材质、对齐 UV、调 Lightmap 精度、Displacement 与 Overlay/Decal |
| **实体** | `entity.place`, `entity.logic` | 放置实体、按墙面/目标自动对齐道具朝向、读写实体 I/O 关系 |
| **组织** | `org.transform`, `org.structure` | 移动/旋转/对齐网格、阵列复制、VisGroup、Cordon、Prefab 与 `func_instance` |
| **检查** | `inspect.check` | 运行 23 项 `Alt+P` 检查与自动修复、漏水探测、3D 穿模和小游戏 I/O 诊断 |
| **编译与渲染** | `compile.map`, `viewport.render`, `system.doctor` | 调用 `vbsp`/`vvis`/`vrad` 预设、生成 2D/3D 预览图、环境体检 |

---

## 与其他方案对比

| | 传统 Hammer / Hammer++ | GUI 桥接型 `hammer-mcp` | **AI-Hammer** |
| :--- | :--- | :--- | :--- |
| **适用对象** | 人工制图 | 人工制图 + AI 辅助 | AI 自主建图与批量自动化 |
| **是否依赖打开 Hammer 界面** | 是 | 是 | 否（纯无头 CLI & MCP） |
| **`.vvd`/`.vtf`/`.bsp` 二进制解析** | 编辑器内部 | 多以 VMF/FGD 文本为主 | 内置纯 JS 二进制解析 |
| **3D 重叠与模型穿模自动检查** | 靠肉眼查看 | 靠肉眼查看 | 自动空间检查 |
| **批处理回滚与错误自愈** | 手动 Ctrl+Z | 依赖宿主 GUI | 原子批处理回滚 + 结构化错误提示 |
| **人工精修 / Source 2** | 最适合人工手调 | 支持实时界面 / 部分只读 Source 2 | 仅限 Source 1（生成的 `.vmf` 可随时用 Hammer++ 打开） |

---

## 使用边界

- **仅支持 Source 1**：已在 Garry's Mod 和 Counter-Strike: Source 实测，不支持 Source 2（`.vmap` / CS2）。
- **无桌面 GUI**：定位是无头编辑内核，需要手工精修时直接用 Hammer++ 打开输出的 `.vmf` 即可。
- **编译依赖 Windows + Source SDK**：编辑、查错、2D 渲染和 287 项单测在 Windows / Linux / macOS 均可运行；调用 `vbsp`/`vvis`/`vrad` 编译 `.bsp` 需要本机 Windows 游戏环境。

---

## 许可协议

基于 [MIT](./LICENSE) 协议开源。本仓库不包含任何第三方运行时依赖、Valve 编译程序或受版权保护的游戏资产。Valve、Source、Hammer、Counter-Strike 和 Garry's Mod 均为其各自所有者的商标。
