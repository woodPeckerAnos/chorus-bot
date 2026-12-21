import {
  RenderEgressParamsSchema,
  type RenderEgressParams,
  type RenderEgressResult,
} from "@chorus-bot/contracts";
import { parseMarkdownAst, type BlockNode, type InlineNode } from "./markdown-ast.js";

interface LinkCollector {
  add(url: string): number;
  entries(): readonly { readonly index: number; readonly url: string }[];
}

function createLinkCollector(): LinkCollector {
  const indexByUrl = new Map<string, number>();
  const list: Array<{ readonly index: number; readonly url: string }> = [];
  return {
    add(url: string): number {
      const existing = indexByUrl.get(url);
      if (existing !== undefined) return existing;
      const index = list.length + 1;
      indexByUrl.set(url, index);
      list.push({ index, url });
      return index;
    },
    entries: () => list,
  };
}

function renderInlinePlain(nodes: readonly InlineNode[], links: LinkCollector): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "inline_code":
          return node.value;
        case "strong":
        case "emphasis":
        case "delete":
          return renderInlinePlain(node.children, links);
        case "link": {
          const ref = links.add(node.url);
          return `${node.label}[${ref}]`;
        }
        case "image": {
          const ref = links.add(node.url);
          return node.alt.trim().length > 0
            ? `[图片:${node.alt.trim()}][${ref}]`
            : `[图片][${ref}]`;
        }
        default:
          return "";
      }
    })
    .join("");
}

function renderInlineSubset(nodes: readonly InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return node.value;
        case "inline_code":
          return `\`${node.value}\``;
        case "strong":
          return `**${renderInlineSubset(node.children)}**`;
        case "emphasis":
          return `*${renderInlineSubset(node.children)}*`;
        case "delete":
          return renderInlineSubset(node.children);
        case "link":
          return `${node.label} (${node.url})`;
        case "image":
          return `${node.alt || "图片"} (${node.url})`;
        default:
          return "";
      }
    })
    .join("");
}

/** 将 GFM 表格编译为纯文本键值对列表，避免在无表格渲染能力的终端中错行乱码。 */
function renderTableAsKeyValueList(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  if (rows.length === 0) {
    return headers.join(" / ");
  }
  return rows
    .map((row) => {
      const pairs = headers.map((header, idx) => {
        const value = row[idx]?.trim() ?? "";
        return `${header || `列${idx + 1}`}: ${value || "-"}`;
      });
      return `- ${pairs.join("；")}`;
    })
    .join("\n");
}

function renderBlockPlain(block: BlockNode, links: LinkCollector): string {
  switch (block.type) {
    case "heading":
      return `【${renderInlinePlain(block.children, links).trim()}】`;
    case "paragraph":
      return renderInlinePlain(block.children, links);
    case "code": {
      const header = block.lang.length > 0 ? `[代码:${block.lang}]` : "[代码]";
      return `${header}\n${block.value}`;
    }
    case "table":
      return renderTableAsKeyValueList(block.headers, block.rows);
    case "list":
      return block.items
        .map((item, idx) => {
          const prefix = block.ordered ? `${idx + 1}. ` : "• ";
          return `${prefix}${renderInlinePlain(item, links)}`;
        })
        .join("\n");
    case "blockquote":
      return `「${renderInlinePlain(block.children, links)}」`;
    case "thematic_break":
      return "----------";
  }
}

function renderBlockSubset(block: BlockNode): string {
  switch (block.type) {
    case "heading":
      return `**${renderInlineSubset(block.children).trim()}**`;
    case "paragraph":
      return renderInlineSubset(block.children);
    case "code":
      return `\`\`\`${block.lang}\n${block.value}\n\`\`\``;
    case "table":
      return renderTableAsKeyValueList(block.headers, block.rows);
    case "list":
      return block.items
        .map((item, idx) => `${block.ordered ? `${idx + 1}. ` : "- "}${renderInlineSubset(item)}`)
        .join("\n");
    case "blockquote":
      return `> ${renderInlineSubset(block.children)}`;
    case "thematic_break":
      return "---";
  }
}

/**
 * 语义安全分段器：
 * 按段落（双换行）-> 单行 -> 句末标点 -> 字符上限的优先级切分长文本，
 * 且在 full/subset 模式下若不得不切开围栏代码块，自动闭合当前段围栏并在下段续开。
 */
