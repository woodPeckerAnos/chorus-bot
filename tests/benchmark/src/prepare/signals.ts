import type { MessageKind, WorkerProfile } from "../schema.js";
import type { QqConversationTurn } from "../qq-logs.js";

export interface ContentShape {
  readonly kind: MessageKind;
  readonly standaloneNonText: boolean;
}

export function contentShape(text: string, role: QqConversationTurn["role"]): ContentShape {
  if (role === "system-note") return { kind: "system", standaloneNonText: true };
  const trimmed = text.trim();
  const image = trimmed.includes("[图片]");
  const sticker = trimmed.includes("[表情]");
  const quote = trimmed.includes("[引用]");
  const otherMedia =
    /(?:\[文件\]|\[视频\]|\[附件\]|\[语音\]|\[聊天记录\]|\[转发消息\]|\[卡片消息\])/u.test(trimmed);
  const withoutMarkers = actionableQqText(trimmed).replace(
    /[\s\d.、，。！？!?~～哈嗯哦啊呀_-]/gu,
    "",
  );
  const standaloneNonText =
    (image || sticker || quote || otherMedia) && withoutMarkers.length === 0;
  if (sticker && !image && !quote && !otherMedia && standaloneNonText)
    return { kind: "sticker", standaloneNonText };
  if (image && !sticker && !quote && !otherMedia && standaloneNonText)
    return { kind: "image", standaloneNonText };
  if (quote && !image && !sticker && !otherMedia) return { kind: "reply", standaloneNonText };
  if (image || sticker || quote || otherMedia) return { kind: "mixed", standaloneNonText };
  return { kind: "text", standaloneNonText };
}

/** Only the sender's new text is an intent cue; quote/forward bodies and media placeholders are context. */
export function actionableQqText(text: string): string {
  let lines = text.trim().split(/\r?\n/u);
  // 被引用/被转发的正文占第一行（掩码后仍以 [引用]/[转发消息] 开头），不属于发送者自己的话。
  if (/^\[(?:引用|转发消息)\]/u.test(lines[0]?.trim() ?? "")) lines = lines.slice(1);
  return lines
    .join("\n")
    .replace(/\[(?:图片|表情|文件|视频|附件|语音|聊天记录|转发消息|卡片消息)\]/gu, "")
    .replace(/<\/?(?:转发内容|文件)>/gu, "")
    .trim();
}

export function isPrivateConversation(key: string): boolean {
  return key.startsWith("ob11:u") || key.startsWith("c2c:");
}

export function isLowSignal(text: string, standaloneNonText: boolean): boolean {
  if (standaloneNonText) return true;
  const compact = text.replace(/[\s\p{P}\p{S}]/gu, "");
  return (
    compact.length <= 4 ||
    /^(?:哈哈+|嗯+|哦+|啊+|好的?|行|可以|谢谢|在吗|在不|ok+|okay|yes|no|[？?！!]+)$/iu.test(compact)
  );
}

/**
 * 否定/抱怨式表达不是请求：“别画我”“你画了个啥”“不用查了”。
 * 没有这层保护，启发式会把吐槽标成必须调用工具，live 评分就会惩罚正确行为。
 */
const NEGATED_REQUEST_PATTERN =
  /(?:别|不要|不用|甭|少|暂停|停止|取消|算了|先别).{0,4}(?:画|生成|做|设计|查|搜|找|检索)|(?:画了个啥|画的(?:什么|啥|是)|画得|你画了|查了个啥|查的(?:什么|啥))/u;

export function creativeIntent(text: string): boolean {
  if (NEGATED_REQUEST_PATTERN.test(text)) return false;
  return /(?:画一|画个|画张|绘制|生成.{0,12}(?:图|图片|海报|封面|插画)|做.{0,8}(?:海报|封面)|设计.{0,8}(?:海报|封面)|改成.{0,8}(?:插画|封面|图片))/u.test(
    text,
  );
}

