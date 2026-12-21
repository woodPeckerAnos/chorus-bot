import type { Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

/**
 * 基于成熟社区解析管线（unified + remark-parse + remark-gfm）的标准 Markdown AST 解析器。
 *
 * 相比手写正则/逐行解析器的核心优势：
 * - 严格遵循 CommonMark 与 GFM 规范，围栏代码块（```）与缩进代码块内的 `###` 注释、
 *   `| a | b |` 竖线、星号与链接标记天然归入 `code` AST 节点，绝不被误解析为标题或表格；
 * - 正确处理嵌套列表、任务列表、删除线、表格对齐与转义字符；
 * - 复用单个只读 unified 解析处理器实例，零重复插件装配开销。
 */
const markdownParser = unified().use(remarkParse).use(remarkGfm);

/** 将原始 Markdown 文本确定性解析为标准 mdast Root 抽象语法树。 */
export function parseMarkdownAst(markdown: string): Root {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  return markdownParser.parse(normalized);
}

export type { Root as MarkdownDocument } from "mdast";
