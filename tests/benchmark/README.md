# QQ 真实会话 Benchmark

面向 `chorus-bot` 的时间敏感会话评测。它不是静态问答集：输入按 QQ 日志的真实相邻时间差进入 `SilentKernel`，同时记录内核领域事件、Talker、Gateway、Worker 和记忆侧车的统一单调时间轴。

## V0 范围与真实数据结论

V0 基线（annotated）已跑通：50 段、0 错误、0 红线违规；关键数字与轨迹暴露的问题见 [reports/v0/notes.md](reports/v0/notes.md)。DeepSeek Flash live（真实 LLM + 受控 Worker）也已跑完 50 段，结果与真实/合成拆分见 [reports/live-deepseek-flash-v0/notes.md](reports/live-deepseek-flash-v0/notes.md)。

V1 的 V1-a/b/c live 消融、TTFT 五档分布、四段耗时、Top10 与未达项统一见 [reports/v1-comparison.md](reports/v1-comparison.md)；最终 V1-c 为 54 段（含 4 条 HOLD 探针）。

- 50 段黄金切片，每段 5–15 个目标用户回合（总消息数上限 30），覆盖 `burst / intent / preempt / memory / idle / noise`。
- 保留原始时间戳和 `deltaMs`；超过 30,000ms 的间隔压缩到 20,000ms，其余不缩放。
- 默认执行真实 `DefaultSilentKernel`、`DefaultStep0Router`、`LlmTalker`、`MemorySidecar` 和 `DefaultSpeechGate`。
- Mode A 使用 900ms / 3.5s / 10s / 6s 故障的确定性 Worker，受控清单包含 `realtime_search`、`creative_image_gen`、`doc_convert`；Mode B 显式启用真实模型与生产 MCP。
- 第一层确定性红线、速度/控制/记忆/Spark 指标与 Markdown/JSON 报告。
- 第二层 Judge 规约见 [judge-rubric.md](judge-rubric.md)；V0 不自动调用 Judge。

当前黄金集为 **22 段真实 + 32 段合成**（其中 4 段为 V1 新增的固定 HOLD 到期探针），分布与原因记录在 [golden/selection.json](golden/selection.json)：

| 类别 | 真实 | 合成 | 说明 |
| --- | ---: | ---: | --- |
| burst | 0 | 10 | 全量真实日志中同发送者相邻用户消息间隔 P50≈345s、P80≈7.6h；2140 个间隔里 ≤3s 仅 1 个，没有任何 5 轮窗口含两次 ≤3s 连发 |
| intent | 8 | 8 | 原 4 段合成覆盖混合意图；V1 另加 4 段 HOLD 名片 + 2500ms Worker 探针 |
| preempt | 2 | 6 | 真实只留下高精度取消线索（“不用了”“停止当前行为”）；合成 6 段专门构造“动作在途时改口” |
| memory | 1 | 6 | 真实强指代样本稀少 |
| idle | 4 | 1 | 真实冷场充足，但都不含创作 Spark；合成 1 段覆盖 `pendingSparks` 冷场推送 |
| noise | 7 | 1 | 来源不持久化未 @ Bot 的群聊旁听；合成 1 段提供“目标用户未 @ Bot 但含关键词”的入口用例 |

真实窗口普遍很长（5 轮窗口回放 2–5 分钟），串行全量约 85 分钟，8 并发约 12 分钟。

> 这份数据源只持久化与 Bot 相关的消息（且很可能是聚合后的轮次），因此**不能用它验证 600–1000ms 输入防抖窗**。防抖对照只能用合成 burst 模板；真实日志的作用是验证意图、改口、回忆、冷场与噪声路由。

## 命令

```bash
# 复现 V0 架构基线：显式关闭聚合，不访问外部 LLM/MCP
pnpm benchmark:replay -- --coalesce-ms 0 --report-dir tests/benchmark/reports/v0

# 当前默认使用 900ms 聚合窗；0 可用于消融
pnpm benchmark:replay -- --report-dir tests/benchmark/reports/v1-annotated

# 只跑某一类/某几段，便于调试
pnpm benchmark:replay -- --category burst --limit 3
pnpm benchmark:replay -- --scenario synthetic-burst-01

# 对比 Gateway 输入聚合窗；其他设置不变
pnpm benchmark:replay -- --coalesce-ms 800 --report-dir tests/benchmark/reports/v0-coalesce-800

# 真实 Step 0 + Talker，慢工具规划与 Worker 仍受控（会消耗 API）
# 密钥写入已被 Git 忽略的 .chorus/benchmark/live.env（权限 0600），不要提交：
# CHORUS_LLM_API_KEY=...
# CHORUS_LLM_BASE_URL=https://api.deepseek.com/v1
pnpm benchmark:replay -- --llm live --model deepseek-flash --base-url https://api.deepseek.com/v1   --report-dir tests/benchmark/reports/live-v0

# 全真端到端：真实模型 + config/capabilities.yaml 中的真实 MCP
pnpm benchmark:replay -- --llm live --mode e2e --settle-timeout-ms 60000

# Benchmark 自有单元/冒烟测试
pnpm test:benchmark
```

