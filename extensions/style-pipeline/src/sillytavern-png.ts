/// <reference path="./png-chunks.d.ts" />
import { inflateSync } from "node:zlib";
import pngChunkText from "png-chunk-text";
import extractChunks from "png-chunks-extract";
import { parseSillyTavernCardJson, type SillyTavernCard } from "./sillytavern-card.js";

export interface ExtractedPngCardPayload {
  readonly chunkKeyword: "ccv3" | "chara";
  readonly chunkType: "tEXt" | "iTXt";
  readonly card: SillyTavernCard;
}

/**
 * 解码 PNG `iTXt` 块（RFC / PNG 1.2 规范）：
 * `keyword \0 compressionFlag(1B) compressionMethod(1B) languageTag \0 translatedKeyword \0 textBytes`
 * 当 `compressionFlag === 1` 且 `compressionMethod === 0` 时使用 zlib 解压 UTF-8 载荷。
 */
function decodePngITxtChunk(
  data: Uint8Array,
): { readonly keyword: string; readonly text: string } | null {
  const firstNull = data.indexOf(0);
  if (firstNull <= 0 || firstNull + 2 >= data.length) return null;

  const keyword = Buffer.from(data.subarray(0, firstNull)).toString("latin1");
  const compressionFlag = data[firstNull + 1];
  const compressionMethod = data[firstNull + 2];

  const langNull = data.indexOf(0, firstNull + 3);
  if (langNull === -1) return null;
  const translatedNull = data.indexOf(0, langNull + 1);
  if (translatedNull === -1) return null;

  const textSlice = data.subarray(translatedNull + 1);
  if (compressionFlag === 1) {
    if (compressionMethod !== 0) return null;
    const inflated = inflateSync(textSlice);
    return { keyword, text: inflated.toString("utf8") };
  }
  return { keyword, text: Buffer.from(textSlice).toString("utf8") };
}

/**
 * 从 PNG 角色卡二进制中提取并校验 SillyTavern V3（`ccv3`）或 V2（`chara`）角色卡。
 *
 * 提取优先级：`ccv3` 严格高于 `chara`（与 SillyTavern V3 规范一致，确保双块共存卡优先读取 V3 增强字段）；
 * 同时兼容 `tEXt`（经 `png-chunk-text` 解码）与 `iTXt` 数据块。
 */
export function extractSillyTavernCardFromPng(
  pngBytes: Uint8Array | Buffer,
): ExtractedPngCardPayload {
  const chunks = extractChunks(pngBytes);
  let ccv3Candidate: { readonly chunkType: "tEXt" | "iTXt"; readonly payload: string } | undefined;
  let charaCandidate: { readonly chunkType: "tEXt" | "iTXt"; readonly payload: string } | undefined;

  for (const chunk of chunks) {
    if (chunk.name !== "tEXt" && chunk.name !== "iTXt") continue;

    let decoded: { readonly keyword: string; readonly text: string } | null = null;
    try {
      decoded =
        chunk.name === "tEXt" ? pngChunkText.decode(chunk.data) : decodePngITxtChunk(chunk.data);
    } catch {
      continue;
    }
    if (decoded === null) continue;

    const normalizedKeyword = decoded.keyword.trim().toLowerCase();
    if (normalizedKeyword === "ccv3" && ccv3Candidate === undefined) {
      ccv3Candidate = { chunkType: chunk.name, payload: decoded.text };
    } else if (normalizedKeyword === "chara" && charaCandidate === undefined) {
      charaCandidate = { chunkType: chunk.name, payload: decoded.text };
    }
  }

  const chosen =
    ccv3Candidate !== undefined
      ? { keyword: "ccv3" as const, ...ccv3Candidate }
      : charaCandidate !== undefined
        ? { keyword: "chara" as const, ...charaCandidate }
        : undefined;

  if (chosen === undefined) {
    throw new Error("PNG 文件中未找到 SillyTavern 角色卡数据块（ccv3 / chara）");
  }

  const trimmed = chosen.payload.trim();
  // 标准规范为 Base64 编码的 UTF-8 JSON；若部分工具写入了原始 JSON 字符串也做平滑兜底。
  const jsonText = trimmed.startsWith("{")
    ? trimmed
    : Buffer.from(trimmed, "base64").toString("utf8");
  const parsedJson: unknown = JSON.parse(jsonText);
  const card = parseSillyTavernCardJson(parsedJson);

  return {
    chunkKeyword: chosen.keyword,
    chunkType: chosen.chunkType,
    card,
  };
}
