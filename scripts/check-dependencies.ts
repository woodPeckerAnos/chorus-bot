import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const matrix: Record<string, readonly string[]> = {
  "packages/contracts": [],
  "packages/llm": ["@chorus-bot/contracts"],
  "packages/store": ["@chorus-bot/contracts"],
  "packages/capabilities": ["@chorus-bot/contracts", "@chorus-bot/store"],
  "packages/kernel": [
    "@chorus-bot/contracts",
    "@chorus-bot/llm",
    "@chorus-bot/store",
    "@chorus-bot/capabilities",
  ],
  "packages/speech": ["@chorus-bot/contracts", "@chorus-bot/llm"],
  "plugins/sidecar-memory": ["@chorus-bot/contracts", "@chorus-bot/llm"],
  "plugins/sidecar-emotion": ["@chorus-bot/contracts", "@chorus-bot/llm"],
  "plugins/trigger-scheduler": ["@chorus-bot/contracts", "@chorus-bot/llm"],
  // Ring 2/3 外层扩展：机器强制只允许依赖 @chorus-bot/contracts，禁止反向 import 内核或存储实现。
  "extensions/ingress-ux": ["@chorus-bot/contracts"],
  "extensions/style-pipeline": ["@chorus-bot/contracts"],
  "extensions/platform-render": ["@chorus-bot/contracts"],
};

// Ring 0 内核与 Talker 禁止出现具体 IM 平台分支判断（必须严格走 ChannelCapabilities 能力矩阵）。
const RING0_PLATFORM_FREE_DIRS = ["packages/kernel/src", "packages/speech/src"] as const;
const PLATFORM_BRANCH_PATTERN =
  /\bplatform\s*={2,3}\s*["'](?:wechat|wecom|feishu|lark|dingtalk|qq|telegram|discord|slack)["']/iu;

const violations: string[] = [];
for (const [directory, allowed] of Object.entries(matrix)) {
  const packagePath = join(root, directory, "package.json");
  const manifest = JSON.parse(await readFile(packagePath, "utf8")) as {
    name: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const declared = new Set(
    [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ].filter((name) => name.startsWith("@chorus-bot/")),
  );
  for (const dependency of declared) {
    if (dependency !== manifest.name && !allowed.includes(dependency)) {
      violations.push(`${directory}/package.json 声明了越权依赖 ${dependency}`);
    }
  }

  for (const sourcePath of await listTypeScript(join(root, directory, "src"))) {
    const text = await readFile(sourcePath, "utf8");
    for (const match of text.matchAll(/(?:from\s+|import\s*\()["'](@chorus-bot\/[^"']+)["']/g)) {
      const dependency = match[1];
      if (dependency === undefined || dependency === manifest.name || allowed.includes(dependency))
        continue;
      violations.push(`${relative(root, sourcePath)} 引用了禁止依赖 ${dependency}`);
    }
  }
}

for (const dir of RING0_PLATFORM_FREE_DIRS) {
  for (const sourcePath of await listTypeScript(join(root, dir))) {
    if (sourcePath.includes("__tests__")) continue;
    const text = await readFile(sourcePath, "utf8");
    if (PLATFORM_BRANCH_PATTERN.test(text)) {
      violations.push(`${relative(root, sourcePath)} 违反 Ring 0 无平台分支红线`);
    }
  }
}

if (violations.length > 0) {
  console.error(["架构依赖边界校验失败：", ...violations.map((item) => `  - ${item}`)].join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    "架构依赖边界校验通过：Ring 0 零平台分支，extensions/* 仅依赖 @chorus-bot/contracts，无越权跨层引用。",
  );
}

async function listTypeScript(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return listTypeScript(path);
      return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
    }),
  );
  return files.flat();
}
