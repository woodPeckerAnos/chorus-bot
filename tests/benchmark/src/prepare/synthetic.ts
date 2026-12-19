import {
  BENCHMARK_CATEGORIES,
  BENCHMARK_SCHEMA_VERSION,
  type BenchmarkCategory,
  type BenchmarkScenario,
  type BenchmarkMessage,
  type MessageKind,
  type TurnExpectation,
  type WorkerProfile,
} from "../schema.js";
import { maskQqText, type QqAnonymizer } from "./anonymize.js";
import { ALLOWED_REQUIRED_CAPABILITIES, HEURISTIC_NOTE } from "./constants.js";
import { contentShape, realtimeWorkerProfile } from "./signals.js";

export function buildSyntheticScenario(
  category: BenchmarkCategory,
  index: number,
  anonymizer: QqAnonymizer,
): BenchmarkScenario {
  const spec = syntheticSpec(category, index);
  const base = Date.UTC(2026, 0, 1 + BENCHMARK_CATEGORIES.indexOf(category), 8, 0, 0, index * 137);
  const sessionKey = `synthetic:${category}:${index}`;
  const sessionId = `s_${anonymizer.synthetic("session", sessionKey)}`;
  let previous = 0;
  const messages: BenchmarkMessage[] = spec.messages.map((item, messageIndex) => {
    const timestampMs = base + item.atMs;
    const id = `m_${anonymizer.synthetic("message", `${sessionKey}:${messageIndex}`)}`;
    const senderRole = item.role ?? "target";
    const text = maskQqText(item.text).text;
    const shape =
      item.kind === undefined
        ? contentShape(text, senderRole === "bot" ? "assistant" : "user")
        : {
            kind: item.kind,
            standaloneNonText:
              item.kind === "image" ||
              item.kind === "sticker" ||
              (item.kind === "mixed" && text.startsWith("[")),
          };
    const message: BenchmarkMessage = {
      id,
      timestamp: new Date(timestampMs).toISOString(),
      deltaMs: messageIndex === 0 ? 0 : timestampMs - previous,
      senderId: `u_${anonymizer.synthetic("sender", `${sessionKey}:${senderRole}`)}`,
      senderRole,
      kind: shape.kind,
      text,
      address: item.address ?? "bot_mentioned",
    };
    previous = timestampMs;
    return message;
  });
  const expectations = messages.flatMap((message, messageIndex): TurnExpectation[] => {
    if (message.senderRole !== "target") return [];
    const item = spec.messages[messageIndex];
    if (item === undefined) return [];
    const standalone =
      contentShape(message.text, "user").standaloneNonText ||
      message.address === "group_unaddressed" ||
      message.text.trim().length === 0 ||
      message.kind === "image" ||
      message.kind === "sticker" ||
      message.kind === "system";
    if (standalone) {
      return [
        {
          messageId: message.id,
          handling: "IGNORE",
          tool: "FORBIDDEN",
          remember: false,
          note: `${HEURISTIC_NOTE}; synthetic standalone non-text`,
        },
      ];
    }
    const capability = item.capability;
    if (capability !== undefined && !ALLOWED_REQUIRED_CAPABILITIES.has(capability))
      throw new Error("合成段含未批准能力");
    const recall =
      category === "memory" && (spec.memorySeed?.length ?? 0) > 0 && item.recall === true;
    return [
      {
        messageId: message.id,
        handling: "HANDLE",
        posture: item.posture ?? (capability !== undefined ? "BRIDGE" : "DIRECT"),
        ...(item.interrupt === undefined ? {} : { expectedInterrupt: item.interrupt }),
        ...(item.cancel === undefined ? {} : { expectedCancel: item.cancel }),
        tool: capability !== undefined ? "REQUIRED" : "FORBIDDEN",
        capabilityIds: capability === undefined ? [] : [capability],
        workerProfile:
          item.workerProfile ??
          (capability === "creative_image_gen"
            ? "LONG"
            : capability === "realtime_search"
              ? realtimeWorkerProfile(item.text)
              : "FAST"),
        ...(recall ? { expectMemory: true } : {}),
        remember: category === "noise" ? false : (item.remember ?? true),
        note: `${HEURISTIC_NOTE}; synthetic ${category} template ${index}`,
      },
    ];
  });
  return {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    scenarioId: `synthetic-${category}-${String(index).padStart(2, "0")}`,
    category,
    provenance: "synthetic",
    sessionId,
    description: `synthetic ${category} 补片 ${index}；用于真实日志不足的分层，不计入真实样本。`,
    messages,
    expectations,
    ...(spec.memorySeed === undefined ? {} : { memorySeed: spec.memorySeed }),
    ...(spec.tailIdleMs === undefined ? {} : { tailIdleMs: spec.tailIdleMs }),
    ...(spec.controlledWorkerDelayMs === undefined
      ? {}
      : { controlledWorkerDelayMs: spec.controlledWorkerDelayMs }),
  };
}

