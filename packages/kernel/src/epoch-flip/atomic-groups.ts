/**
 * Epoch 翻页原子工具调用闭环组切分器（`atomic-groups.ts`）。
 *
 * 硬工程不变量：
 * 1. 当 `FreehandExecutiveLoop` 的 `transcript.json` 包含交错的 `assistant(reasoning + content + tool_calls)`
 *    与配对 `role: "tool"` 回执以及 Meter 行时，翻页与 `epochOverlapTurns` 必须严格对齐到
 *    **原子工具调用闭环组** 边界；
 * 2. 严禁将 `assistant.toolCalls` 与其任意配对的 `role: "tool"` 切开；
 * 3. 严禁留下孤立 `role: "tool"` 消息或孤立的思考链片段，确保翻页后的新 Epoch 发送给任意上游
 *    （OpenAI / DeepSeek / Anthropic）均 100% 合法且不触发 HTTP 400。
 */
import type { LlmMessage } from "@chorus-bot/llm";
import { estimateLlmMessageTokens } from "../executive/output-spill.js";

/** 不可拆分的单组原子消息切片。 */
export interface AtomicLlmMessageGroup {
  readonly groupIndex: number;
  readonly messages: readonly LlmMessage[];
  readonly estimatedTokens: number;
  readonly toolCallIds: readonly string[];
}

/**
 * 将 `LlmMessage[]` 划分为原子工具调用闭环组：
 * - 若一条 `assistant` 消息携带 `toolCalls`，它与后续全部匹配这些 `toolCall.id` 的 `role: "tool"`
 *   消息以及紧跟其后的 `[meter]` 仪表盘行绑定在同一原子组内；
 * - 不含工具调用的普通 `user` / `assistant` 消息独立成组（但若紧跟着 `[meter]` 行则一并吸收）。
 */
export function groupAtomicLlmMessages(
  messages: readonly LlmMessage[],
): readonly AtomicLlmMessageGroup[] {
  const groups: AtomicLlmMessageGroup[] = [];
  let i = 0;

  while (i < messages.length) {
    const start = messages[i]!;
    const bucket: LlmMessage[] = [start];
    const groupToolCallIds: string[] = [];
    const pendingToolIds = new Set<string>();

    if (start.role === "assistant" && start.toolCalls && start.toolCalls.length > 0) {
      for (const call of start.toolCalls) {
        groupToolCallIds.push(call.id);
        pendingToolIds.add(call.id);
      }
    }
    i += 1;

    while (i < messages.length) {
      const next = messages[i]!;
      if (pendingToolIds.size > 0) {
        bucket.push(next);
        if (next.role === "tool" && next.toolCallId !== undefined) {
          pendingToolIds.delete(next.toolCallId);
        } else if (next.role === "assistant" && next.toolCalls) {
          for (const call of next.toolCalls) {
            groupToolCallIds.push(call.id);
            pendingToolIds.add(call.id);
          }
        }
        i += 1;
        continue;
      }
      // 紧跟原子组末尾的 Meter 状态行与该组绑定，避免翻页时孤立悬空。
      if (next.role === "user" && next.content.startsWith("[meter] ")) {
        bucket.push(next);
        i += 1;
        continue;
      }
      break;
    }

    let estimatedTokens = 0;
    for (const msg of bucket) {
      estimatedTokens += estimateLlmMessageTokens(msg);
    }
    groups.push(
      Object.freeze({
        groupIndex: groups.length,
        messages: Object.freeze(bucket),
        estimatedTokens,
        toolCallIds: Object.freeze(groupToolCallIds),
      }),
    );
  }

  return Object.freeze(groups);
}

/**
 * 校验任意 `LlmMessage[]` 切片满足工具调用闭环完整性（零孤立 `tool_result`、零未闭合 `tool_call`）。
 */
export function validateAtomicToolGroupIntegrity(messages: readonly LlmMessage[]): {
  readonly valid: boolean;
  readonly orphanToolCallIds: readonly string[];
  readonly unclosedToolCallIds: readonly string[];
} {
  const declared = new Set<string>();
  const open = new Set<string>();
  const orphanToolCallIds: string[] = [];

  for (const msg of messages) {
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      for (const call of msg.toolCalls) {
        declared.add(call.id);
        open.add(call.id);
      }
    } else if (msg.role === "tool") {
      const id = msg.toolCallId ?? "";
      if (!declared.has(id)) {
        orphanToolCallIds.push(id);
      } else {
        open.delete(id);
      }
    }
  }

  return Object.freeze({
    valid: orphanToolCallIds.length === 0 && open.size === 0,
    orphanToolCallIds: Object.freeze(orphanToolCallIds),
    unclosedToolCallIds: Object.freeze([...open]),
  });
}

/**
 * 按原子工具调用闭环组保留尾部 `overlapGroups` 组，返回被裁掉与保留的完整消息序列。
 */
export function sliceAtomicLlmMessageGroups(
  messages: readonly LlmMessage[],
  overlapGroups: number,
): {
  readonly evictedMessages: readonly LlmMessage[];
  readonly keptMessages: readonly LlmMessage[];
  readonly evictedGroupCount: number;
  readonly keptGroupCount: number;
} {
  const groups = groupAtomicLlmMessages(messages);
  const keepCount = Math.min(groups.length, Math.max(0, Math.floor(overlapGroups)));
  const evictCount = Math.max(0, groups.length - keepCount);
  const evicted = groups.slice(0, evictCount);
  const kept = groups.slice(evictCount);

  return Object.freeze({
    evictedMessages: Object.freeze(evicted.flatMap((g) => g.messages)),
    keptMessages: Object.freeze(kept.flatMap((g) => g.messages)),
    evictedGroupCount: evicted.length,
    keptGroupCount: kept.length,
  });
}