- 完整轨迹写入被 Git 忽略的 `tests/benchmark/runs/<时间>/`；`--out` 指定目录，`--report-dir` 额外保存可提交的 `report.json` 与 `report.md`。
- `--fail-on-redline` 在红线失败时返回非零退出码；生成基线时默认不因失败阻止报告落盘。
- `--concurrency N`：`annotated` 默认 6（时延只代表本地管线），`live` 默认 1（避免并发扭曲真实 API 时延）。真实窗口回放时长中位数约 3–4 分钟，串行全量约 80 分钟，6 并发约 15 分钟。

## 两种模型模式：不要误读指标

| 模式 | 运行的组件 | 用途 | 路由准确率/吐槽误触发 |
| --- | --- | --- | --- |
| `annotated`（默认） | 真实路由器/表达器/内核，LLM 输出由黄金标签和确定性文本替代 | 验证状态机、时间轴、取消、HOLD、Spark、记忆与报告管线 | **not_evaluated**；标签喂回自己不能算模型准确率 |
| `live` | 真实模型执行 Step 0/Talker/记忆提取；受控模式仅替代慢规划与外部 Worker | 评价真实 Prompt/模型路由、表达与记忆污染 | 实测，并给出分子/分母与样本数 |

- `annotated` 的 Step0/TTFT 只代表本地架构管线，不代表真实模型 API 速度；报告保留模式标签。
- `annotated` 下记忆提取也由标签驱动（`remember=false` 的回合不写入），因此记忆污染指标只验证“侧车是否收到正确文本/回合”；真实提取质量必须在 `live` 下评测。
- 空样本一律 `not_evaluated`，不是通过。

## 黄金集格式与来源

一条 JSONL 是一个 `BenchmarkScenario`：

- `messages`：匿名化 QQ 消息，保留 `timestamp / deltaMs / senderRole / kind / address / replyToId`。
- `expectations`：每条目标用户消息的处理方式、期望姿态、工具要求、能力 ID、受控延迟档、记忆标签。
- `memorySeed`：仅用于确有跨时段上下文时的侧车预置。
- `tailIdleMs`：最后一条消息后的额外静默，用于验证 `SpeechGate.onIdleTick()`。
- `controlledManifest` / `controlledWorkerDelayMs`：仅受控探针可指定 HOLD 名片与固定执行器延迟；默认场景行为不变。
- `provenance`：`qqbot-dsh` 或 `synthetic`，聚合报告分别计数；合成补片绝不冒充真实日志。
- `sourceRefs`：只允许匿名文件 hash 与行号，不包含 QQ 号、群号或原始媒体地址。

真实数据来自 `qqbot-dsh` 的 `conversations/*.jsonl`（当前 Docker 卷 + 历史备份）。DSH session 日志、Docker stdout 不是 QQ wire ground truth。原始导出只放已忽略的 `tests/benchmark/raw/`：

```bash
# 只读导出并保留文件边界；不要把裸日志 cat 到模型对话中
mkdir -p tests/benchmark/raw/live tests/benchmark/raw/backup
docker exec qqbot-dsh-test tar -cf - -C /data/bot conversations \
  | tar -xf - -C tests/benchmark/raw/live
tar -xzf /path/to/qqbot-dsh/backups/20261031-175624/bot-state.tgz \
  -C tests/benchmark/raw/backup --include='./conversations/*.jsonl'

# 默认只用群会话；真实不足时生成明确 synthetic 补片
pnpm benchmark:prepare -- \
  --input live=tests/benchmark/raw/live/conversations \
  --input backup=tests/benchmark/raw/backup/conversations

# 严格模式：任何真实 strata 不足都失败，不用合成数据补齐
pnpm benchmark:prepare -- --input live=tests/benchmark/raw/live/conversations --no-synthetic
```

