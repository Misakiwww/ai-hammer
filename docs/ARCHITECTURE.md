# AI-Native 3D 场景编辑器的第一性原理架构（First-Principles Architecture）

> **核心工程定律：基础通用原语优先，特定规则最后兜底。**
> 任何一次真实工程事故，本质上都不是“缺了一条针对某张地图或某类结构的特例补丁”，而是编辑器在**真实物理数据、全局空间不变式、统一观测通道或编译状态守恒**这四个基础公理上存在结构性缺口。只有当某个约束被数学上证明无法归纳为通用基础原语时，才允许退化为特定业务规则。

---

## 一、五条基础公理（Five First-Principles Axioms）

AI 驱动的 3D 场景编辑软件（以 `ai-hammer` 为例）与传统人工 GUI 编辑器的本质差异在于：**人类操作者自带隐式的三维空间直觉、渲染观察闭环与历史经验记忆，而 AI 只能依赖软件显式提供的数学原语、观测信号与硬门禁。**

要让 AI 在任意复杂真实场景中达到“零穿模、零破面、零状态回退、机制完整可用”的工业级可靠度，软件内核必须建立在五条不可妥协的基础公理之上：

### 公理 1：二进制真相高于文本推断（Binary Ground Truth Over Textual Assumption）

- **原理**：源码文本（如 `.vmf` / `.vmt`）只是场景的*声明视图*，引擎运行时真正消费的是二进制资产与编译产物（`.vvd` 顶点流、`.mdl` 标志位、`.vtf` 像素与 Mip 链、`.bsp` Lumps 与 Pakfile）。任何仅凭文本字段推断物理体积、渲染朝向、碰撞能力或引擎行为的做法，在复杂真实项目中必然失效。
- **反模式**：用 `.mdl` 粗略包围盒代替真实网格；用文本无动画字段代替 `.mdl` 编译标志；用文本估算代替真实编译产物统计。
- **通用内核原语**：
  - 真实网格边界解析（`.vvd` LOD0 顶点扫描 + 引擎原生 `AngleMatrix` 刚体变换）：[`src/spatial-integrity-audit.mjs`](../src/spatial-integrity-audit.mjs)
  - 二进制资产校验与无损重构（`.mdl` `STUDIOHDR_FLAGS_STATIC_PROP` 标志位门禁、纯二进制 `.vtf` DXT 压缩与 Mip0 剥离）：[`src/asset-vmt-vtf-lod.mjs`](../src/asset-vmt-vtf-lod.mjs)
  - 二进制编译产物正交剖面分析（5 维 BSP/PVS 分析器）：[`src/bsp-pvs-analyzer.mjs`](../src/bsp-pvs-analyzer.mjs)

### 公理 2：全局场景不变式高于局部差异检查（Global Scene Invariants Over Local Diff Checks）

- **原理**：3D 场景是强耦合的空间拓扑系统。新增、修改或删除任意实体，其正确性绝不能仅在“本次新增集合内部”自查，而必须放在**全场景三维空间与拓扑图**的普遍不变式下验证。
- **五类通用空间与拓扑不变式**：
  1. **体积互斥性（Volumetric Disjointness）**：任意两个实体刷子在三维空间不得发生非零体积交叉（`BRUSH_3D_OVERLAP`）。
  2. **表面独占性（Surface Exclusivity）**：任意两个可见纹理面不得共面重叠引发深度缓冲抖动（`BRUSH_COPLANAR_ZFIGHT`）。
  3. **刚体净空性（Rigid-Body Clearance）**：任意旋转后的实心道具真实网格不得侵入结构刷子内部（`PROP_SOLID_CLIPPING`）。
  4. **边界可见性封闭（Boundary Visibility Closure）**：当空间变更移除原有遮挡体时，任何因此暴露于可见空间中的相邻隐藏/剔除面（如 `TOOLS/TOOLSNODRAW`）必须被立即捕获，防止渲染破洞（`EXPOSED_NODRAW_FACE`）。
  5. **三维物理接触图（6-Face Contact Graph）**：任意物体在三维空间中的物理支撑关系（`top / bottom / west / east / north / south` 六向接触拓扑）应由通用接触图原语计算，统一区分“已锚定（`ANCHORED`）”与“悬空孤立（`FLOATING`）”，从而覆盖灯具、管线、结构件与道具等一切锚定问题，无需为每类物体手写特例规则。
- **通用内核原语**：
  - [`auditSpatialIntegrity`](../src/spatial-integrity-audit.mjs) & [`computeBoxContactGraph`](../src/spatial-integrity-audit.mjs)（通过 `inspect.check op:"spatial_audit"` 暴露）
  - 无回归契约门禁（实体身份、父子层级、IO、地形与玩法拓扑守恒）：[`src/large-map-contract.mjs`](../src/large-map-contract.mjs)

### 公理 3：单一真相源观测（Single-Source-of-Truth Observation）

- **原理**：验证视口所见必须与引擎最终渲染所见保持同构。如果审核视图省略了某一类核心图元（例如只渲染刷子而不渲染旋转后的道具网格，或只画质心圆点不画实际轮廓），那么审核环节就会形成系统性盲区，把低级物理冲突漏给最终玩家。
- **通用内核原语**：
  - 2D 正交视口内核默认将实体旋转后的真实 `.vvd` 8 顶点凸包投影同屏渲染（`showPropBounds: true`）：[`src/core/viewport.mjs`](../src/core/viewport.mjs)（通过 `viewport.render` 暴露）
  - 3D 离线/审图渲染同样要求“刷子几何 + 真实旋转道具网格”统一同屏出图，消灭半盲验收。

