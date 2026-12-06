import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  ArtifactStore,
  LocalArtifactStoreOptions,
  SaveArtifactInput,
  StoredArtifact,
} from "./interfaces.js";

const DEFAULT_PUBLIC_BASE_URL = "/artifacts";
const FALLBACK_FILE_NAME = "artifact.bin";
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

function sanitizeSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    throw new TypeError("Artifact sessionId must not be empty");
  }

  return sanitizeArtifactFileName(sessionId);
}

function defaultFileName(mimeType: string): string {
  if (typeof mimeType !== "string" || mimeType.trim().length === 0) {
    throw new TypeError("Artifact mimeType must not be empty");
  }

  const normalizedMimeType = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  const extension = normalizedMimeType === undefined
    ? undefined
    : MIME_EXTENSIONS[normalizedMimeType];
  return extension === undefined ? FALLBACK_FILE_NAME : `artifact${extension}`;
}

function joinPublicUrl(
  baseUrl: string,
  sessionDirectory: string,
  storedFileName: string,
): string {
  const normalizedBase = baseUrl.replace(/\/+$/g, "");
  return `${normalizedBase}/${sessionDirectory}/${storedFileName}`;
}

/** 将 bytes 保存到本地目录，并返回随机 artifactId 与公开 URL 的映射。 */
export class LocalArtifactStore implements ArtifactStore {
  readonly #directory: string;
  readonly #publicBaseUrl: string;

  public constructor(options: LocalArtifactStoreOptions) {
    if (options.directory.trim().length === 0) {
      throw new TypeError("Artifact directory must not be empty");
    }

    this.#directory = path.resolve(options.directory);
    this.#publicBaseUrl = options.publicBaseUrl ?? DEFAULT_PUBLIC_BASE_URL;
  }

  public async save(input: SaveArtifactInput): Promise<StoredArtifact> {
    if (!(input.bytes instanceof Uint8Array)) {
      throw new TypeError("Artifact bytes must be a Uint8Array");
    }

    const artifactId = randomUUID();
    const sessionDirectory = sanitizeSessionId(input.sessionId);
    const fileName = sanitizeArtifactFileName(
      input.filenameHint ?? defaultFileName(input.mimeType),
    );
    const storedFileName = `${artifactId}-${fileName}`;
    const directory = path.join(this.#directory, sessionDirectory);
    const filePath = path.join(directory, storedFileName);

    await mkdir(directory, { recursive: true });
    // wx 防止极端情况下 id 碰撞时静默覆盖既有 artifact。
    await writeFile(filePath, input.bytes, { flag: "wx" });

    return {
      artifactId,
      url: joinPublicUrl(
        this.#publicBaseUrl,
        sessionDirectory,
        storedFileName,
      ),
    };
  }
}
