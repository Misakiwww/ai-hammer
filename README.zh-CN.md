<div align="center">
  <!-- 在此处放置你的项目 Logo（例如 <img src="./assets/logo.png" alt="AI-Hammer Logo" width="144" height="144" />） -->
  <h1>AI-Hammer</h1>
  <p><strong>零依赖、纯 AI 原生的 Source 1 地图编辑内核与 MCP 服务器。</strong></p>
  <p>基于第一性原理打造，让 AI Agent 能够真正自主建造、物理审计、自动修错、渲染审图并编译出可玩的 Source / Garry's Mod 地图。</p>

  <p>
    <a href="./README.md">English</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#为什么做-ai-hammer与-hammer-mcp-的本质区别">核心差异</a> ·
    <a href="#18-个正交命令">18 个正交命令</a> ·
    <a href="./examples/demo-room/README.md">可复现示例</a> ·
    <a href="./docs/ARCHITECTURE.md">第一性原理架构</a>
  </p>

  <p>
    <a href="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml"><img src="https://github.com/Misakiwww/ai-hammer/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node.js >=22" />
    <img src="https://img.shields.io/badge/运行时依赖-0-22D3EE" alt="零依赖" />
    <img src="https://img.shields.io/badge/协议-MCP%20%28JSON--RPC%202.0%29-F59E0B" alt="MCP" />
    <img src="https://img.shields.io/badge/协议-MIT-blue" alt="MIT 协议" />
  </p>
</div>

---

## AI-Hammer 是什么？

**AI-Hammer** 是一套独立的、无头（Headless）、**零运行时第三方依赖**（无需 `node_modules`，仅需 Node.js `>=22`）的 **Source 1**（Garry's Mod / Counter-Strike: Source）AI 原生地图编辑引擎。

它不是给传统 Hammer GUI 套一层薄薄的遥控外壳，而是用纯 Node.js 从底层实现了完整的地图工程栈：**字节级无损 VMF 编辑、精确 CSG 几何内核、`.vpk`/`.vtf`/`.mdl`/`.vvd`/`.bsp` 二进制解析、全局 3D 空间物理不变式门禁、2D/3D 观测视口以及原生 `vbsp`/`vvis`/`vrad` 编译编排**，并通过 **18 个正交命令**以 CLI、ESM SDK 和标准 **MCP Server** 对外暴露。

---

## 为什么做 AI-Hammer？与 `hammer-mcp` 的本质区别

传统 Hammer / Hammer++ 是为自带三维空间直觉与肉眼闭环的人类设计的。给旧 GUI 挂一层 MCP 桥接，适合人工做图时的零碎辅助；但一旦让 AI 独立建整图或二改复杂商业老图，缺乏底层物理真相与硬门禁就会频繁穿模、漏水、丢光照或断 I/O 机制。

| 对比维度 | 外挂 GUI 桥接（`hammer-mcp` 类） | **AI-Hammer** |
| :--- | :--- | :--- |
| **架构定位** | 注入已打开的 Hammer / Hammer++ 的人工副驾驶 | **独立无头 AI 原生引擎**（零依赖、原子批处理回滚、自愈错误载荷） |
| **真相源** | 主要依赖 `.vmf` 文本、`.fgd` 或编辑器内存状态 | **二进制真相优先**：直接解析 `.vvd` LOD0 真实顶点 + `AngleMatrix`、`.mdl` 标志位、`.vtf` 像素/Mip 链、`.bsp` Lumps & Pakfile |
| **空间防穿模** | 依赖人工肉眼审批与基础漏水检测 | **全局 3D 不变式门禁**：体积互斥、共面 Z-Fight、旋转 `.vvd` 刚体净空、拆墙暴露 `NODRAW` 封闭检测、6 面物理接触图 |
| **AI 视觉闭环** | 依赖外部截屏或无内置渲染 | **内置 2D 正交三视图 PNG**（支持旋转 `.vvd` 凸包投影）、材质 Contact Sheet 与 3D 多机位审图 |
| **老图无损二改** | 常规编译易丢失烘焙状态或破坏原图机制 | **字节级无损 VMF**、基线 BSP `vrad` 参数守恒、Cubemap 无损继承、全图 I/O 小游戏机制审计与修复 |
| **人工 GUI / Source 2** | 原生支持 Hammer++ 实时交互；部分只读 Source 2 | 纯无头 Source 1 引擎（产物为标准 `.vmf`，随时可用 Hammer++ 打开精修） |

