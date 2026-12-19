import { describe, expect, it, vi } from "vitest";
import { WebIngress, type IngressDispatchInput } from "../ingress.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve = (_value: T): void => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitUntil 超时");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("WebIngress", () => {
  it("窗口内连发合并为一个 Turn，并沿用最后一条的 turnId", async () => {
    vi.useFakeTimers();
    try {
      const dispatched: IngressDispatchInput[] = [];
      const ingress = new WebIngress({
        defaultCoalesceMs: 900,
        dispatch: async (input) => {
          dispatched.push(input);
        },
      });

      const first = ingress.enqueue({
        sessionId: "s1",
        text: "今天金价",
        modality: "text",
        coalesceMs: 900,
      });
      await vi.advanceTimersByTimeAsync(500);
      const second = ingress.enqueue({
        sessionId: "s1",
        text: "多少",
        modality: "text",
        coalesceMs: 900,
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(dispatched).toEqual([]);
      await vi.advanceTimersByTimeAsync(400);

      expect(dispatched).toEqual([
        {
          sessionId: "s1",
          turnId: second.messageId,
          userText: "今天金价\n多少",
          modality: "text",
        },
      ]);
      expect(first.messageId).not.toBe(second.messageId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("不同会话互不合并，coalesceMs 为 0 时立即派发", async () => {
    const dispatched: IngressDispatchInput[] = [];
    const ingress = new WebIngress({
      dispatch: async (input) => {
        dispatched.push(input);
      },
    });

    ingress.enqueue({ sessionId: "s1", text: "a", modality: "text", coalesceMs: 5_000 });
    ingress.enqueue({ sessionId: "s2", text: "b", modality: "text", coalesceMs: 5_000 });
    const immediate = ingress.enqueue({
      sessionId: "s3",
      text: "c",
      modality: "text",
      coalesceMs: 0,
    });
    await waitUntil(() => dispatched.length === 1);
    expect(dispatched[0]).toMatchObject({
      sessionId: "s3",
      turnId: immediate.messageId,
      userText: "c",
    });

    await ingress.flushAll();
    expect(dispatched.map((input) => input.userText).sort()).toEqual(["a", "b", "c"]);
  });

  it("派发失败只走 onDispatchError，不形成未处理拒绝", async () => {
    const errors: Array<{ error: unknown; sessionId: string; turnId: string }> = [];
    const ingress = new WebIngress({
      dispatch: async () => {
        throw new Error("kernel down");
      },
      onDispatchError: (error, context) => errors.push({ error, ...context }),
    });

    const { messageId } = ingress.enqueue({
      sessionId: "s1",
      text: "hi",
      modality: "text",
      coalesceMs: 0,
    });
    await waitUntil(() => errors.length === 1);
    expect(errors[0]?.sessionId).toBe("s1");
    expect(errors[0]?.turnId).toBe(messageId);
    const dispatchError = errors[0]?.error;
    expect(dispatchError).toBeInstanceOf(Error);
    expect((dispatchError as Error).message).toBe("kernel down");
  });

  it("dispose 丢弃未到期窗口且不再派发", async () => {
    const dispatched: IngressDispatchInput[] = [];
    const ingress = new WebIngress({
      dispatch: async (input) => {
        dispatched.push(input);
      },
    });
    ingress.enqueue({ sessionId: "s1", text: "a", modality: "text", coalesceMs: 20 });
    ingress.dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(dispatched).toEqual([]);
  });

  it("非有限或越界的 coalesceMs 回退到默认窗口并限制上限", async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<void>();
      const dispatched: IngressDispatchInput[] = [];
      const ingress = new WebIngress({
        defaultCoalesceMs: 900,
        dispatch: async (input) => {
          dispatched.push(input);
          await gate.promise;
        },
      });

      ingress.enqueue({ sessionId: "s1", text: "a", modality: "text", coalesceMs: Number.NaN });
      await vi.advanceTimersByTimeAsync(899);
      expect(dispatched).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(dispatched).toHaveLength(1);
      gate.resolve();
    } finally {
      vi.useRealTimers();
    }
  });
});
