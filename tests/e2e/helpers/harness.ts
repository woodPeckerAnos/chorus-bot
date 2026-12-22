/**
 * E2E 公共测试辅助：异步等待工具 `waitUntil`。
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
