import { useState } from "react";

/** 只允许同源相对路径与 http(s)；其余（memory://、data:、javascript: 等）退化为纯文本。 */
function isLinkable(url: string): boolean {
  if (url.startsWith("//")) return false;
  if (url.startsWith("/")) return true;
  return /^https?:\/\//i.test(url);
}

interface ArtifactPreviewProps {
  readonly url: string;
  /** 图片的替代文本；缺省时用通用文案。 */
  readonly label?: string;
  /** 加载失败或不是图片时的退化形态：链接（消息气泡）或文本（Spark 卡片本身已是链接）。 */
  readonly fallback: "link" | "text";
  /** 缩略图高度上限；消息气泡与 Spark 卡片取不同值。 */
  readonly maxHeightClass?: string;
}

/**
 * 产物预览：图片直出 <img>，非图片 mime 或加载失败时退化为链接/文本。
 *
 * 产物地址形如 /api/artifacts/<id>，不带扩展名，无法在渲染前判定 mime；
 * 因此先以 <img> 试载，加载完成前保持隐藏（避免非图片产物闪现破图图标），
 * onError 再切换到退化形态。
 */
export function ArtifactPreview({
  url,
  label,
  fallback,
  maxHeightClass = "max-h-64",
}: ArtifactPreviewProps) {
  // 以 url 为键记录加载结果：url 变化时自然回到“加载中”，不必再写复位 effect。
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = failedUrl === url;
  const loaded = loadedUrl === url && !failed;

  if (!isLinkable(url)) {
    return (
      <p className="mt-2 break-all font-mono text-[11px] leading-[1.45] text-muted">{url}</p>
    );
  }
  if (failed) {
    return fallback === "link" ? (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        title={url}
        className="mt-2 inline-block break-all text-[12px] leading-[1.45] text-aegean underline decoration-aegean-border underline-offset-2 transition-colors hover:text-aegean-hover"
      >
        {label ?? "Open artifact"}
      </a>
    ) : (
      <p className="mt-1 text-[11px] leading-[1.35] text-faint">Preview unavailable</p>
    );
  }
  return (
    <img
      src={url}
      alt={label ?? "Artifact preview"}
      onLoad={() => setLoadedUrl(url)}
      onError={() => setFailedUrl(url)}
      className={`mt-2 max-w-full rounded-card border border-line-card bg-chip-soft object-contain ${maxHeightClass} ${
        loaded ? "block" : "hidden"
      }`}
    />
  );
}
