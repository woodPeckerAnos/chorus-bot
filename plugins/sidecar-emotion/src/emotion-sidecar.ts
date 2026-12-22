import type { CognitiveSidecar } from "@chorus-bot/contracts";

export type EmotionMood = "calm" | "happy" | "sad" | "angry";
export type EmotionEvent = "neutral" | "praise" | "affection" | "sadness" | "anger";
export type AffinityBand = "hostile" | "distant" | "neutral" | "warm" | "close";

export interface EmotionState {
  readonly mood: EmotionMood;
  /** 情绪效价：-1 极度负面，+1 极度正面。 */
  readonly valence: number;
  /** 唤醒度：0 平静，1 激动；与效价共同避免只用一个“心情值”。 */
  readonly arousal: number;
  /** 好感度：-1 敌对，0 陌生/普通，+1 亲近。 */
  readonly affinity: number;
  readonly affinityBand: AffinityBand;
  readonly lastEvent: EmotionEvent;
  readonly turnCount: number;
  readonly updatedAt: string | null;
}

export interface EmotionSidecarOptions {
  readonly now?: () => Date;
}

const INITIAL_STATE: EmotionState = Object.freeze({
  mood: "calm",
  valence: 0,
  arousal: 0,
  affinity: 0,
  affinityBand: "neutral",
  lastEvent: "neutral",
  turnCount: 0,
  updatedAt: null,
});

const PRAISE_WORDS = [
  "谢谢",
  "感谢",
  "太好了",
  "真棒",
  "厉害",
  "开心",
  "赞",
  "哈哈",
  "thanks",
  "thank you",
  "great",
  "awesome",
  "happy",
  "nice",
];
const AFFECTION_WORDS = ["喜欢你", "爱你", "想你", "love you", "miss you", "like you"];
const SAD_WORDS = ["难过", "伤心", "孤独", "失望", "沮丧", "想哭", "sad", "lonely", "upset", "cry"];
const ANGER_WORDS = [
  "讨厌",
  "闭嘴",
  "滚开",
  "垃圾",
  "废物",
  "蠢货",
  "烦死",
  "生气",
  "hate",
  "shut up",
  "stupid",
  "angry",
];

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function rounded(value: number): number {
  // 固定精度可避免不同 JavaScript 运算顺序造成长尾浮点差异。
  return Math.round(value * 1_000) / 1_000;
}

function includesAny(text: string, words: readonly string[]): boolean {
  return words.some((word) => text.includes(word));
}

/**
 * 词表分类是刻意保守的状态机输入，而不是假装理解复杂情绪。
 * 否定词会抵消普通正向词；“不喜欢你”仍由明确的负面词触发愤怒/负向分支。
 */
