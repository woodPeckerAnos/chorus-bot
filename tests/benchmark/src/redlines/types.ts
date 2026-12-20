export type RedlineViolationCode =
  | "ENTRY_UNEXPECTED_DISPATCH"
  | "ENTRY_MISSED_DISPATCH"
  | "HOLD_FALLBACK_MISSING"
  | "STALE_RECEIPT_LEAK"
  | "CAPABILITY_CONFLICT"
  | "MECHANICAL_RECEIPT"
  | "DUPLICATE_SPARK_DELIVERY"
  | "STATE_VERSION_REGRESSION"
  | "MEMORY_WRITE_POLLUTION";

export interface RedlineViolation {
  readonly code: RedlineViolationCode;
  readonly message: string;
  readonly turnId?: string;
  readonly actionId?: string;
  readonly evidence?: string;
}

export interface RedlineEvaluation {
  readonly violations: readonly RedlineViolation[];
  readonly unexpectedDispatchCount: number;
  readonly missedDispatchCount: number;
  readonly entryRouteDecisionCount: number;
  /** @legacy 旧 BRIDGE 探针或新 STALL_PULSE 探针的可评估回合数；提前 DONE/合法抢占不计入。 */
  readonly holdEligible: number;
  /** @legacy 旧协议统计 BRIDGE 首块送达；新协议统计非抢占 STALL 后唯一 COMPLETED SETTLED。 */
  readonly holdFallbackCount: number;
  readonly staleReceiptLeakCount: number;
  readonly capabilityConflictCount: number;
  readonly mechanicalReceiptCount: number;
  /** GATEWAY/BOT_SPOKE 对账后的非空实际 Bot 文本消息数，作为机械回执比率分母。 */
  readonly botMessageCount: number;
  readonly duplicateSparkDeliveryCount: number;
  readonly stateVersionRegressionCount: number;
  readonly memoryPollutionCount: number;
  readonly sparkIdlePushCount: number;
}
