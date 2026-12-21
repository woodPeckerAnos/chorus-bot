import {
  RenderEgressParamsSchema,
  type RenderEgressParams,
  type RenderEgressResult,
} from "@chorus-bot/contracts";
import type {
  Blockquote,
  List,
  ListItem,
  Nodes,
  PhrasingContent,
  RootContent,
  Table,
  TableCell,
} from "mdast";
import { parseMarkdownAst } from "./markdown-ast.js";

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

/** 复用 Node 22+ 原生 Intl.Segmenter，实现字素簇（含复合 ZWJ Emoji）与自然断句边界识别。 */
const SENTENCE_SEGMENTER = new Intl.Segmenter("zh", { granularity: "sentence" });
const GRAPHEME_SEGMENTER = new Intl.Segmenter("und", { granularity: "grapheme" });

/**
 * 匹配完整 HTTP(S) URL，用于在超长分段时把整条 URL 视为不可劈断的原子令牌；
 * 尾随常见中文/英文收尾标点不并入 URL 本体。
 */
const URL_TOKEN_RE = /https?:\/\/[^\s<>()[\]"'）】，。；！？]+/gu;

function trimTrailingUrlPunctuation(rawUrl: string): {
  readonly url: string;
  readonly trailing: string;
} {
  let end = rawUrl.length;
  while (end > 0 && /[.,;:!?'"）)】】]$/u.test(rawUrl.slice(0, end))) {
    end -= 1;
  }
  return {
    url: rawUrl.slice(0, end),
    trailing: rawUrl.slice(end),
  };
}

/** 递归渲染 mdast 行内节点为纯文本（链接/图片转为编号尾注引用）。 */
function renderInlinePlain(nodes: readonly PhrasingContent[], links: LinkCollector): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "inlineCode":
          return node.value;
        case "break":
          return "\n";
        case "strong":
        case "emphasis":
        case "delete":
          return renderInlinePlain(node.children, links);
        case "link": {
          const label = renderInlinePlain(node.children, links).trim() || node.url;
          const ref = links.add(node.url);
          return `${label}[${ref}]`;
        }
        case "image": {
          const ref = links.add(node.url);
          const alt = node.alt?.trim() ?? "";
          return alt.length > 0 ? `[图片:${alt}][${ref}]` : `[图片][${ref}]`;
        }
        case "html":
          return node.value;
        default:
          return "children" in node && Array.isArray(node.children)
            ? renderInlinePlain(node.children as readonly PhrasingContent[], links)
            : "value" in node && typeof node.value === "string"
              ? node.value
              : "";
      }
    })
    .join("");
}

/** 递归渲染 mdast 行内节点为精简 Markdown 子集。 */
function renderInlineSubset(nodes: readonly PhrasingContent[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return node.value;
        case "inlineCode":
          return `\`${node.value}\``;
        case "break":
          return "\n";
        case "strong":
          return `**${renderInlineSubset(node.children)}**`;
        case "emphasis":
          return `*${renderInlineSubset(node.children)}*`;
        case "delete":
          return renderInlineSubset(node.children);
        case "link": {
          const label = renderInlineSubset(node.children).trim() || node.url;
          return `${label} (${node.url})`;
        }
        case "image": {
          const alt = node.alt?.trim() || "图片";
          return `${alt} (${node.url})`;
        }
        case "html":
          return node.value;
        default:
          return "children" in node && Array.isArray(node.children)
            ? renderInlineSubset(node.children as readonly PhrasingContent[])
            : "value" in node && typeof node.value === "string"
              ? node.value
              : "";
      }
    })
    .join("");
}

function renderCellText(
  cell: TableCell,
  mode: "plain_text" | "subset",
  links?: LinkCollector,
): string {
  const rendered =
    mode === "plain_text" && links !== undefined
      ? renderInlinePlain(cell.children, links)
      : renderInlineSubset(cell.children);
  return rendered.replace(/\s+/gu, " ").trim();
}

/** 将 GFM Table AST 节点编译为键值对列表，避免纯文本/受限终端中表格错位乱码。 */
function renderTableAsKeyValueList(
  table: Table,
  mode: "plain_text" | "subset",
  links?: LinkCollector,
): string {
  const headerRow = table.children[0];
  if (headerRow === undefined) return "";
  const headers = headerRow.children.map((cell) => renderCellText(cell, mode, links));
  const dataRows = table.children.slice(1);
  if (dataRows.length === 0) {
    return headers.join(" / ");
  }
  return dataRows
    .map((row) => {
      const pairs = headers.map((header, idx) => {
        const cell = row.children[idx];
        const value = cell === undefined ? "" : renderCellText(cell, mode, links);
        return `${header || `列${idx + 1}`}: ${value || "-"}`;
      });
      return `- ${pairs.join("；")}`;
    })
    .join("\n");
}

