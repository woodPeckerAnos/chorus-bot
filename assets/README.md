<div align="center">

<img src="./assets/banner.png" alt="chorus-bot banner" width="100%" />

# chorus-bot

**面向拟人化长驻交互的双速、事件驱动 TypeScript Bot 框架。**

*一位静默指挥，多路后台伴奏，一道自然主声。*

<p>
  <a href="./README.md">English</a> ·
  <a href="./README.zh-CN.md"><strong>简体中文</strong></a>
</p>

<p>
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/Monorepo-pnpm%20%2B%20Turborepo-EF4444?style=flat-square&logo=turborepo&logoColor=white" alt="pnpm + Turborepo" />
  <img src="https://img.shields.io/badge/MCP-Ready-6366F1?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" />
</p>

<p>
  <a href="#-为什么需要-chorus-bot">核心理念</a> ·
  <a href="#-架构总览">架构设计</a> ·
  <a href="#-四种姿态帧">姿态控制</a> ·
  <a href="#-monorepo-结构">目录结构</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-路线图">路线图</a>
</p>

</div>

---

## ✨ 为什么需要 `chorus-bot`？

传统的对话 Bot 通常把**主状态管理、任务编排、记忆检索与自然对话**全部塞进前台 Chat 循环里。结果往往两头落空：长耗时工具会彻底卡死回复，机械的“任务已启动，请稍候……”瞬间破坏拟人感；而简单的快慢双模型又极易出现**快慢互搏**（前台刚说完“我查不到实时金价”，两秒后后台把金价结果怼了回来）。

`chorus-bot` 将**指挥中枢**（`Silent Kernel`）与**主唱表达**（`Talker`）彻底解耦，通过单向事件流、有界只读投影（`MindState`）以及 300 毫秒内的 **Step 0 极速微判决**，同时实现毫秒级拟人接话与长任务非阻塞编排：

| 工程痛点 | 传统前台重型 Bot | `chorus-bot` 方案 |
| :--- | :--- | :--- |
| **长任务与创作类 MCP** | 工具执行期间对话卡死，无法中途转向 | 异步 `WorkerPool` + `AbortSignal` Step 级抢占取消 |
| **快慢模型互搏** | 前台否认自身能力，随后被后台结果打脸 | **Step 0 微判决**在 `< 300ms` 内同步对齐姿态与立项意图 |
| **拟人沉浸感** | 充斥“正在为您查询”“任务执行中”等报幕套话 | 顺话题自然接茬（`BRIDGE`），成品通过 `Spark` 队列顺嘴分享 |
| **工具膨胀与延迟** | 每轮对话塞入几十个 MCP 工具的完整 Schema | **两层能力注册表**：快核只看 20 Token 名片，慢核按需懒加载 Schema |
| **语音打断记忆错位** | 用户插嘴后，记忆仍以为 Bot 把整段话都讲完了 | 网关回传真实截断播报文本，与 `EventLog` 和记忆侧车事后对账 |

---

## 🏛️ 架构总览

`chorus-bot` 坚持**单一权威写者（Single Authoritative Writer）**原则，并借助 Monorepo 包依赖在编译期物理锁死层级边界——表达层代码无法直接引入工具执行器或修改业务状态。

