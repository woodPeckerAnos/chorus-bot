# chorus-bot

面向拟人化长驻交互的双速事件驱动 Bot 框架。Step 0 只做极速姿态判决，慢核按需加载工具 Schema；前后台共享同一个 `MindState` 投影，前台表达永远不直接调用工具或修改业务状态。

## 已实现范围

- **核心闭环**：文本输入落盘 → Step 0 + 80ms 侧车预取 → 原子姿态帧 → 前台流式表达 / 后台 Worker 并行 → 实际送达文本对账。
- **四种姿态**：`DIRECT`、`HOLD`（超时确定性降成 `BRIDGE`）、`BRIDGE`、`PREEMPT`。
- **防失真**：版本栅栏、精确槽位水合、未知占位符拦截、能力否认/事实猜测/未来承诺检查、Spark 延迟分享。
- **取消与超时**：Worker `AbortSignal`、强制 timeout、有限重试、取消墓碑、唯一终态、迟到回执丢弃。
- **存储**：内存事件日志、SQLite WAL 事件日志、带 CAS 的 `MindStateStore`、本地 ArtifactStore。
- **模型层**：OpenAI、OpenAI-compatible、Anthropic、Gemini 的 fetch 适配器，以及确定性 `FakeLlmClient`。
- **能力层**：MCP stdio / Streamable HTTP / SSE、显式注册的本地 TypeScript 工具、YAML 两层清单。
- **侧车**：SQLite 热记忆与异步提取（sqlite-vec 可选）、确定性情绪状态机、可取消触发调度器。
- **入口**：可运行的文本 CLI；语音包保留统一 `ChannelGateway` 接入说明，尚未绑定具体 TTS/VAD 厂商。

## 环境要求

- Node.js **22 或更高**（使用原生 ESM、现代 AbortSignal API 与 `node:sqlite`）。
- pnpm 12（版本已在 `package.json` 中固定）。

```bash
pnpm install
cp .env.example .env
# 将密钥导出到当前 shell；仓库不会读取或提交 .env。
export CHORUS_LLM_API_KEY="your-key"
export CHORUS_LLM_BASE_URL="https://api.openai.com/v1"
pnpm dev
```

默认模型档位在 [models.yaml](config/models.yaml)，默认能力在 [capabilities.yaml](config/capabilities.yaml)。默认清单声明了搜索与生图 MCP 示例；纯对话不需要 MCP，但要真正执行这些动作，需先启动对应 MCP 服务或把清单替换为本地能力。

CLI 命令：

- `/state`：查看当前只读状态投影。
- `/events`：查看当前 session 的领域事件数量。
- `/exit`：等待对账收尾并退出。

## 常用脚本

```bash
pnpm dev             # 启动文本 CLI
pnpm build           # Turborepo 拓扑构建全部包
pnpm typecheck       # 严格 TypeScript 检查
pnpm test            # 所有子包单元测试
pnpm test:e2e        # Mock LLM + Mock MCP 全链路测试
pnpm test:all        # 单元测试与 E2E
pnpm check:deps      # 检查 package.json 与源码的越权内部依赖
```

E2E 不需要 API Key，也不会访问真实 MCP：

1. `hold-fallback.e2e.test.ts`：真实经过 1800ms 后 HOLD 降级，后台完成后仍补发精确价格。
2. `preempt-cancel.e2e.test.ts`：旧 Worker 立即收到 abort，手动注入的迟到 DONE 不落日志、不改状态。
3. `voice-truncate.e2e.test.ts`：只把实际播出的前 15 字写入 EventLog 和记忆侧车。
4. `spark-queue.e2e.test.ts`：创作完成不粗暴插话，下一轮 DIRECT 带出并在送达后清除。

真实 QQ 会话的时间轴 Benchmark 位于 [tests/benchmark](tests/benchmark/README.md)：包含 50 段六类场景切片、真实 `deltaMs` 回放、受控 Worker、完整事件轨迹和第一层确定性红线。默认运行不需要 API Key，也不访问真实 MCP：

```bash
pnpm benchmark:replay -- --report-dir tests/benchmark/reports/v0
pnpm benchmark:replay -- --coalesce-ms 800  # 同一黄金集的输入聚合对照
pnpm test:benchmark                         # Benchmark 自有单元/冒烟测试
```

