import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_V2_CARD_PATH,
  describeStyleCard,
  loadStyleCardFromFile,
  parseStyleCardBuffer,
  type CharacterCardMetadata,
} from "@chorus-bot/ext-style-pipeline";
import type { ExtensionProcessSpec, ExtensionSupervisor } from "@chorus-bot/kernel";

const SUPPORTED_CARD_EXTENSIONS = new Set([".json", ".png", ".yaml", ".yml"]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export interface ManagedCharacterCardItem {
  readonly id: string;
  readonly filename: string;
  readonly source: "builtin" | "uploaded";
  readonly active: boolean;
  readonly metadata: CharacterCardMetadata;
}

export interface CharacterCardListResponse {
  readonly activeCardId: string | null;
  readonly activeCard: ManagedCharacterCardItem | null;
  readonly cards: readonly ManagedCharacterCardItem[];
}

export type ActivateCharacterCardInput =
  | {
      readonly mode: "select";
      readonly cardId: string;
    }
  | {
      readonly mode: "upload";
      readonly filename: string;
      readonly bytes: Uint8Array;
    };

export interface ActivateCharacterCardOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly error?: string;
  readonly activeCardId?: string;
  readonly activeCard?: ManagedCharacterCardItem;
  readonly hotSwapped?: boolean;
  readonly buildRef?: string;
  readonly cards?: readonly ManagedCharacterCardItem[];
}

export interface CharacterCardManagerOptions {
  readonly builtinDirectory?: string;
  readonly uploadDirectory: string;
  readonly extensions: ExtensionSupervisor;
  readonly styleExtensionSpec?: ExtensionProcessSpec;
  readonly initialCardPath?: string;
  readonly onError?: (error: unknown) => void;
}

