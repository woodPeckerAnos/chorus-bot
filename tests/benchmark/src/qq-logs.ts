import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

export interface QqSourcePointer {
  /** Logical input label; never emitted to golden sourceRefs. */
  readonly sourceName: string;
  /** Relative file name inside an exported directory, or a stdin label. */
  readonly fileName: string;
  readonly line: number;
  readonly order: number;
}

export interface QqConversationTurn {
  readonly role: "user" | "assistant" | "system-note";
  readonly speaker: string;
  readonly text: string;
  /** Source value is milliseconds, even when a OneBot user's actual precision is seconds. */
  readonly ts: number;
  readonly conversationKey: string;
  readonly replyToMsgId?: string;
  readonly referenceMessageId?: string;
  readonly source: QqSourcePointer;
}

export interface QqParseStats {
  files: number;
  lines: number;
  emptyLines: number;
  validTurns: number;
  badLines: number;
  filteredRoles: number;
  bytes: number;
}

export interface QqFileDigest {
  readonly fileName: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface QqSourceData {
  readonly name: string;
  readonly kind: "file" | "directory" | "stdin";
  readonly sha256: string;
  readonly files: readonly QqFileDigest[];
  readonly stats: QqParseStats;
  readonly turns: readonly QqConversationTurn[];
}

export interface QqConversation {
  readonly key: string;
  /** Stable timestamp sort; original line order breaks equal-timestamp ties. */
  readonly turns: readonly QqConversationTurn[];
}

export interface ParseQqStreamOptions {
  readonly sourceName: string;
  readonly fileName?: string;
  readonly firstOrder?: number;
}

export interface ParsedQqStream {
  readonly sha256: string;
  readonly bytes: number;
  readonly stats: QqParseStats;
  readonly turns: readonly QqConversationTurn[];
}

export interface QqInputSpec {
  readonly path: string;
  readonly name?: string;
}

const ROLES = new Set(["user", "assistant", "system-note"] as const);

function emptyStats(): QqParseStats {
  return {
    files: 0,
    lines: 0,
    emptyLines: 0,
    validTurns: 0,
    badLines: 0,
    filteredRoles: 0,
    bytes: 0,
  };
}

function addStats(target: QqParseStats, source: QqParseStats): void {
  target.files += source.files;
  target.lines += source.lines;
  target.emptyLines += source.emptyLines;
  target.validTurns += source.validTurns;
  target.badLines += source.badLines;
  target.filteredRoles += source.filteredRoles;
  target.bytes += source.bytes;
}

/**
 * Incrementally decodes and hashes a JSONL byte stream. At most one physical line is buffered;
 * malformed JSON and structurally invalid lines are counted and skipped without aborting later lines.
 */
export async function parseQqConversationStream(
  stream: Readable,
  options: ParseQqStreamOptions,
): Promise<ParsedQqStream> {
  const stats = emptyStats();
  stats.files = 1;
  const turns: QqConversationTurn[] = [];
  const hash = createHash("sha256");
  const decoder = new StringDecoder("utf8");
  const fileName = options.fileName ?? options.sourceName;
  let pending = "";
  let order = options.firstOrder ?? 0;
  let bytes = 0;

  const consume = (physicalLine: string): void => {
    stats.lines += 1;
    const line = physicalLine.endsWith("\r") ? physicalLine.slice(0, -1) : physicalLine;
    if (line.trim().length === 0) {
      stats.emptyLines += 1;
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      stats.badLines += 1;
      return;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      stats.badLines += 1;
      return;
    }
    const record = value as Record<string, unknown>;
    const role = record["role"];
    if (typeof role === "string" && !ROLES.has(role as "user" | "assistant" | "system-note")) {
      stats.filteredRoles += 1;
      return;
    }
    const speaker = record["speaker"];
    const text = record["text"];
    const ts = record["ts"];
    const conversationKey =
      nonEmptyString(record["conversationKey"]) ?? nonEmptyString(record["groupOpenid"]);
    if (
      typeof role !== "string" ||
      !ROLES.has(role as "user" | "assistant" | "system-note") ||
      typeof speaker !== "string" ||
      typeof text !== "string" ||
      typeof ts !== "number" ||
      !Number.isFinite(ts) ||
      ts < 0 ||
      !Number.isFinite(new Date(ts).getTime()) ||
      conversationKey === undefined
    ) {
      stats.badLines += 1;
      return;
    }
    const source: QqSourcePointer = {
      sourceName: options.sourceName,
      fileName,
      line: stats.lines,
      order,
    };
    order += 1;
    const replyToMsgId = nonEmptyString(record["replyToMsgId"]);
    const reference = record["reference"];
    const referenceMessageId =
      typeof reference === "object" && reference !== null && !Array.isArray(reference)
        ? nonEmptyString((reference as Record<string, unknown>)["messageId"])
        : undefined;
    turns.push({
      role: role as QqConversationTurn["role"],
      speaker,
      text,
      ts,
      conversationKey,
      ...(replyToMsgId === undefined ? {} : { replyToMsgId }),
      ...(referenceMessageId === undefined ? {} : { referenceMessageId }),
      source,
    });
    stats.validTurns += 1;
  };

  for await (const chunk of stream) {
    const buffer =
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as Uint8Array);
    hash.update(buffer);
    bytes += buffer.byteLength;
    pending += decoder.write(buffer);
    let newline = pending.indexOf("\n");
    while (newline >= 0) {
      consume(pending.slice(0, newline));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  }
  pending += decoder.end();
  if (pending.length > 0) consume(pending);
  stats.bytes = bytes;
  return { sha256: hash.digest("hex"), bytes, stats, turns };
}

export async function readQqInput(spec: QqInputSpec): Promise<QqSourceData> {
  const path = resolve(spec.path);
  const metadata = await stat(path);
  const name = spec.name ?? basename(path);
  if (!metadata.isFile() && !metadata.isDirectory())
    throw new Error(`QQ 输入不是普通文件或目录: ${spec.path}`);
  const fileNames = metadata.isDirectory() ? await listJsonlFiles(path) : [basename(path)];
  if (metadata.isDirectory() && fileNames.length === 0)
    throw new Error(`QQ 导出目录没有 .jsonl 文件: ${spec.path}`);
  const allTurns: QqConversationTurn[] = [];
  const files: QqFileDigest[] = [];
  const stats = emptyStats();
  const snapshot = createHash("sha256");
  let order = 0;
  for (const fileName of fileNames) {
    const absolute = metadata.isDirectory() ? resolve(path, ...fileName.split("/")) : path;
    const parsed = await parseQqConversationStream(createReadStream(absolute), {
      sourceName: name,
      fileName,
      firstOrder: order,
    });
    order += parsed.turns.length;
    allTurns.push(...parsed.turns);
    addStats(stats, parsed.stats);
    files.push({ fileName, sha256: parsed.sha256, bytes: parsed.bytes });
    snapshot.update(fileName);
    snapshot.update("\0");
    snapshot.update(parsed.sha256);
    snapshot.update("\n");
  }
  return {
    name,
    kind: metadata.isDirectory() ? "directory" : "file",
    sha256: metadata.isFile()
      ? (files[0]?.sha256 ?? snapshot.digest("hex"))
      : snapshot.digest("hex"),
    files,
    stats,
    turns: allTurns,
  };
}

export async function readQqStdin(stream: Readable, name = "stdin"): Promise<QqSourceData> {
  const parsed = await parseQqConversationStream(stream, { sourceName: name, fileName: name });
  return {
    name,
    kind: "stdin",
    sha256: parsed.sha256,
    files: [{ fileName: name, sha256: parsed.sha256, bytes: parsed.bytes }],
    stats: parsed.stats,
    turns: parsed.turns,
  };
}

/** Groups all sources without ever joining two conversation keys into one timeline. */
export function groupQqConversations(sources: readonly QqSourceData[]): readonly QqConversation[] {
  const grouped = new Map<string, QqConversationTurn[]>();
  let order = 0;
  for (const source of sources) {
    for (const turn of source.turns) {
      const copy: QqConversationTurn = { ...turn, source: { ...turn.source, order } };
      order += 1;
      const turns = grouped.get(turn.conversationKey) ?? [];
      turns.push(copy);
      grouped.set(turn.conversationKey, turns);
    }
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, turns]) => ({
      key,
      turns: turns.sort(
        (left, right) => left.ts - right.ts || left.source.order - right.source.order,
      ),
    }));
}

async function listJsonlFiles(root: string): Promise<readonly string[]> {
  const output: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        output.push(relative(root, absolute).split(sep).join("/"));
      }
    }
  };
  await visit(root);
  return output.sort((left, right) => left.localeCompare(right));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
