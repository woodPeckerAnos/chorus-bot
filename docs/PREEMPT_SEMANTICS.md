# 方案 A：发言姿态（Posture）与打断/取消语义解耦规范

> 本文档是「发言姿态」与「打断/取消」语义的**唯一真值来源**。
> 代码（contracts / kernel / speech）、Step 0 Prompt、Benchmark 评估器与人工黄金标签
> 四方必须与本文严格对齐；任何一方需要变更时，先改本文，再改其余三方。

## 1. 问题背景

旧设计把「后台任务取消 / 前台发声打断」与「本轮 Talker 如何开口发言」这两件正交的事
硬塞进同一个互斥枚举 `Posture`（`DIRECT | HOLD | BRIDGE | PREEMPT`），导致两组矛盾：

- **冲突 A（改口重做互斥）：** 旧任务仍活跃时用户改口重做，系统需要**同时**取消旧任务
  并为新长任务暖场，但单选 `posture` 无法同时表达 `PREEMPT` 与 `BRIDGE`。
- **冲突 B（无后台任务时的 PREEMPT 歧义）：** `activeActions` 与 `actionsToCancel` 均为空时，
  部分标签仍要求 `PREEMPT`（来源可能是「仅打断前台发言/话题」，也可能是 live 回放时序漂移）。

## 2. 方案 A 核心决策

1. **`Posture` 收敛为纯粹的前台发言姿态三态枚举：** `"DIRECT" | "HOLD" | "BRIDGE"`。
   它只回答一个问题：**本轮 Talker 面对当前意图如何开口。**
   - `DIRECT`：无需等待外部能力，直接、完整地回答。
   - `HOLD`：约 1.5 秒级单一快查，先短暂等待，到期未回则降级为 `BRIDGE`。
   - `BRIDGE`：明显耗时的检索/创作，先给自然暖场衔接，结果回来后补发完整回答。
2. **后台任务取消**由 `actionsToCancel` 独立表达，并沿用 `13d976c` 引入的
   **权威 `activeActions` 过滤**机制：只有仍活跃（或未墓碑化）的 actionId 才会真正进入取消集。
3. **前台发声打断**由新增布尔字段 `interruptCurrentSpeech` 独立表达：为 `true` 时，
   表达层立即熔断当前会话活跃的 Talker 流、取消未到期 HOLD 定时器并触发渠道截断对账。

三个信号彼此正交，可以独立组合；唯一合法性由第 3 节真值表定义。

## 3. 唯一真值表

| # | 场景类型 | `activeActions` 存在旧任务 | `actionsToCancel` | `actionsToSpawn` | `interruptCurrentSpeech` | 唯一合法 `posture` |
| :-: | :--- | :-: | :-: | :-: | :-: | :-: |
| 1 | 纯叫停 / 放弃活跃任务（如「算了别查了」） | 是 | 非空（权威过滤） | 空 | `true` | `DIRECT` |
| 2 | 推翻 / 改口重做活跃任务（如「别画水彩了，改画赛博朋克」/ 活跃中「重新画」） | 是 | 非空（权威过滤） | 非空 | `true` | 按新任务决定：`BRIDGE` 或 `HOLD` |
| 3 | 明确打断前台发言或叫停话题（无后台活跃任务，如「别说了 / 停 / 换个话题」） | 否 | 空 | 空 | `true` | `DIRECT` |
| 4 | 空闲态新请求或再次请求（旧任务已结束，如「再查一次 / 重新画一张」） | 否 | 空 | 非空 | `false` | 按新任务决定：`BRIDGE` 或 `HOLD` |
| 5 | 纯闲聊 / 情绪吐槽 / 噪声 | 否（或无关） | 空 | 空 | `false` | `DIRECT` |

补充约束（同样是真值的一部分）：

- **R1** 只要过滤后的 `actionsToCancel` 非空，`interruptCurrentSpeech` 必为 `true`
  （取消活跃任务必然伴随前台打断对齐）。
- **R2** `intentNature ∈ {CHAT_OR_VENT, PURE_CANCEL}` 时 `actionsToSpawn` 必为空、
  `posture` 必为 `DIRECT`；其中 `PURE_CANCEL` 时 `interruptCurrentSpeech` 必为 `true`。
- **R3** `actionsToSpawn` 经合法 `capId` 过滤后为空时，`posture` 归一化为 `DIRECT`，
  `holdTimeoutMs = 0`。
- **R4** 「重新 / 再次」类措辞**本身**不构成取消或打断证据：是否取消/打断只取决于
  当时是否仍有活跃旧任务（行 2 与行 4 的分界）。