function renderListPlain(list: List, links: LinkCollector, depth = 0): string {
  const indent = "  ".repeat(depth);
  const start = list.start ?? 1;
  return list.children
    .map((item, idx) =>
      renderListItemPlain(item, list.ordered ? `${start + idx}. ` : "• ", indent, links, depth),
    )
    .filter((line) => line.length > 0)
    .join("\n");
}

function renderListItemPlain(
  item: ListItem,
  bullet: string,
  indent: string,
  links: LinkCollector,
  depth: number,
): string {
  const checkbox = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
  const lines: string[] = [];
  for (const child of item.children) {
    if (child.type === "list") {
      lines.push(renderListPlain(child, links, depth + 1));
    } else {
      const text = renderBlockPlain(child, links);
      if (text.length === 0) continue;
      if (lines.length === 0) {
        lines.push(`${indent}${bullet}${checkbox}${text}`);
      } else {
        lines.push(`${indent}  ${text}`);
      }
    }
  }
  return lines.join("\n");
}

function renderListSubset(list: List, depth = 0): string {
  const indent = "  ".repeat(depth);
  const start = list.start ?? 1;
  return list.children
    .map((item, idx) => {
      const bullet = list.ordered ? `${start + idx}. ` : "- ";
      const checkbox = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
      const lines: string[] = [];
      for (const child of item.children) {
        if (child.type === "list") {
          lines.push(renderListSubset(child, depth + 1));
        } else {
          const text = renderBlockSubset(child);
          if (text.length === 0) continue;
          lines.push(
            lines.length === 0 ? `${indent}${bullet}${checkbox}${text}` : `${indent}  ${text}`,
          );
        }
      }
      return lines.join("\n");
    })
    .filter((line) => line.length > 0)
    .join("\n");
}

function renderBlockquotePlain(node: Blockquote, links: LinkCollector): string {
  const inner = node.children
    .map((child) => renderBlockPlain(child, links))
    .filter((part) => part.length > 0)
    .join("\n");
  return inner.length > 0 ? `「${inner}」` : "";
}

