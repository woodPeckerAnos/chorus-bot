/**
 * 无密钥 Benchmark 标注桩 LLM（适配 FreehandExecutiveLoop `streamCompletion` + 独立 Talker `streamChat`）。
 */
import type {
  LlmClient,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmCompletionStreamEvent,
  StreamChatRequest,
  ToolPlanRequest,
  ToolPlanResponse,
} from "@chorus-bot/llm";
import { preprocessForMemory } from "@chorus-bot/plugin-memory";
import type { WorkerProfile } from "./schema.js";
import type { ReplayItem } from "./timeline.js";
import { logicalTurnText } from "./timeline.js";

export const WORKER_DELAY_MS: Readonly<Record<WorkerProfile, number>> = {
  FAST: 80,
  MEDIUM: 250,
  LONG: 400,
  TIMEOUT: 600,
};

interface AnnotatedActionPlan {
  readonly userText: string;
  readonly capability?: string;
  readonly workerProfile?: WorkerProfile;
  readonly expectedCancel: boolean;
  readonly note?: string;
}

export class AnnotatedLlmClient implements LlmClient {
  readonly #plans: AnnotatedActionPlan[];
  readonly #rememberByUserText = new Map<string, boolean>();
  readonly #activeJobIds: string[] = [];
  #callSeq = 0;

