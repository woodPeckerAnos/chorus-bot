/**
 * 确定性 Markdown AST 轻量解析器（块级 + 行内）。
 * 零外部依赖、O(n) 扫描、无回溯灾难风险，专为 `hook.render_egress` 的跨端编译降级设计。
 */

export type InlineNode =
  | { readonly type: "text"; readonly value: string }
  | { readonly type: "strong"; readonly children: readonly InlineNode[] }
  | { readonly type: "emphasis"; readonly children: readonly InlineNode[] }
  | { readonly type: "delete"; readonly children: readonly InlineNode[] }
  | { readonly type: "inline_code"; readonly value: string }
  | { readonly type: "link"; readonly label: string; readonly url: string }
  | { readonly type: "image"; readonly alt: string; readonly url: string };

export type BlockNode =
  | { readonly type: "heading"; readonly depth: number; readonly children: readonly InlineNode[] }
  | { readonly type: "code"; readonly lang: string; readonly value: string }
  | {
      readonly type: "table";
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | {
      readonly type: "list";
      readonly ordered: boolean;
      readonly items: readonly (readonly InlineNode[])[];
    }
  | { readonly type: "blockquote"; readonly children: readonly InlineNode[] }
  | { readonly type: "thematic_break" }
  | { readonly type: "paragraph"; readonly children: readonly InlineNode[] };

export interface MarkdownDocument {
  readonly type: "root";
  readonly children: readonly BlockNode[];
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*$/u;
const FENCE_RE = /^```([A-Za-z0-9_+-]*)\s*$/u;
const HR_RE = /^(?:[-*_]\s*){3,}$/u;
const UL_RE = /^\s*[-*+]\s+(.+)$/u;
const OL_RE = /^\s*\d+[.)]\s+(.+)$/u;
const TABLE_SEP_RE = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/u;

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** 将原始 Markdown 文本解析为结构化块级 + 行内 AST。 */
export function parseMarkdownAst(markdown: string): MarkdownDocument {
  const lines = markdown.replace(/\r\n/gu, "\n").split("\n");
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // 1. 围栏代码块（```lang ... ```）
    const fence = FENCE_RE.exec(trimmed);
    if (fence !== null) {
      const lang = fence[1] ?? "";
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !(lines[i]?.trim().startsWith("```") ?? false)) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: "code", lang, value: codeLines.join("\n") });
      continue;
    }

    // 2. 标题
    const heading = HEADING_RE.exec(trimmed);
    if (heading !== null) {
      const depth = heading[1]?.length ?? 1;
      blocks.push({ type: "heading", depth, children: parseInline(heading[2] ?? "") });
      i += 1;
      continue;
    }

    // 3. 分隔线
    if (HR_RE.test(trimmed)) {
      blocks.push({ type: "thematic_break" });
      i += 1;
      continue;
    }

    // 4. GFM 表格（表头行 + 分隔行 + 零或多行数据行）
    const nextLine = lines[i + 1] ?? "";
    if (trimmed.includes("|") && TABLE_SEP_RE.test(nextLine)) {
      const headers = splitTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const candidate = lines[i]?.trim() ?? "";
        if (candidate.length === 0 || !candidate.includes("|")) break;
        rows.push(splitTableRow(candidate));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // 5. 引用块
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i]?.trim().startsWith(">") ?? false)) {
        quoteLines.push((lines[i]?.trim() ?? "").replace(/^>\s?/u, ""));
        i += 1;
      }
      blocks.push({ type: "blockquote", children: parseInline(quoteLines.join("\n")) });
      continue;
    }

    // 6. 有序 / 无序列表
    const ulFirst = UL_RE.exec(line);
    const olFirst = OL_RE.exec(line);
    if (ulFirst !== null || olFirst !== null) {
      const ordered = olFirst !== null;
      const items: (readonly InlineNode[])[] = [];
      while (i < lines.length) {
        const current = lines[i] ?? "";
        const match = ordered ? OL_RE.exec(current) : UL_RE.exec(current);
        if (match === null) break;
        items.push(parseInline(match[1] ?? ""));
        i += 1;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    // 7. 普通段落（合并相邻非结构化文本行）
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const peek = lines[i] ?? "";
      const peekTrim = peek.trim();
      if (
        peekTrim.length === 0 ||
        FENCE_RE.test(peekTrim) ||
        HEADING_RE.test(peekTrim) ||
        HR_RE.test(peekTrim) ||
        peekTrim.startsWith(">") ||
        UL_RE.test(peek) ||
        OL_RE.test(peek) ||
        (peekTrim.includes("|") && TABLE_SEP_RE.test(lines[i + 1] ?? ""))
      ) {
        break;
      }
      paraLines.push(peek);
      i += 1;
    }
    blocks.push({ type: "paragraph", children: parseInline(paraLines.join("\n")) });
  }

  return { type: "root", children: blocks };
}

/** 扫描行内 Markdown 语法：图片、链接、行内代码、粗体、删除线、斜体。 */
export function parseInline(text: string): readonly InlineNode[] {
  const nodes: InlineNode[] = [];
  const tokenRe =
    /!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|`([^`\n]+)`|\*\*(.+?)\*\*|~~(.+?)~~|\*([^*\n]+)\*/gu;

  let cursor = 0;
  for (const match of text.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      nodes.push({ type: "text", value: text.slice(cursor, start) });
    }
    if (match[1] !== undefined && match[2] !== undefined) {
      nodes.push({ type: "image", alt: match[1], url: match[2] });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      nodes.push({ type: "link", label: match[3], url: match[4] });
    } else if (match[5] !== undefined) {
      nodes.push({ type: "inline_code", value: match[5] });
    } else if (match[6] !== undefined) {
      nodes.push({ type: "strong", children: parseInline(match[6]) });
    } else if (match[7] !== undefined) {
      nodes.push({ type: "delete", children: parseInline(match[7]) });
    } else if (match[8] !== undefined) {
      nodes.push({ type: "emphasis", children: parseInline(match[8]) });
    }
    cursor = start + match[0].length;
  }

  if (cursor < text.length) {
    nodes.push({ type: "text", value: text.slice(cursor) });
  }
  return nodes;
}
