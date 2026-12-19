import { mkdtemp, readFile, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  isSafeArtifactId,
  LocalArtifactStore,
  sanitizeArtifactFileName,
} from "../local-artifact-store.js";
import { openChorusDatabase, type SqliteDatabase } from "../sqlite-database.js";

describe("LocalArtifactStore", () => {
  let root: string;
  let directory: string;
  let databasePath: string;
  let database: SqliteDatabase;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "chorus-artifacts-"));
    directory = path.join(root, "artifacts");
    databasePath = path.join(root, "chorus.db");
    database = openChorusDatabase(databasePath);
  });

  afterEach(async () => {
    database.close();
    await rm(root, { recursive: true, force: true });
  });

  function createStore(options: { readonly publicBaseUrl?: string } = {}): LocalArtifactStore {
    return new LocalArtifactStore({ directory, database, ...options });
  }

  it("writes bytes flat in the directory and maps the id to /api/artifacts/<id>", async () => {
    const store = createStore();
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const input = {
      sessionId: "session-1",
      bytes,
      mimeType: "audio/mpeg",
      filenameHint: "voice reply.mp3",
    };

    const first = await store.save(input);
    const second = await store.save(input);

    expect(first.artifactId).not.toBe(second.artifactId);
    expect(isSafeArtifactId(first.artifactId)).toBe(true);
    expect(first.url).toBe(`/api/artifacts/${first.artifactId}`);
    expect(second.url).toBe(`/api/artifacts/${second.artifactId}`);

    // 扁平目录：不再按 sessionId 分桶，文件名就是 <artifactId><ext>。
    const files = (await readdir(directory)).sort();
    expect(files).toEqual([`${first.artifactId}.mp3`, `${second.artifactId}.mp3`].sort());
    expect(await readFile(path.join(directory, files[0] ?? ""))).toEqual(Buffer.from(bytes));

    expect(
      database
        .prepare(`
      SELECT session_id, mime_type, file_path, byte_size
      FROM artifacts
      WHERE artifact_id = ?
    `)
        .get(first.artifactId),
    ).toMatchObject({
      session_id: "session-1",
      mime_type: "audio/mpeg",
      // file_path 只存相对 directory 的文件名，不含绝对路径。
      file_path: `${first.artifactId}.mp3`,
      byte_size: 4,
    });
  });

  it("reads back the exact bytes and mimeType", async () => {
    const store = createStore();
    const bytes = new Uint8Array([0, 1, 2, 255, 128]);
    const artifact = await store.save({
      sessionId: "session-1",
      bytes,
      mimeType: "image/png; charset=binary",
    });

    const result = await store.read(artifact.artifactId);

    expect(result).not.toBeNull();
    expect(result?.mimeType).toBe("image/png; charset=binary");
    expect(Buffer.from(result?.bytes ?? new Uint8Array())).toEqual(Buffer.from(bytes));
  });

  it("still resolves an artifact after a restart with a new instance", async () => {
    const bytes = new TextEncoder().encode("survives restart");
    const artifact = await createStore().save({
      sessionId: "session-1",
      bytes,
      mimeType: "text/plain; charset=utf-8",
    });

    // 模拟进程重启：连接重开、store 重建，目录与库文件保持不变。
    database.close();
    database = openChorusDatabase(databasePath);
    const restarted = createStore();

    const result = await restarted.read(artifact.artifactId);

    expect(result?.mimeType).toBe("text/plain; charset=utf-8");
    expect(Buffer.from(result?.bytes ?? new Uint8Array())).toEqual(Buffer.from(bytes));
  });

  it("returns null for an unknown id", async () => {
    const store = createStore();

    await expect(store.read("does-not-exist")).resolves.toBeNull();
  });

  it("returns null when the indexed file is gone", async () => {
    const store = createStore();
    const artifact = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "text/plain",
    });
    await unlink(path.join(directory, `${artifact.artifactId}.txt`));

    await expect(store.read(artifact.artifactId)).resolves.toBeNull();
  });

  it.each(["../x", "a/b", "", "a.b", "..", "a b", "a\nb"])(
    "refuses an unsafe artifact id: %j",
    async (artifactId) => {
      const store = createStore();

      expect(isSafeArtifactId(artifactId)).toBe(false);
      await expect(store.read(artifactId)).rejects.toThrow(TypeError);
    },
  );

  it("accepts the ids the store itself mints", async () => {
    const store = createStore();
    const artifact = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array([7]),
      mimeType: "application/json",
    });

    expect(isSafeArtifactId(artifact.artifactId)).toBe(true);
    expect(isSafeArtifactId(123)).toBe(false);
    expect(isSafeArtifactId(undefined)).toBe(false);
  });

  it("refuses to read an indexed path that escapes the directory", async () => {
    const store = createStore();
    database
      .prepare(`
      INSERT INTO artifacts (
        artifact_id, session_id, mime_type, file_path, byte_size, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run("tampered", "session-1", "text/plain", "../escaped.txt", 1, "2026-01-01T00:00:00.000Z");

    await expect(store.read("tampered")).rejects.toThrow("escapes the artifact directory");
  });

  it("falls back to the sanitized filenameHint extension for unknown mime types", async () => {
    const store = createStore();

    const hinted = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array(),
      mimeType: "application/x-unknown",
      filenameHint: "../../outside.TXT",
    });
    const plain = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array(),
      mimeType: "application/x-unknown",
    });

    expect((await readdir(directory)).sort()).toEqual(
      [`${hinted.artifactId}.txt`, `${plain.artifactId}.bin`].sort(),
    );
  });

  it("honours a custom public base URL", async () => {
    const store = createStore({ publicBaseUrl: "https://cdn.example.test/assets/" });

    const artifact = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array([1]),
      mimeType: "text/plain",
    });

    expect(artifact.url).toBe(`https://cdn.example.test/assets/${artifact.artifactId}`);
  });

  it.each(["", ".", "..", "\u0000", "\u0001\u0002"])(
    "uses a fallback for an unsafe empty name: %j",
    (fileName) => {
      expect(sanitizeArtifactFileName(fileName)).toBe("artifact.bin");
    },
  );

  it("rejects invalid inputs", async () => {
    const store = createStore();

    await expect(
      store.save({
        sessionId: "session-1",
        bytes: "not bytes",
        mimeType: "text/plain",
      } as never),
    ).rejects.toThrow("Artifact bytes must be a Uint8Array");
    await expect(
      store.save({
        sessionId: "  ",
        bytes: new Uint8Array(),
        mimeType: "text/plain",
      }),
    ).rejects.toThrow("Artifact sessionId must not be empty");
    await expect(
      store.save({
        sessionId: "session-1",
        bytes: new Uint8Array(),
        mimeType: " ",
      }),
    ).rejects.toThrow("Artifact mimeType must not be empty");
  });

  it("requires a database for the artifact index", () => {
    expect(() => new LocalArtifactStore({ directory } as never)).toThrow(
      "LocalArtifactStore requires a SqliteDatabase",
    );
  });
});
