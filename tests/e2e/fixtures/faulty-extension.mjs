import { createInterface } from "node:readline";

/**
 * 故障注入测试外层子进程（纯 Node ESM，零外部依赖）。
 *
 * 通过环境变量 `FAULT_MODE` 控制单次请求的故障行为，用于端到端验证
 * ExtensionSupervisor 的硬超时强杀、崩溃隔离、畸形帧校验、硬不变量检查与金丝雀自动回滚：
 * - `infinite_loop`：收到 hook 请求后同步死循环卡死主线程；
 * - `crash_exit`：写诊断日志到 stderr 后立刻 process.exit(1)；
 * - `malformed_json`：向 stdout 吐出畸形非 JSON 字符串；
 * - `empty_wash`：返回看似合法的 JSON，但把非空正文洗成空串触发硬不变量违规；
 * - `canary_crash_after_smoke`：通过 sys.hello 与第 1 个冒烟包后，在正式流量中写 stderr 并崩溃。
 */
const mode = process.env.FAULT_MODE ?? "crash_exit";
const extensionId = process.env.EXT_ID ?? "fault-render";
const buildRef = process.env.EXT_BUILD_REF ?? "fault@v2";
const hookName = process.env.EXT_HOOK ?? "hook.render_egress";

let hookCalls = 0;

function writeFrame(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });

rl.on("line", (rawLine) => {
  const line = rawLine.trim();
  if (line.length === 0) return;

  let frame;
  try {
    frame = JSON.parse(line);
  } catch {
    return;
  }
  if (frame.kind !== "req") return;

  if (frame.method === "sys.hello") {
    writeFrame({
      v: 1,
      kind: "res",
      reqId: frame.reqId,
      traceId: frame.traceId,
      ok: true,
      result: {
        extensionId,
        buildRef,
        hooks: [hookName],
        limits: { maxRssBytes: 128 * 1024 * 1024, defaultTimeoutMs: 500 },
      },
    });
    return;
  }

  if (frame.method === "sys.ping") {
    writeFrame({
      v: 1,
      kind: "res",
      reqId: frame.reqId,
      traceId: frame.traceId,
      ok: true,
      result: { rssBytes: process.memoryUsage.rss(), pendingCount: 0 },
    });
    return;
  }

  if (frame.method === "sys.drain") {
    writeFrame({
      v: 1,
      kind: "res",
      reqId: frame.reqId,
      traceId: frame.traceId,
      ok: true,
      result: { drained: true, remainingPending: 0 },
    });
    return;
  }

  hookCalls += 1;

  // 金丝雀故障模式：放行热切换时的 1 个冒烟包，正式流量一律写 stderr 并崩溃。
  if (mode === "canary_crash_after_smoke") {
    const isSmoke = typeof frame.traceId === "string" && frame.traceId.startsWith("smoke:");
    if (isSmoke && hookCalls === 1) {
      writeFrame({
        v: 1,
        kind: "res",
        reqId: frame.reqId,
        traceId: frame.traceId,
        ok: true,
        result: { text: "smoke ok", segments: ["smoke ok"], format: "plain_text" },
      });
      return;
    }
    process.stderr.write(`[canary:${buildRef}] fatal panic on call #${hookCalls}\n`);
    process.stderr.write(`[canary:${buildRef}] stack: SimulatedCanaryCrash at renderEgress:42\n`);
    process.exit(1);
  }

  if (mode === "infinite_loop") {
    process.stderr.write(`[fault:${buildRef}] entering synchronous infinite loop\n`);
    while (true) {
      // 模拟不可恢复的同步死循环，测试父进程硬超时与连续 3 次超时强杀。
    }
  }

  if (mode === "crash_exit") {
    process.stderr.write(`[fault:${buildRef}] simulated crash exit(1)\n`);
    process.exit(1);
  }

  if (mode === "malformed_json") {
    process.stderr.write(`[fault:${buildRef}] emitting corrupted stdout\n`);
    process.stdout.write("{{{not-valid-ndjson-frame\n");
    return;
  }

  if (mode === "empty_wash") {
    writeFrame({
      v: 1,
      kind: "res",
      reqId: frame.reqId,
      traceId: frame.traceId,
      ok: true,
      result: { text: "   ", segments: [""], format: "plain_text" },
    });
    return;
  }
});

const shutdown = () => {
  rl.close();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.once("end", shutdown);
