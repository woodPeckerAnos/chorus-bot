import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 内部工作区包（@chorus-bot/*）依赖白名单矩阵。 */
const INTERNAL_MATRIX: Record<string, readonly string[]> = {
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
  // Ring 2/3 外层扩展：对内部 @chorus-bot/* 包仅允许依赖 @chorus-bot/contracts，
  // 允许在各自 package.json 中显式声明并使用成熟的第三方 npm 解析库。
  "extensions/ingress-ux": ["@chorus-bot/contracts"],
  "extensions/style-pipeline": ["@chorus-bot/contracts"],
  "extensions/platform-render": ["@chorus-bot/contracts"],
};

const EXTENSION_DIRS = [
  "extensions/ingress-ux",
  "extensions/style-pipeline",
  "extensions/platform-render",
] as const;

const ALL_PACKAGES_DIRS = [
  "packages/contracts",
  "packages/llm",
  "packages/store",
  "packages/capabilities",
  "packages/kernel",
  "packages/speech",
] as const;

/**
 * Ring 0 核心禁止引入的外层富文本/角色卡解析依赖前缀与包名。
 * 注：`packages/capabilities` 因加载 `capabilities.yaml` 既有配置单独豁免 `yaml`，
 * 其余 Ring 0 核心包一律严禁引入 `yaml`。
 */
const RING0_FORBIDDEN_PARSERS = [
  /^unified$/u,
  /^remark-/u,
  /^mdast/u,
  /^png-chunks-/u,
  /^png-chunk-/u,
] as const;
const RING0_YAML_FREE_DIRS = new Set<string>([
  "packages/contracts",
  "packages/llm",
  "packages/store",
  "packages/kernel",
  "packages/speech",
]);

/** Ring 2/3 外层扩展严禁触碰的危险底层能力黑名单。 */
const EXTENSION_FORBIDDEN_MODULES = new Set([
  "better-sqlite3",
  "node:child_process",
  "child_process",
  "node:vm",
  "vm",
]);

const DANGEROUS_CODE_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: "eval()", regex: /\beval\s*\(/u },
  { label: "new Function()", regex: /\bnew\s+Function\s*\(/u },
];

