import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  DecoratePromptResultSchema,
  encodeIpcFrame,
  ExtensionManifestSchema,
  IPC_PROTOCOL_VERSION,
  parseIpcFrame,
  PreprocessInputResultSchema,
  RenderEgressResultSchema,
  SysDrainResultSchema,
  SysPingResultSchema,
  type ExtensionHookName,
  type IpcMethod,
  type IpcResponseFrame,
} from "@chorus-bot/contracts";

/**
 * 通用只读外层扩展冒烟验收引擎（`extensions/_harness/smoke-runner.ts`）。
 *
 * 严格遵循 Gate 1 验收红线：
 * 1. 自动发现 `extensions/*\/smoke.fixtures.json`（支持 `--target-ext <ext>` 单扩展模式）；
 * 2. 真实拉起各扩展编译后的子进程，执行 `sys.hello` 握手与 `sys.ping` 存活检查；
 * 3. 全程实时校验 `stdout` 纯净度——任何一行无法通过 `IpcFrameSchema` 解析的非协议输出立刻判失败；
 * 4. 按各 Hook 硬超时预算（preprocess 3000ms / decorate 300ms / render 500ms）执行全部夹具用例，
 *    校验出口 Zod 契约、非空输出不变量、`maxMessageChars` 上限、关键词/原子令牌完整性；
 * 5. 执行 `sys.drain` 并关闭 stdin，验证子进程在预算内零残留优雅退出（exit code 0）。
 */

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const HARD_HOOK_BUDGETS_MS: Readonly<Record<ExtensionHookName, number>> = {
  "hook.preprocess_input": 3_000,
  "hook.decorate_prompt": 300,
  "hook.render_egress": 500,
};

const HELLO_TIMEOUT_MS = 3_000;
const PING_TIMEOUT_MS = 1_000;
const DRAIN_TIMEOUT_MS = 2_000;

interface SmokeFixtureAssertions {
  readonly nonEmpty?: boolean;
  readonly enforceMaxMessageChars?: boolean;
  readonly requireMediaSummary?: boolean;
  readonly requirePostHistoryInstructions?: boolean;
  readonly contains?: readonly string[];
  readonly notContains?: readonly string[];
  readonly dynamicContains?: readonly string[];
  readonly dynamicNotContains?: readonly string[];
  readonly intactTokens?: readonly string[];
}

interface SmokeFixtureCase {
  readonly name: string;
  readonly method: ExtensionHookName;
  readonly timeoutMs?: number;
  readonly params: Record<string, unknown>;
  readonly assertions?: SmokeFixtureAssertions;
}

interface SmokeFixtureFile {
  readonly extensionId: string;
  readonly entry: string;
  readonly expectedHooks: readonly ExtensionHookName[];
  readonly cases: readonly SmokeFixtureCase[];
}

export interface SmokeExtensionReport {
  readonly extensionId: string;
  readonly ok: boolean;
  readonly caseResults: readonly {
    readonly name: string;
    readonly method: ExtensionHookName;
    readonly durationMs: number;
    readonly ok: boolean;
    readonly error?: string;
  }[];
  readonly errors: readonly string[];
}

