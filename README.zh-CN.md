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
  <a href="#-benchmark">Benchmark</a> ·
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
    User(("用户 · 文字 / 语音")) <--> GW["1. 通道与模态层<br/>(CLI 已上线 · 流式 TTS + Barge-in 规划中)"]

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

## 🎭 三种姿态帧 + 正交打断/取消信号

`Step 0` 不向用户暴露原始工具状态，而是下发轻量级 `StanceFrame`（姿态帧），由 `SpeechGate` 与 `Talker` 确定性执行。`posture` 只决定**本轮如何开口**；后台任务取消（`actionsToCancel`）与前台发声打断（`interruptCurrentSpeech`）是相互独立的正交信号（见 `docs/PREEMPT_SEMANTICS.md`）：

| 姿态（`posture`） | 触发场景 | `SpeechGate` 与 `Talker` 行为 |
| :--- | :--- | :--- |
| **`DIRECT`** | 日常闲聊、情绪互动、热记忆已命中 | 立即流式输出，按人设自由表达。 |
| **`HOLD`** | 预计耗时 `< 1.5s` 的单一快查（行情、天气等） | 暂短静默，等结果回来一次性答透；**超过 `holdTimeoutMs`（默认 `1800ms`）自动降级为 `BRIDGE` 暖场**。 |
| **`BRIDGE`** | 耗时 `2–45s` 的联网搜索、深度回忆或创作类 MCP | 立即顺着话题与人设自然接茬；**强禁“我查不了”等否认能力的表述及事实编造**。 |

当 `interruptCurrentSpeech=true`（用户打断、叫停或改口）时，`SpeechGate` 先熔断当前活跃表达流并完成截断对账，再按 `posture` 派发本轮发声——例如“任务在途时改口重做”是 `interrupt=true` + `BRIDGE` + 非空 `actionsToCancel`：旧 Worker 经 `AbortSignal` 取消、过期结果不污染状态，同时新任务的暖场保护不丢失。

---

## 📦 Monorepo 结构

基于 **pnpm Workspaces + Turborepo** 划分职责，单元测试就近存放在子包内，全链路回放与端到端测试统一放在根目录：

```text
chorus-bot/
├── config/                    # 运行时配置：persona.md、models.yaml、capabilities.yaml
├── packages/
│   ├── contracts/             # @chorus-bot/contracts    — 全局 TS 类型与 Zod 契约（零内部依赖）
│   ├── llm/                   # @chorus-bot/llm          — 模型路由：openai / openai_compatible / anthropic / gemini + 结构化输出
│   ├── store/                 # @chorus-bot/store        — node:sqlite WAL 事件日志、版本化 MindState 与产物存储
│   ├── capabilities/          # @chorus-bot/capabilities — 两层能力注册表、WorkerPool、MCP 适配（stdio / streamable_http / sse）
│   ├── kernel/                # @chorus-bot/kernel       — SilentKernel、Step0Router 与 SlowOrchestrator
│   └── speech/                # @chorus-bot/speech       — SpeechGate、Talker 与发声校验（与工具物理隔离）
├── plugins/
│   ├── sidecar-memory/        # @chorus-bot/plugin-memory   — 80ms 热记忆并发预取 + 异步长期记忆提取（SQLite）
│   ├── sidecar-emotion/       # @chorus-bot/plugin-emotion  — 角色情绪与好感度状态机（已接入 bot-cli）
│   └── trigger-scheduler/     # @chorus-bot/plugin-trigger  — 定时提醒、冷场心跳与一次性/周期触发器
├── apps/
│   ├── bot-cli/               # 组合根与交互式 CLI 网关（已完整接线）
│   └── bot-voice/             # 阶段三预留 —— 仅有网关契约与接入说明
├── tests/
│   ├── e2e/                   # 确定性状态机回放与 E2E 契约测试
│   └── benchmark/             # 真实会话（QQ 日志）回放 Benchmark，支持真实模型评分
└── scripts/                   # 工作区检查（如依赖边界约束）
```

---

## 🚀 快速开始

### 环境要求

* **Node.js** `>= 22.0.0`（使用内置 `node:sqlite`，无原生依赖）
* **pnpm** `12.x`（通过 `packageManager: pnpm@12.18.0` 锁定）

### 1. 安装依赖与校验契约

