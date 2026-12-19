import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ArtifactStore, SaveArtifactInput, StoredArtifact } from "./interfaces.js";
import {
  ARTIFACTS_INDEX_SQL,
  ARTIFACTS_TABLE_SQL,
  readTableColumnNames,
  SqliteDatabase,
} from "./sqlite-database.js";

const DEFAULT_PUBLIC_BASE_URL = "/api/artifacts";
const FALLBACK_FILE_NAME = "artifact.bin";
const FALLBACK_EXTENSION = ".bin";
const MAX_FILE_NAME_LENGTH = 128;

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/json": ".json",
  "application/pdf": ".pdf",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "text/plain": ".txt",
};

/**
 * artifactId 允许的字符集。
 *
 * id 会同时出现在文件路径和 URL 路径里，因此只放行不会改变路径语义的字符：
 * 没有点（挡掉 `..` 与隐藏文件）、没有斜杠（挡掉目录穿越）、没有空白与
 * 控制字符（挡掉截断与歧义）。
 */
export const SAFE_ARTIFACT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function isSafeArtifactId(id: unknown): boolean {
  return typeof id === "string" && SAFE_ARTIFACT_ID_PATTERN.test(id);
}

export interface LocalArtifactStoreOptions {
  /** 本地存储根目录；artifact 以扁平文件名直接落在该目录下。 */
  readonly directory: string;
  /** 产物索引所在数据库；由组合根统一打开与关闭。 */
  readonly database: SqliteDatabase;
  /** 公开 URL 前缀，默认 /api/artifacts。 */
  readonly publicBaseUrl?: string;
}

/**
 * 将外部名称压缩为单段、可移植的文件名。
 *
 * 返回值只包含 ASCII 字母、数字、点、下划线和连字符，因此既可以安全地
 * 拼接本地路径，也可以直接放入 URL 路径。随机 id 才是实际防碰撞机制，
 * 这里的清理只负责避免目录穿越、隐藏文件和歧义名称。
 */
export function sanitizeArtifactFileName(fileName: string): string {
  if (typeof fileName !== "string") {
    throw new TypeError("Artifact filenameHint must be a string");
  }

  // basename 只识别当前平台的分隔符；先统一分隔符可同时挡住 POSIX 和
  // Windows 风格的路径。NUL 与控制字符在后续白名单替换中也会被移除。
  const baseName = path.basename(fileName.replaceAll("\\", "/"));
  const withoutControls = Array.from(baseName)
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint > 0x1f && codePoint !== 0x7f;
    })
    .join("");
  const portable = withoutControls.replace(/[^A-Za-z0-9._-]/g, "_");
  const withoutHiddenPrefix = portable.replace(/^\.+/, "");
  const shortened = withoutHiddenPrefix.slice(0, MAX_FILE_NAME_LENGTH);
  const withoutTrailingDots = shortened.replace(/[. ]+$/g, "");

  return withoutTrailingDots.length > 0 && withoutTrailingDots !== ".."
    ? withoutTrailingDots
    : FALLBACK_FILE_NAME;
}

function requireNonEmpty(value: string, message: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(message);
  }
}

/**
 * 决定落盘扩展名：已知 mime 优先；未知 mime 退回 filenameHint（先消毒再取
 * 扩展名）；都没有时退回 .bin。扩展名只是给浏览器和文件管理器的提示，
 * 真正的内容类型以索引里记录的 mimeType 为准。
 */
function resolveExtension(mimeType: string, filenameHint: string | undefined): string {
  const normalizedMimeType = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  const mapped = normalizedMimeType === undefined ? undefined : MIME_EXTENSIONS[normalizedMimeType];
  if (mapped !== undefined) {
    return mapped;
  }

  if (filenameHint !== undefined) {
    const extension = path.extname(sanitizeArtifactFileName(filenameHint)).toLowerCase();
    if (extension.length > 1) {
      return extension;
    }
  }

  return FALLBACK_EXTENSION;
}

function readArtifactRow(value: unknown): { mimeType: string; filePath: string } {
  if (typeof value !== "object" || value === null) {
    throw new TypeError("Invalid SQLite artifacts row");
  }
  const row = value as Record<string, unknown>;
  if (typeof row.mime_type !== "string" || typeof row.file_path !== "string") {
    throw new TypeError("Invalid SQLite artifacts row values");
  }
  return { mimeType: row.mime_type, filePath: row.file_path };
}

function isFileNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * 解析索引里记录的文件名，并确认它仍然位于 directory 内。
 *
 * 索引也是数据：一旦 file_path 被写坏或被外部工具篡改，直接 path.join
 * 就会把读取带到目录之外。所以这里对解析结果做包含性检查，越界即报错，
 * 而不是“尽力而为”地读一个越界文件。
 */
