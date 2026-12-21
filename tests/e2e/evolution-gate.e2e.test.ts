import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAllExtensionSmokes } from "../../extensions/_harness/smoke-runner.js";
import {
  scanExtensionsStdoutPurity,
  validateEvolutionDiffPaths,
} from "../../scripts/evolution-gate/check-boundaries.js";

describe("Gate 1 自进化边界守卫与通用冒烟引擎验收", () => {
  it("变更路径白名单：仅允许修改 extensions/<target-ext>/**，严禁触碰 Ring 0 / apps / scripts / 根配置", () => {
    const allowed = validateEvolutionDiffPaths(
      [
        "extensions/style-pipeline/src/decorate.ts",
        "extensions/style-pipeline/cards/default.v2.json",
        "extensions/style-pipeline/smoke.fixtures.json",
      ],
      "style-pipeline",
    );
    expect(allowed).toEqual([]);

    const forbidden = validateEvolutionDiffPaths(
      [
        "extensions/style-pipeline/src/decorate.ts",
        "packages/kernel/src/ring0-gateway.ts",
        "apps/bot-web-server/src/routes.ts",
        "scripts/check-dependencies.ts",
        "extensions/platform-render/src/renderer.ts",
        "extensions/_harness/smoke-runner.ts",
        "package.json",
      ],
      "style-pipeline",
    );
    expect(forbidden).toHaveLength(6);
    expect(forbidden.join("\n")).toContain("packages/kernel/src/ring0-gateway.ts");
    expect(forbidden.join("\n")).toContain("apps/bot-web-server/src/routes.ts");
    expect(forbidden.join("\n")).toContain("scripts/check-dependencies.ts");
    expect(forbidden.join("\n")).toContain("extensions/platform-render/src/renderer.ts");
    expect(forbidden.join("\n")).toContain("extensions/_harness/smoke-runner.ts");
    expect(forbidden.join("\n")).toContain("package.json");
  });

  it("stdout 纯净度静态扫描：真实仓库零污染，且能精准捕获 console.log / console.info / process.stdout.write", async () => {
    const tmpRoot = await mkdtemp(path.join(tmpdir(), "chorus-gate1-stdout-"));
    try {
      const extSrc = path.join(tmpRoot, "extensions", "sample-ext", "src");
      await mkdir(extSrc, { recursive: true });
      await writeFile(
        path.join(extSrc, "bad.ts"),
        [
          "// 注释里写 console.log('ok') 不应误报",
          "export function run() {",
          '  console.log("leaked");',
          '  console.info("leaked-info");',
          '  process.stdout.write("raw");',
          "}",
        ].join("\n"),
        "utf8",
      );
      // 专用传输封装文件应被豁免
      await writeFile(
        path.join(extSrc, "ipc-transport.ts"),
        "export const send = (s: string) => process.stdout.write(s);\n",
        "utf8",
      );

      const violations = await scanExtensionsStdoutPurity(tmpRoot, "sample-ext");
      expect(violations.map((v) => v.symbol)).toEqual([
        "console.log",
        "console.info",
        "process.stdout.write",
      ]);
      expect(violations.map((v) => v.line)).toEqual([3, 4, 5]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("通用冒烟引擎 smoke-runner：全量验收 ingress-ux / style-pipeline / platform-render 均通过", async () => {
    const reports = await runAllExtensionSmokes();
    expect(reports.map((r) => r.extensionId)).toEqual([
      "ingress-ux",
      "platform-render",
      "style-pipeline",
    ]);
    for (const report of reports) {
      expect(report.errors).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.caseResults.length).toBeGreaterThanOrEqual(2);
    }
  });
});