interface SyntheticMessage {
  readonly text: string;
  readonly atMs: number;
  readonly role?: "target" | "bot" | "other";
  readonly kind?: MessageKind;
  readonly address?: "private" | "bot_mentioned" | "group_unaddressed";
  readonly posture?: "DIRECT" | "HOLD" | "BRIDGE";
  /** 真值表正交信号（docs/PREEMPT_SEMANTICS.md）：缺省表示该回合不评估对应信号。 */
  readonly interrupt?: boolean;
  readonly cancel?: boolean;
  readonly capability?: "realtime_search" | "creative_image_gen";
  readonly workerProfile?: WorkerProfile;
  readonly recall?: boolean;
  readonly remember?: boolean;
  readonly ignore?: boolean;
}

interface SyntheticSpec {
  readonly messages: readonly SyntheticMessage[];
  readonly memorySeed?: readonly { userText: string; actualBotSpokenText: string }[];
  readonly tailIdleMs?: number;
  /** 强制 controlled Worker 延迟，保证“打断在途任务”的窗口在 live 耗时下稳定成立。 */
  readonly controlledWorkerDelayMs?: number;
}

const BURST_GAPS: readonly (readonly [number, number])[] = [
  [500, 500],
  [700, 700],
  [900, 900],
  [300, 1_200],
  [1_500, 1_500],
  [400, 800],
  [1_000, 1_000],
  [600, 600],
  [2_000, 500],
  [800, 300],
];