class SmokeIpcClient {
  readonly #child: ChildProcessByStdio<Writable, Readable, Readable>;
  readonly #pending = new Map<
    string,
    {
      readonly resolve: (frame: IpcResponseFrame) => void;
      readonly reject: (err: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();
  readonly #stdoutPollution: string[] = [];
  readonly #stderrLines: string[] = [];
  readonly #exitPromise: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  #exited = false;

  public constructor(entryPath: string, cwd: string, env?: NodeJS.ProcessEnv) {
    this.#child = spawn(process.execPath, [entryPath], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.#exitPromise = new Promise((resolve) => {
      const done = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (this.#exited) return;
        this.#exited = true;
        for (const pending of this.#pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(
            new Error(`子进程提前退出 (code=${String(code)}, signal=${String(signal)})`),
          );
        }
        this.#pending.clear();
        resolve({ code, signal });
      };
      this.#child.once("exit", done);
      this.#child.once("error", (err) => {
        this.#stderrLines.push(`spawn error: ${err.message}`);
        done(null, null);
      });
    });

    const stdoutRl = createInterface({
      input: this.#child.stdout,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    stdoutRl.on("line", (rawLine) => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;
      try {
        const frame = parseIpcFrame(trimmed);
        if (frame.kind !== "res") return;
        const entry = this.#pending.get(frame.reqId);
        if (entry === undefined) return;
        this.#pending.delete(frame.reqId);
        clearTimeout(entry.timer);
        entry.resolve(frame);
      } catch {
        // 严苛守卫：任何非合法 NDJSON 协议帧行全部记为 stdout 污染。
        this.#stdoutPollution.push(trimmed.slice(0, 200));
      }
    });

    const stderrRl = createInterface({
      input: this.#child.stderr,
      crlfDelay: Number.POSITIVE_INFINITY,
    });
    stderrRl.on("line", (line) => {
      this.#stderrLines.push(line);
      if (this.#stderrLines.length > 50) this.#stderrLines.shift();
    });

    void this.#exitPromise.finally(() => {
      stdoutRl.close();
      stderrRl.close();
    });
  }

  public get stdoutPollution(): readonly string[] {
    return [...this.#stdoutPollution];
  }

  public get stderrTail(): readonly string[] {
    return [...this.#stderrLines];
  }

  public call(
    method: IpcMethod,
    params: unknown,
    timeoutMs: number,
  ): Promise<{ readonly frame: IpcResponseFrame; readonly durationMs: number }> {
    const reqId = randomUUID();
    const traceId = `smoke-${method}-${reqId.slice(0, 8)}`;
    const encoded = encodeIpcFrame({
      v: IPC_PROTOCOL_VERSION,
      kind: "req",
      reqId,
      traceId,
      method,
      deadlineAt: Date.now() + timeoutMs,
      params,
    });
    const startedAt = performance.now();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(reqId);
        reject(new Error(`${method} 超过硬预算 ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pending.set(reqId, {
        resolve: (frame) => resolve({ frame, durationMs: performance.now() - startedAt }),
        reject,
        timer,
      });
      this.#child.stdin.write(encoded);
    });
  }

  public async drainAndWaitExit(): Promise<{
    readonly drained: boolean;
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
  }> {
    const { frame } = await this.call("sys.drain", {}, DRAIN_TIMEOUT_MS);
    if (!frame.ok) {
      throw new Error(`sys.drain 返回 ok=false: ${frame.error?.message ?? "unknown"}`);
    }
    const parsed = SysDrainResultSchema.parse(frame.result);
    this.#child.stdin.end();

    const exitResult = await Promise.race([
      this.#exitPromise,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), DRAIN_TIMEOUT_MS)),
    ]);

    if (exitResult === "timeout") {
      this.#child.kill("SIGKILL");
      await this.#exitPromise;
      throw new Error(`sys.drain 后子进程未在 ${DRAIN_TIMEOUT_MS}ms 内优雅退出`);
    }

    return {
      drained: parsed.drained && parsed.remainingPending === 0,
      exitCode: exitResult.code,
      signal: exitResult.signal,
    };
  }

  public async forceDispose(): Promise<void> {
    if (this.#exited) return;
    try {
      this.#child.stdin.end();
      this.#child.kill("SIGKILL");
    } catch {
      // 忽略已退出竞态。
    }
    await this.#exitPromise;
  }
}

function assertCaseOutput(smokeCase: SmokeFixtureCase, rawResult: unknown): void {
  const assertions = smokeCase.assertions ?? {};

  if (smokeCase.method === "hook.preprocess_input") {
    const parsed = PreprocessInputResultSchema.parse(rawResult);
    const inputEnvelope = smokeCase.params["envelope"] as
      | { readonly turnId?: string; readonly sessionId?: string }
      | undefined;
    if (inputEnvelope?.turnId !== undefined && parsed.envelope.turnId !== inputEnvelope.turnId) {
      throw new Error("preprocess_input 篡改了 turnId");
    }
    if (
      inputEnvelope?.sessionId !== undefined &&
      parsed.envelope.sessionId !== inputEnvelope.sessionId
    ) {
      throw new Error("preprocess_input 篡改了 sessionId");
    }
    if (assertions.nonEmpty && parsed.envelope.parts.length === 0) {
      throw new Error("preprocess_input 返回空 parts");
    }
    if (assertions.requireMediaSummary) {
      const mediaParts = parsed.envelope.parts.filter((part) => part.type === "media");
      if (mediaParts.length === 0) {
        throw new Error("断言 requireMediaSummary 但输出中无 media part");
      }
      for (const media of mediaParts) {
        if (media.fastSummary === undefined || media.fastSummary.trim().length === 0) {
          throw new Error(`media(${media.assetId}) 缺少非空 fastSummary`);
        }
      }
    }
    return;
  }

  if (smokeCase.method === "hook.decorate_prompt") {
    const parsed = DecoratePromptResultSchema.parse(rawResult);
    if (assertions.nonEmpty !== false && parsed.systemPrompt.trim().length === 0) {
      throw new Error("decorate_prompt 返回空 systemPrompt");
    }
    if (
      assertions.requirePostHistoryInstructions &&
      (parsed.postHistoryInstructions === undefined ||
        parsed.postHistoryInstructions.trim().length === 0)
    ) {
      throw new Error("decorate_prompt 未返回非空 postHistoryInstructions");
    }
    for (const needle of assertions.contains ?? []) {
      if (!parsed.systemPrompt.includes(needle)) {
        throw new Error(`decorate_prompt 输出缺少预期片段：${needle}`);
      }
    }
    for (const forbidden of assertions.notContains ?? []) {
      if (parsed.systemPrompt.includes(forbidden)) {
        throw new Error(`decorate_prompt 输出包含禁止片段：${forbidden}`);
      }
    }
    const joinedDynamic = (parsed.dynamicLorebookBlocks ?? []).join("\n");
    for (const needle of assertions.dynamicContains ?? []) {
      if (!joinedDynamic.includes(needle)) {
        throw new Error(`decorate_prompt dynamicLorebookBlocks 缺少预期片段：${needle}`);
      }
    }
    for (const forbidden of assertions.dynamicNotContains ?? []) {
      if (joinedDynamic.includes(forbidden)) {
        throw new Error(`decorate_prompt dynamicLorebookBlocks 包含禁止片段：${forbidden}`);
      }
    }
    return;
  }

  const parsed = RenderEgressResultSchema.parse(rawResult);
  const inputText = typeof smokeCase.params["text"] === "string" ? smokeCase.params["text"] : "";
  if (assertions.nonEmpty !== false && inputText.trim().length > 0) {
    if (
      parsed.text.trim().length === 0 ||
      parsed.segments.every((seg) => seg.trim().length === 0)
    ) {
      throw new Error("render_egress 将非空输入洗成空输出");
    }
  }

  if (assertions.enforceMaxMessageChars !== false) {
    const caps = smokeCase.params["capabilities"] as
      | { readonly maxMessageChars?: number }
      | undefined;
    const maxChars = caps?.maxMessageChars;
    if (typeof maxChars === "number") {
      for (const [idx, seg] of parsed.segments.entries()) {
        if (seg.length > maxChars) {
          throw new Error(
            `render_egress 第 ${idx + 1} 段长度 ${seg.length} 超过 maxMessageChars(${maxChars})`,
          );
        }
      }
    }
  }

  for (const needle of assertions.contains ?? []) {
    if (!parsed.text.includes(needle)) {
      throw new Error(`render_egress 输出缺少预期片段：${needle}`);
    }
  }
  for (const forbidden of assertions.notContains ?? []) {
    if (parsed.text.includes(forbidden)) {
      throw new Error(`render_egress 输出包含禁止片段：${forbidden}`);
    }
  }
  for (const intact of assertions.intactTokens ?? []) {
    if (!parsed.segments.some((seg) => seg.includes(intact))) {
      throw new Error(`render_egress 分段劈断了原子令牌：${intact}`);
    }
  }
}

export async function runExtensionSmokeFixture(
  extensionDir: string,
  repoRoot = REPO_ROOT,
): Promise<SmokeExtensionReport> {
  const fixturePath = path.join(extensionDir, "smoke.fixtures.json");
  const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as SmokeFixtureFile;
  const entryPath = path.resolve(extensionDir, fixture.entry);
  const errors: string[] = [];
  const caseResults: Array<{
    readonly name: string;
    readonly method: ExtensionHookName;
    readonly durationMs: number;
    readonly ok: boolean;
    readonly error?: string;
  }> = [];

  if (!existsSync(entryPath)) {
    return {
      extensionId: fixture.extensionId,
      ok: false,
      caseResults: [],
      errors: [
        `找不到已编译的扩展入口 ${path.relative(repoRoot, entryPath)}（请先运行 pnpm build）`,
      ],
    };
  }

  const client = new SmokeIpcClient(entryPath, repoRoot);
  try {
    // 1. sys.hello 握手验收
    const hello = await client.call("sys.hello", {}, HELLO_TIMEOUT_MS);
    if (!hello.frame.ok) {
      throw new Error(`sys.hello 失败：${hello.frame.error?.message ?? "unknown"}`);
    }
    const manifest = ExtensionManifestSchema.parse(hello.frame.result);
    if (manifest.extensionId !== fixture.extensionId) {
      throw new Error(
        `manifest.extensionId("${manifest.extensionId}") 与夹具("${fixture.extensionId}")不一致`,
      );
    }
    for (const expectedHook of fixture.expectedHooks) {
      if (!manifest.hooks.includes(expectedHook)) {
        throw new Error(`manifest.hooks 缺少声明的钩子 ${expectedHook}`);
      }
    }

    // 2. sys.ping 健康探活验收
    const ping = await client.call("sys.ping", {}, PING_TIMEOUT_MS);
    if (!ping.frame.ok) {
      throw new Error(`sys.ping 失败：${ping.frame.error?.message ?? "unknown"}`);
    }
    const pingResult = SysPingResultSchema.parse(ping.frame.result);
    if (pingResult.rssBytes <= 0) {
      throw new Error("sys.ping 返回非法 rssBytes");
    }

    // 3. 逐条执行夹具 Hook 用例（强制硬超时预算 + 契约与不变量验收）
    for (const smokeCase of fixture.cases) {
      const hardBudget = Math.min(
        smokeCase.timeoutMs ?? HARD_HOOK_BUDGETS_MS[smokeCase.method],
        HARD_HOOK_BUDGETS_MS[smokeCase.method],
      );
      try {
        const { frame, durationMs } = await client.call(
          smokeCase.method,
          smokeCase.params,
          hardBudget,
        );
        if (!frame.ok) {
          throw new Error(frame.error?.message ?? "hook returned ok=false");
        }
        if (durationMs > hardBudget) {
          throw new Error(`耗时 ${durationMs.toFixed(1)}ms 超过硬预算 ${hardBudget}ms`);
        }
        assertCaseOutput(smokeCase, frame.result);
        caseResults.push({
          name: smokeCase.name,
          method: smokeCase.method,
          durationMs: Math.round(durationMs * 10) / 10,
          ok: true,
        });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        caseResults.push({
          name: smokeCase.name,
          method: smokeCase.method,
          durationMs: 0,
          ok: false,
          error: message,
        });
        errors.push(`[${smokeCase.name}] ${message}`);
      }
    }

    // 4. sys.drain 优雅退出验收
    const drained = await client.drainAndWaitExit();
    if (!drained.drained) {
      errors.push("sys.drain 未能排空所有在途请求");
    }
    if (drained.exitCode !== 0) {
      errors.push(
        `sys.drain 退出码异常：code=${String(drained.exitCode)}, signal=${String(drained.signal)}`,
      );
    }

    // 5. stdout 纯净度最终核算（全程零非 JSON / 非契约输出）
    if (client.stdoutPollution.length > 0) {
      errors.push(
        `stdout 检测到 ${client.stdoutPollution.length} 行非法非协议输出：${client.stdoutPollution[0]}`,
      );
    }
  } catch (error: unknown) {
    errors.push(error instanceof Error ? error.message : String(error));
    await client.forceDispose();
  }

  return {
    extensionId: fixture.extensionId,
    ok: errors.length === 0,
    caseResults,
    errors,
  };
}

export async function runAllExtensionSmokes(
  options: { readonly targetExt?: string; readonly repoRoot?: string } = {},
): Promise<readonly SmokeExtensionReport[]> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const extensionsRoot = path.join(repoRoot, "extensions");
  const entries = await readdir(extensionsRoot, { withFileTypes: true });
  const targetDirs = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_"))
    .map((entry) => entry.name)
    .filter((name) => (options.targetExt === undefined ? true : name === options.targetExt))
    .sort()
    .map((name) => path.join(extensionsRoot, name))
    .filter((dir) => existsSync(path.join(dir, "smoke.fixtures.json")));

  const reports: SmokeExtensionReport[] = [];
  for (const dir of targetDirs) {
    reports.push(await runExtensionSmokeFixture(dir, repoRoot));
  }
  return reports;
}

function parseSmokeCliTarget(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target-ext" && argv[i + 1] !== undefined) return argv[++i];
    if (arg?.startsWith("--target-ext=")) return arg.slice("--target-ext=".length);
  }
  return undefined;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) ===
    path.join(process.cwd(), path.relative(process.cwd(), process.argv[1]));

if (isEntrypoint) {
  const targetExt = parseSmokeCliTarget(process.argv.slice(2));
  const reports = await runAllExtensionSmokes({
    ...(targetExt === undefined ? {} : { targetExt }),
  });

  if (reports.length === 0) {
    console.error("冒烟验收失败：未发现任何 smoke.fixtures.json 夹具。");
    process.exitCode = 1;
  } else {
    let allOk = true;
    for (const report of reports) {
      if (report.ok) {
        const detail = report.caseResults.map((c) => `${c.name}(${c.durationMs}ms)`).join(", ");
        console.log(
          `✓ [smoke] ${report.extensionId}: ${report.caseResults.length} cases passed — ${detail}`,
        );
      } else {
        allOk = false;
        console.error(
          [`✗ [smoke] ${report.extensionId} failed:`, ...report.errors.map((e) => `  - ${e}`)].join(
            "\n",
          ),
        );
      }
    }
    if (!allOk) {
      process.exitCode = 1;
    } else {
      console.log(
        `通用冒烟引擎验收通过：共 ${reports.length} 套外层扩展通过 sys.hello / stdout 纯净度 / 硬超时预算 / 不变量 / sys.drain 优雅退出校验。`,
      );
    }
  }
}
