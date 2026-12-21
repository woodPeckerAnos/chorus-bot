import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import type { ChannelCapabilities } from "@chorus-bot/contracts";
import pngChunkText from "png-chunk-text";
import { describe, expect, it } from "vitest";
import {
  applySafeCardMacros,
  compileSillyTavernCard,
  decoratePrompt,
  extractSillyTavernCardFromPng,
  loadCharacterCardFromFile,
  loadDefaultStyleCard,
  parseMesExamples,
  parseSillyTavernCardJson,
  parseStyleCardBuffer,
  type SillyTavernCardV2,
  type SillyTavernCardV3,
} from "../index.js";

const PLAIN_IM_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: "none",
  markdown: "plain_text",
  thinkingChannel: "drop",
  interactionUI: "numbered_text",
  maxMessageChars: 400,
  mediaInbound: ["image", "audio"],
};

const WEB_FULL_CAPABILITIES: ChannelCapabilities = {
  streamingEdit: "native",
  markdown: "full",
  thinkingChannel: "collapsible",
  interactionUI: "modal_overlay",
  maxMessageChars: 4000,
  mediaInbound: ["image", "audio", "video", "location", "thread_log"],
};

/** 标准 IEEE 802.3 CRC-32，用于构造能通过 png-chunks-extract 严格校验的合法最小 PNG。 */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lengthBuf = Buffer.alloc(4);
  lengthBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lengthBuf, typeBytes, Buffer.from(data), crcBuf]);
}

function encodeITxtData(keyword: string, text: string, compressed: boolean): Uint8Array {
  const payload = Buffer.from(text, "utf8");
  const body = compressed ? deflateSync(payload) : payload;
  return Buffer.concat([
    Buffer.from(keyword, "latin1"),
    Buffer.from([0, compressed ? 1 : 0, 0, 0, 0]),
    body,
  ]);
}

