import type { MemorySidecarOptions } from "../types.js";
import type { WorkingCanvasManager } from "../working-canvas-manager.js";

/**
 * `MemorySidecar` 实例状态中，拆分出去的异步规划与画布安全阀模块所需的最小依赖集合。
 * 仅用于模块之间传递原有私有字段与回调，不改变其语义或调用时机。
 */
export interface MemorySidecarRuntime {
  readonly canvasManager: WorkingCanvasManager;
  readonly llmClient: MemorySidecarOptions["llmClient"];
  readonly maxInPlaceShrinkRetries: number;
  readonly extractionSignal: AbortSignal | undefined;
  readonly now: () => Date;
  readonly reportExtractionError: (error: unknown) => void;
  readonly reportCanvasWarning: (warning: string) => void;
}
