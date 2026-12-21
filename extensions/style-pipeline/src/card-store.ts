import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CardActivateParamsSchema,
  CardListParamsSchema,
  IpcHandlerError,
  type CardActivateResult,
  type CardListResult,
  type ManagedCharacterCardItem,
} from "@chorus-bot/contracts";
import {
  DEFAULT_CHARACTER_CARD,
  DEFAULT_V2_CARD_PATH,
  describeStyleCard,
  loadDefaultStyleCard,
  loadStyleCardFromFile,
  parseStyleCardBuffer,
  type StyleCard,
} from "./character-card.js";

const SUPPORTED_CARD_EXTENSIONS = new Set([".json", ".png", ".yaml", ".yml"]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

function sanitizeCardFilename(rawName: string): string {
  const base = path.basename(rawName.trim());
  const ext = path.extname(base).toLowerCase();
  if (!SUPPORTED_CARD_EXTENSIONS.has(ext)) {
    throw new IpcHandlerError(
      "SCHEMA_INVALID",
      `不支持的角色卡文件扩展名 "${ext || "(无)"}"，仅允许 .json / .png / .yaml`,
      { retryable: false },
    );
  }
  const stem = base
    .slice(0, base.length - ext.length)
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (stem.length === 0) {
    throw new IpcHandlerError("SCHEMA_INVALID", "角色卡文件名无效", { retryable: false });
  }
  return `${stem}${ext}`;
}

export interface CharacterCardStoreOptions {
  readonly builtinDirectory?: string;
  readonly uploadDirectory?: string;
  readonly initialCardPath?: string;
}

/**
 * `style-pipeline` 子进程内部自治的角色卡仓库与热缓存。
 *
 * 架构职责（彻底隔离宿主与外层解析逻辑）：
 * 1. 所有 `.json` / `.png`（ccv3 / chara）/ `.yaml` 角色卡扫描、校验、上传落盘均在子进程内闭环完成；
 * 2. `card.activate` 成功后立即原子刷新进程内 `#activeCardId`、`#activeCard` 与 mtime 缓存，杜绝假热切；
 * 3. `hook.decorate_prompt` 优先按宿主透传的 `activeCardId` 定位并缓存卡片，即使子进程崩溃重建或金丝雀回滚，
 *    依然能从持久化目录无缝恢复用户激活的角色卡，不会静默回退默认卡。
 */
export class CharacterCardStore {
  readonly #builtinDir: string;
  readonly #uploadDir: string;
  readonly #initialCardPath: string | undefined;
  readonly #cacheById = new Map<string, { readonly mtimeMs: number; readonly card: StyleCard }>();
  #activeCardId: string;
  #activeCard: StyleCard;

  public constructor(options: CharacterCardStoreOptions = {}) {
    this.#builtinDir = path.resolve(
      options.builtinDirectory ??
        process.env.CHORUS_BUILTIN_CARDS_DIR ??
        path.dirname(DEFAULT_V2_CARD_PATH),
    );
    this.#uploadDir = path.resolve(
      options.uploadDirectory ??
        process.env.CHORUS_CHARACTER_CARDS_DIR ??
        path.join(this.#builtinDir, ".uploaded"),
    );
    this.#initialCardPath = options.initialCardPath ?? process.env.CHORUS_CHARACTER_CARD_PATH;
    this.#activeCardId = "builtin:default.v2.json";
    this.#activeCard = {
      format: "legacy_yaml",
      sourceFormat: "yaml",
      card: DEFAULT_CHARACTER_CARD,
    };
  }

  public get activeCardId(): string {
    return this.#activeCardId;
  }

  public get activeCard(): StyleCard {
    return this.#activeCard;
  }

  public async init(): Promise<void> {
    if (this.#initialCardPath !== undefined && this.#initialCardPath.trim().length > 0) {
      const absPath = path.resolve(this.#initialCardPath.trim());
      try {
        const loaded = await loadStyleCardFromFile(absPath);
        const info = await stat(absPath);
        this.#activeCard = loaded;
        this.#activeCardId = this.#resolveIdForPath(absPath);
        this.#cacheById.set(this.#activeCardId, { mtimeMs: info.mtimeMs, card: loaded });
        return;
      } catch (error: unknown) {
        process.stderr.write(
          `[style-pipeline] failed to load initial card at "${absPath}", falling back to default.v2.json: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      }
    }

    try {
      const loaded = await loadDefaultStyleCard();
      this.#activeCard = loaded;
      this.#activeCardId = "builtin:default.v2.json";
      if (existsSync(DEFAULT_V2_CARD_PATH)) {
        const info = await stat(DEFAULT_V2_CARD_PATH);
        this.#cacheById.set(this.#activeCardId, { mtimeMs: info.mtimeMs, card: loaded });
      }
    } catch (error: unknown) {
      process.stderr.write(
        `[style-pipeline] failed to load default.v2.json, using in-memory fallback card: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
    }
  }

  /** IPC `card.list`：扫描内置与上传目录，返回全部合法角色卡元数据与当前激活状态。 */
  public async listCards(rawParams?: unknown): Promise<CardListResult> {
    const parsed = CardListParamsSchema.safeParse(rawParams ?? {});
    const requestedActiveId = parsed.success ? parsed.data.activeCardId : undefined;
    if (requestedActiveId !== undefined && requestedActiveId !== this.#activeCardId) {
      // 若宿主明确告知了最新 activeCardId（例如子进程重启后），同步对齐本子进程激活态。
      await this.#tryLoadAndActivateById(requestedActiveId);
    }

    const builtinItems = await this.#scanDirectory(this.#builtinDir, "builtin");
    const uploadedItems = await this.#scanDirectory(this.#uploadDir, "uploaded");
    const cards = [...builtinItems, ...uploadedItems];
    const activeCard = cards.find((item) => item.active) ?? null;

    return {
      activeCardId: activeCard?.id ?? this.#activeCardId,
      activeCard,
      cards,
    };
  }

  /**
   * IPC `card.activate`：
   * - 按既有 `cardId` 切换，或接收 `{ filename, contentBase64 }` 由子进程校验并落盘激活；
   * - 非法结构、损坏 PNG、缺少 ccv3/chara 块等一律抛 `SCHEMA_INVALID` 错误，绝不崩溃子进程。
   */
  public async activateCard(rawParams: unknown): Promise<CardActivateResult> {
    const parsedInput = CardActivateParamsSchema.safeParse(rawParams);
    if (!parsedInput.success) {
      throw new IpcHandlerError(
        "SCHEMA_INVALID",
        `card.activate 入参校验失败：${parsedInput.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("；")}`,
        { retryable: false },
      );
    }

    const input = parsedInput.data;
    let targetCardId: string;
    let loadedCard: StyleCard;
    let mtimeMs: number;

    if ("cardId" in input) {
      const targetPath = this.#resolvePathForCardId(input.cardId);
      if (targetPath === null || !existsSync(targetPath)) {
        throw new IpcHandlerError("NOT_FOUND", `未找到指定角色卡：${input.cardId}`, {
          retryable: false,
        });
      }
      try {
        loadedCard = await loadStyleCardFromFile(targetPath);
        mtimeMs = (await stat(targetPath)).mtimeMs;
      } catch (error: unknown) {
        throw new IpcHandlerError(
          "SCHEMA_INVALID",
          `角色卡解析失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: false },
        );
      }
      targetCardId = input.cardId;
    } else {
      const safeName = sanitizeCardFilename(input.filename);
      const bytes = Buffer.from(input.contentBase64, "base64");
      if (bytes.byteLength === 0) {
        throw new IpcHandlerError("SCHEMA_INVALID", "上传的角色卡内容不能为空", {
          retryable: false,
        });
      }
      if (bytes.byteLength > MAX_UPLOAD_BYTES) {
        throw new IpcHandlerError("SCHEMA_INVALID", "角色卡文件大小超过 10MB 上限", {
          retryable: false,
        });
      }

      try {
        // 先完成 PNG 块提取 / YAML / JSON + Zod 严格校验，失败时绝不写盘也不改当前激活态。
        loadedCard = parseStyleCardBuffer(bytes, safeName);
      } catch (error: unknown) {
        throw new IpcHandlerError(
          "SCHEMA_INVALID",
          `角色卡校验失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: false },
        );
      }

      await mkdir(this.#uploadDir, { recursive: true });
      const targetPath = path.resolve(this.#uploadDir, safeName);
      await writeFile(targetPath, bytes);
      mtimeMs = (await stat(targetPath)).mtimeMs;
      targetCardId = `uploaded:${safeName}`;
    }

    // 立即原子刷新进程内激活态与缓存，杜绝假热切。
    this.#activeCardId = targetCardId;
    this.#activeCard = loadedCard;
    this.#putCache(targetCardId, mtimeMs, loadedCard);

    const listed = await this.listCards();
    const activeCard = listed.cards.find((item) => item.id === targetCardId);
    if (activeCard === undefined) {
      throw new IpcHandlerError("SCHEMA_INVALID", `角色卡 "${targetCardId}" 落盘后读取失败`, {
        retryable: false,
      });
    }

    return {
      activeCardId: targetCardId,
      activeCard,
      cards: listed.cards,
    };
  }

  /**
   * 为 `hook.decorate_prompt` 解析生效角色卡：
   * 优先尊重宿主传入的 `activeCardId`（确保子进程强杀重建/金丝雀回滚后不退回默认卡）。
   */
  public async resolveForDecorate(activeCardId?: string): Promise<StyleCard> {
    const normalizedId = activeCardId?.trim();
    if (normalizedId !== undefined && normalizedId.length > 0) {
      if (normalizedId === this.#activeCardId) {
        return this.#activeCard;
      }
      const restored = await this.#tryLoadAndActivateById(normalizedId);
      if (restored !== null) {
        return restored;
      }
    }
    return this.#activeCard;
  }

  async #tryLoadAndActivateById(cardId: string): Promise<StyleCard | null> {
    const absPath = this.#resolvePathForCardId(cardId);
    if (absPath === null || !existsSync(absPath)) {
      return null;
    }
    try {
      const info = await stat(absPath);
      const cached = this.#cacheById.get(cardId);
      if (cached !== undefined && cached.mtimeMs === info.mtimeMs) {
        this.#activeCardId = cardId;
        this.#activeCard = cached.card;
        return cached.card;
      }
      const loaded = await loadStyleCardFromFile(absPath);
      this.#putCache(cardId, info.mtimeMs, loaded);
      this.#activeCardId = cardId;
      this.#activeCard = loaded;
      return loaded;
    } catch (error: unknown) {
      process.stderr.write(
        `[style-pipeline] failed to restore activeCardId "${cardId}": ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return null;
    }
  }

  #putCache(cardId: string, mtimeMs: number, card: StyleCard): void {
    if (this.#cacheById.size >= 32) {
      const oldest = this.#cacheById.keys().next().value;
      if (oldest !== undefined) this.#cacheById.delete(oldest);
    }
    this.#cacheById.set(cardId, { mtimeMs, card });
  }

  #resolveIdForPath(absPath: string): string {
    if (absPath.startsWith(`${this.#builtinDir}${path.sep}`)) {
      return `builtin:${path.basename(absPath)}`;
    }
    if (absPath.startsWith(`${this.#uploadDir}${path.sep}`)) {
      return `uploaded:${path.basename(absPath)}`;
    }
    return `custom:${path.basename(absPath)}`;
  }

  #resolvePathForCardId(cardId: string): string | null {
    const separator = cardId.indexOf(":");
    if (separator <= 0) return null;
    const prefix = cardId.slice(0, separator);
    const filename = cardId.slice(separator + 1);
    if (filename.length === 0 || filename !== path.basename(filename)) {
      return null;
    }
    const ext = path.extname(filename).toLowerCase();
    if (!SUPPORTED_CARD_EXTENSIONS.has(ext)) return null;

    if (prefix === "builtin") {
      return path.resolve(this.#builtinDir, filename);
    }
    if (prefix === "uploaded") {
      return path.resolve(this.#uploadDir, filename);
    }
    return null;
  }

  async #scanDirectory(
    dir: string,
    source: "builtin" | "uploaded",
  ): Promise<ManagedCharacterCardItem[]> {
    if (!existsSync(dir)) return [];
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (error: unknown) {
      process.stderr.write(
        `[style-pipeline] failed to read cards directory "${dir}": ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      return [];
    }

    const items: ManagedCharacterCardItem[] = [];
    for (const filename of entries.sort()) {
      const ext = path.extname(filename).toLowerCase();
      if (!SUPPORTED_CARD_EXTENSIONS.has(ext)) continue;
      const absPath = path.resolve(dir, filename);
      try {
        const loaded = await loadStyleCardFromFile(absPath);
        const metadata = describeStyleCard(loaded);
        const id = `${source}:${filename}`;
        items.push({
          id,
          filename,
          source,
          active: id === this.#activeCardId,
          name: metadata.name,
          format: metadata.sourceFormat,
          tags: [...metadata.tags],
          metadata,
        });
      } catch (error: unknown) {
        process.stderr.write(
          `[style-pipeline] skipping unreadable card "${filename}": ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      }
    }
    return items;
  }
}