```bash
git clone https://github.com/your-org/chorus-bot.git
cd chorus-bot

pnpm install
pnpm typecheck
pnpm test           # 运行 packages/* 与 plugins/* 的就近单元测试
pnpm test:e2e       # 确定性 E2E 状态机测试（HOLD 降级、打断/取消、Spark、打断截断）
pnpm test:all       # 单元 + E2E + benchmark 冒烟测试
pnpm format         # 使用 Biome 格式化 JavaScript、TypeScript、CSS、JSON 和 YAML
pnpm format:check   # 只检查格式，不写入文件
pnpm lint           # 运行 Biome 的 recommended lint 规则与 600 行文件上限
pnpm lint:fix       # 应用安全的 lint 自动修复
```

### 2. 配置模型档位与角色卡

以环境变量方式配置模型密钥（参考 `.env.example`；密钥只从环境变量读取，绝不写入配置、状态或日志。CLI 不会自动加载 `.env` 文件，请自行 `export` 或 `source`）：

```bash
export CHORUS_LLM_API_KEY=...                              # 默认档位必填
export CHORUS_LLM_BASE_URL=https://api.openai.com/v1       # 任意 OpenAI 兼容端点
```

`config/models.yaml` 将四个工作负载档位——`step0_fast`、`slow_planner`、`talker_chat`、`sidecar_extract`——映射到内置 provider（`openai`、`openai_compatible`、`anthropic`、`gemini`）的任意组合。在 `config/persona.md` 写入你的角色设定后，启动 CLI 网关：

```bash
pnpm dev            # 等价于：pnpm --filter @chorus-bot/bot-cli dev
```

CLI 内直接输入文字即可对话；`/state` 查看只读 `MindState`，`/events` 查看当前会话的领域事件数，`/exit` 退出。可选环境变量：`CHORUS_CONFIG_DIR`、`CHORUS_DATA_DIR`（默认 `data/`）、`CHORUS_SESSION_ID`。

数据目录默认 `./data`（已加入 `.gitignore`）：SQLite 主库 `chorus.db`（WAL 模式，保存会话列表、领域事件日志、`MindState` 快照与产物索引）、长期记忆库 `memory.db`、大产物落盘目录 `artifacts/`。进程重启后会话历史、状态版本号、产物与长期记忆完整保留。

### 3. Web 调试台（可选）

除了 CLI，也可以用 `apps/bot-web` 三栏调试工作台观测内核内部（React + Tailwind + Vite 前端，`apps/bot-web-server` Hono + SSE 后端，与 CLI 共享同一份 `data/` 数据）：

```bash
pnpm dev:web-server   # 后端 http://localhost:8973（CHORUS_WEB_PORT 可覆盖）
pnpm dev:web          # 前端 http://localhost:5173（自动代理 /api，产物经 /api/artifacts/:id 读取）
```

后端启动时会校验 `config/models.yaml` 中每个档位的 `apiKeyEnv` / `baseUrlEnv`：任一环境变量缺失即报错退出，不再回退到 `OPENAI_API_KEY` 或 `https://api.openai.com/v1`。运行期保存 `config/models.yaml` 即热重载路由（供应商 / 模型 / 端点 / 环境变量名），进行中的流不受影响；重载校验失败时保留旧路由，并把原因写进 `GET /api/health` 的 `llm.reloadError`，也可 `POST /api/llm/reload` 手动触发。密钥只在启动时从环境变量读取，换密钥仍需重启。`GET /api/health` 按档位返回实际生效的 provider / model / 端点（只含变量名，不含密钥）。Step 0 降级或 Talker 失败时，后端通过 SSE `turn.error` 事件把原因（含量上游响应体）推给前端，调试台会直接显示本轮为什么没有回复。

- **左栏**：调试会话切换、已挂载 MCP 能力指示灯、SSE 长连接状态
- **中栏**：流式对话舞台；顶栏实时展示 `MindState` 版本号与本轮 TTFT，每条 Bot 回复下方附带姿态 / Step 0 / 热记忆预取耗时微标签
- **右栏 Kernel Inspector**：`[MindState]` / `[Workers]` / `[EventLog]` 三个标签页；`StanceFrame` 与分段耗时条、Active Workers（运行中可一键 `Abort`，走 `AbortSignal` 抢占路径；已终结显示耗时）、`MindState` 投影与卡片化 `EventLog`。面板右上角可展开宽度、在新窗口单独打开或关闭

