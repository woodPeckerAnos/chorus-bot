import type { WorkingCanvasChapter } from "@chorus-bot/contracts";
import type { AutonomousMemoryPlan } from "./schemas.js";
import type { CanvasEditOutcome } from "../types.js";

export interface CanvasSafetyValveApplyInput {
  readonly sessionId: string;
  readonly edits: AutonomousMemoryPlan["canvasEdits"];
  readonly referencedNodeIdsToAdd: readonly string[];
  readonly triggerReason: string;
  readonly triggerSeq: number;
  readonly currentCanvasMarkdown: string;
  readonly currentCanvasVersion: number;
  readonly currentTokens: number;
  readonly existingChapters: readonly WorkingCanvasChapter[];
  readonly latestTurnText: string;
  readonly actualBotSpokenText: string;
}

export interface SafetyValveApplyOutcome {
  readonly outcome: CanvasEditOutcome;
  readonly changed: boolean;
  readonly isCompact: boolean;
  readonly forked: boolean;
  readonly voluntaryForked: boolean;
  readonly safetyValveForked: boolean;
  readonly chapterCount: number;
  readonly canvasVersion: number;
  readonly prevTokens: number;
  readonly nextTokens: number;
  /** 本轮原地收缩重试触发次数（0..maxInPlaceShrinkRetries）。 */
  readonly inPlaceShrinkRetryTriggered: number;
  /** 本轮原地收缩重试成功救回次数（0 或 1，恒 <= inPlaceShrinkRetryTriggered）。 */
  readonly inPlaceShrinkRetryRescued: number;
  /** 本轮安全阀翻页接管/轻装重试触发次数（0 或 1）。 */
  readonly safetyValveForkTriggered: number;
  /** 本轮安全阀翻页接管/轻装重试成功救回次数（0 或 1，恒 <= safetyValveForkTriggered）。 */
  readonly safetyValveForkRescued: number;
  readonly receipt: string;
}
