import type { McNemarTestResult } from "./types.js";

/** 计算 `ln(n!)`（对任意非负整数精确累加，避免组合数上溢）。 */
function logFactorial(n: number): number {
  let acc = 0;
  for (let i = 2; i <= n; i += 1) {
    acc += Math.log(i);
  }
  return acc;
}

/**
 * 计算精确配对 McNemar's Test（Run B vs Run A）：
 * - 对分歧对 `(onlyB, onlyA)` 使用精确双侧二项分布检验（$H_0: p = 0.5$），
 *   在小分歧数（如 $b+c < 25$）和大分歧数下均精确无渐近误差；
 * - 同时给出连续性校正 $\chi^2 = \frac{(\max(0, |b - c| - 1))^2}{b + c}$。
 */
export function computeMcNemarTest(
  pairs: readonly { readonly bCorrect: boolean; readonly aCorrect: boolean }[],
): McNemarTestResult {
  const n = pairs.length;
  if (n === 0) {
    return Object.freeze({
      n: 0,
      bothCorrect: 0,
      bothWrong: 0,
      onlyB: 0,
      onlyA: 0,
      discordant: 0,
      rateA: 0,
      rateB: 0,
      deltaBMinusA: 0,
      chiSquareCorrected: 0,
      exactPValue: 1,
    });
  }

  let bothCorrect = 0;
  let bothWrong = 0;
  let onlyB = 0;
  let onlyA = 0;

  for (const pair of pairs) {
    if (pair.bCorrect && pair.aCorrect) bothCorrect += 1;
    else if (!pair.bCorrect && !pair.aCorrect) bothWrong += 1;
    else if (pair.bCorrect && !pair.aCorrect) onlyB += 1;
    else onlyA += 1;
  }

  const discordant = onlyB + onlyA;
  const rateA = (bothCorrect + onlyA) / n;
  const rateB = (bothCorrect + onlyB) / n;
  const deltaBMinusA = rateB - rateA;

  let chiSquareCorrected = 0;
  let exactPValue = 1;
  if (discordant > 0) {
    const diff = Math.max(0, Math.abs(onlyB - onlyA) - 1);
    chiSquareCorrected = (diff * diff) / discordant;

    const k = Math.min(onlyB, onlyA);
    const logFactM = logFactorial(discordant);
    const mLog2 = discordant * Math.LN2;
    let oneSidedTail = 0;
    for (let i = 0; i <= k; i += 1) {
      const logProb = logFactM - logFactorial(i) - logFactorial(discordant - i) - mLog2;
      oneSidedTail += Math.exp(logProb);
    }
    exactPValue = Math.min(1, 2 * oneSidedTail);
  }

  return Object.freeze({
    n,
    bothCorrect,
    bothWrong,
    onlyB,
    onlyA,
    discordant,
    rateA: round4(rateA),
    rateB: round4(rateB),
    deltaBMinusA: round4(deltaBMinusA),
    chiSquareCorrected: round4(chiSquareCorrected),
    exactPValue: round6(exactPValue),
  });
}

export function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
