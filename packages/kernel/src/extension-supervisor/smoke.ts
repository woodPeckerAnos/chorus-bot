import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DecoratePromptResultSchema,
  getCurrentTurnTrace,
  PreprocessInputResultSchema,
  RenderEgressResultSchema,
  type ChannelCapabilities,
  type CircuitBreakerState,
  type DecoratePromptParams,
  type DecoratePromptResult,
  type ExtensionFaultSnapshot,
  type ExtensionHookName,
  type ExtensionManifest,
  type ExtensionRuntimeSnapshot,
  type PreprocessInputParams,
  type PreprocessInputResult,
  type RenderEgressParams,
  type RenderEgressResult,
} from "@chorus-bot/contracts";
import type { ExtensionCircuitBreaker } from "./circuit-breaker.js";
import type { ExtensionProcessSpec } from "./types.js";
import { ExtensionCallError, type ManagedExtensionProcess } from "./worker-process.js";

const SMOKE_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: "none",
  markdown: "plain_text",
  thinkingChannel: "drop",
  interactionUI: "numbered_text",
  maxMessageChars: 200,
  mediaInbound: ["image"],
};

/** 校验 hook.preprocess_input 出口契约与核心不变量。 */
export function validatePreprocessOutput(
  params: PreprocessInputParams,
  raw: unknown,
): PreprocessInputResult {
  const parsed = PreprocessInputResultSchema.parse(raw);
  if (
    parsed.envelope.turnId !== params.envelope.turnId ||
    parsed.envelope.sessionId !== params.envelope.sessionId
  ) {
    throw new ExtensionCallError(
      "INVARIANT_VIOLATION",
      "hook.preprocess_input mutated turnId or sessionId",
    );
  }
  return parsed;
}

/** 校验 hook.decorate_prompt 出口契约与非空系统提示词不变量。 */
export function validateDecorateOutput(raw: unknown): DecoratePromptResult {
  const parsed = DecoratePromptResultSchema.parse(raw);
  if (parsed.systemPrompt.trim().length === 0) {
    throw new ExtensionCallError(
      "INVARIANT_VIOLATION",
      "hook.decorate_prompt returned an empty systemPrompt",
    );
  }
  return parsed;
}

/** 校验 hook.render_egress 出口契约与核心不变量（严禁将非空输入洗成空串）。 */
export function validateRenderOutput(params: RenderEgressParams, raw: unknown): RenderEgressResult {
  const parsed = RenderEgressResultSchema.parse(raw);
  if (params.text.trim().length > 0) {
    const hasNonEmptyText = parsed.text.trim().length > 0;
    const hasNonEmptySegment = parsed.segments.some((segment) => segment.trim().length > 0);
    if (!hasNonEmptyText || !hasNonEmptySegment) {
      throw new ExtensionCallError(
        "INVARIANT_VIOLATION",
        "hook.render_egress washed non-empty input into empty output",
      );
    }
  }
  return parsed;
}

/**
 * 热切换前对影子启动的新版子进程执行 1 组确定性冒烟包校验，
 * 验证协议联通、出口 Zod 校验与核心不变量全部通过后才允许原子切流。
 */
export async function runSmokePacket(
  worker: ManagedExtensionProcess,
  hooks: readonly ExtensionHookName[],
  timeouts: Readonly<Record<ExtensionHookName, number>>,
): Promise<void> {
  const primary = hooks[0];
  if (primary === undefined) return;
  const traceId = `smoke:${worker.spec.extensionId}:${worker.spec.buildRef}`;

  if (primary === "hook.preprocess_input") {
    const params: PreprocessInputParams = {
      envelope: {
        turnId: "smoke-turn",
        sessionId: "smoke-session",
        idempotencyKey: "smoke-idem",
        parts: [{ type: "text", content: "smoke ping" }],
      },
      capabilities: SMOKE_CAPABILITIES,
    };
    const raw = await worker.call(primary, params, timeouts[primary], traceId);
    validatePreprocessOutput(params, raw);
    return;
  }

  if (primary === "hook.decorate_prompt") {
    const params: DecoratePromptParams = {
      sessionId: "smoke-session",
      turnId: "smoke-turn",
      baseSystemPrompt: "Smoke baseline prompt.",
      capabilities: SMOKE_CAPABILITIES,
    };
    const raw = await worker.call(primary, params, timeouts[primary], traceId);
    validateDecorateOutput(raw);
    return;
  }

  const params: RenderEgressParams = {
    sessionId: "smoke-session",
    turnId: "smoke-turn",
    text: "**smoke** check",
    capabilities: SMOKE_CAPABILITIES,
  };
  const raw = await worker.call(primary, params, timeouts[primary], traceId);
  validateRenderOutput(params, raw);
}