---

## 快速开始

### 1. 克隆即用（无需 `npm install`）

```bash
git clone https://github.com/Misakiwww/ai-hammer.git
cd ai-hammer

# 查看全部 18 个正交命令与 JSON Schema
node bin/ai-hammer.mjs help

# 环境体检（自动检测 Steam / GMod / VPK / FGD / vbsp+vvis+vrad / Chrome）
node bin/ai-hammer.mjs doctor

# 运行无游戏依赖的核心测试套件（252 项单测与契约测试）
npm test
```

### 2. 作为 MCP Server 接入（Claude Code / Cursor / Codex / Antigravity）

在你的 MCP 客户端配置中加入：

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

### 3. 两行命令现场跑出你的第一张地图与三视图

```bash
node bin/ai-hammer.mjs new examples/demo-room/demo-room.vmf
node bin/ai-hammer.mjs batch --vmf examples/demo-room/demo-room.vmf --input-file examples/demo-room/ops.json --save
```

| 俯视图（`XY` 正交 PNG） | 正视图（`XZ` 正交 PNG） |
| :---: | :---: |
| ![Demo Room XY](./examples/demo-room/top-xy.png) | ![Demo Room XZ](./examples/demo-room/side-xz.png) |

> 完整操作剧本与生成的 `.vmf` 见 [`examples/demo-room/README.md`](./examples/demo-room/README.md)。

---

## 18 个正交命令

所有命令均返回紧凑、确定性的 JSON，并在参数或业务拒收时返回自愈错误载荷（`code` / `field` / `expected` / `suggestions`）：

| 域 | 命令 | 核心能力 |
| :--- | :--- | :--- |
| **文档** | `doc.info`, `doc.checkpoint` | 字节级无损 VMF、严格单调 ID、命名检查点与事务回滚 |
| **资产** | `assets.materials`, `assets.contact_sheet`, `assets.model` | 真实 VPK/VMT/VTF 像素统计、PNG 材质色卡、MDL 语义朝向与静态道具合法性校验 |
| **几何** | `geo.primitive`, `geo.csg`, `geo.construct` | 精确 `clipWinding` CSG、Clip/Carve/Hollow、参数化开洞墙/楼梯/楼板/台面/栏杆 |
| **表面** | `surface.edit`, `surface.detail` | 面对齐/世界对齐 UV（`dot == 0`）、Lightmap Scale、平滑组、Displacement 与 Overlay/Decal |
| **实体** | `entity.place`, `entity.logic` | 语义摆件（靠墙/朝向目标）、确定性散布、灯光组、I/O 连接图与四路级联重命名 |
| **组织** | `org.transform`, `org.structure` | 网格吸附、阵列递增复制、Group/VisGroup、Cordon、Prefab 与 `func_instance` 展开 |
| **质检** | `inspect.check` | Valve 官方 23 项 `Alt+P` 检查 + 9 类确定性自动修复、漏水/Portal 解析、空间完整度与小游戏机制审计 |
| **编译与视觉** | `compile.map`, `viewport.render`, `system.doctor` | Draft/Standard/Final-Art 三档编译、基线 BSP VRAD/Cubemap 守恒、2D 三视图 PNG 与 3D 多机位渲染 |

---

## 能力与诚实边界

- **跨平台（Windows / Linux / macOS，Node `>=22`）零游戏依赖可用**：无损 VMF 编辑、CSG 几何、二进制格式解析、23 项 `Alt+P` 检查、空间物理审计、2D 正交 PNG 渲染、MCP Server 以及全部 252 项核心单测。
- **需要本机 Windows Source 1 环境的能力**：读取你本机安装的 Steam VPK/FGD 资产，以及调用原生 `vbsp.exe` / `vvis.exe` / `vrad.exe` 编译 `.bsp`（已在 Garry's Mod 与 Counter-Strike: Source 实测）。
- **明确不做**：不支持 Source 2（`.vmap` / CS2）；不提供人工桌面实时 3D GUI（产物 `.vmf` 可随时用 Hammer++ 打开做人工精修）；不分发任何 Valve 二进制或游戏资产。

---

## 协议与免责声明

本项目基于 **[MIT License](./LICENSE)** 开源。

本仓库**不包含任何第三方运行时依赖**，不分发任何游戏资产或 Valve SDK 二进制文件。Valve、Source、Hammer、Counter-Strike、Garry's Mod 等商标均归原权利人所有。
