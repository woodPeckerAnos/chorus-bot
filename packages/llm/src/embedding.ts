import { LlmProviderError } from "./errors.js";

/**
 * 对原始浮点向量执行 L2 归一化，输出 Float32Array。
 *
 * 归一化后两个向量的余弦相似度等价于直接点积（dotProduct），
 * 可在检索热路径省去重复开方计算。零向量直接返回全 0，绝不产生 NaN。
 */
export function l2Normalize(values: readonly number[]): Float32Array {
  const result = new Float32Array(values.length);
  if (values.length === 0) {
    return result;
  }

  let sumOfSquares = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new LlmProviderError(`Embedding vector contained non-finite value at index ${index}.`);
    }
    sumOfSquares += value * value;
  }

  const norm = Math.sqrt(sumOfSquares);
  if (norm === 0 || !Number.isFinite(norm)) {
    return result;
  }

  for (let index = 0; index < values.length; index += 1) {
    result[index] = (values[index] as number) / norm;
  }
  return result;
}

/**
 * 计算两个已 L2 归一化的同维度向量的点积（即余弦相似度）。
 * 维度不一致时直接抛出异常，防止跨模型/跨维度向量被误比较。
 */
export function dotProduct(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) {
    throw new RangeError(
      `Embedding dimension mismatch: left=${left.length}, right=${right.length}.`,
    );
  }
  let sum = 0;
  for (let index = 0; index < left.length; index += 1) {
    sum += (left[index] as number) * (right[index] as number);
  }
  return sum;
}