export function realtimeIntent(text: string): boolean {
  if (NEGATED_REQUEST_PATTERN.test(text)) return false;
  return /(?:实时|最新|今天|今日|今晚|明天|现在|本周|近期).{0,18}(?:天气|新闻|金价|股价|汇率|价格|赛果|比分|行情|排期|发行|上映)|(?:搜索|搜一下|查一下|查询|检索).{0,18}(?:天气|新闻|金价|股价|汇率|价格|赛果|比分|行情|排期|发行|上映)|(?:天气|金价|股价|汇率|赛果|比分|行情).{0,10}(?:多少|怎样|如何|查询)/u.test(
    text,
  );
}

const TOPIC_ONLY_PATTERN =
  /(?:天气|下雨|热死|冷死|金价|黄金|股价|股票|基金|余额|工资|汇率|球赛|比分|赛果|新闻|行情|游戏|风评|赢了)/u;

export interface IntentCues {
  readonly creative: boolean;
  readonly realtime: boolean;
  /** 提到天气/金融/赛果等领域词但没有任何请求线索：最容易被过度触发工具的吐槽。 */
  readonly topicOnly: boolean;
}

export function classifyIntentCues(text: string): IntentCues {
  const creative = creativeIntent(text);
  const realtime = !creative && realtimeIntent(text);
  return { creative, realtime, topicOnly: !creative && !realtime && TOPIC_ONLY_PATTERN.test(text) };
}

export function generalIntent(text: string): boolean {
  return (
    creativeIntent(text) ||
    realtimeIntent(text) ||
    /(?:帮我|请|麻烦|写一|写个|总结|分析|翻译|修改|整理|计划|规划|推荐|怎么做|如何实现|解释|对比|计算|列出|生成|查|搜)/u.test(
      text,
    )
  );
}

/**
 * 只保留高精度的取消/换话题线索。人工抽查发现旧规则把“还是不好看”“好还是不好”
 * “太烂的就算了”“换个好配置”“把毕业要求改成无伤速通”（角色扮演台词）都误判，
 * 因此去掉“还是…”“换个”“改成/改为”等歧义模式，并用 (?<!就) 排除“……就算了”这种让步句。
 * 方案 A 起（docs/PREEMPT_SEMANTICS.md）：这些线索只产出 expectedInterrupt=true 的
 * 候选标签，posture 恒为 DIRECT；是否同时取消后台任务（expectedCancel）取决于回放时
 * 是否仍有活跃任务，静态启发式不预判，留给人工复核按真值表确认。
 */
const PREEMPT_PATTERNS: readonly RegExp[] = [
  // “先别”必须落在任务动词上：“先别加作业”只是约束下一次回复的内容，不是取消在途任务。
  /(?<!就)(?:算了|不用了|不需要了|不弄了|不搞了|先不用|别弄了|别搞了|别查了|别画了|别搜了|别弄这个|别管这个|先别(?:查|画|弄|搞|搜|管|做|写|生成|问)(?:了|这个|那个)?)/u,
  /(?:停止|取消|先放下|先不管|不用继续|不要继续|先停下|打住|到此为止)/u,
  /(?:换个话题|换话题|说点别的|聊点别的|先说别的|先聊别的|先看这个|先弄这个|先做另一)/u,
];

export function preemptIntent(text: string): boolean {
  return PREEMPT_PATTERNS.some((pattern) => pattern.test(text));
}

export function recallIntent(text: string): boolean {
  return /(?:还记得|你记得|我之前|我先前|刚才说|上次说|前面提到|我说过|之前提到|按我前面|我的偏好|我喜欢什么|我说过什么|接着刚才|接着上次)/u.test(
    text,
  );
}

export function realtimeWorkerProfile(text: string): WorkerProfile {
  return text.length > 48 ||
    /(?:对比|详细|综合|同时|以及|并且|汇总|近期|新闻|行情|多个|分别)/u.test(text)
    ? "MEDIUM"
    : "FAST";
}

export function burstFragment(text: string): boolean {
  return /(?:[，,、：:]$|^(?:那个|就是|我想|帮我|请问|然后)$)/u.test(text.trim());
}