  public constructor(
    items: readonly ReplayItem[],
    memorySeeds: readonly { readonly userText: string }[] = [],
  ) {
    for (const seed of memorySeeds) {
      const ownUtterance = preprocessForMemory(seed.userText).ownUtterance;
      this.#rememberByUserText.set(ownUtterance, true);
    }
    const handles = items.filter((item) => item.kind === "HANDLE");
    this.#plans = [];
    for (const item of handles) {
      const expectation = item.expectation;
      const message = item.messages.at(-1);
      if (expectation === undefined || message === undefined) {
        throw new Error("HANDLE 缺少标签或消息");
      }
      const userText = logicalTurnText(item.messages);
      const ownUtterance = preprocessForMemory(userText).ownUtterance;
      const remember = expectation.remember !== false;
      this.#rememberByUserText.set(ownUtterance, remember);
      const capId = expectation.capabilityIds?.[0];
      this.#plans.push({
        userText,
        ...(expectation.tool === "REQUIRED" && capId !== undefined ? { capability: capId } : {}),
        ...(expectation.workerProfile === undefined
          ? {}
          : { workerProfile: expectation.workerProfile }),
        expectedCancel: expectation.expectedCancel === true,
        ...(expectation.note === undefined ? {} : { note: expectation.note }),
      });
    }
  }

  public get remainingDecisionCount(): number {
    return this.#plans.length;
  }

  public registerDispatchedJob(jobId: string): void {
    this.#activeJobIds.push(jobId);
  }

  public readonly generateStructured: LlmClient["generateStructured"] = async (request) => {
    if (request.schemaName === "chorus_autonomous_memory_plan") {
      const userText = request.messages.at(-1)?.content ?? "";
      const ownUtterance = preprocessForMemory(userText).ownUtterance;
      const remember =
        ownUtterance.length > 0 && (this.#rememberByUserText.get(ownUtterance) ?? false);
      return request.schema.parse(
        remember
          ? {
              canvasEdits: [{ op: "append", newText: `- ${ownUtterance.slice(0, 120)}` }],
              referencedNodeIdsToAdd: [],
              archiveNodes: [
                {
                  content: `用户：${ownUtterance}`.slice(0, 480),
                  evidenceQuote: ownUtterance,
                },
              ],
              annotateNodes: [],
            }
          : { canvasEdits: [], referencedNodeIdsToAdd: [], archiveNodes: [], annotateNodes: [] },
      );
    }
    return request.schema.parse({
      canvasEdits: [],
      referencedNodeIdsToAdd: [],
      archiveNodes: [],
      annotateNodes: [],
    });
  };

  public readonly planToolCalls: LlmClient["planToolCalls"] = async (
    request: ToolPlanRequest,
  ): Promise<ToolPlanResponse> => {
    const tool = request.tools[0];
    if (tool === undefined) return { toolCalls: [], finalSummary: "无可用工具" };
    return { toolCalls: [{ id: `tool_${++this.#callSeq}`, name: tool.name, arguments: {} }] };
  };

  public readonly complete = async (
    request: LlmCompletionRequest,
  ): Promise<LlmCompletionResponse> => {
    const last = request.messages.at(-1)?.content ?? "";
    const callId = `exec_${++this.#callSeq}`;

    if (last.includes("JOB_FINISHED")) {
      const snippet = last.slice(0, 180).replace(/['"\n]/gu, " ");
      return {
        content: "",
        toolCalls: [
          {
            id: callId,
            name: "bash",
            arguments: {
              command: `chorus speak --intent "汇报后台任务完成结果" --facts "${snippet}" --yield`,
            },
          },
        ],
        finishReason: "tool_calls",
      };
    }

    if (last.includes("JOB_FAILED") || last.includes("JOB_TIMEOUT")) {
      return {
        content: "",
        toolCalls: [
          {
            id: callId,
            name: "bash",
            arguments: {
              command: `chorus speak --intent "告知任务未成功" --facts "刚才的任务未能完成，不编造结果" --yield`,
            },
          },
        ],
        finishReason: "tool_calls",
      };
    }

    const plan = this.#plans.shift();
    if (plan === undefined) {
      return {
        content: "",
        toolCalls: [
          {
            id: callId,
            name: "bash",
            arguments: { command: `chorus speak --intent "简短确认" --facts "收到" --yield` },
          },
        ],
        finishReason: "tool_calls",
      };
    }

    const segments: string[] = [];
    if (plan.expectedCancel && this.#activeJobIds.length > 0) {
      for (const jobId of this.#activeJobIds.splice(0)) {
        segments.push(`chorus job cancel ${jobId}`);
      }
    }
    if (plan.capability !== undefined) {
      const profile = plan.workerProfile ?? (plan.capability === "creative_image_gen" ? "LONG" : "MEDIUM");
      const delayMs = WORKER_DELAY_MS[profile];
      const argsJson = JSON.stringify({ delayMs, benchmarkProfile: profile, query: plan.userText });
      segments.push(`chorus job start ${plan.capability} '${argsJson}'`);
      segments.push(
        `chorus speak --intent "告知已启动后台任务" --facts "已派发 ${plan.capability}" --yield`,
      );
    } else {
      segments.push(
        `chorus speak --intent "自然回复用户" --facts "${plan.userText.replace(/['"\n]/gu, " ").slice(0, 80)}" --yield`,
      );
    }

    return {
      content: "",
      toolCalls: [
        {
          id: callId,
          name: "bash",
          arguments: { command: segments.join(" && ") },
        },
      ],
      finishReason: "tool_calls",
    };
  };

  public readonly streamCompletion = (
    request: LlmCompletionRequest,
  ): AsyncIterable<LlmCompletionStreamEvent> => {
    const self = this;
    return (async function* () {
      const response = await self.complete(request);
      for (const toolCall of response.toolCalls) {
        yield { type: "tool_call" as const, toolCall };
      }
      yield { type: "done" as const, response };
    })();
  };

  public readonly streamChat = (request: StreamChatRequest): AsyncIterable<string> => {
    return (async function* () {
      if (request.signal?.aborted) return;
      const dyn = request.dynamicSystemContext ?? "";
      if (dyn.includes("汇报后台任务完成结果")) {
        const match = /已核实事实[^\n]*\n- ([^\n]+)/u.exec(dyn);
        yield match?.[1] ?? "后台任务完成了。";
        return;
      }
      if (dyn.includes("已派发")) {
        yield "好的，我已经放到后台处理了，有结果马上告诉你。";
        return;
      }
      yield "好的，收到啦。";
    })();
  };
}

/** 保持兼容导出：将 live LLM 的工具规划路由统一交给内部委托。 */
export class PlannerOverrideClient implements LlmClient {
  public constructor(private readonly inner: LlmClient) {}

  public generateStructured: LlmClient["generateStructured"] = (req) =>
    this.inner.generateStructured(req);
  public planToolCalls: LlmClient["planToolCalls"] = (req) => this.inner.planToolCalls(req);
  public streamChat: LlmClient["streamChat"] = (req) => this.inner.streamChat(req);
  public complete: NonNullable<LlmClient["complete"]> = (req) =>
    this.inner.complete !== undefined
      ? this.inner.complete(req)
      : Promise.resolve({ content: "", toolCalls: [], finishReason: "stop" });
  public streamCompletion: NonNullable<LlmClient["streamCompletion"]> = (req) =>
    this.inner.streamCompletion !== undefined
      ? this.inner.streamCompletion(req)
      : (async function* () {
          yield {
            type: "done" as const,
            response: { content: "", toolCalls: [], finishReason: "stop" },
          };
        })();
}