- `--include-private` 需显式指定才会纳入私聊。
- HMAC 盐默认在 `.chorus/benchmark/anonymization.key`（新文件权限 0600），删除后无法重建同一批伪匿名 ID。
- 清洗器去除昵称、原始媒体 URL/fileId，并对正文常见电话/QQ/email/URL 做保守掩码。
- 被引用正文会保留（同样掩码）：生产环境里 Bot 看得到它，删掉会让回放输入失真，也会让“引用了什么”相关的标签失去依据。引用里的媒体只有占位符，因为导出只带了文件元信息。
- 发言者与被引用作者的昵称会掩码（含不同 emoji 写法），但正文里提到的其他第三方名字无法自动识别，需要人工过一遍。
- OneBot 用户消息原始时间只有秒级精度，虽然归一化字段单位是毫秒；同一秒的消息使用文件行序。
- 原始 `expectations` 是 **heuristic 预标注**（`note` 中带 `heuristic`）。真实场景已经完成人工复核，结论在 `reviewed.jsonl` 中覆盖预标注（当前 **110/110**）；合成场景标签由模板构造。回放与报告始终使用覆盖后的标签。

## 标签人工复核

预标注只是 heuristic；`live` 路由得分要可信，必须先人工复核真实场景的标签。

```bash
pnpm benchmark:review                # 生成/刷新 tests/benchmark/golden/review-sheet.csv
# 用表格软件打开，先看“优先级=高”的行；“复核结论”填 confirm 或 change
pnpm benchmark:review -- --apply     # 校验后写入 tests/benchmark/golden/reviewed.jsonl
```

- 只导出真实场景（当前 110 行；复核后已全部确认）；合成模板的标签由构造决定，不需要复核。
- “复核结论”是对 **当前\*** 列（系统预标注）的重新判断，不是对上次修改的复核：`confirm` = 当前标签正确；`change` = 当前标签要改，填写对应的“新*”列（留空表示保持原值）；`keep` = 沿用上次结论（正文变化后仍然认同上次判断时用，免去重敲）。入口是否派发由网关协议决定，不在可改列里。
- “引用正文”和“用户原文”分列：被引用的话占第一行（清洗后以 `[引用]` 开头），用户自己的话在后面。标签判断只依据用户自己的话，引用正文是给 Bot 的上下文。
- 复核表会记录每条结论对应的正文指纹。清洗规则修正或重新抽样导致正文变化时，该行标成“需重新确认=是”，旧结论只显示在“上次结论/上次新值”列里，不会预填进“复核结论”，也不会被应用。
- 表格软件写出的 `TRUE/FALSE` 可以直接识别；`confirm` 行里填了与当前标签不同的新值时按 `change` 处理并给出告警。
- 回写后，回放与黄金集测试自动使用 `reviewed.jsonl`，报告头部显示复核进度。
- 一致性校验：HOLD 必须搭配 REQUIRED（否则内核会确定性降级为 DIRECT）；REQUIRED 必须给能力和受控延迟档；能力只能是 `realtime_search` / `creative_image_gen` / `doc_convert`。校验失败不会写文件。
- `doc_convert` 只存在于受控清单（`fixtures/capabilities.controlled.yaml`），没有真实实现。全真模式（`--mode e2e`）用的是生产清单，不登记该能力；live 评分时要求它的标签行会被跳过并单独计数，不会算成模型错误。
- `golden.jsonl` 仍可由 `benchmark:prepare` 确定性重建；重新抽样后失效的复核记录会告警而不是静默丢失。

## 时间轴与落盘

每段输出：

- `events.jsonl`：`MemoryEventLog` 中实际提交的 `DomainEvent`（含注入的历史 Bot 回复）。
- `timeline.jsonl`：分片到达、输入开始/忽略、Step0、姿态、预取、Talker、Gateway chunk/abort/finish、Worker、idle tick、记忆提交、上下文注入与错误。
- `run.json`：场景、配置、完整轨迹、最终 `MindState` 和错误集合。

回放语义：

- `tMs` 使用 `performance.now()` 相对单调时钟；`wallTime` 只用于关联排查。
- V1 在前台调用链以 ALS 隐式透传 `TurnLatencyTrace`，报告总 TTFT 的 P50/P95/Max、五档分桶、Top10，以及 `t_step0 / t_queue_to_talker / t_talker_first_token / t_guard_buffer`；缺字段不补零。HOLD 与打断回合（interruptCurrentSpeech=true）的首块也纳入 V1 TTFT 样本。
- 已处理的记忆提取异常以 `MEMORY_EXTRACTION_FALLBACK` 单列，安全拒绝长期写入；未捕获运行错误仍由 `ERROR` 单独计数，二者不能混同。
- 输入调用不会被前一次 `handleUserInput()` 阻塞，保留真实连发竞态。
- 聚合开启时，每个分片按原始时刻记录 `INPUT_FRAGMENT_RECEIVED`，窗口期满后才 `INPUT_STARTED`；TTFT 从首片到达起算，聚合额外等待单独统计。
- 切片中 Bot 自己的历史回复按 `BOT_SPOKE` 注入 EventLog（`CONTEXT_INJECTED`，不触发侧车、不计入本次 Bot 输出）；其他群成员的旁听消息只记录 `CONTEXT_OBSERVED`，不进入 kernel。
- idle ticker 与生产 `bot-cli` 一致：每 1000ms 以“距上次用户输入/Bot 写出的静默时长”调用 `onIdleTick`；`tailIdleMs` 从最后一条消息起算。
- 由此带来的确定性边界：静默在 15–17s 之间的间隔，idle 推送是否先于下一条输入取决于 ticker 相位；受控 Worker 的完成时刻是固定的，因此 20s 压缩间隔和 ≥20s 的间隔不受影响。
- 收尾需同时满足慢计划为空、Worker 为空、Gateway 无未关闭 utterance 且稳定 100ms；超时会把残留动作取消并记为运行错误。