function classifyEvent(userText: string): EmotionEvent {
  const text = userText.toLowerCase();
  const negatedAffection = /(?:不|没|别).{0,2}(?:喜欢你|爱你|想你)/u.test(text);
  if (includesAny(text, ANGER_WORDS) || negatedAffection) return "anger";
  if (includesAny(text, SAD_WORDS)) return "sadness";
  if (includesAny(text, AFFECTION_WORDS)) return "affection";

  const hasNegatedPraise =
    /(?:不|没|别).{0,2}(?:喜欢|开心|感谢|谢谢)/u.test(text) ||
    /(?:not|don't|do not)\s+(?:happy|like)/u.test(text);
  if (includesAny(text, PRAISE_WORDS) && !hasNegatedPraise) return "praise";
  return "neutral";
}

function affinityBand(affinity: number): AffinityBand {
  if (affinity <= -0.5) return "hostile";
  if (affinity < -0.1) return "distant";
  if (affinity < 0.25) return "neutral";
  if (affinity < 0.65) return "warm";
  return "close";
}

function transitionMood(
  current: EmotionMood,
  event: EmotionEvent,
  nextValence: number,
): EmotionMood {
  // 显式事件优先于数值阈值，确保一次强烈辱骂不会被历史高好感度掩盖。
  switch (event) {
    case "affection":
    case "praise":
      return "happy";
    case "sadness":
      return "sad";
    case "anger":
      return "angry";
    case "neutral":
      // 中性轮次逐渐回到 calm，而不是无限滞留于上一轮的情绪标签。
      return Math.abs(nextValence) < 0.18 ? "calm" : current;
  }
}

/**
 * 将当前会话的覆写式情绪状态格式化为单槽位紧凑说明（喂给独立 Talker 动态尾部，绝不重复追加进 Memories 列表）。
 */
export function formatEmotionSlot(state: EmotionState): string {
  return `情绪=${state.mood}，效价=${state.valence.toFixed(2)}，唤醒=${state.arousal.toFixed(2)}，好感度=${state.affinity.toFixed(2)}（${state.affinityBand}）。`;
}

/**
 * 轻量、无 LLM、完全确定性的会话情绪状态机。
 * 它维护会话级覆写式情绪槽位并产出命名空间补丁 `emotionalState.emotion`，不直接写 MindState，
 * 也不应被重复 append 进 `MindState.recalledMemories`。
 */
export class EmotionSidecar implements CognitiveSidecar {
  public readonly sidecarId = "emotion";

  readonly #states = new Map<string, EmotionState>();
  readonly #now: () => Date;

  public constructor(options: EmotionSidecarOptions = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  public async prefetch(input: {
    sessionId: string;
    userText: string;
    signal: AbortSignal;
  }): Promise<readonly string[]> {
    if (input.signal.aborted || input.sessionId.trim().length === 0) return [];
    const state = this.getState(input.sessionId);
    return Object.freeze([formatEmotionSlot(state)]);
  }

  /** 直接读取当前会话的覆写式情绪单槽位文案（供独立 Talker 动态尾部按需消费）。 */
  public formatSlot(sessionId: string): string {
    return formatEmotionSlot(this.getState(sessionId));
  }

  public async onTurnCommitted(input: {
    sessionId: string;
    userText: string;
    actualBotSpokenText: string;
  }): Promise<Readonly<Record<string, unknown>>> {
    if (input.sessionId.trim().length === 0) throw new TypeError("sessionId must not be blank.");
    const previous = this.getState(input.sessionId);
    const event = classifyEvent(input.userText);

    // 用户决定好感度变化；实际播报只轻推机器人自身效价，不能替用户“感谢自己”。
    const spokenWarmth = includesAny(input.actualBotSpokenText.toLowerCase(), PRAISE_WORDS)
      ? 0.08
      : 0;
    const target = {
      neutral: { valence: 0, arousal: 0.12, affinity: 0 },
      praise: { valence: 0.72, arousal: 0.42, affinity: 0.055 },
      affection: { valence: 0.86, arousal: 0.55, affinity: 0.09 },
      sadness: { valence: -0.58, arousal: 0.32, affinity: 0 },
      anger: { valence: -0.88, arousal: 0.9, affinity: -0.12 },
    }[event];

    // 指数平滑让情绪有惯性，又能在连续相反事件后恢复；所有维度都硬性钳位。
    const valence = rounded(
      clamp(previous.valence * 0.62 + target.valence * 0.38 + spokenWarmth, -1, 1),
    );
    const arousal = rounded(clamp(previous.arousal * 0.55 + target.arousal * 0.45, 0, 1));
    const affinity = rounded(clamp(previous.affinity + target.affinity, -1, 1));
    const next: EmotionState = Object.freeze({
      mood: transitionMood(previous.mood, event, valence),
      valence,
      arousal,
      affinity,
      affinityBand: affinityBand(affinity),
      lastEvent: event,
      turnCount: previous.turnCount + 1,
      updatedAt: this.#now().toISOString(),
    });
    this.#states.set(input.sessionId, next);

    // 双层命名空间：emotionalState 对应 MindState 插槽，emotion 对应 sidecarId。
    // 返回完整快照可避免内核猜测增量合并语义，也不会平铺污染其他侧车字段。
    return Object.freeze({
      emotionalState: Object.freeze({ [this.sidecarId]: next }),
    });
  }

  public getState(sessionId: string): EmotionState {
    return this.#states.get(sessionId) ?? INITIAL_STATE;
  }

  public resetSession(sessionId: string): boolean {
    return this.#states.delete(sessionId);
  }
}