**外部 MCP：常驻连接池 + fail-soft 探活 + 热重载。** 能力全部通过标准 MCP 协议外挂（`config/capabilities.yaml`），由 `McpClientPool` 按 `capId` 复用已握手的连接与 `tools/list` 结果，stdio 子进程的 `stderr` 只进诊断日志。启动时并发探活：`enabled: false` → `DISABLED`；`${ENV_VAR}` 缺失 → `DEGRADED`（不发起网络请求、不 spawn 子进程）；连接失败 / 超时 / `allowedTools` 交集为空 → `DEGRADED`。降级能力自动从 Tier 1 名片剔除，`hasCapability()` 返回 `false`，Step 0 会收到不可用清单并转成 `missingCapabilities`，Talker 坦诚说明“暂时用不了”，绝不盲目派发必败任务——**任何外部 MCP 故障都不会阻断进程启动**。

- `GET /api/health` 追加 `capabilities`（`HEALTHY / DEGRADED / DISABLED` 计数与逐项快照，只含变量名）；`GET /api/capabilities` 返回全部已配置能力；`POST /api/capabilities/reload` 重新读取清单并重新探活（YAML 或 Zod 校验失败返回 `422` 并保留旧配置与旧连接）。
- `POST /api/sessions/:id/messages` 支持 `coalesceMs`（默认 `900`）：`> 0` 时进入输入聚合窗并立即返回 `202 Accepted`，连发碎片合并为一个 Turn、只跑一次 Step 0；`= 0` 时保留同步 `200 { turnId, stance }` 便于对比调试。
- `GET /api/stream` 首帧 `heartbeat` 之后紧接一帧 `snapshot`（`{ stateVersion, mindState, workers, at }`），消除连流与拉状态的竞态丢帧窗口；前端按 `stateVersion` 幂等应用。
- `POST /api/sessions/:id/barge-in` 可带 `{ actualSpokenText }`，以渠道实际已播文本做截断对账；`GET /api/artifacts/:id` 按安全字符集校验后返回原始二进制。
- 组合根内置 `1000ms` 冷场心跳（`onIdleTick`）与统一 `close()`：停定时器 → 取消 Worker → 关 MCP 子进程 → 关 SQLite。

开发预览：`http://localhost:5173/?fixture` 以设计稿参考状态渲染界面（仅 dev 构建、交互为 no-op，未配置 LLM Key 时可用于校验视觉还原度；生产构建不包含该模块）。

### 4. 零侵入接入新 MCP 能力

接入任何外部创作或检索类 MCP，都**无需修改** `@chorus-bot/speech` 或 `@chorus-bot/kernel`，只需在 `config/capabilities.yaml` 声明能力清单（支持的传输方式：`mcp_stdio`、`mcp_streamable_http`、`mcp_sse`，以及进程内执行的 `local_ts`）：

```yaml
capabilities:
  - capId: creative_image_gen
    domain: 图像创作
    # Tier 1：仅暴露给 Step 0 快核的极简能力名片（约 20 Token）
    summaryForRouter: 根据对话氛围绘制插画、封面图或二次改图
    latencyTier: LONG
    defaultPosture: BRIDGE
    holdFallbackMs: 0        # HOLD 自动降级预算（schema 默认值：1800）
    enabled: true            # false 时启动即 DISABLED，不建立连接
    # Tier 2：仅在立项后由慢核与 WorkerPool 按需加载完整 MCP Schema
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@gongrzhe/image-gen-server"]
      env:
        REPLICATE_API_TOKEN: "${REPLICATE_API_TOKEN}"   # 密钥只写占位符，绝不写值
      allowedTools: ["generate_image"]                  # 白名单裁剪暴露面
    executionPolicy:
      timeoutMs: 60000
      probeTimeoutMs: 12000   # 启动/重载探活单能力限时（默认：HTTP 8000 / stdio 12000）
      cancellable: true
      maxRetries: 0
      stepCheckpoint: false
    projectionRule:
      targetSlot: pending_sparks
      maxSummaryChars: 120   # 单条线索硬字符上限（默认 300，超出以 …（已截断）结尾）
      maxFactsRetained: 5    # MindState 环形覆盖条数（默认 5）
      storeArtifact: true
      passthroughFields: []
```

