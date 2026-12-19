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
};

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

if (violations.length > 0) {
  console.error(["架构依赖边界校验失败：", ...violations.map((item) => `  - ${item}`)].join("\n"));
  process.exitCode = 1;
} else {
  console.log(
    "架构依赖边界校验通过：llm 仅依赖 contracts，speech 无法越权访问 store/capabilities/kernel。",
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