function sanitizeCardFilename(rawName: string): string {
  const base = path.basename(rawName.trim());
  const ext = path.extname(base).toLowerCase();
  if (!SUPPORTED_CARD_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的角色卡文件扩展名 "${ext || "(无)"}"，仅允许 .json / .png / .yaml`);
  }
  const stem = base
    .slice(0, base.length - ext.length)
    .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64);
  if (stem.length === 0) {
    throw new Error("角色卡文件名无效");
  }
  return `${stem}${ext}`;
}

function buildSlug(cardId: string): string {
  return (
    cardId
      .replace(/[^A-Za-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 32) || "card"
  );
}

/**
 * 角色卡目录发现、上传校验与零重启热切管理器。
 *
 * 工作方式：
 * 1. 扫描内置卡片目录（`extensions/style-pipeline/cards/`）与用户上传目录（`<dataDir>/character-cards/`），
 *    统一解析 `.json` / `.png` / `.yaml` 元数据供 `GET /api/extensions/cards` 展示；
 * 2. 切换或上传角色卡时，先经 `parseStyleCardBuffer` 完成 Zod / PNG 块严格校验，
 *    校验通过后再通过 `ExtensionSupervisor.hotSwap("style-pipeline", ...)` 影子启动新版外挂子进程、
 *    跑通 `sys.hello` + 冒烟包后原子切流并排空旧实例——全程无需重启 Ring 0 核心。
 */
export class CharacterCardManager {
  readonly #builtinDir: string;
  readonly #uploadDir: string;
  readonly #extensions: ExtensionSupervisor;
  readonly #styleSpec: ExtensionProcessSpec | undefined;
  readonly #onError: (error: unknown) => void;
  #activeCardId: string | null;
  #activeCardPath: string | null;
  #swapSequence = 0;

  public constructor(options: CharacterCardManagerOptions) {
    this.#builtinDir = options.builtinDirectory ?? path.dirname(DEFAULT_V2_CARD_PATH);
    this.#uploadDir = options.uploadDirectory;
    this.#extensions = options.extensions;
    this.#styleSpec = options.styleExtensionSpec;
    this.#onError = options.onError ?? (() => undefined);

    const initialPath =
      options.initialCardPath ??
      options.styleExtensionSpec?.env?.["CHORUS_CHARACTER_CARD_PATH"] ??
      (existsSync(DEFAULT_V2_CARD_PATH) ? DEFAULT_V2_CARD_PATH : undefined);

    if (initialPath !== undefined && existsSync(initialPath)) {
      this.#activeCardPath = path.resolve(initialPath);
      this.#activeCardId = this.#resolveIdForPath(this.#activeCardPath);
    } else {
      this.#activeCardPath = null;
      this.#activeCardId = null;
    }
  }

  public get activeCardId(): string | null {
    return this.#activeCardId;
  }

  public get activeCardPath(): string | null {
    return this.#activeCardPath;
  }

  public async listCards(): Promise<CharacterCardListResponse> {
    const builtinEntries = await this.#scanDirectory(this.#builtinDir, "builtin");
    const uploadedEntries = await this.#scanDirectory(this.#uploadDir, "uploaded");
    const cards = [...builtinEntries, ...uploadedEntries];
    const activeCard = cards.find((item) => item.active) ?? null;
    return {
      activeCardId: activeCard?.id ?? this.#activeCardId,
      activeCard,
      cards,
    };
  }

  public async activateCard(
    input: ActivateCharacterCardInput,
  ): Promise<ActivateCharacterCardOutcome> {
    let targetPath: string;
    let targetCardId: string;

    if (input.mode === "upload") {
      if (input.bytes.byteLength === 0) {
        return { ok: false, status: 400, error: "上传的角色卡内容不能为空" };
      }
      if (input.bytes.byteLength > MAX_UPLOAD_BYTES) {
        return { ok: false, status: 400, error: "角色卡文件大小超过 10MB 上限" };
      }

      let safeName: string;
      try {
        safeName = sanitizeCardFilename(input.filename);
        // 落盘与热切前先做严格协议与 PNG/JSON/YAML 校验，防止非法卡片污染目录或打断运行态。
        parseStyleCardBuffer(input.bytes, safeName);
      } catch (error: unknown) {
        return {
          ok: false,
          status: 422,
          error: `角色卡校验失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }

      await mkdir(this.#uploadDir, { recursive: true });
      targetPath = path.resolve(this.#uploadDir, safeName);
      await writeFile(targetPath, input.bytes);
      targetCardId = `uploaded:${safeName}`;
    } else {
      const resolved = this.#resolvePathForCardId(input.cardId);
      if (resolved === null || !existsSync(resolved)) {
        return { ok: false, status: 404, error: `未找到指定角色卡：${input.cardId}` };
      }
      try {
        await loadStyleCardFromFile(resolved);
      } catch (error: unknown) {
        return {
          ok: false,
          status: 422,
          error: `角色卡解析失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      targetPath = resolved;
      targetCardId = input.cardId;
    }

    let hotSwapped = false;
    let buildRef: string | undefined;

    const styleRunning = this.#extensions
      .snapshots()
      .some((snap) => snap.extensionId === "style-pipeline");

    if (styleRunning && this.#styleSpec !== undefined) {
      this.#swapSequence += 1;
      const nextBuildRef = `style-pipeline@card-${buildSlug(targetCardId)}-${this.#swapSequence}`;
      const swap = await this.#extensions.hotSwap("style-pipeline", {
        ...this.#styleSpec,
        buildRef: nextBuildRef,
        env: {
          ...this.#styleSpec.env,
          CHORUS_EXT_BUILD_REF: nextBuildRef,
          CHORUS_CHARACTER_CARD_PATH: targetPath,
        },
      });
      if (!swap.ok) {
        return {
          ok: false,
          status: 502,
          error: `热切换 style-pipeline 失败，已保留原角色卡：${swap.error ?? "unknown error"}`,
        };
      }
      hotSwapped = true;
      buildRef = swap.buildRef;
    }

    this.#activeCardPath = targetPath;
    this.#activeCardId = targetCardId;

    const listed = await this.listCards();
    const activeCard = listed.cards.find((item) => item.id === targetCardId) ?? listed.activeCard;

    return {
      ok: true,
      status: 200,
      activeCardId: targetCardId,
      ...(activeCard === null ? {} : { activeCard }),
      hotSwapped,
      ...(buildRef === undefined ? {} : { buildRef }),
      cards: listed.cards,
    };
  }

  #resolveIdForPath(absPath: string): string {
    const resolvedBuiltin = path.resolve(this.#builtinDir);
    const resolvedUpload = path.resolve(this.#uploadDir);
    if (absPath.startsWith(`${resolvedBuiltin}${path.sep}`)) {
      return `builtin:${path.basename(absPath)}`;
    }
    if (absPath.startsWith(`${resolvedUpload}${path.sep}`)) {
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
      this.#onError(error);
      return [];
    }

    const items: ManagedCharacterCardItem[] = [];
    for (const filename of entries.sort()) {
      const ext = path.extname(filename).toLowerCase();
      if (!SUPPORTED_CARD_EXTENSIONS.has(ext)) continue;
      const absPath = path.resolve(dir, filename);
      try {
        const loaded = await loadStyleCardFromFile(absPath);
        const id = `${source}:${filename}`;
        items.push({
          id,
          filename,
          source,
          active: this.#activeCardPath !== null && path.resolve(this.#activeCardPath) === absPath,
          metadata: describeStyleCard(loaded),
        });
      } catch (error: unknown) {
        this.#onError(error);
      }
    }
    return items;
  }
}