### 公理 4：编译与派生状态守恒（Lossless Compiler State Conservation）

- **原理**：对成熟场景执行二次修改与重新编译，本质上是一次**带状态迁移的函数变换**。新编译产物除了反映本次显式修改外，必须守恒基线产物中已烘焙且不可仅凭纯文本恢复的隐式环境状态（如 LDR/HDR 光照域、是否启用逐顶点静态道具光照、环境反射探针 Cubemap 数据包等）。
- **反模式**：盲用默认编译器开关导致受光模型突变，或把仅存在于原版编译包内的烘焙反射贴图静默丢弃。
- **通用内核原语**：
  - 基线 BSP 编译状态逆向检测（[`inspectBspCompileProfile`](../src/core/compiler.mjs)）：自动读取基线 BSP 的 LDR/HDR、`.vhv` 静态道具光照、Worldlights、Area/Occluder 与 Cubemap 构成，推导对齐的 `recommendedVradFlags`。
  - Cubemap 状态无损继承与最近邻映射（[`carryOverBspCubemaps`](../src/core/compiler.mjs)）：从基线 BSP Pakfile 自动提取并重映射到派生地图路径，新增探针自动最近邻兜底，通过 `compile.map`（`baselineBspPath` / `carryOverCubemaps`）统一编排。

### 公理 5：行为与机制完整性守恒（Behavioral & Mechanism Completeness Over Static Geometry Parity）

- **原理**：一张真正可玩的地图绝不只是“能反编译、能编译通过的静态笔刷和贴图”，而是由**几何 + 二进制资产 + 实体 I/O 机制（小游戏、触发链、模板刷出、脚本逻辑）+ 目标引擎运行时语义**构成的完整行为系统。每次工程任务必须深度分析并做完整，**严禁只修外壳、遗留断链机制或未闭环的引擎差异**。
- **反模式**：跨分支移植时只把 BSP 从 v21 编成 v20 就宣称完成，却遗留失效的小游戏触发链、`trigger_hurt.Enable` 在 GMod 不触发伤害、`env_entity_maker` 笔刷模板静默失败、或未桥接的 Squirrel VScript `.nut` 逻辑。
- **通用内核原语**：
  - 全图 I/O 机制图与小游戏诊断引擎（[`analyzeMapMechanisms`](../src/source-minigame-engine.mjs)）：自动聚类全图小游戏/机制链，检出断链 I/O、缺失传送目标、`trigger_hurt.Enable` 引擎差异、`env_entity_maker` 笔刷模板陷阱与 VScript 依赖（通过 `inspect.check op:"minigame_audit"` 暴露）。
  - 机制无损修复与目标引擎 Lua 桥接生成器（[`repairMinigameMechanisms`](../src/source-minigame-engine.mjs) & [`generateGmodLuaBridge`](../src/source-minigame-engine.mjs)）：在 VMF 层无损修复所有可静态消除的机制缺陷，并对纯运行时引擎差异自动生成带 `.nut` 上下文的 GMod Lua 桥接脚本（通过 `inspect.check op:"minigame_repair"` 暴露）。

---

## 二、抽象层次判定准则：何时做基础原语，何时才做特定规则？

在将实战教训反哺软件时，每个新需求都必须经过以下三级漏斗检验：

1. **第一级（优先）：能否表达为与领域无关的几何 / 拓扑 / 二进制 / 状态机原语？**
   - 例如：“隧道管子末端悬空穿模” → 抽象为 **6 面 3D 物理接触图 (`computeBoxContactGraph`) + 旋转 `.vvd` 刚体碰撞 (`PROP_SOLID_CLIPPING`)**，适用于管道、桥梁、房间、灯具、家具等一切 3D 场景。
   - 例如：“拆封墙暴露隧道端面 NODRAW” → 抽象为 **变更前后边界可见性封闭检验 (`EXPOSED_NODRAW_FACE`)**，适用于一切开窗、开门、扩建、拆墙操作。
2. **第二级：能否通过现有正交命令的参数组合完成，而不膨胀顶层命令集？**
   - `ai-hammer` 严格维持 **18 个正交顶层命令**的极简接口面；所有新能力必须作为内核原语挂载在对应正交域下（空间与拓扑审计归 `inspect.check`，编译状态守恒归 `compile.map`，联合实体观测归 `viewport.render`），避免接口碎片化。
3. **第三级（最后兜底）：仅当约束属于不可泛化的强领域语义时，才实现为可插拔的特定策略/规则。**
   - 例如：某特定游戏模式（如 DarkRP）对特定实体 `MapCreationID` 的硬绑定（`DARKRP_ENTITY_IDENTITY_GATE`），作为显式可选的契约 Gate 存在，而不污染核心几何引擎。

---

## 三、「以实战代软件进化」闭环（Combat-Driven Evolution Loop）

空白测试房里的合成用例只能验证作者的已知假设；软件的真正护城河来自极端真实场景的反向倒逼：

```text
1. 真实复杂场景施压（商业级大地图 / 高耦合实景改造）
        ↓
2. 真实编译器 + 真实运行时 + 人类肉眼暴露系统性失效
        ↓
3. 根因归约：定位违背了四条公理中的哪一条（禁止止步于一次性地图补丁）
        ↓
4. 内核补齐：抽象为最小通用基础原语 + 挂载至 18 正交命令 + 覆盖失败路径的单元测试
        ↓
5. 门禁反驱：用升级后的软件硬门禁驱动下一版交付，把“靠经验避坑”转化为“靠软件兜底”
```
