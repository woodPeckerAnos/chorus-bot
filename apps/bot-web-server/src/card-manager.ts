import type {
  CardListResult,
  CharacterCardMetadata,
  ManagedCharacterCardItem,
} from "@chorus-bot/contracts";
import { ExtensionCallError, type Ring0Gateway } from "@chorus-bot/kernel";

export type { CharacterCardMetadata, ManagedCharacterCardItem };
export type CharacterCardListResponse = CardListResult;

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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
  readonly errorCode?: string;
  readonly activeCardId?: string;
  readonly activeCard?: ManagedCharacterCardItem;
  readonly hotSwapped?: boolean;
  readonly cards?: readonly ManagedCharacterCardItem[];
}

export interface CharacterCardManagerOptions {
  readonly gateway: Ring0Gateway;
  readonly initialActiveCardId?: string;
}

function mapControlErrorToStatus(error: unknown): {
  readonly status: number;
  readonly code: string;
  readonly message: string;
} {
  if (error instanceof ExtensionCallError) {
    if (error.code === "SCHEMA_INVALID" || error.code === "INVALID_ARGUMENT") {
      return { status: 422, code: error.code, message: error.message };
    }
    if (error.code === "NOT_FOUND") {
      return { status: 404, code: error.code, message: error.message };
    }
    if (error.code === "EXTENSION_UNAVAILABLE") {
      return { status: 503, code: error.code, message: error.message };
    }
    return { status: 502, code: error.code, message: error.message };
  }
  return {
    status: 502,
    code: "IPC_ERROR",
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * 宿主侧纯 IPC 角色卡委托器（严禁直接引用任何 `extensions/*` 或外层解析库）。
 *
 * 隔离不变量：
 * 1. 所有卡片目录扫描、PNG `ccv3`/`chara` 提取、Zod 校验与落盘全部通过 Ring 0 IPC
 *    （`card.list` / `card.activate`）委托给 `style-pipeline` 子进程完成；
 * 2. 宿主内存中仅保存已确认的 `activeCardId` Opaque 字符串，并在每轮 `hook.decorate_prompt` 透传，
 *    确保子进程崩溃重启或金丝雀回滚后依然恢复该激活卡片，绝不静默退回默认卡。
 */
export class CharacterCardManager {
  readonly #gateway: Ring0Gateway;
  #activeCardId: string | null;
  #activeCard: ManagedCharacterCardItem | null = null;

  public constructor(options: CharacterCardManagerOptions) {
    this.#gateway = options.gateway;
    this.#activeCardId = options.initialActiveCardId ?? null;
  }

  public get activeCardId(): string | null {
    return this.#activeCardId;
  }

  public get activeCard(): ManagedCharacterCardItem | null {
    return this.#activeCard;
  }

  /** 返回当前激活角色卡文件名（优先读最近同步的元数据，回退从 cardId 前缀推导）。 */
  public get activeCardFilename(): string | null {
    if (this.#activeCard !== null) return this.#activeCard.filename;
    if (this.#activeCardId === null) return null;
    const colon = this.#activeCardId.indexOf(":");
    return colon >= 0 ? this.#activeCardId.slice(colon + 1) : this.#activeCardId;
  }

  public async listCards(): Promise<CharacterCardListResponse> {
    try {
      const result = await this.#gateway.listCharacterCards(
        this.#activeCardId === null ? {} : { activeCardId: this.#activeCardId },
      );
      if (this.#activeCardId === null && result.activeCardId !== null) {
        this.#activeCardId = result.activeCardId;
      }
      if (result.activeCard !== null) {
        this.#activeCard = result.activeCard;
      }
      return result;
    } catch (error: unknown) {
      if (error instanceof ExtensionCallError && error.code === "EXTENSION_UNAVAILABLE") {
        return {
          activeCardId: this.#activeCardId,
          activeCard: null,
          cards: [],
        };
      }
      throw error;
    }
  }

  public async activateCard(
    input: ActivateCharacterCardInput,
  ): Promise<ActivateCharacterCardOutcome> {
    if (input.mode === "upload") {
      if (input.bytes.byteLength === 0) {
        return {
          ok: false,
          status: 400,
          errorCode: "SCHEMA_INVALID",
          error: "上传的角色卡内容不能为空",
        };
      }
      if (input.bytes.byteLength > MAX_UPLOAD_BYTES) {
        return {
          ok: false,
          status: 400,
          errorCode: "SCHEMA_INVALID",
          error: "角色卡文件大小超过 10MB 上限",
        };
      }
    }

    try {
      const result =
        input.mode === "select"
          ? await this.#gateway.activateCharacterCard({ cardId: input.cardId })
          : await this.#gateway.activateCharacterCard({
              filename: input.filename,
              contentBase64: Buffer.from(input.bytes).toString("base64"),
            });

      this.#activeCardId = result.activeCardId;
      this.#activeCard = result.activeCard;
      return {
        ok: true,
        status: 200,
        activeCardId: result.activeCardId,
        activeCard: result.activeCard,
        hotSwapped: true,
        cards: result.cards,
      };
    } catch (error: unknown) {
      const mapped = mapControlErrorToStatus(error);
      return {
        ok: false,
        status: mapped.status,
        errorCode: mapped.code,
        error: mapped.message,
      };
    }
  }
}
