import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runAllExtensionSmokes } from "../../extensions/_harness/smoke-runner.js";
import { checkAppsExtensionIsolation } from "../../scripts/check-dependencies.js";
import {
  scanExtensionsStdoutPurity,
  validateEvolutionDiffPaths,
} from "../../scripts/evolution-gate/check-boundaries.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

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

  it("依赖隔离守卫：apps/bot-web-server 不含 @chorus-bot/ext-* 依赖，且守卫可拦截 apps/* -> extensions/* 直接与相对路径引用", async () => {
    const webServerManifest = JSON.parse(
      await readFile(path.join(REPO_ROOT, "apps/bot-web-server/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const allDeps = [
      ...Object.keys(webServerManifest.dependencies ?? {}),
      ...Object.keys(webServerManifest.devDependencies ?? {}),
    ];
    expect(allDeps.filter((dep) => dep.startsWith("@chorus-bot/ext-"))).toEqual([]);
    expect(await checkAppsExtensionIsolation(REPO_ROOT)).toEqual([]);

    // 构造合成违规仓库：验证 package.json 声明、包名 import 与相对路径穿透均被精准拦截。
    const tmpRepo = await mkdtemp(path.join(tmpdir(), "chorus-apps-ext-guard-"));
    try {
      const appSrc = path.join(tmpRepo, "apps/sample-host/src");
      await mkdir(appSrc, { recursive: true });
      await mkdir(path.join(tmpRepo, "extensions/style-pipeline/src"), { recursive: true });
      await writeFile(
        path.join(tmpRepo, "apps/sample-host/package.json"),
        JSON.stringify({
          name: "@chorus-bot/sample-host",
          dependencies: { "@chorus-bot/ext-style-pipeline": "workspace:*" },
        }),
        "utf8",
      );
      await writeFile(
        path.join(appSrc, "direct.ts"),
        'import { decoratePrompt } from "@chorus-bot/ext-style-pipeline";\nexport const x = decoratePrompt;\n',
        "utf8",
      );
      await writeFile(
        path.join(appSrc, "escape.ts"),
        'import { decoratePrompt } from "../../../extensions/style-pipeline/src/index.js";\nexport const y = decoratePrompt;\n',
        "utf8",
      );

      const violations = await checkAppsExtensionIsolation(tmpRepo);
      expect(violations).toHaveLength(3);
      expect(violations.join("\n")).toContain("@chorus-bot/ext-style-pipeline");
      expect(violations.join("\n")).toContain("direct.ts");
      expect(violations.join("\n")).toContain("escape.ts");
    } finally {
      await rm(tmpRepo, { recursive: true, force: true });
    }
  });
});
