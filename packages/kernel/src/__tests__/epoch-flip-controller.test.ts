import { describe, expect, it } from "vitest";
import { EpochFlipController, evaluateEpochCostGate } from "../epoch-flip-controller.js";

/** 生成确定性长度的 ASCII 文本，使 `estimateCanvasTokens` 精确等于目标 token 数（4 ASCII = 1 token）。 */
function asciiTokens(tokens: number): string {
  return "a".repeat(Math.max(0, tokens * 4));
}

describe("EpochFlipController (V2.2 前台 Epoch 整块翻页与 Cost Gate)", () => {
  it("Epoch 内只追加不逐轮弹出最老消息，并在达到阈值且 Cost Gate 通过时放行", () => {
    // 每轮 100 tokens（user 50 + assistant 50），overlap=2，H=16，ratio=10
    // 第 5 轮时：evict=3 轮 (300 tokens)，keep=2 轮 (200 tokens)
    // G_save = 16 * 300 = 4800 > C_rewrite = 10 * 200 = 2000 -> 放行！
    const ctrl = new EpochFlipController({
      config: {
        epochFlipTurns: 5,
        epochFlipTokens: 10_000,
        epochHardCeilingTokens: 20_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });
    const sid = "s-cost-pass";

    for (let i = 1; i <= 4; i += 1) {
      ctrl.recordCommittedTurn({
        sessionId: sid,
        turnId: `t${i}`,
        userText: asciiTokens(50),
        assistantText: asciiTokens(50),
      });
      // Epoch 内绝不提前弹出最老消息
      expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual(
        Array.from({ length: i }, (_, idx) => `t${idx + 1}`),
      );
      expect(ctrl.beginFlipIfEligible(sid)).toBeUndefined();
    }

    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t5",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });

    const evalRes = ctrl.evaluate(sid);
    expect(evalRes.shouldFlip).toBe(true);
    expect(evalRes.reason).toBe("cost_gate_passed");
    expect(evalRes.evictableTokens).toBe(300);
    expect(evalRes.keptOverlapTokens).toBe(200);
    expect(evalRes.rewriteCost).toBe(2000);
    expect(evalRes.projectedSavings).toBe(4800);

    const flip = ctrl.beginFlipIfEligible(sid);
    expect(flip?.flipWatermarkTurnId).toBe("t5");
    expect(flip?.triggerReason).toBe("cost_gate_passed");

    // 确认落盘后提交翻页：保留最近 2 轮（t4, t5），裁掉 t1..t3，并累加未偿缓存债务 2000
    const committed = ctrl.commitFlip(sid, "t5");
    expect(committed.committed).toBe(true);
    expect(committed.evictedTurnIds).toEqual(["t1", "t2", "t3"]);
    expect(committed.keptOverlapTurnIds).toEqual(["t4", "t5"]);
    expect(committed.addedCacheDebt).toBe(2000);
    expect(committed.unpaidCacheDebt).toBe(2000);
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual(["t4", "t5"]);
  });

  it("Cost Gate 拦截不划算的翻页（G_save <= C_rewrite + unpaidCacheDebt）", () => {
    // 场景：近期 overlap 极重（每轮 500 tokens，keep=2 轮 => 1000 tokens => C_rewrite = 10000），
    // 而可释放旧历史很轻（2 轮共 200 tokens => G_save = 16 * 200 = 3200 <= 10000）-> 必须推迟翻页！
    const ctrl = new EpochFlipController({
      config: {
        epochFlipTurns: 4,
        epochFlipTokens: 1000,
        epochHardCeilingTokens: 20_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });
    const sid = "s-cost-defer";

    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t1",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t2",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t3",
      userText: asciiTokens(250),
      assistantText: asciiTokens(250),
    });
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t4",
      userText: asciiTokens(250),
      assistantText: asciiTokens(250),
    });

    const evalRes = ctrl.evaluate(sid);
    expect(evalRes.shouldFlip).toBe(false);
    expect(evalRes.reason).toBe("deferred_by_cost_gate");
    expect(evalRes.projectedSavings).toBe(3200);
    expect(evalRes.rewriteCost).toBe(10_000);

    expect(ctrl.beginFlipIfEligible(sid)).toBeUndefined();
    expect(ctrl.getSessionSnapshot(sid).deferredByCostGateCount).toBe(1);
    // 窗口完好无损
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual(["t1", "t2", "t3", "t4"]);
  });

  it("未偿缓存债务（unpaidCacheDebt）在翻页后累积并逐轮按实际省下成本衰减偿还", () => {
    // 每轮 100 tokens，overlap=2，H=16，ratio=10
    // 第 4 轮：evict=2 轮(200)，keep=2 轮(200)，G_save=3200 > C_rewrite=2000 -> 首次翻页成功！
    // 翻页后：unpaidCacheDebt = 2000，debtRepaymentPerTurn = 200。
    const ctrl = new EpochFlipController({
      config: {
        epochFlipTurns: 4,
        epochFlipTokens: 10_000,
        epochHardCeilingTokens: 20_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });
    const sid = "s-debt-decay";

    for (let i = 1; i <= 4; i += 1) {
      ctrl.recordCommittedTurn({
        sessionId: sid,
        turnId: `t${i}`,
        userText: asciiTokens(50),
        assistantText: asciiTokens(50),
      });
    }
    const flip1 = ctrl.beginFlipIfEligible(sid);
    expect(flip1?.flipWatermarkTurnId).toBe("t4");
    const c1 = ctrl.commitFlip(sid, "t4");
    expect(c1.unpaidCacheDebt).toBe(2000);

    // 接下来第 5、6 轮：
    // t5 落账 -> 债务 2000 - 200 = 1800（窗口共 3 轮：t3,t4,t5）
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t5",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });
    expect(ctrl.getSessionSnapshot(sid).unpaidCacheDebt).toBe(1800);

    // t6 落账 -> 债务 1800 - 200 = 1600（窗口共 4 轮：t3,t4,t5,t6）
    // 此时 evict=200, keep=200 => G_save=3200 <= C_rewrite(2000) + debt(1600) = 3600 -> 被未偿债务拦截！
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t6",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });
    expect(ctrl.getSessionSnapshot(sid).unpaidCacheDebt).toBe(1600);
    const evalAtT6 = ctrl.evaluate(sid);
    expect(evalAtT6.shouldFlip).toBe(false);
    expect(evalAtT6.reason).toBe("deferred_by_cost_gate");
    expect(evalAtT6.requiredThreshold).toBe(3600);

    // t7 落账 -> 债务 1600 - 200 = 1400（窗口共 5 轮：t3..t7）
    // 此时 evict=300, keep=200 => G_save=4800 > C_rewrite(2000) + debt(1400) = 3400 -> 偿还后放行！
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t7",
      userText: asciiTokens(50),
      assistantText: asciiTokens(50),
    });
    expect(ctrl.getSessionSnapshot(sid).unpaidCacheDebt).toBe(1400);
    const evalAtT7 = ctrl.evaluate(sid);
    expect(evalAtT7.shouldFlip).toBe(true);
    expect(evalAtT7.reason).toBe("cost_gate_passed");
  });

  it("硬天花板（epochHardCeilingTokens）与外部显式触发无条件绕过 Cost Gate 放行", () => {
    const config = {
      epochFlipTurns: 24,
      epochFlipTokens: 12_000,
      epochHardCeilingTokens: 1500,
      epochOverlapTurns: 2,
      epochCostHorizonTurns: 16,
      cacheWriteReadRatio: 100, // 极高重写倍率，确保常规 Cost Gate 必然拒绝
    };

    const turns = [
      { turnId: "t1", userText: "u1", assistantText: "a1", estimatedTokens: 100 },
      { turnId: "t2", userText: "u2", assistantText: "a2", estimatedTokens: 700 },
      { turnId: "t3", userText: "u3", assistantText: "a3", estimatedTokens: 700 },
    ];
    // totalTokens = 1500 >= hardCeiling(1500)，即使未偿债务高达 999999 也无条件放行
    const hardEval = evaluateEpochCostGate({
      turns,
      unpaidCacheDebt: 999_999,
      config,
    });
    expect(hardEval.shouldFlip).toBe(true);
    expect(hardEval.reason).toBe("hard_ceiling");

    // 低于所有阈值但外部显式触发（如跨夜长静默边界）同样无条件放行
    const externalEval = evaluateEpochCostGate({
      turns: turns.slice(0, 1),
      unpaidCacheDebt: 999_999,
      config: { ...config, epochHardCeilingTokens: 20_000 },
      forceExternalTrigger: true,
    });
    expect(externalEval.shouldFlip).toBe(true);
    expect(externalEval.reason).toBe("external_trigger");
  });

  it("并发水位线保护：翻页进行中禁止重入，水位线后新消息 100% 完整保留", () => {
    const ctrl = new EpochFlipController({
      config: {
        epochFlipTurns: 5,
        epochFlipTokens: 10_000,
        epochHardCeilingTokens: 20_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });
    const sid = "s-concurrent-wm";

    for (let i = 1; i <= 5; i += 1) {
      ctrl.recordCommittedTurn({
        sessionId: sid,
        turnId: `t${i}`,
        userText: `user-${i}-${asciiTokens(40)}`,
        assistantText: `bot-${i}-${asciiTokens(40)}`,
      });
    }

    // 在 t5 发起翻页，锁定 flipWatermarkTurnId = "t5"
    const flip = ctrl.beginFlipIfEligible(sid);
    expect(flip?.flipWatermarkTurnId).toBe("t5");
    expect(ctrl.getSessionSnapshot(sid).inFlightFlip?.flipWatermarkTurnId).toBe("t5");

    // 后台整理进行期间，用户连续发来 t6、t7，且 t8 处于 pendingUser 状态
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t6",
      userText: "concurrent-user-6",
      assistantText: "concurrent-bot-6",
    });
    ctrl.recordCommittedTurn({
      sessionId: sid,
      turnId: "t7",
      userText: "concurrent-user-7",
      assistantText: "concurrent-bot-7",
    });
    ctrl.recordPendingUserTurn(sid, "t8", "concurrent-pending-user-8");

    // 在途锁定：绝不允许并发重入第二次翻页
    expect(ctrl.evaluate(sid).reason).toBe("flip_in_flight");
    expect(ctrl.beginFlipIfEligible(sid, { forceExternalTrigger: true })).toBeUndefined();

    // 水位线快照仍精确停在 t5
    const upToWatermark = ctrl.getCommittedRecentTurnsUpTo(sid, flip!.flipWatermarkTurnId);
    expect(upToWatermark.some((m) => m.text.includes("concurrent-user-6"))).toBe(false);
    expect(upToWatermark.at(-1)?.text).toContain("bot-5");

    // 整理落盘后提交裁切：
    // 严格裁掉 t5 之前超过 overlap=2 轮的 t1..t3，保留桥接轮 t4..t5 + 水位线后并发轮 t6..t7 + pendingUser t8！
    const committed = ctrl.commitFlip(sid, flip!.flipWatermarkTurnId);
    expect(committed.committed).toBe(true);
    expect(committed.evictedTurnIds).toEqual(["t1", "t2", "t3"]);
    expect(committed.keptOverlapTurnIds).toEqual(["t4", "t5"]);
    expect(committed.preservedPostWatermarkTurnIds).toEqual(["t6", "t7"]);
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual(["t4", "t5", "t6", "t7"]);
    expect(ctrl.getActiveRecentTurns(sid).at(-1)).toEqual({
      role: "user",
      text: "concurrent-pending-user-8",
    });
    expect(ctrl.getSessionSnapshot(sid).inFlightFlip).toBeUndefined();
  });

  it("Fail-Closed 事务回退：整理失败或抛错时保持窗口零裁切、债务零更新并释放 inFlightFlip", async () => {
    const ctrl = new EpochFlipController({
      config: {
        epochFlipTurns: 5,
        epochFlipTokens: 10_000,
        epochHardCeilingTokens: 20_000,
        epochOverlapTurns: 2,
        epochCostHorizonTurns: 16,
        cacheWriteReadRatio: 10,
      },
    });
    const sid = "s-fail-closed";

    for (let i = 1; i <= 5; i += 1) {
      ctrl.recordCommittedTurn({
        sessionId: sid,
        turnId: `t${i}`,
        userText: asciiTokens(50),
        assistantText: asciiTokens(50),
      });
    }

    // 1. 返回 false（例如模型 JSON 校验失败或安全阀回滚）
    const resFalse = await ctrl.runFlipTransaction(sid, async () => false);
    expect(resFalse.triggered).toBe(true);
    expect(resFalse.aborted).toBe(true);
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
    expect(ctrl.getSessionSnapshot(sid).unpaidCacheDebt).toBe(0);
    expect(ctrl.getSessionSnapshot(sid).inFlightFlip).toBeUndefined();
    expect(ctrl.getSessionSnapshot(sid).failedFlipCount).toBe(1);

    // 2. 抛出异常（例如网络中断 / AbortSignal）
    await expect(
      ctrl.runFlipTransaction(sid, async () => {
        throw new Error("Simulated fork timeout");
      }),
    ).rejects.toThrow("Simulated fork timeout");
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
    expect(ctrl.getSessionSnapshot(sid).unpaidCacheDebt).toBe(0);
    expect(ctrl.getSessionSnapshot(sid).inFlightFlip).toBeUndefined();
    expect(ctrl.getSessionSnapshot(sid).failedFlipCount).toBe(2);

    // 3. 锁已释放，下一安全时机重试可直接成功提交
    const resRetry = await ctrl.runFlipTransaction(sid, async () => true);
    expect(resRetry.triggered).toBe(true);
    expect(resRetry.commitResult?.committed).toBe(true);
    expect(ctrl.getCommittedTurns(sid).map((t) => t.turnId)).toEqual(["t4", "t5"]);
  });
});
