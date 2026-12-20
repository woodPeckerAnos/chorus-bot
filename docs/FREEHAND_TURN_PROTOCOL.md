# 非对称 Freehand 回合协议与验证记录

## 1. 机制与策略边界

本轮将用户回合拆成四个物理态：`IDLE`、`DECIDING`、`ACTIVE`、`SETTLED`。

- 确定性内核只拥有：回合 `EffectScope`、worker/发言生命周期、双单飞锁、事实版本、配额、事件重入队列与遥测。
- `TurnDecisionGate` 是无状态策略边界。固定 System Prompt 不包含 persona、时间戳或动态列表；每次重入仅把事件、事实、meter 与 constraints 序列化到 user message。
- `DefaultSpeechRunner` 不再决定何时开口，只执行 `ACK` / `UTTER(initial)` / `UTTER(delta_update)`，并保留 OutputGuard、跨 chunk 槽位水合、渠道实际送达对账与 generation 围栏。

## 2. 事件与版本不变量

- `BOT_SPOKE` 表示一条 utterance 的实际渠道结果，不等于逻辑 turn 完结。
- `TURN_SETTLED` 在一个逻辑 turn 中至多出现一次；无发言、失败、抢占、配额和 wall 终局都有明确原因。
- Gate 与 Talker 合计最多一个异步调用在途；worker 可以并行。
- 决策或发言在途时，worker 终态先提交事实并进入 FIFO pending 队列，不覆盖其它 worker 的 FAILED/DONE。
- 新输入立即 abort 旧决策、worker 和发言。若旧发言仍在途，旧 turn 进入退休态，等待有界的实际渠道对账后再执行一次逻辑收尾；迟到 worker 不能写入新 turn。
- 单 worker 物理硬超时默认 15_000ms，整轮 wall 默认 30_000ms。wall 对不合作的 Talker 同样强制终结。
- `STALL_PULSE` 默认 4_500ms，只把等待遥测交给 Gate；内核绝不因它打断 worker。

## 3. 记忆 wave 与事实台账

- 一个 `MEMORY_RECALL.queries` 指令是一个 hop/wave：worker 内并行查询，按 `nodeId` 合并，统一只发一个 DONE。
- 直连 wave 不经 STEP_CLUE 提前投影。通用 worker 的中间事实按 workerId 缓冲，在 DONE 时合并上报。
- 单个 DONE 的所有新增事实共享一个原子 `mindVersion`；重复 query 由规范化 hash 去重。
- 空 DONE 且无其它活跃 worker 时置 `recallExhausted=true`；重复查询被完全过滤后也会进入收敛重入。
- 默认上限：6 次重入、3 个 recall hop、2 条 UTTER、1 条 ACK；单回合台账最多 20 个事实。
- 回合台账与跨轮 `maxFactsRetained=5` 解耦。冷库返回的完整节点/备注及 createdAt 进入回合记录；文本安全阀为单节点 2000 Unicode 码点，不改变冷库结构、索引或检索算法。
- 非法 memory raw payload 显式转成 WORKER_FAILED，不再回退到 48 码点摘要。

## 4. ACK 隔离与长期记忆

- `BOT_SPOKE.speechKind` 为可选 `ack | utter`；旧事件缺省按 utter 解读。
- ACK 不进入 recentTurns、Epoch 正文或 MemorySidecar 的 assistant 汇总。
- Epoch 与 MemorySidecar 只在 `TURN_SETTLED` 时按逻辑 turn 触发一次，且仅汇总真实 UTTER。
- Talker 的 recentHistory 在本轮开始时装订；同轮 ACK/补发不会从事件日志反向改变这段稳定前缀。

## 5. 回归结果

最新完整验证：

- `pnpm test:all`：**99/99 test files，543/543 tests 通过**。
- `pnpm typecheck`：**20/20 Turbo 任务通过**，并完成根 `tsc --noEmit`。
- 生命周期 E2E 保留原有 `< 1000ms` 优雅关停断言，通过；无残留 worker、子进程、SSE 连接或业务定时器。
- Speech 生命周期覆盖 stale directive、Talker/abort 双失败、非合作 Talker、finish 异常与不返回，终端投递 exactly-once。
- Benchmark 只做协议适配：**21/21 files，99/99 tests** 包含在上述全量结果中；未重写黄金数据体系。

## 6. ai-memory 真实场景实测（最新一次）

运行：`pnpm tsx scripts/aimemory-vector-bot-flow-check.ts`。

- turnId：`0b7987c4-10d4-430e-a183-5108f288a922`。
- 结论：**FAIL（原断言保持，未弱化）**。
- 控制面：`COMPLETED`，2 次决策重入，1 个 recall wave，1 条 UTTER，0 条 ACK，0 个错误。
- 前台 TTFT：约 1613ms；用户输入到 SETTLED：约 2527ms。
- 报告总耗时 15_545ms，包含后台记忆稳定等待与固定 12s 收尾窗口，不等于前台响应时间。
- 首次决策：`SILENT + MEMORY_RECALL`，Gate 调用约 609ms（trace 起点口径见报告）。
- wave 包含 3 个并行 queries，耗时约 267ms，合并得到 8 个去重节点：`aimem-01`、`aimem-03`、`aimem-08`、`aimem-02`、`aimem-06`、`aimem-07`、`aimem-09`、`aimem-10`。
- 第二次决策：`UTTER(initial)`，依据 `aimem-01`、`aimem-03`、`aimem-02`，未继续检索。
- 模型 rationale 将第一跳历史线索判断为闭环；最新状态节点 `aimem-04` 未进入首跳结果，也未触发下一跳。
- 最终回复包含「红色招财猫」，但不包含「底座」，因此原联合断言失败。

这次结果证明：物理超时越权、在途事实吞失和投影预算截断已被移除，事件与资源生命周期可以可靠收敛；同时也暴露了真实的策略能力边界——**允许自主多跳不等于模型在每个剧本中都必然选择下一跳**。本轮没有通过修改固定 Prompt、写入位置类启发式或反复挑选成功运行来掩盖这一点。

完整逐事件、逐重入 meter/decision/rationale、每跳 queries/命中 ID、最终事实和回复全文见：

- `reports/aimemory-vector-bot-flow/report.md`
- `reports/aimemory-vector-bot-flow/report.json`
- `reports/aimemory-vector-bot-flow/live-final.log`