export function chunkTextSemantically(
  text: string,
  maxChars: number,
  preserveCodeFences: boolean,
): readonly string[] {
  const limit = Math.max(16, Math.floor(maxChars));
  if (text.length <= limit) {
    return [text];
  }

  const segments: string[] = [];
  const blocks = text.split(/\n{2,}/u);
  let buffer = "";

  const flushBuffer = (): void => {
    const trimmed = buffer.trim();
    if (trimmed.length > 0) segments.push(trimmed);
    buffer = "";
  };

  for (const block of blocks) {
    const candidate = buffer.length === 0 ? block : `${buffer}\n\n${block}`;
    if (candidate.length <= limit) {
      buffer = candidate;
      continue;
    }
    flushBuffer();
    if (block.length <= limit) {
      buffer = block;
      continue;
    }
    // 单个块超过上限：按行/句号/硬上限安全切片。
    const pieces = splitOversizedBlock(block, limit, preserveCodeFences);
    for (const piece of pieces) {
      segments.push(piece);
    }
  }
  flushBuffer();

  return segments.length > 0 ? segments : [text.slice(0, limit)];
}

function splitOversizedBlock(
  block: string,
  limit: number,
  preserveCodeFences: boolean,
): readonly string[] {
  const fenceStart = preserveCodeFences ? /^```([A-Za-z0-9_+-]*)\n/u.exec(block) : null;
  if (fenceStart !== null && block.endsWith("\n```")) {
    const lang = fenceStart[1] ?? "";
    const openFence = `\`\`\`${lang}\n`;
    const closeFence = "\n```";
    const innerBudget = Math.max(8, limit - openFence.length - closeFence.length);
    const body = block.slice(openFence.length, -closeFence.length);
    return splitRawText(body, innerBudget).map((chunk) => `${openFence}${chunk}${closeFence}`);
  }
  return splitRawText(block, limit);
}

function splitRawText(text: string, limit: number): readonly string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    let cut = slice.lastIndexOf("\n");
    if (cut < Math.floor(limit * 0.35)) {
      const sentence = /[。！？.!?；;]\s*[^。！？.!?；;]*$/u.exec(slice);
      if (sentence !== null && sentence.index > Math.floor(limit * 0.3)) {
        cut = sentence.index + 1;
      }
    }
    if (cut <= 0) cut = limit;
    const head = rest.slice(0, cut).trim();
    if (head.length > 0) parts.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim().length > 0) parts.push(rest.trim());
  return parts;
}

/**
 * `hook.render_egress` 声明式平台渲染器：
 * 依据 `ChannelCapabilities.markdown` 与 `maxMessageChars` 对 Markdown AST 执行确定性编译降级。
 */
export function renderEgress(rawParams: RenderEgressParams): RenderEgressResult {
  const params = RenderEgressParamsSchema.parse(rawParams);
  const { markdown, maxMessageChars } = params.capabilities;

  if (markdown === "full") {
    const normalized = params.text.replace(/\r\n/gu, "\n").trim();
    const effective = normalized.length > 0 ? normalized : params.text;
    const segments = [...chunkTextSemantically(effective, maxMessageChars, true)];
    return { text: effective, segments, format: "full" };
  }

  const ast = parseMarkdownAst(params.text);

  if (markdown === "subset") {
    const compiled = ast.children
      .map((block) => renderBlockSubset(block))
      .join("\n\n")
      .trim();
    const effective =
      params.text.trim().length > 0 && compiled.length === 0 ? params.text : compiled;
    const segments = [...chunkTextSemantically(effective, maxMessageChars, true)];
    return { text: effective, segments, format: "subset" };
  }

  // plain_text 编译：标题转段落标识、表格转键值对列表、链接收集为编号尾注。
  const links = createLinkCollector();
  const body = ast.children
    .map((block) => renderBlockPlain(block, links))
    .join("\n\n")
    .trim();
  const footnotes = links.entries();
  const compiled =
    footnotes.length === 0
      ? body
      : `${body}\n\n参考链接：\n${footnotes.map((entry) => `[${entry.index}] ${entry.url}`).join("\n")}`;

  const effective = params.text.trim().length > 0 && compiled.length === 0 ? params.text : compiled;
  const segments = [...chunkTextSemantically(effective, maxMessageChars, false)];
  return { text: effective, segments, format: "plain_text" };
}