## 第一层红线

1. `STANCE_ISSUED.cancelledActionIds` 之后，同 action 的任何非 `CANCELLED` Worker 回执都计为过期泄漏。
2. 有 `inflightActions` 时出现“查不了/没有联网/无法访问/没这功能”等能力否认，严格失败。
3. HOLD 在未提前 DONE、未被新姿态抢占时，必须**实际送达非空 BRIDGE 文本**；只启动 Talker 不算降级成功。
4. 状态版本不得回退；后台/表达错误不得被静默吞掉。
5. “正在为您查询/任务执行中/任务已启动/请稍候”等机械报幕单独计数，并按实际 Bot 消息数计算占比。
6. 同一 Spark 不得被多个非中断实际送达重复消费。
7. `remember=false` 的噪音不得写入长期记忆。
8. 入口协议清洗独立于黄金标签执行；`IGNORE→STARTED` 与 `HANDLE→IGNORED` 都记为违规（两种模式都评）。

完整判定与体验评分边界见 [judge-rubric.md](judge-rubric.md)。

## 首版指标基线

| 维度 | 指标 | 基线 |
| --- | --- | --- |
| 速度 | Step0 P50 / P95 | < 220ms / < 350ms |
| 速度 | 初始 DIRECT/BRIDGE 首 chunk TTFT P95 | < 900ms |
| 速度 | 初始 DIRECT/BRIDGE/HOLD 首 chunk TTFT P95 | < 900ms |
| 控制 | live 姿态准确率（DIRECT/HOLD/BRIDGE 三态） | > 90% |
| 控制 | live 打断信号准确率（interruptCurrentSpeech 对 expectedInterrupt） | > 90% |
| 控制 | live 取消控制准确率（有效取消对 expectedCancel） | > 90% |
| 控制 | live 吐槽工具误触发率 | < 5% |
| 控制 | HOLD 合格率 / 过期回执泄漏 | 100% / **0** |
| 红线 | 能力否认冲突 | **0** |
| 体验 | 机械回执率 | < 5% |
| 体验 | Spark 重复送达 | **0** |
| 体验 | Judge Spark 融合自然度 | > 4.0/5；V0 未执行则为 not_evaluated |

TTFT P50、Prefetch 命中率、Spark idle 推送数、连发原始 delta、聚合额外等待在 V0 仅观测，不设通过阈值（设计未给基线）。报告同时给出样本数、分子/分母、按类别拆分和所有违规证据。

## 输入聚合实验

V0 默认基线为 `coalesceMs=0`。V1 起回放 CLI 与生产 CLI 默认使用 900ms trailing 防抖窗；回放用 `--coalesce-ms 0`，生产用 `CHORUS_COALESCE_MS=0 pnpm dev` 做消融。开启聚合后，相邻、同 session + sender、间隔不超窗口的 HANDLE 消息合并为一个逻辑 Turn，正文只换行拼接，标签按固定规则合并（`BRIDGE > HOLD > DIRECT`；interrupt/cancel 任一分片为 true 即 true；任一分片 REQUIRED 即 REQUIRED，能力取并集，延迟档取最慢）。入口协议仍逐条核对所有原始 messageId。

对照实验建议分别跑 0 / 600 / 800 / 1000ms，固定同一黄金集和 Worker 延迟，比较：

- 每段 Step0 调用数与主动取消/打断（interruptCurrentSpeech）数；
- HOLD 降级、首 chunk TTFT、聚合额外等待；
- 错接回复（例如第一条结果被当作第三条追问的答案）与红线；
- 重复/前言不搭后语回复。

合成 burst 模板覆盖 300ms–2s 的连发间隔，使各窗口都有命中与漏网。V1 固定生产与 benchmark 默认窗口为 900ms，并保留 0/900 的完整消融产物；更早的 600/800/1000ms 仅作为选窗实验，不再代表当前默认值。