function renderBlockquoteSubset(node: Blockquote): string {
  const inner = node.children
    .map((child) => renderBlockSubset(child))
    .filter((part) => part.length > 0)
    .join("\n");
  return inner
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** 将 mdast 块级节点确定性编译为纯文本（围栏代码块内容受 AST 保护原样保留）。 */
function renderBlockPlain(block: RootContent | Nodes, links: LinkCollector): string {
  switch (block.type) {
    case "heading":
      return `【${renderInlinePlain(block.children, links).trim()}】`;
    case "paragraph":
      return renderInlinePlain(block.children, links);
    case "code": {
      const lang = block.lang?.trim() ?? "";
      const header = lang.length > 0 ? `[代码:${lang}]` : "[代码]";
      return `${header}\n${block.value}`;
    }
    case "table":
      return renderTableAsKeyValueList(block, "plain_text", links);
    case "list":
      return renderListPlain(block, links);
    case "blockquote":
      return renderBlockquotePlain(block, links);
    case "thematicBreak":
      return "----------";
    case "html":
      return block.value.trim();
    default:
      return "";
  }
}

/** 将 mdast 块级节点确定性编译为精简 Markdown 子集（代码块围栏与内容完整受保护）。 */
function renderBlockSubset(block: RootContent | Nodes): string {
  switch (block.type) {
    case "heading":
      return `**${renderInlineSubset(block.children).trim()}**`;
    case "paragraph":
      return renderInlineSubset(block.children);
    case "code": {
      const lang = block.lang?.trim() ?? "";
      return `\`\`\`${lang}\n${block.value}\n\`\`\``;
    }
    case "table":
      return renderTableAsKeyValueList(block, "subset");
    case "list":
      return renderListSubset(block);
    case "blockquote":
      return renderBlockquoteSubset(block);
    case "thematicBreak":
      return "---";
    case "html":
      return block.value.trim();
    default:
      return "";
  }
}

/**
 * 将单行/单句拆分为不可劈断的原子令牌流：
 * - 完整 URL 作为单个原子令牌，绝不从中间劈断；
 * - 其余文本使用 `Intl.Segmenter(..., { granularity: 'grapheme' })` 拆为字素簇，
 *   确保多码点复合 Emoji（含 ZWJ / 肤色修饰符 / 国旗区域指示符）绝不被腰斩。
 */
function tokenizeAtomicUnits(text: string): readonly string[] {
  const tokens: string[] = [];
  let cursor = 0;

  for (const match of text.matchAll(URL_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      for (const seg of GRAPHEME_SEGMENTER.segment(text.slice(cursor, start))) {
        tokens.push(seg.segment);
      }
    }
    const { url, trailing } = trimTrailingUrlPunctuation(match[0]);
    if (url.length > 0) {
      tokens.push(url);
    }
    if (trailing.length > 0) {
      for (const seg of GRAPHEME_SEGMENTER.segment(trailing)) {
        tokens.push(seg.segment);
      }
    }
    cursor = start + match[0].length;
  }

  if (cursor < text.length) {
    for (const seg of GRAPHEME_SEGMENTER.segment(text.slice(cursor))) {
      tokens.push(seg.segment);
    }
  }
  return tokens;
}

/** 在保证 URL 与字素簇绝对完整的前提下，将超长单句按上限切分。 */
function splitOversizedSentence(sentence: string, limit: number): readonly string[] {
  const tokens = tokenizeAtomicUnits(sentence);
  const chunks: string[] = [];
  let current = "";

  for (const token of tokens) {
    // 跳过段首纯空白，避免新分段以孤立空格开头。
    if (current.length === 0 && /^\s+$/u.test(token)) {
      continue;
    }
    if (current.length + token.length <= limit) {
      current += token;
      continue;
    }
    const flushed = current.trimEnd();
    if (flushed.length > 0) {
      chunks.push(flushed);
    }
    // 单个原子令牌本身（如超长 URL 或单字素簇）超过 limit 时仍整块保留，绝不破坏语义。
    current = /^\s+$/u.test(token) ? "" : token;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    chunks.push(tail);
  }
  return chunks;
}

/** 使用 `Intl.Segmenter`（sentence -> grapheme + URL 原子保护）按行与自然句子切分超长文本。 */
function splitRawTextSafely(text: string, limit: number): readonly string[] {
  const parts: string[] = [];
  const lines = text.split("\n");
  let buffer = "";

  const flush = (): void => {
    const trimmed = buffer.trim();
    if (trimmed.length > 0) parts.push(trimmed);
    buffer = "";
  };

  for (const line of lines) {
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    const withLine = buffer.length === 0 ? line : `${buffer}\n${line}`;
    if (withLine.length <= limit) {
      buffer = withLine;
      continue;
    }
    flush();
    if (line.length <= limit) {
      buffer = line;
      continue;
    }

    // 单行超限：优先用 Intl.Segmenter 按自然句子边界切分，再对超长单句做字素簇/URL 原子切分。
    const sentences = [...SENTENCE_SEGMENTER.segment(line)].map((seg) => seg.segment);
    for (const sentence of sentences) {
      const candidate = buffer.length === 0 ? sentence.trimStart() : `${buffer}${sentence}`;
      if (candidate.length <= limit) {
        buffer = candidate;
        continue;
      }
      flush();
      const trimmedSentence = sentence.trim();
      if (trimmedSentence.length === 0) continue;
      if (trimmedSentence.length <= limit) {
        buffer = trimmedSentence;
        continue;
      }
      const pieces = splitOversizedSentence(trimmedSentence, limit);
      for (const piece of pieces) {
        parts.push(piece);
      }
    }
  }

  flush();
  return parts;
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
    return splitRawTextSafely(body, innerBudget).map(
      (chunk) => `${openFence}${chunk}${closeFence}`,
    );
  }
  return splitRawTextSafely(block, limit);
}

/** 将顶层文本切分为段落块，同时确保多行围栏代码块（```...```）内部空行不会被误拆。 */
function splitTopLevelBlocks(text: string): readonly string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;

  const flush = (): void => {
    const joined = current.join("\n").trim();
    if (joined.length > 0) blocks.push(joined);
    current = [];
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && line.trim().length === 0) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

/**
 * 字素簇与断句安全分段器：
 * 按「顶层段落（保护围栏代码块）-> 单行 -> Intl.Segmenter 自然断句 -> URL + 字素簇原子切分」
 * 的优先级切分超长消息，确保绝不从中间劈断复合 Emoji（含 ZWJ）或完整 URL。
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
  const blocks = splitTopLevelBlocks(text);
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
    const pieces = splitOversizedBlock(block, limit, preserveCodeFences);
    for (const piece of pieces) {
      segments.push(piece);
    }
  }
  flushBuffer();

  return segments.length > 0 ? segments : [text];
}

/**
 * `hook.render_egress` 声明式平台渲染器：
 * 基于 `unified + remark-parse + remark-gfm` 标准 AST 与 `ChannelCapabilities` 执行确定性编译降级，
 * 并通过 Node 原生 `Intl.Segmenter` 实现字素簇与 URL 安全的语义分段。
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
      .filter((part) => part.length > 0)
      .join("\n\n")
      .trim();
    const effective =
      params.text.trim().length > 0 && compiled.length === 0 ? params.text : compiled;
    const segments = [...chunkTextSemantically(effective, maxMessageChars, true)];
    return { text: effective, segments, format: "subset" };
  }

  // plain_text 编译：标题转【...】、表格转键值对列表、链接收集为编号尾注、代码块内容受 AST 原样保护。
  const links = createLinkCollector();
  const body = ast.children
    .map((block) => renderBlockPlain(block, links))
    .filter((part) => part.length > 0)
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
