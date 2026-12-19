import type { Posture } from "@chorus-bot/contracts";
import type {
  BenchmarkScenario,
  ToolExpectation,
  TurnExpectation,
  WorkerProfile,
} from "../schema.js";

export type ReviewVerdict = "confirmed" | "changed";

/** 人工复核结果。confirmed 只标记已看过；changed 给出需要覆盖的字段。 */
export interface ReviewOverride {
  readonly scenarioId: string;
  readonly messageId: string;
  readonly verdict: ReviewVerdict;
  readonly reviewer?: string;
  readonly posture?: Posture;
  /** 正交控制信号覆盖（docs/PREEMPT_SEMANTICS.md）；只在 change 时填写。 */
  readonly expectedInterrupt?: boolean;
  readonly expectedCancel?: boolean;
  readonly tool?: ToolExpectation;
  readonly capabilityIds?: readonly string[];
  readonly workerProfile?: WorkerProfile;
  readonly expectMemory?: boolean;
  readonly remember?: boolean;
  readonly note?: string;
  /** 复核时看到的消息正文指纹；当前正文不一致时该结论作废，必须重新确认。 */
  readonly textSha256?: string;
}

export interface ReviewApplication {
  readonly scenarios: readonly BenchmarkScenario[];
  readonly warnings: readonly string[];
  /** 正文已变化而未应用的复核记录数。 */
  readonly staleCount: number;
}

export const ALLOWED_REVIEW_CAPABILITIES = [
  "realtime_search",
  "creative_image_gen",
  "doc_convert",
] as const;
export const POSTURES: readonly Posture[] = ["DIRECT", "HOLD", "BRIDGE"];
export const TOOLS: readonly ToolExpectation[] = ["REQUIRED", "FORBIDDEN", "OPTIONAL"];
export const PROFILES: readonly WorkerProfile[] = ["FAST", "MEDIUM", "LONG", "TIMEOUT"];

export const REVIEW_HEADERS = [
  "场景ID",
  "类别",
  "消息ID",
  "序号",
  "优先级",
  "复核原因",
  "当前姿态",
  "当前工具",
  "当前能力",
  "当前延迟档",
  "当前记忆召回",
  "当前写入记忆",
  "需重新确认",
  "上次结论",
  "上次新值",
  "复核结论",
  "新姿态",
  "新工具",
  "新能力",
  "新延迟档",
  "新记忆召回",
  "新写入记忆",
  "复核人",
  "备注",
  "引用正文",
  "用户原文",
  "上一条Bot回复",
] as const;

export const NEW_VALUE_COLUMNS = [
  "新姿态",
  "新工具",
  "新能力",
  "新延迟档",
  "新记忆召回",
  "新写入记忆",
] as const;

export interface ReviewRow {
  readonly scenarioId: string;
  readonly category: string;
  readonly messageId: string;
  readonly index: number;
  readonly priority: "高" | "低";
  readonly reason: string;
  readonly current: TurnExpectation;
  readonly stale: boolean;
  readonly previousVerdict: string;
  readonly previousNewValues: string;
  readonly verdict: string;
  readonly posture: string;
  readonly tool: string;
  readonly capabilities: string;
  readonly workerProfile: string;
  readonly expectMemory: string;
  readonly remember: string;
  readonly reviewer: string;
  readonly note: string;
  readonly quotedText: string;
  readonly userText: string;
  readonly previousBotText: string;
}

export interface ReviewConversion {
  readonly overrides: readonly ReviewOverride[];
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly unreviewedCount: number;
}
