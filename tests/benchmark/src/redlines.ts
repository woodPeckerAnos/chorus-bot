/**
 * Benchmark 红线评估模块入口。
 *
 * 导出 `evaluateRedlines` 及违规类型，汇总入口路由、HOLD 降级、状态版本、重复 Spark、
 * 记忆污染等检查。记录提取、检查函数和类型分别位于 `./redlines/` 下的
 * `records.ts`、`checks.ts` 与 `types.ts`。
 */
import {
  countIdleSparkPushes,
  evaluateCapabilityConflicts,
  evaluateDuplicateSparks,
  evaluateEntryRoutes,
  evaluateHoldFallbacks,
  evaluateMechanicalReceipts,
  evaluateMemoryPollution,
  evaluateStaleReceipts,
  evaluateStateVersions,
} from "./redlines/checks.js";
import {
  collectBotOutputs,
  collectTalkers,
  indexActionTurns,
  indexInitialStances,
  indexInputs,
  orderedDomainRecords,
} from "./redlines/records.js";
import type {
  RedlineEvaluation,
  RedlineViolation,
  RedlineViolationCode,
} from "./redlines/types.js";
import type { ScenarioRun } from "./trace.js";

/** 从同一份轨迹判断会污染实际用户体验的红线，不使用任何真实时钟或等待。 */
export function evaluateRedlines(run: ScenarioRun): RedlineEvaluation {
  const violations: RedlineViolation[] = [];
  const domainRecords = orderedDomainRecords(run);
  const inputsByTurn = indexInputs(run.timeline);
  const initialStances = indexInitialStances(run.timeline);
  const actionTurns = indexActionTurns(run, domainRecords, initialStances);
  const talkers = collectTalkers(run.timeline);

  const entryRoutes = evaluateEntryRoutes(run, violations);
  const hold = evaluateHoldFallbacks(run.timeline, domainRecords, initialStances, violations);
  const staleReceiptLeakCount = evaluateStaleReceipts(
    run.timeline,
    domainRecords,
    actionTurns,
    violations,
  );
  const stateVersionRegressionCount = evaluateStateVersions(run, violations);
  const outputs = collectBotOutputs(run.timeline, domainRecords);
  const capabilityConflictCount = evaluateCapabilityConflicts(outputs, talkers, violations);
  const mechanicalReceiptCount = evaluateMechanicalReceipts(outputs, violations);
  const duplicateSparkDeliveryCount = evaluateDuplicateSparks(domainRecords, violations);
  const sparkIdlePushCount = countIdleSparkPushes(run.timeline, domainRecords);
  const memoryPollutionCount = evaluateMemoryPollution(run, inputsByTurn, violations);

  return {
    violations,
    unexpectedDispatchCount: entryRoutes.unexpected,
    missedDispatchCount: entryRoutes.missed,
    entryRouteDecisionCount: entryRoutes.decisions,
    holdEligible: hold.eligible,
    holdFallbackCount: hold.fallbacks,
    staleReceiptLeakCount,
    capabilityConflictCount,
    mechanicalReceiptCount,
    botMessageCount: outputs.filter((output) => output.text.trim().length > 0).length,
    duplicateSparkDeliveryCount,
    stateVersionRegressionCount,
    memoryPollutionCount,
    sparkIdlePushCount,
  };
}

export type { RedlineEvaluation, RedlineViolation, RedlineViolationCode };
