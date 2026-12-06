import type { MindState, StanceFrame } from "@chorus-bot/contracts";
import type {
  OutputGuard,
  OutputGuardRequest,
  OutputGuardResult,
} from "../speech-gate.js";

interface GuardRule {
  readonly code: "FORBIDDEN_PROMISE" | "CLAIMING_INCAPACITY" | "GUESSING_FACTS";
  readonly pattern: RegExp;
}

interface HydrationResult {
  readonly text: string;
  readonly reasons: readonly string[];
}

const PROMISE_RULES: readonly GuardRule[] = [
  {
    code: "FORBIDDEN_PROMISE",
    pattern: /(?:我|本人|本助手)?\s*(?:保证|承诺)(?:会|会为你|会替你|你)?[^。！？!?；;\n]*/giu,
  },
  {
    code: "FORBIDDEN_PROMISE",
    pattern: /我\s*(?:会|将|一定会|稍后|回头|之后|接下来)\s*(?:再|为你|替你|给你)?[^。！？!?；;\n]{0,40}(?:提醒|通知|回复|告诉|发送|发给|完成|处理|跟进|更新|联系|检查|查询)[^。！？!?；;\n]*/giu,
  },
  {
    code: "FORBIDDEN_PROMISE",
    pattern: /\bI\s*(?:promise|guarantee|will|'ll|shall)\b[^.!?;\n]*/giu,
  },
  {
    code: "FORBIDDEN_PROMISE",
    pattern: /\b(?:later|afterwards)\b[^.!?;\n]{0,60}\bI\s*(?:will|'ll)\b[^.!?;\n]*/giu,
  },
];

const INCAPACITY_RULES: readonly GuardRule[] = [
  {
    code: "CLAIMING_INCAPACITY",
    pattern: /(?:我|本人|本助手|作为\s*AI|作为一个\s*AI)?\s*(?:不能|无法|没有能力|没能力|不具备|不支持|做不到|办不到|无能为力|查不了|看不了|打不开|没这个功能|没有这个功能|没有该功能|没这功能)[^。！？!?；;\n]*/giu,
  },
  {
    code: "CLAIMING_INCAPACITY",
    pattern: /\bI\s*(?:can't|cannot|can not|am unable to|are unable to|don't have the ability to|do not have the ability to|lack the ability to|don't have access to|do not have access to)\b[^.!?;\n]*/giu,
  },
  {
    code: "CLAIMING_INCAPACITY",
    pattern: /\b(?:I don't have that feature|I do not have that feature)\b[^.!?;\n]*|\bas an AI\b[^.!?;\n]{0,60}\b(?:can't|cannot|am unable to|don't have access)\b[^.!?;\n]*/giu,
  },
];

const GUESSING_RULES: readonly GuardRule[] = [
  {
    code: "GUESSING_FACTS",
    pattern: /(?:我|本人)?\s*(?:猜|猜测|推测|估计|想必|大概|也许|或许)[^。！？!?；;\n]*/giu,
  },
  {
    code: "GUESSING_FACTS",
    pattern: /\b(?:I guess|I suppose|probably|perhaps|maybe)\b[^.!?;\n]*/giu,
  },
];

const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/gu;
const INCOMPLETE_PLACEHOLDER_PATTERN = /\{\{[^{}]*$/u;
const SENTENCE_END_PATTERN = /[。！？!?；;\n]/u;

/**
 * 无模型、无随机性的输出闸门。
 *
 * - 只认识 {{slot_xxx}}，值取自 MindState.passthroughSlots；
 * - 缺失 slot、未知名字、残缺 moustache 都令 ok=false，且原占位符绝不保留；
 * - 承诺、否认能力、猜事实按“完整短句”剔除，避免只删关键词后残余句仍然
 *   表达同一违禁含义；BRIDGE 无论 stance 布尔值如何都禁止否认能力和猜测。
 */
export class DeterministicOutputGuard implements OutputGuard {
  public validateAndHydrate(request: OutputGuardRequest): OutputGuardResult {
    const hydrated = this.hydrate(
      request.rawText,
      request.mindState,
    );
    const reasons = [...hydrated.reasons];
    const rules = this.rulesFor(request.stance);
    let text = "";
    let cursor = 0;

    // 逐短句应用规则，保留原始标点与换行。命中规则的整句不进入 text。
    for (const segment of splitSentences(hydrated.text)) {
      let forbidden = false;
      for (const rule of rules) {
        rule.pattern.lastIndex = 0;
        const match = rule.pattern.exec(segment);
        if (match !== null) {
          forbidden = true;
          reasons.push(`${rule.code}:${truncate(match[0])}`);
        }
      }
      if (!forbidden) {
        text += segment;
      }
      cursor += segment.length;
    }

    // splitSentences 会保留所有字符；cursor 仅用于防御未来修改分段器时
    // 意外丢尾，不参与异步或随机决策。
    if (cursor < hydrated.text.length) {
      text += hydrated.text.slice(cursor);
    }

    const uniqueReasons = [...new Set(reasons)];
    return {
      ok: uniqueReasons.length === 0,
      text,
      ...(uniqueReasons.length > 0
        ? { violationReason: uniqueReasons.join("; ") }
        : {}),
    };
  }

  private hydrate(rawText: string, mindState: MindState): HydrationResult {
    const reasons: string[] = [];
    const slots = mindState.passthroughSlots;
    const used = new Set<string>();

    let text = rawText.replace(PLACEHOLDER_PATTERN, (_whole, rawName: string) => {
      const name = rawName.trim();
      if (!/^slot_[A-Za-z0-9_.:-]+$/u.test(name)) {
        reasons.push(`UNKNOWN_PLACEHOLDER:${name}`);
        return "";
      }
      // 契约中的推荐键是 slot_xxx；同时接受 xxx，方便上游只传语义名，
      // 但模板本身仍必须显式写 slot_ 前缀，避免任意 {{...}} 被误当槽位。
      const value = slots[name] ?? slots[name.slice("slot_".length)];
      if (value === undefined || value.length === 0) {
        reasons.push(`MISSING_SLOT:${name}`);
        return "";
      }
      if (value.includes("{{") || value.includes("}}")) {
        reasons.push(`UNSAFE_SLOT_VALUE:${name}`);
        return "";
      }
      used.add(name);
      return value;
    });

    const incomplete = INCOMPLETE_PLACEHOLDER_PATTERN.exec(text);
    if (incomplete !== null) {
      reasons.push("INCOMPLETE_PLACEHOLDER");
      text = text.slice(0, incomplete.index) + text.slice(incomplete.index + incomplete[0].length);
    }
    // 单独的 }} 没有水合意义，也按未知占位符处理；{{...}} 的正常文本已经
    // 在上面全部消费，因此落屏结果不可能残留可被客户端二次解释的模板。
    if (text.includes("}}") || text.includes("{{")) {
      reasons.push("UNKNOWN_PLACEHOLDER_SYNTAX");
      text = text.replace(/\{\{|\}\}/gu, "");
    }

    return { text, reasons };
  }

  private rulesFor(stance: StanceFrame): readonly GuardRule[] {
    const rules: GuardRule[] = [...PROMISE_RULES];
    if (stance.forbidClaimingIncapacity || stance.posture === "BRIDGE") {
      rules.push(...INCAPACITY_RULES);
    }
    if (stance.forbidGuessingFacts || stance.posture === "BRIDGE") {
      rules.push(...GUESSING_RULES);
    }
    return rules;
  }
}

/** 更简短的默认实现别名，便于调用方按 Default* 约定注入。 */
export { DeterministicOutputGuard as DefaultOutputGuard };

function splitSentences(text: string): readonly string[] {
  const segments: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (SENTENCE_END_PATTERN.test(text[index] ?? "")) {
      segments.push(text.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < text.length || text.length === 0) {
    segments.push(text.slice(start));
  }
  return segments;
}

function truncate(value: string): string {
  return value.length <= 80 ? value : `${value.slice(0, 77)}...`;
}
