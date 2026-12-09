import {
  getCurrentTurnTrace,
  type MindState,
  type StanceFrame,
} from "@chorus-bot/contracts";
import type {
  OutputGuard,
  OutputGuardRequest,
} from "../speech-gate.js";

const SLOT_PREFIX = "{{slot_";
const SLOT_NAME_CHAR = /[A-Za-z0-9_.:-]/u;
const SENTENCE_END = /[。！？!?；;\n]/u;
export const DEFAULT_MAX_BUFFERED_CHARS = 48;

export interface StreamingOutputGuardOptions {
  /** 仅限制可能构成合法 slot 的尾部候选；普通正文永远不受此上限影响。 */
  readonly maxBufferedChars?: number;
}

/**
 * 真正增量的输出守卫。
 *
 * 正文不被句级安全检查截留；只有可能是 `{{slot_xxx}}` 的短尾部候选会暂存。
 * 违禁短句仍交给 OutputGuard 旁路扫描并收集原因，但扫描结果不决定正文是否输出。
 */
export class StreamingOutputGuard {
  private pendingSlot = "";
  private scanBuffer = "";
  private readonly maxBufferedChars: number;
  private readonly reasons = new Set<string>();

  public constructor(
    private readonly guard: OutputGuard,
    private readonly stance: StanceFrame,
    private readonly mindState: MindState,
    options: StreamingOutputGuardOptions = {},
  ) {
    this.maxBufferedChars =
      options.maxBufferedChars ?? DEFAULT_MAX_BUFFERED_CHARS;
    if (
      !Number.isSafeInteger(this.maxBufferedChars) ||
      this.maxBufferedChars < 0
    ) {
      throw new RangeError("maxBufferedChars must be a non-negative safe integer");
    }
  }

  /** 已发现的违规原因；只读快照不会让调用方改写内部去重状态。 */
  public get violationReasons(): readonly string[] {
    return [...this.reasons];
  }

  /** 普通字符同步返回；slot 候选之外的输入不会因为等待后续 chunk 而延迟。 */
  public push(rawChunk: string): string {
    let text = "";
    for (const char of rawChunk) {
      text += this.consume(char);
    }
    this.scanCompleteSentences(rawChunk);
    return text;
  }

  /** 不完整的候选只是普通文本，结束输入时必须原样释放，不能吞字。 */
  public flush(): string {
    const rest = this.pendingSlot;
    this.pendingSlot = "";
    const unscanned = this.scanBuffer;
    this.scanBuffer = "";
    if (unscanned.length > 0) {
      this.scan(unscanned);
    }
    return rest;
  }

  private consume(char: string): string {
    if (this.pendingSlot.length === 0) {
      if (char === "{" && this.maxBufferedChars > 0) {
        this.retain(char);
        return "";
      }
      return char;
    }

    const candidate = this.pendingSlot + char;
    if (candidate.length <= this.maxBufferedChars && isCompleteSlot(candidate)) {
      this.pendingSlot = "";
      return this.hydrate(candidate);
    }
    if (candidate.length <= this.maxBufferedChars && isSlotPrefix(candidate)) {
      this.retain(candidate);
      return "";
    }

    // 非法槽位字符或超过上限时，先释放旧候选；当前字符仍可能是一个新的
    // 尾部孤立 `{`，因此重新走同一状态机，而不是无条件丢弃或暂存。
    const released = this.pendingSlot;
    this.pendingSlot = "";
    return released + this.consume(char);
  }

  private retain(candidate: string): void {
    this.pendingSlot = candidate;
    const trace = getCurrentTurnTrace();
    if (trace !== undefined) {
      trace.outputGuardBufferedChars = Math.max(
        trace.outputGuardBufferedChars,
        candidate.length,
      );
    }
  }

  private hydrate(rawText: string): string {
    // 与 DeterministicOutputGuard 的合法 slot 语义一致，但这里不能调用它的
    // 完整返回值做正文门控：水合值若碰巧含“我保证”等词，也只能旁路记录。
    const name = rawText.slice("{{".length, -2);
    const slots = this.mindState.passthroughSlots;
    const value = slots[name] ?? slots[name.slice("slot_".length)];
    if (value === undefined || value.length === 0) {
      this.reasons.add(`MISSING_SLOT:${name}`);
      return "";
    }
    if (value.includes("{{") || value.includes("}}")) {
      this.reasons.add(`UNSAFE_SLOT_VALUE:${name}`);
      return "";
    }
    return value;
  }

  private scanCompleteSentences(rawChunk: string): void {
    this.scanBuffer += rawChunk;
    let end = 0;
    for (let index = 0; index < this.scanBuffer.length; index += 1) {
      if (SENTENCE_END.test(this.scanBuffer[index] ?? "")) {
        end = index + 1;
      }
    }
    if (end === 0) {
      return;
    }
    const complete = this.scanBuffer.slice(0, end);
    this.scanBuffer = this.scanBuffer.slice(end);
    this.scan(complete);
  }

  private scan(rawText: string): void {
    const result = this.guard.validateAndHydrate(this.request(rawText));
    this.collectReasons(result.violationReason);
  }

  private request(rawText: string): OutputGuardRequest {
    return {
      rawText,
      stance: this.stance,
      mindState: this.mindState,
    };
  }

  private collectReasons(violationReason: string | undefined): void {
    if (violationReason === undefined) {
      return;
    }
    for (const reason of violationReason.split("; ")) {
      this.reasons.add(reason);
    }
  }
}

function isCompleteSlot(candidate: string): boolean {
  if (!candidate.startsWith(SLOT_PREFIX) || !candidate.endsWith("}}")) {
    return false;
  }
  const name = candidate.slice(SLOT_PREFIX.length, -2);
  return isSlotName(name);
}

function isSlotPrefix(candidate: string): boolean {
  if (SLOT_PREFIX.startsWith(candidate)) {
    return true;
  }
  if (!candidate.startsWith(SLOT_PREFIX)) {
    return false;
  }
  const rest = candidate.slice(SLOT_PREFIX.length);
  if (rest.endsWith("}")) {
    return isSlotName(rest.slice(0, -1));
  }
  return rest.length === 0 || isSlotName(rest);
}

function isSlotName(name: string): boolean {
  if (name.length === 0) {
    return false;
  }
  for (const char of name) {
    if (!SLOT_NAME_CHAR.test(char)) {
      return false;
    }
  }
  return true;
}
