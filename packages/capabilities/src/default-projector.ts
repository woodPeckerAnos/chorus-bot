import {
  DEFAULT_MAX_SUMMARY_CHARS,
  type CapabilityManifestItem,
  type ResultProjector,
  type SparkItem,
  type WorkerStepUpdate,
} from "@chorus-bot/contracts";

type ProjectionRule = CapabilityManifestItem["projectionRule"];

export interface DefaultResultProjectorOptions {
  /** 可注入时钟，使 Spark 测试和事件重放保持确定性。 */
  readonly now?: () => Date;
  readonly createSparkId?: (update: WorkerStepUpdate) => string;
}

const hasOwn = (value: object, key: PropertyKey): boolean => Object.hasOwn(value, key);

function readPath(payload: Readonly<Record<string, unknown>>, path: string): unknown {
  // 精确键优先，因而 payload 同时含有 "a.b" 字面键和 a.b 嵌套值时，结果
  // 不依赖对象遍历顺序。没有精确键时才按嵌套路径读取。
  if (hasOwn(payload, path)) {
    return payload[path];
  }

  const segments = path
    .replaceAll(
      /\[\s*(?:"([^"]+)"|'([^']+)'|(\d+))\s*\]/g,
      (_match, double: string, single: string, index: string) => {
        const segment = double ?? single ?? index;
        return `.${segment}`;
      },
    )
    .split(".")
    .filter((segment) => segment.length > 0);

  let current: unknown = payload;
  for (const segment of segments) {
    if ((typeof current !== "object" && typeof current !== "function") || current === null) {
      return undefined;
    }
    if (!hasOwn(current, segment)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** 对对象键排序，保证同一 payload 的 slot 文本不受属性插入顺序影响。 */
function stableJson(value: unknown): string | undefined {
  const ancestors = new WeakSet<object>();

  const normalize = (input: unknown): unknown => {
    if (input === null || typeof input === "string" || typeof input === "boolean") {
      return input;
    }
    if (typeof input === "number") {
      return Number.isFinite(input) ? input : String(input);
    }
    if (typeof input === "bigint") {
      return input.toString();
    }
    if (input instanceof Uint8Array) {
      return Array.from(input);
    }
    if (Array.isArray(input)) {
      if (ancestors.has(input)) {
        return "[Circular]";
      }
      ancestors.add(input);
      const result = input.map((item) => normalize(item) ?? null);
      ancestors.delete(input);
      return result;
    }
    if (typeof input === "object" && input !== null) {
      if (ancestors.has(input)) {
        return "[Circular]";
      }
      ancestors.add(input);
      const source = input as Record<string, unknown>;
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        const normalized = normalize(source[key]);
        if (
          normalized !== undefined &&
          typeof normalized !== "function" &&
          typeof normalized !== "symbol"
        ) {
          Object.defineProperty(result, key, {
            value: normalized,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
      ancestors.delete(input);
      return result;
    }
    return undefined;
  };

  if (typeof value === "string") {
    return value;
  }
  const normalized = normalize(value);
  if (normalized === undefined) {
    return undefined;
  }
  if (typeof normalized === "string") {
    return normalized;
  }
  return JSON.stringify(normalized);
}

/**
 * 不引入模型 tokenizer 的保守预算：ASCII 按约 1/4 token，其他 Unicode
 * 码点按 1 token。预算按码点而不是 UTF-16 code unit 消耗，不切断 emoji。
 */
export function limitSummary(summary: string, maxSummaryTokens: number): string {
  const normalized = summary.trim();
  let remaining = Math.max(1, Math.floor(maxSummaryTokens * 4));
  let end = 0;

  for (const character of normalized) {
    const codePoint = character.codePointAt(0) ?? 0;
    const cost = codePoint <= 0x7f ? 1 : 4;
    if (cost > remaining) {
      break;
    }
    remaining -= cost;
    end += character.length;
  }

  return normalized.slice(0, end);
}

/** 硬字符截断的固定后缀；前端与测试都据此识别“内容未完整”。 */
export const TRUNCATION_SUFFIX = "…（已截断）";

const DATA_URL_SOURCE =
  "data:[a-zA-Z0-9][\\w.+-]*\\/[\\w.+-]+;base64,[A-Za-z0-9+/=]+(?:\\s+[A-Za-z0-9+/=]+)*";
const LONG_BASE64_SOURCE = "(?:[A-Za-z0-9+/]{4}){64,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?";
const HTML_BLOCK_SOURCE = "<(script|style)\\b[^>]*>[\\s\\S]*?<\\/\\1>";
const HTML_TAG_SOURCE = "<\\/?[a-zA-Z][^>]{0,400}>";
const LOCAL_ARTIFACT_URL_PATTERN = /^\/api\/artifacts\/[A-Za-z0-9_-]+$/u;

/**
 * 写入 MindState 之前的清洗：剔除 Base64 残留串与大段 HTML 标签。
 *
 * 社区 MCP 常把 data URL、整页 HTML 或超长 Base64 直接塞进文本；这些内容既不能
 * 当事实，也会把下一轮 Talker 的 Prefill 撑爆，因此在这里统一去掉。
 */
export function sanitizeProjectedText(text: string): string {
  return text
    .replace(new RegExp(HTML_BLOCK_SOURCE, "giu"), " ")
    .replace(new RegExp(HTML_TAG_SOURCE, "gu"), " ")
    .replace(new RegExp(DATA_URL_SOURCE, "gu"), " ")
    .replace(new RegExp(LONG_BASE64_SOURCE, "gu"), " ")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** 按 Unicode 码点硬截断；超长时以固定后缀收尾，绝不在代理对中间切开。 */
export function truncateChars(text: string, maxChars: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxChars) return text;
  return `${characters.slice(0, Math.max(0, maxChars)).join("")}${TRUNCATION_SUFFIX}`;
}

/**
 * Spark 卡片只会渲染同源产物或 https 图片；其他协议（javascript:、data:、http:）
 * 一律丢弃，避免把第三方返回的任意链接直接塞进前端。
 */
export function isAllowedArtifactUrl(url: string): boolean {
  if (LOCAL_ARTIFACT_URL_PATTERN.test(url)) return true;
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function copyRule(rule: ProjectionRule): ProjectionRule {
  return {
    ...rule,
    passthroughFields: [...rule.passthroughFields],
  };
}

function isProjectionRule(value: CapabilityManifestItem | ProjectionRule): value is ProjectionRule {
  return !("projectionRule" in value);
}

export class DefaultResultProjector implements ResultProjector {
  readonly #rule: ProjectionRule;
  readonly #now: () => Date;
  readonly #createSparkId: (update: WorkerStepUpdate) => string;

  public constructor(
    specOrRule: CapabilityManifestItem | ProjectionRule,
    options: DefaultResultProjectorOptions = {},
  ) {
    this.#rule = copyRule(isProjectionRule(specOrRule) ? specOrRule : specOrRule.projectionRule);
    this.#now = options.now ?? (() => new Date());
    this.#createSparkId =
      options.createSparkId ?? ((update) => `${update.capId}:${update.actionId}`);
  }

  /** 清洗 → token 预算 → 硬字符上限；投影出的每条线索都必须是精简可读文本。 */
  #summarize(summary: string): string {
    const cleaned = sanitizeProjectedText(summary);
    const tokenLimited = limitSummary(cleaned, this.#rule.maxSummaryTokens);
    return truncateChars(tokenLimited, this.#rule.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS);
  }

  public projectToFacts(update: WorkerStepUpdate): {
    facts: readonly string[];
    passthroughSlots: Readonly<Record<string, string>>;
  } {
    if (update.status !== "DONE") {
      return { facts: Object.freeze([]), passthroughSlots: Object.freeze({}) };
    }

    const summary = this.#summarize(update.summary);
    const facts =
      this.#rule.targetSlot === "verified_facts" && summary.length > 0
        ? Object.freeze([summary])
        : Object.freeze([]);
    const slots: Record<string, string> = {};
    const payload = update.rawPayload;

    if (payload) {
      for (const path of this.#rule.passthroughFields) {
        if (path.length === 0 || hasOwn(slots, path)) {
          continue;
        }
        const text = stableJson(readPath(payload, path));
        if (text === undefined) {
          continue;
        }
        // defineProperty 也安全支持名为 __proto__ 的普通数据 slot，不会改写
        // 返回对象的原型。键严格使用 manifest 原文，跨 worker 保持稳定。
        Object.defineProperty(slots, path, {
          value: text,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }

    return { facts, passthroughSlots: Object.freeze(slots) };
  }

  public projectToSpark(update: WorkerStepUpdate, artifactUrl?: string): SparkItem | null {
    if (update.status !== "DONE" || this.#rule.targetSlot !== "pending_sparks") {
      return null;
    }

    const summary = this.#summarize(update.summary);
    if (summary.length === 0) {
      return null;
    }

    const embeddedArtifactUrl = update.rawPayload?.["artifactUrl"];
    const candidate =
      artifactUrl ??
      (this.#rule.storeArtifact && typeof embeddedArtifactUrl === "string"
        ? embeddedArtifactUrl
        : undefined);
    // 只有通过协议白名单的短链接才进入 Spark；其余一律不带 artifactUrl。
    const resolvedArtifactUrl =
      candidate !== undefined && isAllowedArtifactUrl(candidate) ? candidate : undefined;

    return {
      sparkId: this.#createSparkId(update),
      capId: update.capId,
      summary,
      urgency: "OPPORTUNISTIC",
      ...(resolvedArtifactUrl !== undefined ? { artifactUrl: resolvedArtifactUrl } : {}),
      createdAt: this.#now().toISOString(),
    };
  }
}

/** 简短别名，便于调用方按文件名查找默认实现。 */
export { DefaultResultProjector as DefaultProjector };