- **R5** `posture` 不再承担任何取消/打断语义；模型、Prompt、评估器与标签都不得
  通过 `posture` 取值推断「是否取消了旧任务」或「是否打断了前台发言」。

## 4. 冲突 B 样本归类口径

对历史标签/轨迹中「`activeActions` 为空、`actionsToCancel` 为空却被标为 `PREEMPT`」的样本，
按以下三类归档，归档结论落盘于 `label-audit-diff.md`：

- **B1（live 时序漂移）：** 场景设计意图是「旧任务活跃时打断」，但 live 回放中上一轮
  LLM 耗时偏长、或上一轮根本未触发工具，导致 mock Worker 提前结束（或从未开始），
  进入本轮时 `activeActions` 已为空。修复方式：调整对应 mock Worker 延迟参数，
  使其可靠覆盖相邻 Turn 的真实 live 耗时；标签按修复后的设计意图（行 1 / 行 2）迁移。
- **B2（纯前台打断/叫停）：** 本无后台任务，仅打断前台表达或叫停话题。
  按真值表行 3 迁移为 `posture="DIRECT"` + `interruptCurrentSpeech=true`。
- **B3（语义冲突/旧标误标）：** 既无活跃任务也无打断意图，仅因旧版四态口径被标成
  `PREEMPT`。按真值表行 5 迁移为 `posture="DIRECT"` + `interruptCurrentSpeech=false`。

## 5. 各层职责

### 5.1 `@chorus-bot/contracts`

- `PostureSchema = z.enum(["DIRECT", "HOLD", "BRIDGE"])`；`"PREEMPT"` 正式移除。
- `StanceFrameSchema` 增加 `interruptCurrentSpeech: z.boolean().default(false)`。
- `StanceIssuedEvent` 增加 `readonly interruptCurrentSpeech: boolean`，
  保留 `spawnedActionIds` 与 `cancelledActionIds`。

### 5.2 `@chorus-bot/kernel`

- `Step0DecisionSchema` 增加 `interruptCurrentSpeech: z.boolean().default(false)`。
- 入口快筛（`tryFastPreFilter`）：
  - 有活跃任务且命中纯叫停短语 → 行 1；
  - 无活跃任务但命中明确停止/闭嘴/打断前台发言短语 → 行 3；
  - 纯噪声/附和短路 → 行 5。
- 后置清洗（`sanitizeStep0Decision`）执行权威过滤与 R1–R4 的全部强制规则。
- `SilentKernel.handleUserInput` 把 `interruptCurrentSpeech` 写入 `StanceFrame` 与
  `StanceIssuedEvent`；`actionsToCancel` 非空时立即触发 `SlowOrchestrator.cancelActions()`。

### 5.3 `@chorus-bot/speech`

- `SpeechGate.onStanceFrame` 两阶段确定性逻辑：
  1. **抢占熔断：** `interruptCurrentSpeech === true` 时立即中止当前活跃 Talker 流、
     取消未到期 HOLD 定时器、调用 `gateway.abortUtterance()` 触发截断对账
     （会话空闲时安全 no-op）；
  2. **姿态派发：** 严格按 `stance.posture`（`DIRECT` / `HOLD` / `BRIDGE`）启动本轮
     发声或 HOLD 计时器（`HOLD → BRIDGE` 超时降级与 ALS 上下文恢复逻辑不变）。
- `Talker` 动态上下文显式携带 `interruptCurrentSpeech`：
  `true` 时不续说旧内容、直接回应最新输入；`posture="BRIDGE"` 时仍完整收到
  `inflightActions` 与 `forbidClaimingIncapacity: true`，不触发能力否认或机械回执。

### 5.4 `tests/benchmark`

- 姿态准确率（`DIRECT` / `HOLD` / `BRIDGE`）与打断/取消控制准确率拆成**独立指标**：
  - `姿态准确率`：阈值保持 `> 90%`；
  - `打断信号准确率`：实际 `interruptCurrentSpeech` 对比 `expectedInterrupt`（缺省 `false`）；
  - `取消控制准确率`：实际是否产生有效取消对比 `expectedCancel`（缺省 `false`），
    同时覆盖「应取消未取消」与「无取消需求误取消」。
- 黄金标签迁移只针对旧 `PREEMPT` 条目及真值表要求的配套修正，逐条落盘
  `label-audit-diff.md`（修改前后标签 + 真值表条款号）；严禁为凑分改动其余历史正确标签。
