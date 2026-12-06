import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  LocalArtifactStore,
  sanitizeArtifactFileName,
} from "../local-artifact-store.js";

describe("LocalArtifactStore", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "chorus-artifacts-"));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("writes bytes with a random id and maps the stored name to a public URL", async () => {
    const store = new LocalArtifactStore({
      directory,
      publicBaseUrl: "https://cdn.example.test/assets/",
    });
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
    expect(first.url).toBe(
      `https://cdn.example.test/assets/session-1/${first.artifactId}-voice_reply.mp3`,
    );
    const files = await readdir(path.join(directory, "session-1"));
    expect(files).toEqual([
      `${first.artifactId}-voice_reply.mp3`,
      `${second.artifactId}-voice_reply.mp3`,
    ].sort());
    expect(
      await readFile(path.join(directory, "session-1", files[0] ?? "")),
    ).toEqual(Buffer.from(bytes));
  });

  it("removes traversal segments and never writes outside its directory", async () => {
    const store = new LocalArtifactStore({ directory });
    const artifact = await store.save({
      sessionId: "../session-2",
      bytes: new TextEncoder().encode("safe"),
      mimeType: "text/plain; charset=utf-8",
      filenameHint: "../../outside.txt",
    });

    expect(artifact.url).toBe(
      `/artifacts/session-2/${artifact.artifactId}-outside.txt`,
    );
    const filePath = path.join(
      directory,
      "session-2",
      `${artifact.artifactId}-outside.txt`,
    );
    expect(path.dirname(filePath)).toBe(path.join(directory, "session-2"));
    expect(await readFile(filePath, "utf8")).toBe("safe");
  });

  it("infers a safe fallback filename from the MIME type", async () => {
    const store = new LocalArtifactStore({ directory });
    const artifact = await store.save({
      sessionId: "session-1",
      bytes: new Uint8Array(),
      mimeType: "image/png",
    });

    expect(artifact.url).toBe(
      `/artifacts/session-1/${artifact.artifactId}-artifact.png`,
    );
  });

  it.each(["", ".", "..", "\u0000", "\u0001\u0002"])(
    "uses a fallback for an unsafe empty name: %j",
    (fileName) => {
      expect(sanitizeArtifactFileName(fileName)).toBe("artifact.bin");
    },
  );

  it("rejects invalid byte payloads", async () => {
    const store = new LocalArtifactStore({ directory });

    await expect(
      store.save({
        sessionId: "session-1",
        bytes: "not bytes",
        mimeType: "text/plain",
      } as never),
    ).rejects.toThrow("Artifact bytes must be a Uint8Array");
  });
});