// Ring 0 内核与 Talker 禁止出现具体 IM 平台分支判断（必须严格走 ChannelCapabilities 能力矩阵）。
const RING0_PLATFORM_FREE_DIRS = ["packages/kernel/src", "packages/speech/src"] as const;
const PLATFORM_BRANCH_PATTERN =
  /\bplatform\s*={2,3}\s*["'](?:wechat|wecom|feishu|lark|dingtalk|qq|telegram|discord|slack)["']/iu;

interface PackageManifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

/** 轻量剥离单行与块级注释，避免文档注释中提及“严禁 eval”触发误报。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, (block) => block.replace(/[^\n]/gu, " "))
    .replace(/(^|[^:])\/\/.*$/gmu, "$1");
}

function normalizePackageName(specifier: string): string {
  if (specifier.startsWith("node:")) return specifier;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function extractImportSpecifiers(source: string): readonly string[] {
  const specs: string[] = [];
  const patterns = [
    /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gmu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const value = match[1];
      if (value !== undefined) specs.push(value);
    }
  }
  return specs;
}

function isForbiddenRing0Parser(pkgName: string, directory: string): boolean {
  if (pkgName === "yaml" && RING0_YAML_FREE_DIRS.has(directory)) {
    return true;
  }
  return RING0_FORBIDDEN_PARSERS.some((pattern) => pattern.test(pkgName));
}

async function listTypeScriptFiles(directory: string, includeTsx = false): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) return listTypeScriptFiles(fullPath, includeTsx);
      if (!entry.isFile()) return [];
      if (entry.name.endsWith(".ts") || (includeTsx && entry.name.endsWith(".tsx"))) {
        return [fullPath];
      }
      return [];
    }),
  );
  return files.flat();
}

/**
 * 硬红线校验：`apps/*` 严禁在 `package.json` 或源码中直接依赖、import 任何 `extensions/*`
 * （无论是 `@chorus-bot/ext-*` 工作区包名，还是相对路径穿透 `../../extensions/...`）。
 * 宿主进程只能通过 `@chorus-bot/contracts` 与 Ring 0 IPC 子进程协议与外层扩展交互。
 */
export async function checkAppsExtensionIsolation(repoRoot: string): Promise<readonly string[]> {
  const appsRoot = join(repoRoot, "apps");
  if (!existsSync(appsRoot)) return [];

  const extensionsRoot = resolve(repoRoot, "extensions");
  const violations: string[] = [];
  const entries = await readdir(appsRoot, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const appDir = join(appsRoot, entry.name);
    const relAppDir = relative(repoRoot, appDir);
    const pkgPath = join(appDir, "package.json");

    if (existsSync(pkgPath)) {
      const manifest = JSON.parse(await readFile(pkgPath, "utf8")) as PackageManifest;
      const declared = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
      ];
      for (const dep of declared) {
        if (dep.startsWith("@chorus-bot/ext-")) {
          violations.push(
            `${relAppDir}/package.json 违反宿主与外层隔离红线：严禁直接依赖 ${dep}（必须经 Ring 0 IPC 交互）`,
          );
        }
      }
    }

    for (const sourcePath of await listTypeScriptFiles(join(appDir, "src"), true)) {
      const relSource = relative(repoRoot, sourcePath);
      const code = stripComments(await readFile(sourcePath, "utf8"));
      for (const spec of extractImportSpecifiers(code)) {
        if (spec.startsWith("@chorus-bot/ext-")) {
          violations.push(
            `${relSource} 违反宿主与外层隔离红线：严禁直接引用 ${spec}（必须经 Ring 0 IPC 交互）`,
          );
          continue;
        }
        if (spec.startsWith(".") || spec.startsWith("/")) {
          const resolvedTarget = resolve(dirname(sourcePath), spec);
          const relToExtensions = relative(extensionsRoot, resolvedTarget);
          if (
            relToExtensions.length === 0 ||
            (!relToExtensions.startsWith("..") && !relToExtensions.startsWith("/"))
          ) {
            violations.push(
              `${relSource} 违反宿主与外层隔离红线：严禁通过相对路径穿透引用 "${spec}"`,
            );
          }
        }
      }
    }
  }

  return violations;
}

