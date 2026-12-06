import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_REQUIRED_CAPABILITIES,
  createQqAnonymizer,
  loadOrCreateAnonymizationKey,
  maskQqText,
  prepareGoldenSet,
} from "../src/prepare.js";
import {
  groupQqConversations,
  parseQqConversationStream,
  readQqInput,
  readQqStdin,
  type QqConversationTurn,
  type QqSourceData,
} from "../src/qq-logs.js";
import {
  BENCHMARK_CATEGORIES,
  parseGoldenJsonl,
  validateScenario,
  type BenchmarkCategory,
} from "../src/schema.js";
import { parseArguments } from "../cli/prepare.js";

const fixturePath = fileURLToPath(new URL("../fixtures/qq-conversations.jsonl", import.meta.url));
const salt = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
const oneEach: Readonly<Record<BenchmarkCategory, number>> = {
  burst: 1,
  intent: 1,
  preempt: 1,
  memory: 1,
  idle: 1,
  noise: 1,
};

describe("QQ JSONL 流式解析", () => {
  it("解析文件、legacy groupOpenid、坏行和未知 role 统计", async () => {
    const parsed = await parseQqConversationStream(createReadStream(fixturePath), {
      sourceName: "synthetic-fixture",
      fileName: "qq-conversations.jsonl",
    });
    expect(parsed.stats).toMatchObject({
      files: 1,
      lines: 14,
      validTurns: 10,
      badLines: 2,
      filteredRoles: 1,
      emptyLines: 1,
    });
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/u);
    const source: QqSourceData = {
      name: "synthetic-fixture",
      kind: "file",
      sha256: parsed.sha256,
      files: [],
      stats: parsed.stats,
      turns: parsed.turns,
    };
    const conversations = groupQqConversations([source]);
    expect(conversations).toHaveLength(2);
    expect(conversations.some((conversation) => conversation.key === "LEGACY-SYNTHETIC-GROUP")).toBe(true);
    const main = conversations.find((conversation) => conversation.key === "ob11:g900001");
    const sameTimestamp = main?.turns.filter((turn) => turn.ts === 1_700_000_003_000) ?? [];
    expect(sameTimestamp.map((turn) => turn.text)).toEqual(["同一时间戳的第一行", "同一时间戳的第二行"]);
  });

  it("支持跨 UTF-8 chunk 与 stdin/tar 串联输入", async () => {
    const bytes = Buffer.from(await readFile(fixturePath, "utf8"));
    const split = bytes.indexOf(Buffer.from("杭州")) + 1;
    const stream = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
    const source = await readQqStdin(stream, "synthetic-tar-stdin");
    expect(source.kind).toBe("stdin");
    expect(source.stats.validTurns).toBe(10);
    expect(source.stats.badLines).toBe(2);
    expect(source.turns.some((turn) => turn.text.includes("杭州"))).toBe(true);
  });

  it("读取已导出目录时只递归收集 JSONL", async () => {
    const source = await readQqInput({ path: join(fixturePath, ".."), name: "fixture-directory" });
    expect(source.kind).toBe("directory");
    expect(source.stats.files).toBe(1);
    expect(source.stats.validTurns).toBe(10);
    expect(source.files[0]?.fileName).toBe("qq-conversations.jsonl");
  });
});

