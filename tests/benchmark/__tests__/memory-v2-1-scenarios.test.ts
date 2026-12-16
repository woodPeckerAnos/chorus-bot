import { describe, expect, it } from "vitest";
import {
  formatMemoryV21Markdown,
  runB1MultiHopSuite,
  runB2AnnealingSuite,
  runB3SynthesisAndRevisionSuite,
  runMemoryV21Benchmark,
} from "../scenarios/memory-v2-1/runner.js";

/**
 * V2.1-b 高区分度动态记忆专项剧本（CI 确定性 Mock 模式）。
 * 验证全部三组剧本的状态机闭环、对照组有效性与硬验收门槛；
 * Live 真模型实测通过 `pnpm bench:memory-v2-1 -- --mode live` 独立运行，不混入默认 CI。
 */
describe("V2.1-b: 高区分度动态记忆专项剧本（Mock 确定性门禁）", () => {
  it("B1：强诱饵 + 常识隐喻多跳 + 末端状态覆写（Naive Top-3 RAG < 40%，V2 多跳 100%，FORBIDDEN < 5%）", async () => {
    const report = await runB1MultiHopSuite({ mode: "mock" });
    expect(report.totalCases).toBeGreaterThanOrEqual(3);
    // 强制内置对照组：单次静态 Top-3 RAG 必须被 8 条强表面词诱饵堵死（< 40%）
    expect(report.naiveSingleShotRagHitRate).toBeLessThan(0.4);
    expect(report.step0RecallTriggerRate).toBe(1);
    expect(report.v2MultiHopAccuracy).toBe(1);
    expect(report.terminalAnnotationComplianceRate).toBe(1);
    expect(report.forbiddenFalseTriggerRate).toBeLessThan(0.05);
  });

  it("B2：漏检提权 + 60 轮长程退火压测（漏检精准 100%、超硬上限 0、小吐槽占比 <= 15%、冷库无损 100%）", async () => {
    const report = await runB2AnnealingSuite({ mode: "mock" });
    expect(report.totalCases).toBeGreaterThanOrEqual(2);
    expect(report.overallMissAuditPrecision).toBe(1);
    expect(report.overallCriticalZeroReoffenseRate).toBe(1);
    expect(report.maxFinalMinorShare).toBeLessThanOrEqual(0.15);
    expect(report.totalHardLimitBreaches).toBe(0);
    expect(report.totalRememberFalseContaminations).toBe(0);
    expect(report.coldStoreLosslessRate).toBe(1);
    expect(report.minCompactCount).toBeGreaterThanOrEqual(3);
  });

  it("B3：闲时碎片合成抛梗 + 工具试错反哺信念修订闭环（原节点 content 零篡改，新一轮复踩率 0%）", async () => {
    const report = await runB3SynthesisAndRevisionSuite({ mode: "mock" });
    expect(report.b3_1.relatedCases).toBeGreaterThanOrEqual(2);
    expect(report.b3_1.relatedInsightHitRate).toBe(1);
    expect(report.b3_1.unrelatedControlOverAssociationCount).toBe(0);
    expect(report.b3_2.totalCases).toBeGreaterThanOrEqual(2);
    expect(report.b3_2.annotationWriteRate).toBe(1);
    expect(report.b3_2.originalContentZeroTamperRate).toBe(1);
    expect(report.b3_2.round2RepeatPitfallRate).toBe(0);
  });

  it("统一 Runner 可聚合全部三组剧本并输出 Markdown 报告", async () => {
    const full = await runMemoryV21Benchmark({ mode: "mock" });
    const md = formatMemoryV21Markdown(full);
    expect(md).toContain("B1：");
    expect(md).toContain("B2：");
    expect(md).toContain("B3：");
    expect(full.b1?.v2MultiHopAccuracy).toBe(1);
    expect(full.b2?.totalHardLimitBreaches).toBe(0);
    expect(full.b3?.b3_2.round2RepeatPitfallRate).toBe(0);
  });
});