```mermaid
flowchart TB
    User(("用户 · 文字 / 语音")) <--> GW["1. 通道与模态层<br/>(CLI / 流式 TTS + Barge-in 打断)"]

    GW -- "标准输入事件" --> Kernel

    subgraph Control["2. 唯一权威控制面 (@chorus-bot/kernel)"]
        direction LR
        Kernel["Silent Kernel<br/>(全局唯一状态写者)"] --> Step0["Step 0 快核<br/>(150–300ms · 只读 Tier 1 名片)"]
        Kernel --> Slow["Step 1..N 慢核<br/>(异步编排 · 按需拉取 Tier 2 Schema)"]
    end

    subgraph Exec["3. 能力拓展与侧车 (@chorus-bot/capabilities + plugins/*)"]
        direction LR
        Reg["两层渐进式能力注册表"]
        Pool["Worker 执行池<br/>(MCP 适配 + AbortSignal 抢占)"]
        Side["认知侧车插件<br/>(80ms 热记忆预取 + 异步记忆沉淀)"]
    end

    subgraph Store["4. 事实与存储层 (@chorus-bot/store)"]
        direction LR
        EL[("EventLog<br/>(追加式 SQLite WAL)")]
        MS[("MindState<br/>(带版本号的只读状态投影)")]
        AS[("Artifact Store<br/>(大图/音频产物映射)")]
    end

    subgraph Speech["5. 表达与门控层 (@chorus-bot/speech)"]
        direction LR
        Gate["Speech Gate<br/>(纯确定性 · HOLD 降级与版本栅栏)"]
        Talker["Talker LLM<br/>(固定角色卡 KV Cache + 输出校验)"]
    end

    Step0 -. "仅读 Tier 1 名片" .-> Reg
    Slow --> Reg --> Pool
    Kernel <-- "80ms 并发热预取" --> Side
    Kernel --> EL & MS
    Pool -- "投影压缩 / 成品 Spark" --> Kernel
    Pool --> AS
    Kernel -- "姿态帧 + 只读 MindState" --> Gate --> Talker --> GW
    GW -- "实际播报文本（打断时为截断版）" --> Kernel
```

> [!TIP]
> **静态角色卡 + 动态投影：** 角色设定（`config/persona.md`）固定放置在 `Talker` 的 System Prompt 最前端，最大化命中大模型的 **KV Prompt Cache**；动态状态则以精简有界的 `MindState` 注入，既省成本又压低首字延迟。

---

## 🎭 四种姿态帧

`Step 0` 不向用户暴露原始工具状态，而是下发轻量级 `StanceFrame`（姿态帧），由 `SpeechGate` 与 `Talker` 确定性执行：

| 姿态（`posture`） | 触发场景 | `SpeechGate` 与 `Talker` 行为 |
| :--- | :--- | :--- |
| **`DIRECT`** | 日常闲聊、情绪互动、热记忆已命中 | 立即流式输出，按人设自由表达。 |
| **`HOLD`** | 预计耗时 `< 1.5s` 的单一快查（行情、天气等） | 暂短静默，等结果回来一次性答透；**超过 `holdTimeoutMs`（默认 `1800ms`）自动降级为 `BRIDGE` 暖场**。 |
| **`BRIDGE`** | 耗时 `2–45s` 的联网搜索、深度回忆或创作类 MCP | 立即顺着话题与人设自然接茬；**强禁“我查不了”等否认能力的表述及事实编造**。 |
| **`PREEMPT`** | 用户中途打断、撤回或转向新话题 | 立即熔断当前文本/TTS 输出流，并通过 `AbortSignal` 取消后台旧 Worker，防止过期结果污染状态。 |

---

## 📦 Monorepo 结构

基于 **pnpm Workspaces + Turborepo** 划分职责，单元测试就近存放在子包内，全链路回放与端到端测试统一放在根目录：

