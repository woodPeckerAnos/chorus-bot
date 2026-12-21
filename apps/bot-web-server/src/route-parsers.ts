import { randomUUID } from "node:crypto";
import { InputEnvelopeSchema, type InputEnvelope, type InputPart } from "@chorus-bot/contracts";
import type { Context } from "hono";
import type { ActivateCharacterCardInput } from "./card-manager.js";

function summarizeEnvelopeForText(envelope: InputEnvelope): string {
  return envelope.parts
    .map((part) => {
      if (part.type === "text") return part.content.trim();
      if (part.type === "media") {
        return part.fastSummary?.trim() || `[media:${part.kind} assetId=${part.assetId}]`;
      }
      return part.title?.trim() || `[thread_log:${part.messages.length} messages]`;
    })
    .filter((item) => item.length > 0)
    .join("\n");
}

export interface ParsedMessagePayload {
  readonly ok: true;
  readonly text: string;
  readonly turnId?: string;
  readonly idempotencyKey?: string;
  readonly envelope?: InputEnvelope;
  readonly coalesceMsRaw: unknown;
}

/**
 * 统一解析 `POST /api/sessions/:id/messages` 请求体：
 * - 兼容旧版纯文本 `{ text, coalesceMs?, idempotencyKey? }`；
 * - 兼容完整 `InputEnvelope` 负载 `{ envelope, coalesceMs? }` 与扁平 `{ parts, ambient?, text?, idempotencyKey?, turnId?, coalesceMs? }`。
 */
export function parseMessagePayload(
  sessionId: string,
  rawBody: unknown,
): ParsedMessagePayload | { readonly ok: false; readonly error: string } {
  if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
    return { ok: false, error: "请求体必须是 JSON 对象" };
  }
  const body = rawBody as Record<string, unknown>;
  const text = typeof body["text"] === "string" ? body["text"].trim() : "";
  const idempotencyKey =
    typeof body["idempotencyKey"] === "string" && body["idempotencyKey"].trim().length > 0
      ? body["idempotencyKey"].trim()
      : undefined;
  const turnId =
    typeof body["turnId"] === "string" && body["turnId"].trim().length > 0
      ? body["turnId"].trim()
      : undefined;

  const hasStructuredEnvelope =
    body["envelope"] !== undefined || body["parts"] !== undefined || body["ambient"] !== undefined;

  if (!hasStructuredEnvelope) {
    if (text.length === 0) return { ok: false, error: "text 不能为空" };
    return {
      ok: true,
      text,
      ...(turnId === undefined ? {} : { turnId }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      coalesceMsRaw: body["coalesceMs"],
    };
  }

  const rawEnvelope =
    typeof body["envelope"] === "object" &&
    body["envelope"] !== null &&
    !Array.isArray(body["envelope"])
      ? (body["envelope"] as Record<string, unknown>)
      : body;

  const rawParts = Array.isArray(rawEnvelope["parts"])
    ? [...(rawEnvelope["parts"] as unknown[])]
    : ([] as unknown[]);

  // 若同时提交了 text 与非文本 parts 且 parts 中未含该段文本，自动补入前置 text part。
  if (text.length > 0 && body["envelope"] === undefined) {
    const alreadyHasText = rawParts.some(
      (part) =>
        typeof part === "object" &&
        part !== null &&
        (part as Record<string, unknown>)["type"] === "text" &&
        String((part as Record<string, unknown>)["content"] ?? "").trim().length > 0,
    );
    if (!alreadyHasText) {
      rawParts.unshift({ type: "text", content: text } satisfies InputPart);
    }
  }

  const effectiveTurnId =
    typeof rawEnvelope["turnId"] === "string" && rawEnvelope["turnId"].trim().length > 0
      ? rawEnvelope["turnId"].trim()
      : (turnId ?? randomUUID());
  const effectiveIdem =
    typeof rawEnvelope["idempotencyKey"] === "string" &&
    rawEnvelope["idempotencyKey"].trim().length > 0
      ? rawEnvelope["idempotencyKey"].trim()
      : (idempotencyKey ?? `web:${sessionId}:${effectiveTurnId}`);

  const rawAmbient = rawEnvelope["ambient"];
  const candidateEnvelope = {
    turnId: effectiveTurnId,
    sessionId,
    idempotencyKey: effectiveIdem,
    parts: rawParts,
    ...(rawAmbient !== undefined && typeof rawAmbient === "object" && rawAmbient !== null
      ? {
          ambient: {
            clientSurface: "bot-web",
            ...(rawAmbient as Record<string, unknown>),
          },
        }
      : {}),
  };

  const parsed = InputEnvelopeSchema.safeParse(candidateEnvelope);
  if (!parsed.success) {
    return {
      ok: false,
      error: `InputEnvelope 校验失败：${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("；")}`,
    };
  }
  const summaryText = text.length > 0 ? text : summarizeEnvelopeForText(parsed.data);
  return {
    ok: true,
    text: summaryText,
    turnId: parsed.data.turnId,
    idempotencyKey: parsed.data.idempotencyKey,
    envelope: parsed.data,
    coalesceMsRaw: body["coalesceMs"],
  };
}

/** 解析 `POST /api/extensions/cards/active`（兼容 multipart/form-data 文件上传与 JSON 载荷）。 */
export async function parseActivateCardRequest(
  c: Context,
): Promise<
  | { readonly ok: true; readonly input: ActivateCharacterCardInput }
  | { readonly ok: false; readonly error: string }
> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (file === null || file === undefined || typeof file === "string") {
      return { ok: false, error: "multipart 表单缺少 file 文件字段" };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      ok: true,
      input: { mode: "upload", filename: file.name || "uploaded.json", bytes },
    };
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "请求体必须是合法 JSON 对象" };
  }
  if (typeof body["cardId"] === "string" && body["cardId"].trim().length > 0) {
    return { ok: true, input: { mode: "select", cardId: body["cardId"].trim() } };
  }
  if (typeof body["contentBase64"] === "string") {
    const filename =
      typeof body["filename"] === "string" && body["filename"].trim().length > 0
        ? body["filename"].trim()
        : "uploaded.png";
    return {
      ok: true,
      input: {
        mode: "upload",
        filename,
        bytes: new Uint8Array(Buffer.from(body["contentBase64"], "base64")),
      },
    };
  }
  if (typeof body["contentText"] === "string") {
    const filename =
      typeof body["filename"] === "string" && body["filename"].trim().length > 0
        ? body["filename"].trim()
        : "uploaded.json";
    return {
      ok: true,
      input: {
        mode: "upload",
        filename,
        bytes: new Uint8Array(Buffer.from(body["contentText"], "utf8")),
      },
    };
  }
  if (
    typeof body["cardJson"] === "object" &&
    body["cardJson"] !== null &&
    !Array.isArray(body["cardJson"])
  ) {
    const filename =
      typeof body["filename"] === "string" && body["filename"].trim().length > 0
        ? body["filename"].trim()
        : "uploaded.v2.json";
    return {
      ok: true,
      input: {
        mode: "upload",
        filename,
        bytes: new Uint8Array(Buffer.from(JSON.stringify(body["cardJson"], null, 2), "utf8")),
      },
    };
  }
  return {
    ok: false,
    error: "请提供 cardId，或上传 filename + contentBase64 / contentText / cardJson",
  };
}