function resolveInsideDirectory(directory: string, filePath: string): string {
  const resolved = path.resolve(directory, filePath);
  const relative = path.relative(directory, resolved);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Artifact file path "${filePath}" escapes the artifact directory`);
  }
  return resolved;
}

/**
 * 将 bytes 保存到本地目录，并返回随机 artifactId 与公开 URL 的映射。
 *
 * URL 只带 artifactId（`/api/artifacts/<id>`），不暴露文件名：同源页面可以
 * 直接渲染，文件扩展名与真实 mimeType 则由索引和读取端决定。
 */
export class LocalArtifactStore implements ArtifactStore {
  readonly #directory: string;
  readonly #database: SqliteDatabase;
  readonly #publicBaseUrl: string;

  public constructor(options: LocalArtifactStoreOptions) {
    requireNonEmpty(options.directory, "Artifact directory must not be empty");
    if (!(options.database instanceof SqliteDatabase)) {
      throw new TypeError("LocalArtifactStore requires a SqliteDatabase");
    }

    this.#directory = path.resolve(options.directory);
    this.#database = options.database;
    // 去掉结尾斜杠，拼接时统一成 <base>/<id>，避免出现 //。
    this.#publicBaseUrl = (options.publicBaseUrl ?? DEFAULT_PUBLIC_BASE_URL).replace(/\/+$/g, "");

    // 表已由 openChorusDatabase 建好时不再执行建表 DDL；索引语句本身幂等，
    // 始终补建，保证单表用法或手工建库的旧文件也有索引。
    if (readTableColumnNames(this.#database, "artifacts").length === 0) {
      this.#database.exec(ARTIFACTS_TABLE_SQL);
    }
    this.#database.exec(ARTIFACTS_INDEX_SQL);
  }

  public async save(input: SaveArtifactInput): Promise<StoredArtifact> {
    if (!(input.bytes instanceof Uint8Array)) {
      throw new TypeError("Artifact bytes must be a Uint8Array");
    }
    requireNonEmpty(input.sessionId, "Artifact sessionId must not be empty");
    requireNonEmpty(input.mimeType, "Artifact mimeType must not be empty");

    // UUID 只含十六进制与连字符，天然满足 SAFE_ARTIFACT_ID_PATTERN。
    const artifactId = randomUUID();
    const fileName = `${artifactId}${resolveExtension(input.mimeType, input.filenameHint)}`;
    const filePath = path.join(this.#directory, fileName);

    await mkdir(this.#directory, { recursive: true });
    // wx 防止极端情况下 id 碰撞时静默覆盖既有 artifact。
    await writeFile(filePath, input.bytes, { flag: "wx" });

    try {
      // file_path 只存相对 directory 的文件名：目录被整体搬迁时索引仍然有效，
      // 也避免把宿主机的绝对路径写进数据库。
      this.#database
        .prepare(`
        INSERT INTO artifacts (
          artifact_id, session_id, mime_type, file_path, byte_size, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `)
        .run(
          artifactId,
          input.sessionId,
          input.mimeType,
          fileName,
          input.bytes.byteLength,
          new Date().toISOString(),
        );
    } catch (error) {
      // 索引写失败会让这个文件永远读不到（read 只认索引），因此尽力删除，
      // 避免目录里堆积孤儿文件；删除失败不能覆盖真正的错误。
      await rm(filePath, { force: true }).catch(() => undefined);
      throw error;
    }

    return { artifactId, url: `${this.#publicBaseUrl}/${artifactId}` };
  }

  /**
   * 按 id 读回字节与真实 mimeType；没有索引或文件缺失时返回 null。
   *
   * id 先过安全字符集再碰数据库：这是路径穿越的第一道防线，即使索引被写坏
   * 也无法用 `../` 之类的 id 读到目录之外。
   */
  public async read(
    artifactId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | null> {
    if (!isSafeArtifactId(artifactId)) {
      throw new TypeError(`Unsafe artifact id: ${JSON.stringify(artifactId)}`);
    }

    const row = this.#database
      .prepare(`
      SELECT mime_type, file_path
      FROM artifacts
      WHERE artifact_id = ?
    `)
      .get(artifactId);
    if (row === undefined) {
      return null;
    }

    const { mimeType, filePath } = readArtifactRow(row);
    const resolved = resolveInsideDirectory(this.#directory, filePath);

    try {
      // readFile 返回的 Buffer 本身就是 Uint8Array；不复制，避免大产物
      // （音频、图片）平白多占一倍内存。
      const bytes = await readFile(resolved);
      return { bytes, mimeType };
    } catch (error) {
      // 文件被手工删掉属于可预期状态（索引还在、内容没了），按“查无此物”
      // 处理；权限、目录等其它错误必须抛出，不能伪装成 null。
      if (isFileNotFound(error)) {
        return null;
      }
      throw error;
    }
  }
}