默认 `annotated` 模式只建立架构基线，不伪造模型路由准确率；真实模型与 Mode B 全真验收的启用方式见 Benchmark 文档。

## 包边界

| 包 | 职责 | 允许的内部依赖 |
| --- | --- | --- |
| `contracts` | Zod 与领域事件契约 | 无 |
| `llm` | 模型路由、协议适配、流式解析 | 无 |
| `store` | EventLog、快照 CAS、产物 | `contracts` |
| `capabilities` | Registry、MCP、Worker 生命周期 | `contracts`, `store` |
| `kernel` | 唯一状态写者与快慢核协调 | `contracts`, `llm`, `store`, `capabilities` |
| `speech` | Talker、OutputGuard、SpeechGate | `contracts`, `llm` |
| `plugins/*` | 记忆、情绪、触发侧车 | `contracts`，按需 `llm` |
| `apps/*` | 依赖注入与通道实现 | 按需组装 |

`pnpm check:deps` 同时扫描包清单和源码 import，避免通过未声明依赖绕过 `speech → store/capabilities/kernel` 的物理隔离。GitHub Actions 在 Node.js 22 上依次执行依赖边界、构建、严格类型检查和全部测试，配置见 `.github/workflows/ci.yml`。

## 核心时序与一致性

### 单一权威写者

[DefaultSilentKernel](packages/kernel/src/kernel.ts) 将同一 session 的用户输入、Worker 回执和实际播报对账串行提交。Worker 仍在队列外并行运行；串行化只保护事实顺序，不会把慢工具放到前台关键路径。

### 两层能力暴露

[DefaultStep0Router](packages/kernel/src/step0-router.ts) 的入参只有 `Tier1RouterCard`。只有 [DefaultSlowOrchestrator](packages/kernel/src/slow-orchestrator.ts) 会获取完整 Manifest 和工具 JSON Schema，并按 capId 缓存。Registry 的名片通过逐字段白名单构造，不采用可能泄漏未来字段的“删除 transport”做法。

### HOLD 与版本栅栏

[DefaultSpeechGate](packages/speech/src/speech-gate.ts) 为 HOLD 启动单次定时器：

- 到期前收到事实型 DONE：取消 timer，直接生成一次完整 DIRECT 回答。
- 到期：改为 BRIDGE 暖场。
- 暖场结束后才收到 DONE：仍会根据新增事实补发 DIRECT，避免结果滞留在状态中。
- 仅新增创作 Spark 的 DONE：不中止活跃发言，等下一轮或 idle 窗口。

### 单向截断对账

Talker 草稿不进入内核。SpeechGate 只把 `ChannelGateway.finishUtterance/abortUtterance` 返回的 `actualSpokenText` 交给 `handleBotSpoke`；语音端应返回真正出声而非已送入 TTS 队列的文本。对账投递在后台执行，避免 `kernel → gate → kernel` 同 session 重入死锁。

## 新增能力

在 `config/capabilities.yaml` 添加一项：

- Tier 1 只写 `summaryForRouter`、延迟档和默认姿态。
- Tier 2 配置 transport、`allowedTools`、timeout/retry 和投影规则。
- MCP 无需修改内核；本地工具通过 `LocalTsExecutor.register(handlerKey, handler, schemas)` 显式注册。
- 精确字段写入 `projectionRule.passthroughFields`，Talker 用 `{{slot_字段名}}` 引用，OutputGuard 负责原值替换。

## 数据与恢复

CLI 默认写入 `.chorus/`（已 Git 忽略）：SQLite EventLog、记忆数据库与产物目录。`MindStateStore` 当前为内存实现，重启后可通过 EventLog `replay(sessionId, fromSeqId)` 续播事件；`fromSeqId` 采用严格大于语义。

## 语音扩展

[bot-voice](apps/bot-voice/README.md) 描述阶段三接入约束。推荐 LiveKit 或 Pipecat：ASR 终稿进入内核，流式分句送 TTS，VAD 调用 `onUserBargeIn`，文本通道 idle 默认 15 秒、语音建议 3 秒。
