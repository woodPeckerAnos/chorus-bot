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
  /** 初始 HOLD、没有在超时前 DONE、也没有被后续 stance 取代的回合数。 */
  readonly holdEligible: number;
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