/** 生成简短脱敏输入摘要用于故障诊断快照，避免将大段隐私原文写入日志。 */
export function summarizeHookInput(method: ExtensionHookName, params: unknown): string {
  try {
    const serialized = JSON.stringify(params);
    const snippet = serialized.length <= 240 ? serialized : `${serialized.slice(0, 237)}...`;
    return `${method} ${snippet}`;
  } catch {
    return `${method} <unserializable>`;
  }
}

/** 将故障诊断快照落盘至指定目录，供事后回溯根因。 */
export async function persistFaultSnapshot(
  directory: string,
  snapshot: ExtensionFaultSnapshot,
): Promise<string> {
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, `${snapshot.snapshotId}.json`);
  await writeFile(filePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  return filePath;
}

/** 构造金丝雀自动回滚或意外退出的结构化故障诊断快照。 */
export function buildFaultSnapshot(input: {
  readonly extensionId: string;
  readonly buildRef: string;
  readonly rollbackToRef?: string;
  readonly circuitState?: CircuitBreakerState;
  readonly reason: string;
  readonly nowMs: number;
  readonly inputSummary: string;
  readonly stderrTail: readonly string[];
  readonly failureCount: number;
  readonly failureRate: number;
}): ExtensionFaultSnapshot {
  return {
    snapshotId: `fault_${input.extensionId}_${Date.now()}_${randomUUID().slice(0, 6)}`,
    extensionId: input.extensionId,
    buildRef: input.buildRef,
    ...(input.rollbackToRef === undefined ? {} : { rollbackToRef: input.rollbackToRef }),
    reason: input.reason,
    circuitState: input.circuitState ?? "ROLLBACK",
    failedAt: new Date(input.nowMs).toISOString(),
    inputSummary: input.inputSummary,
    stderrTail: [...input.stderrTail],
    failureCount: input.failureCount,
    failureRate: input.failureRate,
  };
}

/** 将外挂同步调用耗时与降级状态写入当前 TurnLatencyTrace。 */
export function recordExtensionCallTrace(input: {
  readonly extensionId: string;
  readonly buildRef: string;
  readonly method: ExtensionHookName;
  readonly durationMs: number;
  readonly ok: boolean;
  readonly fallbackUsed: boolean;
  readonly error?: string;
}): void {
  const trace = getCurrentTurnTrace();
  if (trace === undefined) return;
  trace.extensionCalls ??= [];
  trace.extensionCalls.push({
    extensionId: input.extensionId,
    method: input.method,
    durationMs: Math.round(input.durationMs * 100) / 100,
    ok: input.ok,
    fallbackUsed: input.fallbackUsed,
    buildRef: input.buildRef,
    ...(input.error === undefined ? {} : { error: input.error }),
  });
}

/** 将单个托管扩展槽位投影为可观测诊断快照。 */
export function buildExtensionRuntimeSnapshot(input: {
  readonly extensionId: string;
  readonly worker: ManagedExtensionProcess;
  readonly manifest: ExtensionManifest;
  readonly breaker: ExtensionCircuitBreaker;
  readonly bannedBuildRefs: ReadonlySet<string>;
  readonly lastKnownGoodSpec: ExtensionProcessSpec | undefined;
  readonly inCanary: boolean;
  readonly canaryStartedAt: number | undefined;
  readonly lifetimeCalls: number;
  readonly lastLatencyMs: number | null;
  readonly crashCount: number;
  readonly restartCount: number;
  readonly lastCrashReason: string | undefined;
  readonly nowMs: number;
}): ExtensionRuntimeSnapshot {
  const stats = input.breaker.windowStats(input.nowMs);
  const alive = input.worker.alive;
  const effectiveLastError = input.breaker.lastError ?? input.lastCrashReason;
  return {
    extensionId: input.extensionId,
    buildRef: input.worker.spec.buildRef,
    ...(input.lastKnownGoodSpec === undefined
      ? {}
      : { lastKnownGoodRef: input.lastKnownGoodSpec.buildRef }),
    bannedBuildRefs: [...input.bannedBuildRefs],
    state: input.breaker.state,
    alive,
    pid: alive ? input.worker.pid : null,
    rssBytes: alive ? input.worker.rssBytes : 0,
    pendingCount: alive ? input.worker.pendingCount : 0,
    failureCount: stats.failureCount,
    totalCalls: stats.totalCalls,
    lifetimeCalls: input.lifetimeCalls,
    lastLatencyMs: input.lastLatencyMs,
    crashCount: input.crashCount,
    restartCount: input.restartCount,
    failureRate: stats.failureRate,
    consecutiveFailures: input.breaker.consecutiveFailures,
    consecutiveTimeouts: input.breaker.consecutiveTimeouts,
    inCanary: input.inCanary,
    ...(input.inCanary && input.canaryStartedAt !== undefined
      ? { canaryStartedAt: input.canaryStartedAt }
      : {}),
    ...(input.breaker.openUntil === undefined ? {} : { openUntil: input.breaker.openUntil }),
    ...(effectiveLastError === undefined ? {} : { lastError: effectiveLastError }),
    hooks: [...input.manifest.hooks],
  };
}