```text
chorus-bot/
├── config/                    # 运行时配置：persona.md、models.yaml、capabilities.yaml
├── packages/
│   ├── contracts/             # @chorus-bot/contracts    — 全局 TS 类型与 Zod 契约（零内部依赖）
│   ├── llm/                   # @chorus-bot/llm          — 统一模型调用层（Prompt Cache 与结构化输出）
│   ├── store/                 # @chorus-bot/store        — SQLite WAL 事件日志、乐观锁快照与产物存储
│   ├── capabilities/          # @chorus-bot/capabilities — 两层能力注册表、WorkerPool 与 MCP 适配
│   ├── kernel/                # @chorus-bot/kernel       — SilentKernel、Step0 快核与慢核编排
│   └── speech/                # @chorus-bot/speech       — SpeechGate、Talker 与发声校验（与工具物理隔离）
├── plugins/
│   ├── sidecar-memory/        # 80ms 热记忆并发预取 + 对话后异步记忆提取
│   ├── sidecar-emotion/       # 角色情绪与好感度状态机（可插拔）
│   └── trigger-scheduler/     # 定时提醒、冷场心跳与外部 Webhook 触发器
├── apps/
│   ├── bot-cli/               # 阶段一组合根与纯文本 CLI 调试网关
│   └── bot-voice/             # 阶段三实时语音网关（流式分句 TTS + Barge-in）
└── tests/e2e/                 # 根目录端到端状态机回放测试（纯 Mock，零 LLM 费用）
```

---

## 🚀 快速开始

### 环境要求

* **Node.js** `>= 22.0.0`
* **pnpm** `>= 9.x`

### 1. 安装依赖与校验契约

```bash
git clone [https://github.com/your-org/chorus-bot.git](https://github.com/your-org/chorus-bot.git)
cd chorus-bot

pnpm install
pnpm typecheck
pnpm test           # 运行各子包就近单元测试
pnpm test:e2e       # 运行根级确定性 E2E 状态机测试
```

### 2. 配置角色卡与模型档位

在 `config/persona.md` 写入你的角色设定，在 `config/models.yaml` 配置 `step0_fast`、`slow_planner` 与 `talker_chat` 模型档位后，启动 CLI 网关：

```bash
pnpm --filter @chorus-bot/bot-cli dev
```

### 3. 零侵入接入新 MCP 能力

接入任何外部创作或检索类 MCP，都**无需修改** `@chorus-bot/speech` 或 `@chorus-bot/kernel`，只需在 `config/capabilities.yaml` 声明能力清单即可：

```yaml
capabilities:
  - capId: creative_image_gen
    domain: 图像创作
    # Tier 1：仅暴露给 Step 0 快核的极简能力名片（约 20 Token）
    summaryForRouter: 根据对话氛围绘制插画、封面图或二次改图
    latencyTier: LONG
    defaultPosture: BRIDGE
    # Tier 2：仅在立项后由慢核与 WorkerPool 按需加载完整 MCP Schema
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@mcp/image-studio"]
      allowedTools: ["generate_image", "inpaint_image"]
    executionPolicy:
      timeoutMs: 45000
      cancellable: true
      stepCheckpoint: true
    projectionRule:
      targetSlot: pending_sparks
      storeArtifact: true
```

后台创作完成后，成品会自动落盘并作为 `SparkItem` 进入待分享队列——对话进行中时由 `Talker` 在下一轮自然带出，对话冷场时由 `SpeechGate` 在静默窗到期后温柔破冰。

---

## 🗺️ 路线图

- [x] **架构与契约设计** — 五层物理边界、Zod 契约、`StanceFrame` 与两层能力注册表规范
- [ ] **阶段一：确定性核心 MVP** — 内存/SQLite 存储、`SilentKernel`、`SpeechGate`、CLI 入口及纯 Mock E2E 测试（`HOLD` 自动降级、`PREEMPT` 取消、语音截断对账）
- [ ] **阶段二：真模型、MCP 与记忆侧车** — `@chorus-bot/llm` 多厂商适配与 KV Cache 验证、检索/生图 MCP 接入、`sidecar-memory` 80ms 热预取
- [ ] **阶段三：实时语音与主动交互** — 流式标点切句 TTS、VAD 语音打断网关（`apps/bot-voice`）、情绪侧车与主动触发器

---

## 🤝 参与贡献与开源协议

欢迎提交 Issue、参与架构讨论或贡献自定义的 Sidecar 认知侧车与 MCP 投影器。发起 PR 前请先阅读 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)。

本项目基于 [MIT License](./LICENSE) 开源。