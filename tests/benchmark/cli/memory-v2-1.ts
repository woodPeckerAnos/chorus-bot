import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  formatMemoryV21Markdown,
  loadLiveModelRouter,
  runMemoryV21Benchmark,
  type BenchmarkRunMode,
} from "../scenarios/memory-v2-1/runner.js";

function parseArgs(argv: readonly string[]): {
  readonly mode: BenchmarkRunMode;
  readonly suites?: readonly ("b1" | "b2" | "b3")[];
  readonly outDir?: string;
} {
  let mode: BenchmarkRunMode = "mock";
  let suites: ("b1" | "b2" | "b3")[] | undefined;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--mode" && (next === "mock" || next === "live")) {
      mode = next;
      i += 1;
    } else if (arg === "--suite" && next !== undefined) {
      const list = next.split(",").map((s) => s.trim().toLowerCase());
      suites = list.filter((s): s is "b1" | "b2" | "b3" => s === "b1" || s === "b2" || s === "b3");
      i += 1;
    } else if (arg === "--out-dir" && next !== undefined) {
      outDir = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法：pnpm bench:memory-v2-1 -- --mode mock|live [--suite b1,b2,b3] [--out-dir <dir>]",
      );
      process.exit(0);
    }
  }

  return {
    mode,
    ...(suites !== undefined && suites.length > 0 ? { suites } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const liveLlm = args.mode === "live" ? await loadLiveModelRouter() : undefined;

  const report = await runMemoryV21Benchmark({
    mode: args.mode,
    ...(liveLlm !== undefined ? { liveLlm } : {}),
    ...(args.suites !== undefined ? { suites: args.suites } : {}),
  });

  const markdown = formatMemoryV21Markdown(report);
  const json = JSON.stringify(report, null, 2);

  if (args.outDir !== undefined) {
    mkdirSync(args.outDir, { recursive: true });
    writeFileSync(path.join(args.outDir, `memory-v2-1-${args.mode}.json`), json, "utf8");
    writeFileSync(path.join(args.outDir, `memory-v2-1-${args.mode}.md`), markdown, "utf8");
  }

  console.log(markdown);
}

main().catch((error) => {
  console.error("MEMORY_V2_1_BENCHMARK_FAILED:", error);
  process.exit(1);
});
