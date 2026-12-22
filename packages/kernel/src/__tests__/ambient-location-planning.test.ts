import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DefaultCapabilityRegistry,
  DefaultWorkerPool,
  LocalTsExecutor,
} from "@chorus-bot/capabilities";
import { MindStateSchema, type GateDecision, type TurnDecisionInput } from "@chorus-bot/contracts";
import { FakeLlmClient, type ToolPlanRequest } from "@chorus-bot/llm";
import { MemoryEventLog, MemoryStateStore } from "@chorus-bot/store";
import { describe, expect, it, vi } from "vitest";
import { DefaultSilentKernel } from "../kernel.js";
import { DefaultSlowOrchestrator } from "../slow-orchestrator.js";

const SEARCH_CAP_YAML = `
capabilities:
  - capId: realtime_search
    domain: 信息检索
    summaryForRouter: 查询地点周边、实时天气与路线信息
    latencyTier: MEDIUM
    defaultPosture: BRIDGE
    enabled: true
    transport:
      type: local_ts
      handlerKey: mock_search
      allowedTools: [search_nearby]
    executionPolicy: { timeoutMs: 2000, cancellable: true }
    projectionRule: { targetSlot: verified_facts }
`;

describe("ambient.location 透传至 Step 0 与慢速工具规划上下文", () => {
  it("将低权重位置注脚同步传递给决策门与 realtime_search 工具规划器，且标注为只读参考", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "chorus-ambient-loc-"));
    const manifestPath = path.join(dir, "capabilities.yaml");
    await writeFile(manifestPath, SEARCH_CAP_YAML, "utf8");
    const eventLog = new MemoryEventLog();
    const mindStates = new MemoryStateStore();
    await mindStates.update("s-loc", () =>
      MindStateSchema.parse({
        sessionId: "s-loc",
        stateVersion: 1,
        updatedAt: new Date(0).toISOString(),
      }),
    );

    const registry = new DefaultCapabilityRegistry();
    const executor = new LocalTsExecutor();
    const executedArgs: Readonly<Record<string, unknown>>[] = [];
    executor.register(
      "mock_search",
      async ({ args }) => {
        executedArgs.push(args);
        return {
          status: "DONE",
          summary: "断桥残雪沿白堤步行可达孤山、平湖秋月。",
        };
      },
      [
        {
          name: "search_nearby",
          description: "搜索指定地点附近的步行散步去处",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      ],
    );
    registry.registerExecutor("local_ts", executor);
    await registry.loadManifestFromYaml(manifestPath);

    const capturedToolPlans: ToolPlanRequest[] = [];
    const llm = new FakeLlmClient({
      onToolPlan: (request) => {
        capturedToolPlans.push(request);
        return {
          toolCalls: [
            {
              id: "call-nearby-1",
              name: "search_nearby",
              arguments: { query: "杭州西湖断桥 附近 步行 散步" },
            },
          ],
        };
      },
    });

    const workers = new DefaultWorkerPool(registry);
    const orchestrator = new DefaultSlowOrchestrator(llm, registry, workers);
    const gateInputs: TurnDecisionInput[] = [];
    let stepCount = 0;
    const speechStarts = vi.fn();

    const kernel = new DefaultSilentKernel({
      eventLog,
      mindStates,
      registry,
      orchestrator,
      decisionGate: {
        decide: async (input): Promise<GateDecision> => {
          gateInputs.push(input);
          stepCount += 1;
          if (stepCount === 1) {
            return {
              speech: { kind: "SILENT" },
              work: [
                {
                  kind: "SPAWN_WORKER",
                  capability: "realtime_search",
                  input: { intent: "推荐附近步行可达的散步去处" },
                },
              ],
              rationale: "用户询问附近散步去处，派发实时搜索。",
            };
          }
          return {
            speech: {
              kind: "UTTER",
              mode: "initial",
              requiredFactIds: input.mindState.verifiedFacts.map((f) => f.factId),
            },
            work: [],
            rationale: "已取得附近散步搜索结果，可以作答。",
          };
        },
      },
      sink: {
        onSpeechDirective: (req) => {
          speechStarts(req);
          void kernel.handleBotSpoke({
            sessionId: req.sessionId,
            turnId: req.turnId,
            speechId: req.speechId,
            speechKind: "utter",
            mindVersion: req.mindVersion,
            actualSpokenText: "从断桥出发可以沿白堤步行到平湖秋月和孤山。",
            wasInterrupted: false,
            consumedSparkIds: [],
          });
        },
      },
    });

    try {
      await kernel.handleUserInput({
        sessionId: "s-loc",
        turnId: "turn-loc-1",
        userText: "推荐附近步行可达的散步去处",
        modality: "text",
        inputEnvelope: {
          turnId: "turn-loc-1",
          sessionId: "s-loc",
          idempotencyKey: "idem-loc-1",
          parts: [{ type: "text", content: "推荐附近步行可达的散步去处" }],
          ambient: {
            clientSurface: "bot-web",
            location: { label: "杭州西湖断桥", precision: "poi" },
          },
        },
      });

      await vi.waitFor(() => expect(speechStarts).toHaveBeenCalledTimes(1));

      // 1. Step 0 决策门收到低权重位置注脚。
      expect(gateInputs[0]?.turnContext.ambientNotes).toEqual([
        "[Ambient context (low-weight, informational only): surface=bot-web; location=杭州西湖断桥 (precision=poi)]",
      ]);

      // 2. 慢速工具规划器（slow_planner）收到同一份位置参考，并显式标注为只读、非指令权威。
      expect(capturedToolPlans).toHaveLength(1);
      expect(capturedToolPlans[0]?.systemPrompt).toContain("只读环境参考");
      expect(capturedToolPlans[0]?.systemPrompt).toContain("location=杭州西湖断桥 (precision=poi)");
      expect(executedArgs).toEqual([{ query: "杭州西湖断桥 附近 步行 散步" }]);
    } finally {
      await kernel.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