export async function runDependencyChecks(repoRoot = REPO_ROOT): Promise<readonly string[]> {
  const violations: string[] = [];

  // 1. 内部 @chorus-bot/* 跨层依赖矩阵校验（覆盖 packages/*、plugins/*、extensions/*）。
  for (const [directory, allowed] of Object.entries(INTERNAL_MATRIX)) {
    const packagePath = join(repoRoot, directory, "package.json");
    if (!existsSync(packagePath)) continue;
    const manifest = JSON.parse(await readFile(packagePath, "utf8")) as PackageManifest;
    const allDeclared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]);

    for (const dependency of allDeclared) {
      if (
        dependency.startsWith("@chorus-bot/") &&
        dependency !== manifest.name &&
        !allowed.includes(dependency)
      ) {
        violations.push(`${directory}/package.json 声明了越权内部依赖 ${dependency}`);
      }
    }

    for (const sourcePath of await listTypeScriptFiles(join(repoRoot, directory, "src"))) {
      const code = stripComments(await readFile(sourcePath, "utf8"));
      for (const spec of extractImportSpecifiers(code)) {
        if (spec.startsWith(".") || spec.startsWith("/")) continue;
        const pkgName = normalizePackageName(spec);
        if (pkgName.startsWith("@chorus-bot/")) {
          if (pkgName !== manifest.name && !allowed.includes(pkgName)) {
            violations.push(`${relative(repoRoot, sourcePath)} 引用了禁止内部依赖 ${pkgName}`);
          }
        }
      }
    }
  }

  // 2. Ring 0 核心外层解析库隔离检查：packages/* 严禁引入 unified / remark-* / png-chunks-* 等外层解析库。
  for (const directory of ALL_PACKAGES_DIRS) {
    const packagePath = join(repoRoot, directory, "package.json");
    if (!existsSync(packagePath)) continue;
    const manifest = JSON.parse(await readFile(packagePath, "utf8")) as PackageManifest;
    const declaredDeps = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ];
    for (const dep of declaredDeps) {
      if (isForbiddenRing0Parser(dep, directory)) {
        violations.push(
          `${directory}/package.json 违反 Ring 0 最小依赖红线：禁止引入外层解析库 ${dep}`,
        );
      }
    }

    for (const sourcePath of await listTypeScriptFiles(join(repoRoot, directory, "src"))) {
      const code = stripComments(await readFile(sourcePath, "utf8"));
      for (const spec of extractImportSpecifiers(code)) {
        if (spec.startsWith(".") || spec.startsWith("/")) continue;
        const pkgName = normalizePackageName(spec);
        if (isForbiddenRing0Parser(pkgName, directory)) {
          violations.push(
            `${relative(repoRoot, sourcePath)} 违反 Ring 0 最小依赖红线：禁止引用 ${pkgName}`,
          );
        }
      }
    }
  }

  // 3. Ring 2/3 外层扩展危险能力黑名单与显式依赖声明校验。
  for (const directory of EXTENSION_DIRS) {
    const packagePath = join(repoRoot, directory, "package.json");
    if (!existsSync(packagePath)) continue;
    const manifest = JSON.parse(await readFile(packagePath, "utf8")) as PackageManifest;
    const runtimeDeclared = new Set(Object.keys(manifest.dependencies ?? {}));
    const allDeclared = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
    ]);

    for (const dep of allDeclared) {
      if (EXTENSION_FORBIDDEN_MODULES.has(dep)) {
        violations.push(`${directory}/package.json 声明了外层危险黑名单依赖 ${dep}`);
      }
    }

    for (const sourcePath of await listTypeScriptFiles(join(repoRoot, directory, "src"))) {
      const isTest = sourcePath.includes("__tests__");
      const rel = relative(repoRoot, sourcePath);
      const code = stripComments(await readFile(sourcePath, "utf8"));

      for (const spec of extractImportSpecifiers(code)) {
        if (spec.startsWith(".") || spec.startsWith("/")) continue;
        const pkgName = normalizePackageName(spec);
        if (EXTENSION_FORBIDDEN_MODULES.has(pkgName)) {
          violations.push(`${rel} 引用了外层危险黑名单模块 ${pkgName}`);
          continue;
        }
        if (pkgName.startsWith("node:") || pkgName.startsWith("@chorus-bot/")) continue;
        if (isTest && pkgName === "vitest") continue;
        // 非测试源码引用的第三方 npm 包必须显式声明在该扩展自己的 package.json 中（含类型包 @types/*）。
        const declaredTypePkg = `@types/${pkgName}`;
        if (!isTest && !runtimeDeclared.has(pkgName) && !allDeclared.has(declaredTypePkg)) {
          violations.push(
            `${rel} 引用了未在 ${directory}/package.json 显式声明的第三方依赖 ${pkgName}`,
          );
        }
      }

      for (const { label, regex } of DANGEROUS_CODE_PATTERNS) {
        if (regex.test(code)) {
          violations.push(`${rel} 包含禁止的动态执行能力 ${label}`);
        }
      }
    }
  }

  // 4. 宿主进程（apps/*）严禁直接依赖或路径穿透 import 任何 extensions/*。
  violations.push(...(await checkAppsExtensionIsolation(repoRoot)));

  // 5. Ring 0 零平台分支红线检查。
  for (const dir of RING0_PLATFORM_FREE_DIRS) {
    for (const sourcePath of await listTypeScriptFiles(join(repoRoot, dir))) {
      if (sourcePath.includes("__tests__")) continue;
      const text = await readFile(sourcePath, "utf8");
      if (PLATFORM_BRANCH_PATTERN.test(text)) {
        violations.push(`${relative(repoRoot, sourcePath)} 违反 Ring 0 无平台分支红线`);
      }
    }
  }

  return violations;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === join(process.cwd(), relative(process.cwd(), process.argv[1]));

if (isEntrypoint) {
  const violations = await runDependencyChecks();
  if (violations.length > 0) {
    console.error(
      ["架构依赖边界校验失败：", ...violations.map((item) => `  - ${item}`)].join("\n"),
    );
    process.exitCode = 1;
  } else {
    console.log(
      "架构依赖边界校验通过：Ring 0 零平台分支且无外层解析库；apps/* 严禁直连 extensions/*；extensions/* 内部仅依赖 @chorus-bot/contracts、第三方解析库显式声明且无危险能力越权。",
    );
  }
}
