import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  analyzeVoiceBaseline,
  formatVoiceBaselineMarkdown,
  loadCueListFromJson,
  loadVoiceBaselineInputFromSqlite,
  type VoiceBaselineInput,
} from "../src/pragmatics/voice-baseline.js";

function parseArgs(argv: readonly string[]): {
  readonly dbPath?: string;
  readonly eventsPath?: string;
  readonly cuesPath?: string;
  readonly sessionId?: string;
  readonly outDir?: string;
  readonly format: "both" | "json" | "markdown";
} {
  let dbPath: string | undefined;
  let eventsPath: string | undefined;
  let cuesPath: string | undefined;
  let sessionId: string | undefined;
  let outDir: string | undefined;
  let format: "both" | "json" | "markdown" = "both";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--db" && next !== undefined) {
      dbPath = next;
      i += 1;
    } else if (arg === "--events" && next !== undefined) {
      eventsPath = next;
      i += 1;
    } else if (arg === "--cues" && next !== undefined) {
      cuesPath = next;
      i += 1;
    } else if (arg === "--session" && next !== undefined) {
      sessionId = next;
      i += 1;
    } else if (arg === "--out-dir" && next !== undefined) {
      outDir = next;
      i += 1;
    } else if (arg === "--format" && (next === "both" || next === "json" || next === "markdown")) {
      format = next;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "用法：pnpm bench:voice -- --db <chorus.db> [--cues <cues.json>] [--session <id>] [--out-dir <dir>] [--format both|json|markdown]",
          "或：  pnpm bench:voice -- --events <events.json> [--cues <cues.json>] [--out-dir <dir>]",
        ].join("\n"),
      );
      process.exit(0);
    }
  }

  return {
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(eventsPath !== undefined ? { eventsPath } : {}),
    ...(cuesPath !== undefined ? { cuesPath } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(outDir !== undefined ? { outDir } : {}),
    format,
  };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const cues = args.cuesPath !== undefined ? loadCueListFromJson(args.cuesPath) : undefined;

  let input: VoiceBaselineInput;
  if (args.dbPath !== undefined) {
    input = loadVoiceBaselineInputFromSqlite(args.dbPath, {
      ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
      ...(cues !== undefined ? { cues } : {}),
    });
  } else if (args.eventsPath !== undefined) {
    const raw = JSON.parse(readFileSync(args.eventsPath, "utf8")) as VoiceBaselineInput;
    input = {
      ...raw,
      ...(cues !== undefined ? { cues } : {}),
    };
  } else {
    throw new Error("必须指定 --db <chorus.db> 或 --events <events.json>。运行 --help 查看用法。");
  }

  const report = analyzeVoiceBaseline(input);
  const markdown = formatVoiceBaselineMarkdown(report);
  const json = JSON.stringify(report, null, 2);

  if (args.outDir !== undefined) {
    mkdirSync(args.outDir, { recursive: true });
    writeFileSync(path.join(args.outDir, "voice-baseline.json"), json, "utf8");
    writeFileSync(path.join(args.outDir, "voice-baseline.md"), markdown, "utf8");
  }

  if (args.format === "json") {
    console.log(json);
  } else if (args.format === "markdown") {
    console.log(markdown);
  } else {
    console.log(markdown);
    console.log("\n--- JSON ---\n");
    console.log(json);
  }
}

main();