后台创作完成后，成品会自动落盘（`data/artifacts/<artifact_id>.<ext>`）并以短链接 `/api/artifacts/<id>` 作为 `SparkItem` 进入待分享队列——对话进行中时由 `Talker` 在下一轮自然带出，对话冷场时由 `SpeechGate` 在静默窗到期后温柔破冰。返回的 Base64 / data URL 由 `DefaultResultProjector` 与 WorkerPool 统一解码转存，绝不进入事件日志、SSE 或 `MindState`。

仓库自带的 `config/capabilities.yaml` 已接好三项社区成熟 MCP：`realtime_search`（Tavily 官方远程 MCP，需 `TAVILY_API_KEY`）、`web_fetch`（`uvx mcp-server-fetch`，零密钥）、`creative_image_gen`（`@gongrzhe/image-gen-server`，需 `REPLICATE_API_TOKEN`）；可选的 `browser_inspect`（Microsoft Playwright MCP）默认 `enabled: false`。

---

## 📊 Benchmark

`tests/benchmark/` 以真实（匿名化）QQ 群聊记录按**原始消息间隔**回放驱动生产内核——它不是静态问答集。黄金集共 50 段（22 段真实 + 28 段合成），覆盖 `burst / intent / preempt / memory / idle / noise`，内置确定性红线检查（过期 Worker 泄漏、能力否认、机械报幕、Spark 重复送达、记忆污染）以及速度/控制/体验指标，输出 Markdown + JSON 报告。

两种评分模式，避免误读指标：

| 模式 | 运行的组件 | 用途 |
| :--- | :--- | :--- |
| `annotated`（默认） | 真实路由器/表达器/内核，LLM 输出由黄金标签替代 | 验证状态机、时间轴、取消、HOLD、Spark 与记忆管线 |
| `live` | 真实模型执行 Step 0 / Talker / 记忆提取（Worker 受控或真实 MCP） | 评测真实 Prompt/模型的路由与表达质量 |

```bash
pnpm benchmark:replay                                        # V0 基线，不访问外部服务
pnpm benchmark:replay -- --category burst --limit 3          # 只跑某一类，便于调试
pnpm benchmark:replay -- --llm live --model deepseek-flash \ # 真实模型评分（消耗 API）
  --base-url https://api.deepseek.com/v1 --report-dir tests/benchmark/reports/live-v0
pnpm benchmark:prepare -- --input live=tests/benchmark/raw/live/conversations   # 从原始日志重建黄金集
pnpm benchmark:review                                        # 标签人工复核表工作流
pnpm test:benchmark                                          # Benchmark 自有单元/冒烟测试
```

黄金集格式、红线定义、指标基线与复核工作流详见 [`tests/benchmark/README.md`](./tests/benchmark/README.md)。

---

## 🗺️ 路线图

- [x] **架构与契约设计** — 五层物理边界、Zod 契约、`StanceFrame` 与两层能力注册表规范
- [x] **阶段一：确定性核心 MVP** — `node:sqlite` WAL EventLog 与内存存储、`SilentKernel`、`SpeechGate`、CLI 入口及 E2E 测试（`HOLD` 自动降级、打断驱动的取消、Spark 队列、语音截断对账）
- [x] **阶段二：真模型、MCP 与记忆侧车** — `@chorus-bot/llm` 多厂商适配（OpenAI / OpenAI 兼容 / Anthropic / Gemini）与角色卡缓存前缀、MCP Worker（`stdio` / `streamable_http` / `sse`）、`sidecar-memory` 80ms 热预取 + SQLite 长期记忆、真实会话 Benchmark 与 live 评分
- [ ] **阶段三：实时语音与主动交互** — `sidecar-emotion` 与 `trigger-scheduler` 已实现；流式标点切句 TTS + VAD 打断网关（`apps/bot-voice`）仍为设计占位

---

## 🤝 参与贡献与开源协议

欢迎提交 Issue、参与架构讨论或贡献自定义的 Sidecar 认知侧车与 MCP 投影器。发起 PR 前请运行 `pnpm check:deps && pnpm format:check && pnpm lint && pnpm build && pnpm typecheck && pnpm test:all`（与 CI 相同的检查门槛）。

本项目基于 [MIT License](./LICENSE) 开源。
