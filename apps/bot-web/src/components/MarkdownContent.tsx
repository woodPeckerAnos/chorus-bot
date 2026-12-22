import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

interface MarkdownContentProps {
  readonly content: string;
  readonly streaming?: boolean;
}

const REMARK_PLUGINS = [remarkGfm];

/**
 * 安全的 Bot 气泡 Markdown 渲染组件：
 * - 基于 `react-markdown` + `remark-gfm` 与后端能力矩阵 `markdown: "full"` 对齐；
 * - 严禁启用 `rehype-raw` 或任何原生 HTML 注入，杜绝 XSS 风险；
 * - 针对 Tailwind v4 Preflight 显式恢复标题、列表、表格、引用与代码块排版，彻底消除裸露 `**` / `- ` / 反引号。
 */
const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="mt-4 first:mt-0 mb-2 text-[17px] font-semibold leading-[1.35] text-ink">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3.5 first:mt-0 mb-1.5 text-[15.5px] font-semibold leading-[1.4] text-ink">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-3 first:mt-0 mb-1 text-[14.5px] font-semibold leading-[1.45] text-ink">
      {children}
    </h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-2.5 first:mt-0 mb-1 text-[14px] font-semibold leading-[1.5] text-ink">
      {children}
    </h4>
  ),
  p: ({ children }) => <p className="mt-2.5 first:mt-0 leading-[1.65] text-ink">{children}</p>,
  ul: ({ children }) => (
    <ul className="mt-2 first:mt-0 list-disc space-y-1 pl-5 text-ink">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="mt-2 first:mt-0 list-decimal space-y-1 pl-5 text-ink">{children}</ol>
  ),
  li: ({ children }) => (
    <li className="leading-[1.6] [&>p]:mt-1 [&>p:first-child]:mt-0">{children}</li>
  ),
  strong: ({ children }) => <strong className="font-semibold text-ink">{children}</strong>,
  em: ({ children }) => <em className="italic text-body">{children}</em>,
  del: ({ children }) => <del className="line-through text-muted">{children}</del>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-2 border-aegean-border bg-chip-soft/50 py-1 pl-3 pr-2 text-soft">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-line" />,
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-aegean underline decoration-aegean/40 underline-offset-2 transition-colors hover:text-aegean-hover hover:decoration-aegean"
    >
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="my-2.5 overflow-x-auto rounded-chip border border-line">
      <table className="w-full border-collapse text-left text-[13px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-chip-soft text-ink">{children}</thead>,
  tbody: ({ children }) => <tbody className="divide-y divide-line">{children}</tbody>,
  tr: ({ children }) => <tr className="border-b border-line last:border-b-0">{children}</tr>,
  th: ({ children }) => (
    <th className="border-r border-line px-3 py-1.5 font-semibold last:border-r-0">{children}</th>
  ),
  td: ({ children }) => (
    <td className="border-r border-line px-3 py-1.5 align-top last:border-r-0">{children}</td>
  ),
  pre: ({ children }) => (
    <pre className="my-2.5 overflow-x-auto rounded-chip border border-line bg-canvas p-3 font-mono text-[12px] leading-[1.55] text-ink">
      {children}
    </pre>
  ),
  code: ({ className, children }) => {
    // 围栏代码块在 react-markdown 中位于 <pre><code> 内，常携带 `language-*` 类名或包含换行；
    // 行内代码采用紧凑暖灰胶囊底色，避免反引号裸露。
    const isBlock =
      typeof className === "string" && className.includes("language-")
        ? true
        : String(children).includes("\n");
    if (isBlock) {
      return <code className="font-mono text-[12px] text-ink">{children}</code>;
    }
    return (
      <code className="rounded bg-chip-soft px-1.5 py-0.5 font-mono text-[12.5px] text-ink">
        {children}
      </code>
    );
  },
};

export function MarkdownContent({ content, streaming = false }: MarkdownContentProps) {
  return (
    <div className="bot-markdown min-w-0 break-words">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {content}
      </ReactMarkdown>
      {streaming && (
        <span
          aria-hidden="true"
          className="ml-0.5 inline-block animate-pulse align-baseline text-aegean"
        >
          ▍
        </span>
      )}
    </div>
  );
}