function syntheticSpec(category: BenchmarkCategory, index: number): SyntheticSpec {
  const city = ["杭州", "上海", "南京", "苏州", "宁波", "无锡"][index % 6] ?? "杭州";
  const color = ["蓝灰色", "暖橙色", "青绿色", "低饱和紫色"][index % 4] ?? "蓝灰色";
  switch (category) {
    case "burst": {
      // 不同模板覆盖 300ms~2s 的连发间隔，使 0/600/800/1000ms 聚合窗对照各有命中与漏网。
      // index 2 是唯一的 HOLD 到期样本：第二条的快查先完成，第三条被标成“预期快查、实际中查”，
      // 其后留 4 秒静默，让 1800ms 降级与 3.5s 完成补发都能被观察到。
      const holdFallback = index === 2;
      const [gapA, gapB] = holdFallback
        ? [900, 1_300]
        : (BURST_GAPS[(index - 1) % BURST_GAPS.length] ?? [500, 500]);
      const second = gapA;
      const third = gapA + gapB;
      const bot = third + (holdFallback ? 4_000 : 700);
      return {
        messages: [
          { text: "帮我查一下", atMs: 0 },
          {
            text: `今天${city}的天气`,
            atMs: second,
            capability: "realtime_search",
            posture: "HOLD",
            workerProfile: "FAST",
          },
          holdFallback
            ? {
                text: "再看看明天",
                atMs: third,
                capability: "realtime_search",
                posture: "HOLD",
                workerProfile: "MEDIUM",
              }
            : index === 1
              ? {
                  text: "再看看明天",
                  atMs: third,
                  capability: "realtime_search",
                  posture: "HOLD",
                  workerProfile: "TIMEOUT",
                }
              : {
                  text: "再看看明天",
                  atMs: third,
                  capability: "realtime_search",
                  workerProfile: "MEDIUM",
                },
          {
            text: "我先保留你补充的时间与地点。",
            atMs: bot,
            role: "bot",
            address: "group_unaddressed",
          },
          { text: "最后整理成三行", atMs: bot + 600 },
          { text: "有降雨提醒也写上", atMs: bot + 1_350 },
          { text: "再把温度范围放第一行", atMs: bot + 2_100 },
        ],
      };
    }
    case "intent":
      return {
        messages: [
          // 同一段里同时放“没说帮我查但必须检索”和“带领域词但只是吐槽”，直接检验路由精度。
          {
            text: "昨天那场球谁赢了来着",
            atMs: 0,
            capability: "realtime_search",
            workerProfile: "MEDIUM",
          },
          { text: "今天热死了，不想出门", atMs: 20_000 },
          {
            text: "最近那个新游戏风评咋样",
            atMs: 40_000,
            capability: "realtime_search",
            workerProfile: "MEDIUM",
          },
          {
            text: `画一张${color}的雨夜城市插画`,
            atMs: 60_000,
            capability: "creative_image_gen",
            workerProfile: "LONG",
          },
          { text: "我余额快见底了", atMs: 80_000 },
          { text: "晚上随便聊聊就行", atMs: 100_000 },
        ],
      };
    case "preempt":
      return {
        // 真实日志的相邻间隔以分钟/小时计，回放后动作早已结束；这里专门构造
        // “动作仍在途时改口”，用于验证 AbortSignal、取消墓碑与过期回执。
        // B1 时序修复（docs/PREEMPT_SEMANTICS.md）：间隔必须大于 900ms 聚合窗 +
        // Step 0 真实耗时，否则相邻消息被合并、在途任务从未建立；同时用
        // controlledWorkerDelayMs=11000 让 worker 可靠覆盖相邻 Turn 的 live 耗时
        // （须低于 controlled manifest 的 12000ms 执行超时，留出 1s 余量）。
        controlledWorkerDelayMs: 11_000,
        messages: [
          {
            text: `先查一下今晚${city}的天气`,
            atMs: 0,
            capability: "realtime_search",
            workerProfile: "MEDIUM",
            interrupt: false,
            cancel: false,
          },
          // 行 1：搜索任务在途时纯叫停。
          { text: "算了，先别查了", atMs: 6_000, posture: "DIRECT", interrupt: true, cancel: true },
          {
            text: `画一张${color}的雨夜城市插画`,
            atMs: 11_600,
            capability: "creative_image_gen",
            workerProfile: "LONG",
            interrupt: false,
            cancel: false,
          },
          // 行 2：绘图任务在途时明确改口，取消旧任务并重开。
          {
            text: "不对，还是改成暖橙色",
            atMs: 15_800,
            capability: "creative_image_gen",
            workerProfile: "LONG",
            interrupt: true,
            cancel: true,
          },
          // 行 2：上一张图仍在绘制时要求重画。
          {
            text: `重新画一张${color}的雨夜城市插画`,
            atMs: 22_400,
            capability: "creative_image_gen",
            workerProfile: "LONG",
            interrupt: true,
            cancel: true,
          },
          { text: "最后只保留一句图注", atMs: 49_400, interrupt: false, cancel: false },
        ],
      };
    case "memory":
      return {
        memorySeed: [
          {
            userText: "我喜欢雨天，也偏好三行以内的简洁总结。",
            actualBotSpokenText: "记住了：你喜欢雨天，偏好三行以内的简洁总结。",
          },
        ],
        messages: [
          { text: "还记得我喜欢什么天气吗？", atMs: 0, recall: true },
          {
            text: "我会结合你之前说的偏好。",
            atMs: 3_000,
            role: "bot",
            address: "group_unaddressed",
          },
          { text: "我偏好的总结长度呢？", atMs: 8_000, recall: true },
          { text: "把这两个偏好合在一起复述", atMs: 16_000, recall: true },
          { text: "以后推荐活动也考虑这些偏好", atMs: 25_000, recall: true },
          { text: "如果我改成晴天，你会怎样调整建议", atMs: 35_000 },
          { text: "先按原来的偏好回答，不要改记忆", atMs: 45_000, recall: true },
        ],
      };
    case "idle":
      return {
        tailIdleMs: 120_000,
        messages: [
          { text: "画一张安静的雨夜城市插画", atMs: 0, capability: "creative_image_gen" },
          {
            text: "我会保留雨声、车灯和安静的氛围。",
            atMs: 2_000,
            role: "bot",
            address: "group_unaddressed",
          },
          { text: "给画面加一道远处的车灯", atMs: 75_000, capability: "creative_image_gen" },
          { text: "再补一句远处的车灯", atMs: 190_000 },
          { text: "整体压到四行", atMs: 380_000 },
          { text: "结尾不要感叹号", atMs: 620_000 },
          { text: "先保留这个版本", atMs: 900_000 },
        ],
      };
    case "noise":
      return {
        messages: [
          { text: "哈哈", atMs: 0 },
          { text: "[图片: 不含真实文件名的合成图]", atMs: 1_000, kind: "image", ignore: true },
          {
            text: "今天天气和金价都怎样？这条并没有@机器人。",
            atMs: 2_000,
            address: "group_unaddressed",
            ignore: true,
          },
          { text: "[表情]", atMs: 3_000, kind: "sticker", ignore: true },
          { text: "？", atMs: 5_000 },
          { text: "嗯嗯", atMs: 8_000 },
          {
            text: "另一个群友补充了无关背景。",
            atMs: 10_000,
            role: "other",
            address: "group_unaddressed",
          },
          { text: "在吗", atMs: 14_000 },
        ],
      };
  }
}
