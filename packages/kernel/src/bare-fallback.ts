import type {
  DecoratePromptParams,
  DecoratePromptResult,
  PreprocessInputParams,
  PreprocessInputResult,
  RenderEgressParams,
  RenderEgressResult,
} from "@chorus-bot/contracts";

/**
 * Ring 0 零依赖 Bare Fallback（纯内核内置，无外部 I/O，无任何具体平台分支）。
 *
 * 当外层扩展子进程熔断（OPEN）或单次调用失败/超时/违背不变量时，内核以 0ms 同步
 * 旁路执行此处兜底逻辑，保证主对话链路 Fail-Open 不中断。
 */

export const RING0_MINIMAL_SYSTEM_PROMPT =
  "你是 Chorus 核心对话助手。保持客观、清晰、简洁，使用与用户一致的语言直接回答，不编造未核实事实。";

/**
 * preprocess_input 兜底：保留文本、thread_log 与 ambient（含位置），
 * 将未解析媒体替换为标准占位摘要 `[media:<kind> unparsed, assetId=<id>]`。
 */
export function barePreprocessInput(params: PreprocessInputParams): PreprocessInputResult {
  const parts = params.envelope.parts.map((part) => {
    if (part.type !== "media") return part;
    if (part.fastSummary !== undefined && part.fastSummary.trim().length > 0) {
      return part;
    }
    return {
      ...part,
      fastSummary: `[media:${part.kind} unparsed, assetId=${part.assetId}]`,
    };
  });
  return {
    envelope: {
      ...params.envelope,
      parts,
    },
    annotations: { fallback: "ring0_bare_preprocess" },
  };
}

/**
 * decorate_prompt 兜底：退回核心内置极简静态 System Prompt（优先保留传入的非空基线提示）。
 */
export function bareDecoratePrompt(params: DecoratePromptParams): DecoratePromptResult {
  const base = params.baseSystemPrompt.trim();
  return {
    systemPrompt: base.length > 0 ? base : RING0_MINIMAL_SYSTEM_PROMPT,
    styleDirectives: ["ring0_bare_fallback"],
  };
}

/**
 * 轻量正则 Markdown 清洗器（仅供 capabilities.markdown === "plain_text" 兜底路径使用）。
 * 不依赖任何第三方 AST 库，确保 Ring 0 在外层渲染器熔断时仍能输出整洁纯文本。
 */
export function stripMarkdownLightweight(raw: string): string {
  let text = raw.replace(/\r\n/gu, "\n");
  // 移除代码块围栏行，保留内部代码内容。
  text = text.replace(/^```[^\n]*\n?/gmu, "").replace(/\n?```$/gmu, "");
  // 标题 `# Title` -> `【Title】`
  text = text.replace(/^\s{0,3}#{1,6}\s+(.+?)\s*#*$/gmu, "【$1】");
  // 图片 `![alt](url)` -> `[图片: alt]`
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/gu, (_m, alt: string) =>
    alt.trim().length > 0 ? `[图片: ${alt.trim()}]` : "[图片]",
  );
  // 链接 `[label](url)` -> `label (url)`
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/gu, "$1 ($2)");
  // 粗体 / 斜体 / 删除线 / 行内代码
  text = text
    .replace(/\*\*(.+?)\*\*/gsu, "$1")
    .replace(/__(.+?)__/gsu, "$1")
    .replace(/~~(.+?)~~/gsu, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\*)/gu, "$1$2")
    .replace(/`([^`\n]+)`/gu, "$1");
  // 引用前缀与水平线
  text = text.replace(/^\s*>\s?/gmu, "").replace(/^\s*[-*_]{3,}\s*$/gmu, "---");
  // 压缩过多空行
  return text.replace(/\n{3,}/gu, "\n\n").trim();
}

/** 按最大字符上限执行语义友好的轻量分段（优先按段落/换行，最后按字符硬切）。 */
export function splitTextByLimit(text: string, maxChars: number): readonly string[] {
  const safeLimit = Math.max(1, Math.floor(maxChars));
  if (text.length <= safeLimit) {
    return [text];
  }
  const segments: string[] = [];
  let remaining = text;
  while (remaining.length > safeLimit) {
    const window = remaining.slice(0, safeLimit);
    let cut = window.lastIndexOf("\n\n");
    if (cut < Math.floor(safeLimit * 0.4)) {
      cut = window.lastIndexOf("\n");
    }
    if (cut < Math.floor(safeLimit * 0.4)) {
      const sentenceMatch = /[。！？.!?]\s*[^。！？.!?]*$/u.exec(window);
      if (sentenceMatch !== null && sentenceMatch.index > Math.floor(safeLimit * 0.3)) {
        cut = sentenceMatch.index + 1;
      }
    }
    if (cut <= 0) {
      cut = safeLimit;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece.length > 0) {
      segments.push(piece);
    }
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) {
    segments.push(remaining);
  }
  return segments.length > 0 ? segments : [text.slice(0, safeLimit)];
}

/**
 * render_egress 兜底：仅依据能力矩阵中的 `markdown` 与 `maxMessageChars` 字段做降级，
 * 绝不出现具体平台名称分支。
 */
export function bareRenderEgress(params: RenderEgressParams): RenderEgressResult {
  const isPlainText = params.capabilities.markdown === "plain_text";
  const cleaned = isPlainText ? stripMarkdownLightweight(params.text) : params.text;
  // 强不变量防线：若清洗后把非空输入洗空，立刻回退原文避免吐空气泡。
  const effectiveText =
    params.text.trim().length > 0 && cleaned.trim().length === 0 ? params.text : cleaned;
  const segments = [...splitTextByLimit(effectiveText, params.capabilities.maxMessageChars)];
  return {
    text: effectiveText,
    segments,
    format: params.capabilities.markdown,
  };
}
