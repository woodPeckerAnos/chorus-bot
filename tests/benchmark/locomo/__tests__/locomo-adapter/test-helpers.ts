import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const PRE_SUMMARY_SENTINEL = "SECRET_PREGENERATED_SUMMARY_DO_NOT_LEAK";
export const PRE_EVENT_SENTINEL = "SECRET_EVENT_SUMMARY_DO_NOT_LEAK";
export const PRE_OBS_SENTINEL = "SECRET_OBSERVATION_DO_NOT_LEAK";

/** 构造包含全部关键边界特征的迷你 synthetic locomo-mini.json 夹具。 */
export function buildSyntheticLocomoMiniJson(): unknown[] {
  return [
    {
      sample_id: "conv-mini-1",
      // 反作弊干扰项：必须被 loader 彻底丢弃
      session_summary: {
        session_1_summary: PRE_SUMMARY_SENTINEL,
        session_2_summary: PRE_SUMMARY_SENTINEL,
      },
      event_summary: {
        events_session_1: PRE_EVENT_SENTINEL,
      },
      observation: {
        session_1_observation: PRE_OBS_SENTINEL,
      },
      conversation: {
        speaker_a: "Caroline",
        speaker_b: "Melanie",
        // 故意乱序存放 session_2 与 session_1，验证 loader 按编号升序排序
        session_2_date_time: "3:15 pm on 14 May, 2023",
        session_2: [
          {
            dia_id: "D2:1",
            speaker: "Melanie",
            text: "How did your pottery workshop go yesterday?",
          },
          {
            dia_id: "D2:2",
            speaker: "Caroline",
            text: "It was amazing! I made a blue ceramic mug at the Cedar Studio.",
            blip_caption: "a handmade blue ceramic mug on a wooden table",
          },
        ],
        session_1_date_time: "1:56 pm on 8 May, 2023",
        session_1: [
          {
            dia_id: "D1:1",
            speaker: "Caroline",
            text: "Hey Melanie! I just joined the LGBTQ support group this week.",
          },
          {
            dia_id: "D1:2",
            speaker: "Melanie",
            text: "That is wonderful! I painted a sunrise by the lake last Sunday.",
            blip_caption: "a colorful oil painting of a sunrise over a calm lake",
          },
          {
            dia_id: "D1:3",
            speaker: "Caroline",
            text: "I also adopted a rescue dog named Milo from the shelter.",
          },
        ],
      },
      qa: [
        {
          question: "What did Caroline make at the studio she visited before May 14?",
          answer: "A blue ceramic mug",
          evidence: ["D2:1", "D2:2"],
          category: 1, // multi_hop
        },
        {
          question: "When did Caroline attend the pottery workshop?",
          answer: "13 May 2023",
          evidence: ["D2:1"],
          category: 2, // temporal
        },
        {
          question: "What kind of creative hobby does Melanie enjoy?",
          answer: "Oil painting landscapes",
          evidence: ["D1:2"],
          category: 3, // open_domain
        },
        {
          question: "What is the name of Caroline's rescue dog?",
          answer: "Milo",
          evidence: ["D1:3"],
          category: 4, // single_hop
        },
        {
          question: "What color is Melanie's pet parrot?",
          // Category 5 无 answer，仅有错误前提干扰项 adversarial_answer
          adversarial_answer: "Green",
          evidence: [],
          category: 5, // adversarial
        },
      ],
    },
  ];
}

/** 根据文本关键词生成确定性归一化向量，保证相似查询在测试中精准命中对应窗口。 */
export function deterministicEmbedVector(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = [
    lower.includes("mug") || lower.includes("pottery") || lower.includes("cedar") ? 1 : 0.05,
    lower.includes("milo") || lower.includes("dog") || lower.includes("shelter") ? 1 : 0.05,
    lower.includes("paint") || lower.includes("sunrise") || lower.includes("lake") ? 1 : 0.05,
    lower.includes("lgbtq") || lower.includes("support") ? 1 : 0.05,
    lower.includes("parrot") ? 1 : 0.05,
    0.1,
  ];
  return vec;
}

const tempDirs: string[] = [];

export function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "chorus-locomo-test-"));
  tempDirs.push(dir);
  return dir;
}

/** 清空本测试文件创建的全部临时目录（各测试文件在 afterEach 中调用）。 */
export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
}