/** 生成 1x1 像素合法最小 PNG，并注入任意自定义文本块（tEXt / iTXt）。 */
function buildMinimalPng(
  extraChunks: readonly { readonly type: string; readonly data: Uint8Array }[],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // 1x1 RGBA IHDR (13 bytes)
  const ihdrData = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  // 1x1 透明像素的 zlib 压缩 scanline: filter(0) + RGBA(0,0,0,0)
  const idatData = deflateSync(Buffer.from([0, 0, 0, 0, 0]));
  return Buffer.concat([
    signature,
    encodePngChunk("IHDR", ihdrData),
    ...extraChunks.map((chunk) => encodePngChunk(chunk.type, chunk.data)),
    encodePngChunk("IDAT", idatData),
    encodePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("extensions/style-pipeline", () => {
  it("兼容加载旧版 YAML 角色卡（使用社区 yaml 库），并按 ChannelCapabilities 动态叠层去 AI 味", async () => {
    const cardPath = fileURLToPath(new URL("../../cards/default.yaml", import.meta.url));
    const card = await loadCharacterCardFromFile(cardPath);
    expect(card.name).toBe("Chorus");
    expect(card.traits.length).toBeGreaterThanOrEqual(3);

    const result = decoratePrompt(
      {
        sessionId: "s1",
        turnId: "t1",
        baseSystemPrompt: "基础核心提示词。",
        capabilities: PLAIN_IM_CAPABILITIES,
      },
      { card },
    );

    expect(result.systemPrompt).toContain("基础核心提示词。");
    expect(result.systemPrompt).toContain("禁止总-分-总八股结构");
    expect(result.systemPrompt).toContain("目标端仅支持纯文本");
    expect(result.systemPrompt).toContain("400 字");
    expect(result.fewShots?.length).toBeGreaterThanOrEqual(3);
  });

  it("解析内置默认 SillyTavern V2 JSON 样本卡，保留第三方 extensions 元数据并独立输出 postHistoryInstructions", async () => {
    const loaded = await loadDefaultStyleCard();
    expect(loaded.format).toBe("sillytavern");
    if (loaded.format !== "sillytavern") throw new Error("expected sillytavern card");

    expect(loaded.card.spec).toBe("chara_card_v2");
    expect(loaded.card.data.name).toBe("Chorus");
    expect(loaded.card.data.extensions["chorus"]).toEqual({
      styleTier: "default",
      antiAiPreset: "conversational-direct",
    });

    const decorated = decoratePrompt(
      {
        sessionId: "s-v2",
        turnId: "t-v2",
        baseSystemPrompt: "Ring 0 核心基线。",
        capabilities: WEB_FULL_CAPABILITIES,
        metadata: {
          userName: "林远",
          recentMessages: ["最近一直在研究 Ring 0 网关和 ContextCompiler"],
        },
      },
      { card: loaded },
    );

    expect(decorated.cardName).toBe("Chorus");
    expect(decorated.postHistoryInstructions).toBeDefined();
    expect(decorated.postHistoryInstructions).toContain("保持 Chorus 一贯的直白");
    expect(decorated.systemPrompt).toContain("Ring 0 核心基线。");
    // 常驻世界书（constant=true）安全位于稳态 System Prompt 头部；
    // 动态关键词世界书（constant=false）独立输出至 dynamicLorebookBlocks，严禁污染头部前缀缓存。
    expect(decorated.systemPrompt).toContain("[世界书·常驻]");
    expect(decorated.systemPrompt).not.toContain("[世界书·架构]");
    expect(decorated.systemPrompt).not.toContain("FORBIDDEN_DISABLED_LOREBOOK_SENTINEL");
    expect(decorated.dynamicLorebookBlocks?.join("\n")).toContain("[世界书·架构]");
    expect(decorated.dynamicLorebookBlocks?.join("\n")).not.toContain(
      "FORBIDDEN_DISABLED_LOREBOOK_SENTINEL",
    );
    expect(decorated.systemPrompt).toContain("禁止总-分-总八股结构");
    expect(decorated.fewShots?.length).toBeGreaterThanOrEqual(6);
  });

  it("提取合法最小 PNG 角色卡：支持 chara（V2 tEXt）、ccv3 优先于 chara 以及未压缩/压缩 iTXt", () => {
    const v2Card: SillyTavernCardV2 = {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "Aria-V2",
        description: "{{char}} 是 V2 卡片角色，正和 {{user}} 对话。",
        personality: "冷静、克制",
        scenario: "深夜实验室",
        first_mes: "你好，{{user}}。",
        mes_example: "<START>\n{{user}}: 测试一下\n{{char}}: 收到，系统正常。",
        creator_notes: "",
        system_prompt: "保持简短回复。",
        post_history_instructions: "V2 尾部指令：回复不超过三句。",
        alternate_greetings: ["欢迎回来，{{user}}。"],
        tags: ["v2"],
        creator: "tester",
        character_version: "2.0",
        extensions: {
          vendor_custom_flag: true,
          nested_meta: { score: 42 },
        },
      },
    };

    const v3Card: SillyTavernCardV3 = {
      spec: "chara_card_v3",
      spec_version: "3.0",
      data: {
        name: "Aria-FullName",
        nickname: "Aria-V3",
        description: "{{char}} 是 V3 增强角色。",
        personality: "犀利",
        scenario: "轨道空间站",
        first_mes: "坐标已锁定，{{user}}。",
        mes_example: "",
        creator_notes: "",
        system_prompt: "",
        post_history_instructions: "V3 尾部指令：直接给数据结论。",
        alternate_greetings: [],
        group_only_greetings: ["全员在线。"],
        tags: ["v3"],
        creator: "tester",
        character_version: "3.0",
        extensions: {
          v3_third_party: { enabled: true },
        },
      },
    };

    // 1. 仅含 chara 的 V2 PNG
    const v2Base64 = Buffer.from(JSON.stringify(v2Card), "utf8").toString("base64");
    const pngV2 = buildMinimalPng([
      { type: "tEXt", data: pngChunkText.encode("chara", v2Base64).data },
    ]);
    const extractedV2 = extractSillyTavernCardFromPng(pngV2);
    expect(extractedV2.chunkKeyword).toBe("chara");
    expect(extractedV2.chunkType).toBe("tEXt");
    expect(extractedV2.card.spec).toBe("chara_card_v2");
    expect(extractedV2.card.data.extensions["vendor_custom_flag"]).toBe(true);
    expect(extractedV2.card.data.extensions["nested_meta"]).toEqual({ score: 42 });

    // 2. 同时包含 chara 与 ccv3：必须优先读取 ccv3
    const v3Base64 = Buffer.from(JSON.stringify(v3Card), "utf8").toString("base64");
    const pngBoth = buildMinimalPng([
      { type: "tEXt", data: pngChunkText.encode("chara", v2Base64).data },
      { type: "tEXt", data: pngChunkText.encode("ccv3", v3Base64).data },
    ]);
    const extractedPriority = extractSillyTavernCardFromPng(pngBoth);
    expect(extractedPriority.chunkKeyword).toBe("ccv3");
    expect(extractedPriority.card.spec).toBe("chara_card_v3");
    expect(extractedPriority.card.data.extensions["v3_third_party"]).toEqual({ enabled: true });
    const compiledV3 = compileSillyTavernCard(extractedPriority.card, { userName: "Kira" });
    expect(compiledV3.displayName).toBe("Aria-V3");
    expect(compiledV3.description).toBe("Aria-V3 是 V3 增强角色。");

    // 3. 兼容压缩与未压缩 iTXt
    const pngITxtPlain = buildMinimalPng([
      { type: "iTXt", data: encodeITxtData("chara", v2Base64, false) },
    ]);
    expect(parseStyleCardBuffer(pngITxtPlain, "card.png").format).toBe("sillytavern");

    const pngITxtCompressed = buildMinimalPng([
      { type: "iTXt", data: encodeITxtData("ccv3", v3Base64, true) },
    ]);
    const extractedCompressed = extractSillyTavernCardFromPng(pngITxtCompressed);
    expect(extractedCompressed.chunkKeyword).toBe("ccv3");
    expect(extractedCompressed.chunkType).toBe("iTXt");
    expect(extractedCompressed.card.data.name).toBe("Aria-FullName");
  });

  it("安全宏替换与 <START> 多轮对话解析：免疫 $&/$1 替换注入并正确切分对话锚点", () => {
    const replaced = applySafeCardMacros("{{char}} 对 {{USER}} 说：你好 {{char}}", {
      charName: "Bot$&1",
      userName: "User$1$$",
    });
    expect(replaced).toBe("Bot$&1 对 User$1$$ 说：你好 Bot$&1");

    const mesExample = [
      "<START>",
      "{{user}}: 这段查询太慢了。",
      "顺便看看索引。",
      "{{char}}: 先跑 EXPLAIN 看有没有全表扫描。",
      "把联合索引最左前缀对齐即可。",
      "<START>",
      "{{user}}: 晚饭吃什么？",
      "{{char}}: 天冷喝碗热汤面吧。",
    ].join("\n");

    const parsed = parseMesExamples(mesExample, { charName: "Chorus", userName: "小明" });
    expect(parsed.blocks).toHaveLength(2);
    expect(parsed.blocks[0]?.messages).toHaveLength(2);
    expect(parsed.blocks[0]?.messages[0]?.content).toBe("这段查询太慢了。\n顺便看看索引。");
    expect(parsed.blocks[0]?.messages[1]?.content).toBe(
      "先跑 EXPLAIN 看有没有全表扫描。\n把联合索引最左前缀对齐即可。",
    );
    expect(parsed.fewShots).toEqual([
      {
        user: "这段查询太慢了。\n顺便看看索引。",
        assistant: "先跑 EXPLAIN 看有没有全表扫描。\n把联合索引最左前缀对齐即可。",
      },
      {
        user: "晚饭吃什么？",
        assistant: "天冷喝碗热汤面吧。",
      },
    ]);
  });

  it("character_book 五类规则全覆盖：constant / 单键 / selective 双键 / use_regex / enabled=false 永不注入，及 scan_depth / insertion_order / before_char & after_char / token_budget", () => {
    const card = parseSillyTavernCardJson({
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name: "LoreTester",
        description: "角色本体描述",
        personality: "严谨",
        scenario: "测试场",
        first_mes: "开始",
        mes_example: "",
        system_prompt: "",
        post_history_instructions: "尾部收束规则",
        extensions: { custom_tag: "ok" },
        character_book: {
          scan_depth: 2,
          token_budget: 260,
          entries: [
            {
              id: "c1",
              name: "constant-entry",
              keys: [],
              content: "【常驻】{{char}} 始终知晓的基石事实。",
              enabled: true,
              constant: true,
              insertion_order: 20,
              priority: 100,
              position: "before_char",
            },
            {
              id: "s1",
              name: "single-key-entry",
              keys: ["量子计算"],
              content: "【单键】提及量子计算时激活。",
              enabled: true,
              constant: false,
              selective: false,
              insertion_order: 10,
              priority: 80,
              position: "before_char",
            },
            {
              id: "sel1",
              name: "selective-dual-entry",
              keys: ["东京"],
              secondary_keys: ["拉面", "居酒屋"],
              content: "【双键】同时提到东京与拉面/居酒屋时激活。",
              enabled: true,
              constant: false,
              selective: true,
              insertion_order: 30,
              priority: 70,
              position: "after_char",
            },
            {
              id: "rx1",
              name: "regex-entry",
              keys: ["/ERR_[0-9]{4}/"],
              content: "【正则】精准命中大写 ERR_xxxx 错误码。",
              enabled: true,
              constant: false,
              use_regex: true,
              case_sensitive: true,
              insertion_order: 40,
              priority: 75,
              position: "after_char",
            },
            {
              id: "bad-rx",
              name: "invalid-regex-entry",
              keys: ["/[unclosed/"],
              content: "【非法正则】不应崩溃也不应命中。",
              enabled: true,
              use_regex: true,
              insertion_order: 45,
              position: "after_char",
            },
            {
              id: "off1",
              name: "disabled-constant-entry",
              keys: ["东京", "拉面", "量子计算"],
              content: "【禁用哨兵】绝不能被注入。",
              enabled: false,
              constant: true,
              insertion_order: 1,
              priority: 999,
              position: "before_char",
            },
          ],
        },
      },
    });

    // 场景 A：仅命中主 key（东京）但未命中 secondary_keys，且小写 err_1234 不满足 case_sensitive=true；
    // 旧消息里的“量子计算”落在 scan_depth=2 之外，不应被扫描到。
    const caseA = compileSillyTavernCard(card, {
      userName: "Alice",
      recentMessages: ["很早之前提过量子计算", "今天在东京散步", "日志里有小写 err_1234"],
    });
    expect(caseA.lorebook.matchedEntries.map((e) => e.id)).toEqual(["c1"]);
    expect(caseA.lorebook.matchedEntries.some((e) => e.id === "off1")).toBe(false);

    // 场景 B：最近 2 条同时触发单键、selective 双键与大写正则；disabled 条目仍绝不注入。
    const caseB = compileSillyTavernCard(card, {
      userName: "Alice",
      recentMessages: ["无关历史", "帮我查量子计算，还有东京哪里吃拉面", "刚复现了 ERR_5032 报错"],
    });
    // 按 insertion_order 升序：s1(10) -> c1(20) -> sel1(30) -> rx1(40)
    expect(caseB.lorebook.matchedEntries.map((e) => e.id)).toEqual(["s1", "c1", "sel1", "rx1"]);
    expect(caseB.lorebook.beforeChar.map((e) => e.id)).toEqual(["s1", "c1"]);
    expect(caseB.lorebook.afterChar.map((e) => e.id)).toEqual(["sel1", "rx1"]);

    // 前缀缓存友好注入：
    // - Turn 1 不命中任何动态条目；
    // - Turn 2 命中声明了 position="before_char" 的单键动态条目（s1）、双键条目（sel1）与正则条目（rx1）；
    // - 两轮稳态 System Prompt 头部必须字节级完全相等，仅 constant=true 的 c1 位于角色本体前；
    // - 所有 constant=false 动态命中条目（含 before_char）必须落入 dynamicLorebookBlocks。
    const turn1 = decoratePrompt(
      {
        sessionId: "s-lore",
        turnId: "t-lore-1",
        baseSystemPrompt: "BASE",
        capabilities: WEB_FULL_CAPABILITIES,
        metadata: {
          userName: "Alice",
          recentMessages: ["普通闲聊，不命中任何动态关键词"],
        },
      },
      { card },
    );
    const turn2 = decoratePrompt(
      {
        sessionId: "s-lore",
        turnId: "t-lore-2",
        baseSystemPrompt: "BASE",
        capabilities: WEB_FULL_CAPABILITIES,
        metadata: {
          userName: "Alice",
          recentMessages: ["量子计算 东京 拉面", "ERR_5032"],
        },
      },
      { card },
    );
    expect(turn2.systemPrompt).toBe(turn1.systemPrompt);
    const idxStaticBefore = turn2.systemPrompt.indexOf("【常驻】");
    const idxChar = turn2.systemPrompt.indexOf("角色本体描述");
    expect(idxStaticBefore).toBeGreaterThan(-1);
    expect(idxChar).toBeGreaterThan(idxStaticBefore);
    // 即便 s1 声明了 position: "before_char"，因 constant=false 绝不得进入头部 systemPrompt。
    expect(turn2.systemPrompt).not.toContain("【单键】");
    expect(turn2.systemPrompt).not.toContain("【双键】");
    expect(turn2.systemPrompt).not.toContain("【正则】");
    expect(turn2.systemPrompt).not.toContain("【禁用哨兵】");
    expect(turn1.dynamicLorebookBlocks).toBeUndefined();
    expect(turn2.dynamicLorebookBlocks).toEqual([
      "【单键】提及量子计算时激活。",
      "【双键】同时提到东京与拉面/居酒屋时激活。",
      "【正则】精准命中大写 ERR_xxxx 错误码。",
    ]);
    expect(turn2.postHistoryInstructions).toBe("尾部收束规则");

    // 场景 C：极紧 token_budget 下只保留高优先级常驻条目，不超预算。
    const baseBook = card.data.character_book;
    if (baseBook === undefined || baseBook === null) {
      throw new Error("expected character_book to be defined");
    }
    const tightBudgetCard: SillyTavernCardV2 = {
      ...card,
      spec: "chara_card_v2",
      data: {
        ...card.data,
        character_book: {
          ...baseBook,
          token_budget: 35,
        },
      },
    };
    const caseC = compileSillyTavernCard(tightBudgetCard, {
      recentMessages: ["量子计算 东京 拉面 ERR_5032"],
    });
    expect(caseC.lorebook.matchedEntries.map((e) => e.id)).toEqual(["c1"]);
    expect(caseC.lorebook.totalTokens).toBeLessThanOrEqual(35);
  });
});