describe("脱敏与匿名标识", () => {
  it("掩码 QQ/手机/email/URL query，媒体与引用不保留昵称或文件名", () => {
    // renderQuote 的约定：被引用正文占第一行，用户自己的新文本在后续行。
    // 第一行整行只保留 [引用]，避免旧回复成为意图/抢占线索，也避免泄漏被引用者信息。
    const masked = maskQqText(
      "[引用 合成用户甲] 合成用户甲说这是旧回复\n合成用户甲说手机13800138000，QQ 123456，test@example.test，https://example.test/a?token=secret [图片: secret-file.jpg] [表情]",
      ["合成用户甲"],
    );
    expect(masked.text.split("\n")[0]).toBe("[引用]");
    expect(masked.text).not.toContain("旧回复");
    expect(masked.text).toContain("[PHONE]");
    expect(masked.text).toContain("[QQ]");
    expect(masked.text).toContain("[EMAIL]");
    expect(masked.text).toContain("[URL]");
    expect(masked.text).toContain("[图片]");
    expect(masked.text).toContain("[表情]");
    expect(masked.text).not.toMatch(/合成用户甲|13800138000|123456|example\.test|token=|secret-file|\.jpg/u);
  });

  it("keyed-HMAC 确定且 sourceRefs 只有匿名 hash 与行号", async () => {
    const parsed = await parseQqConversationStream(createReadStream(fixturePath), { sourceName: "fixture" });
    const turn = parsed.turns[0];
    expect(turn).toBeDefined();
    if (turn === undefined) return;
    const left = createQqAnonymizer(salt);
    const right = createQqAnonymizer(salt);
    expect(left.conversation(turn.conversationKey)).toBe(right.conversation(turn.conversationKey));
    expect(left.sender(turn.conversationKey, turn.speaker)).toBe(right.sender(turn.conversationKey, turn.speaker));
    expect(left.message(turn)).toBe(right.message(turn));
    expect(left.sourceRef(turn)).toMatch(/^[0-9a-f]{16}:1$/u);
    expect(JSON.stringify([left.conversation(turn.conversationKey), left.sender(turn.conversationKey, turn.speaker), left.message(turn)]))
      .not.toMatch(/900001|合成用户甲/u);
    const other = createQqAnonymizer(Buffer.alloc(32, 7));
    expect(other.message(turn)).not.toBe(left.message(turn));
  });

  it("salt-file 原子生成 0600 并可复用", async () => {
    const directory = await mkdtemp(join(tmpdir(), "chorus-prepare-test-"));
    try {
      const path = join(directory, "nested", "key");
      const first = await loadOrCreateAnonymizationKey(path);
      const second = await loadOrCreateAnonymizationKey(path);
      expect(first.equals(second)).toBe(true);
      expect(first.byteLength).toBe(32);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("六类真实格式切片与标签候选", () => {
  it("从六条独立合成会话生成六类、保留毫秒并通过 schema", () => {
    const source = syntheticSixCategorySource();
    const prepared = prepareGoldenSet({ sources: [source], salt, quotas: oneEach, allowSynthetic: false });
    expect(prepared.scenarios).toHaveLength(6);
    expect(prepared.scenarios.map((scenario) => scenario.category).sort()).toEqual([...BENCHMARK_CATEGORIES].sort());
    expect(prepared.scenarios.every((scenario) => scenario.provenance === "qqbot-dsh")).toBe(true);
    expect(prepared.scenarios.every((scenario) => scenario.messages.length <= 30)).toBe(true);
    expect(prepared.scenarios.every((scenario) => {
      const count = scenario.messages.filter((message) => message.senderRole === "target").length;
      return count >= 5 && count <= 15;
    })).toBe(true);
    expect(prepared.goldenJsonl).not.toContain("合成用户");
    for (const scenario of parseGoldenJsonl(prepared.goldenJsonl)) {
      validateScenario(scenario, scenario.scenarioId);
      expect(scenario.sourceRefs?.every((ref) => /^[0-9a-f]{16}:\d+$/u.test(ref))).toBe(true);
      for (const expectation of scenario.expectations) {
        expect(expectation.note).toContain("heuristic");
        const message = scenario.messages.find((candidate) => candidate.id === expectation.messageId);
        if (expectation.handling === "HANDLE") {
          expect(expectation.posture).toBeDefined();
          expect(expectation.capabilityIds).toBeDefined();
          expect(expectation.workerProfile).toBeDefined();
          if (expectation.tool === "REQUIRED") {
            expect(expectation.capabilityIds?.length).toBeGreaterThan(0);
            for (const capability of expectation.capabilityIds ?? []) {
              expect(ALLOWED_REQUIRED_CAPABILITIES.has(capability)).toBe(true);
            }
          }
        } else {
          expect(message?.kind === "image" || message?.kind === "sticker" || message?.kind === "mixed").toBe(true);
          expect(expectation.remember).toBe(false);
        }
        if (scenario.category === "noise") expect(expectation.remember).toBe(false);
      }
    }
    const memory = prepared.scenarios.find((scenario) => scenario.category === "memory");
    expect(memory?.expectations.some((expectation) => expectation.expectMemory === true)).toBe(true);
    const nonMemory = prepared.scenarios.filter((scenario) => scenario.category !== "memory");
    expect(nonMemory.every((scenario) => scenario.expectations.every((expectation) => expectation.expectMemory !== true))).toBe(true);
    expect(prepared.selection["targetDistribution"]).toEqual(oneEach);
  });

  it("同输入与 salt 完全确定，不同 salt 只改变匿名标识", () => {
    const source = syntheticSixCategorySource();
    const first = prepareGoldenSet({ sources: [source], salt, quotas: oneEach, allowSynthetic: false });
    const second = prepareGoldenSet({ sources: [source], salt, quotas: oneEach, allowSynthetic: false });
    expect(second.goldenJsonl).toBe(first.goldenJsonl);
    expect(second.selectionJson).toBe(first.selectionJson);
    const other = prepareGoldenSet({ sources: [source], salt: Buffer.alloc(32, 9), quotas: oneEach, allowSynthetic: false });
    expect(other.scenarios[0]?.messages.map((message) => message.text)).toEqual(first.scenarios[0]?.messages.map((message) => message.text));
    expect(other.scenarios[0]?.messages.map((message) => message.timestamp)).toEqual(first.scenarios[0]?.messages.map((message) => message.timestamp));
    expect(other.scenarios[0]?.messages[0]?.id).not.toBe(first.scenarios[0]?.messages[0]?.id);
  });

  it("真实格式候选不足时明确生成 synthetic，不混入真实计数", () => {
    const prepared = prepareGoldenSet({ sources: [], salt, quotas: oneEach });
    expect(prepared.scenarios).toHaveLength(6);
    expect(prepared.scenarios.every((scenario) => scenario.provenance === "synthetic")).toBe(true);
    expect(prepared.scenarios.every((scenario) => scenario.sourceRefs === undefined)).toBe(true);
    expect(prepared.selection["byProvenance"]).toEqual({ "qqbot-dsh": 0, synthetic: 6 });
    for (const scenario of prepared.scenarios) {
      validateScenario(scenario);
      expect(scenario.expectations.every((expectation) => expectation.note?.includes("heuristic"))).toBe(true);
      if (scenario.category === "memory") expect(scenario.memorySeed?.length).toBeGreaterThan(0);
      if (scenario.category === "noise") expect(scenario.expectations.every((expectation) => expectation.remember === false)).toBe(true);
    }
  });
});

describe("CLI 参数", () => {
  it("不依赖 qqbot 路径，支持命名输入、stdin 和配额", () => {
    const options = parseArguments([
      "--input", "backup=/tmp/exported",
      "--stdin-name", "docker",
      "--stdin",
      "--salt-file", "/tmp/key",
      "--quota", "memory=2",
      "--include-private",
    ]);
    expect(options.inputs).toEqual([{ name: "backup", path: "/tmp/exported" }]);
    expect(options.stdin).toBe(true);
    expect(options.stdinName).toBe("docker");
    expect(options.quotas.memory).toBe(2);
    expect(options.includePrivate).toBe(true);
  });
});

function syntheticSixCategorySource(): QqSourceData {
  const definitions: Record<BenchmarkCategory, { gaps: readonly number[]; texts: readonly string[] }> = {
    burst: {
      gaps: [0, 1_000, 1_000, 1_000, 1_000, 1_000],
      texts: ["帮我写", "一段", "雨夜短句", "四行", "不要感叹号", "先保留这个版本"],
    },
    intent: {
      gaps: [0, 20_000, 20_000, 20_000, 20_000, 20_000],
      texts: ["请搜索今天杭州天气", "整理成三行", "再查今日黄金行情", "画一张雨夜插画", "改成简洁封面", "最后写一句说明"],
    },
    preempt: {
      gaps: [0, 20_000, 20_000, 20_000, 20_000, 20_000],
      texts: ["先查今晚天气", "算了，先别查了", "改成写一段短句", "不对，还是生成插画", "要蓝灰色", "最后只保留图注"],
    },
    memory: {
      gaps: [0, 10_000, 10_000, 10_000, 10_000, 10_000],
      texts: ["我喜欢雨天", "还记得我喜欢什么天气吗？", "我偏好三行总结", "我之前说的总结长度呢？", "把两个偏好复述一下", "以后按这些偏好推荐"],
    },
    idle: {
      gaps: [0, 75_000, 90_000, 120_000, 180_000, 240_000],
      texts: ["今晚写一段文字", "下一句用雨声", "再补一句车灯", "整体压到四行", "结尾不要感叹号", "先保留版本"],
    },
    noise: {
      gaps: [0, 2_000, 2_000, 2_000, 2_000, 2_000],
      texts: ["哈哈", "[图片: synthetic.jpg]", "[表情]", "？", "嗯嗯", "在吗"],
    },
  };
  const turns: QqConversationTurn[] = [];
  let order = 0;
  let line = 0;
  for (const [categoryIndex, category] of BENCHMARK_CATEGORIES.entries()) {
    const definition = definitions[category];
    const conversationKey = `ob11:gSYNTHETIC${categoryIndex}`;
    let timestamp = Date.UTC(2026, 1, categoryIndex + 1, 8, 0, 0, 125);
    definition.texts.forEach((text, index) => {
      timestamp += definition.gaps[index] ?? 0;
      turns.push(turn({ category, text, timestamp, line: ++line, order: order++, conversationKey }));
      if (index === 0 && category === "memory") {
        turns.push(turn({ category, text: "记住了你的偏好。", timestamp: timestamp + 125, line: ++line, order: order++, conversationKey, role: "assistant", speaker: "bot" }));
      }
    });
  }
  return {
    name: "synthetic-six-categories",
    kind: "file",
    sha256: "a".repeat(64),
    files: [],
    stats: { files: 1, lines: line, emptyLines: 0, validTurns: turns.length, badLines: 0, filteredRoles: 0, bytes: 0 },
    turns,
  };
}

function turn(input: {
  category: BenchmarkCategory;
  text: string;
  timestamp: number;
  line: number;
  order: number;
  conversationKey: string;
  role?: "user" | "assistant";
  speaker?: string;
}): QqConversationTurn {
  return {
    role: input.role ?? "user",
    speaker: input.speaker ?? "合成用户",
    text: input.text,
    ts: input.timestamp,
    conversationKey: input.conversationKey,
    source: {
      sourceName: "synthetic-six-categories",
      fileName: `${input.category}.jsonl`,
      line: input.line,
      order: input.order,
    },
  };
}
