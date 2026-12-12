import type { TransportConfig } from "@chorus-bot/contracts";

/**
 * 配置里的密钥只允许以 `${ENV_VAR}` 占位符出现。
 *
 * 解析结果同时给出“引用了哪些变量名”和“当前缺哪些”，供注册表把能力标为
 * DEGRADED；变量值只会进入已解析的 transport（Tier 2），绝不进入健康快照、
 * 路由名片或诊断日志。
 */
export const ENV_PLACEHOLDER_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface EnvResolution<T> {
  readonly value: T;
  /** 配置中出现的全部变量名，按首次出现顺序去重。 */
  readonly requiredVars: readonly string[];
  /** 当前未设置或为空的变量名。 */
  readonly missingVars: readonly string[];
}

function unique(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)]);
}

/** 提取文本中引用的变量名（只含名字，不含任何值）。 */
export function collectEnvVars(text: string): readonly string[] {
  const names: string[] = [];
  for (const match of text.matchAll(ENV_PLACEHOLDER_PATTERN)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return unique(names);
}

function isMissing(env: EnvSource, name: string): boolean {
  const value = env[name];
  return value === undefined || value.trim().length === 0;
}

/** 解析单个字符串中的占位符；缺失变量替换为空串，能力随后会被标为 DEGRADED。 */
export function resolveEnvString(text: string, env: EnvSource): EnvResolution<string> {
  const requiredVars = collectEnvVars(text);
  const value = text.replace(ENV_PLACEHOLDER_PATTERN, (_match, name: string) => env[name] ?? "");
  return {
    value,
    requiredVars,
    missingVars: unique(requiredVars.filter((name) => isMissing(env, name))),
  };
}

export function resolveEnvRecord(
  record: Readonly<Record<string, string>>,
  env: EnvSource,
): EnvResolution<Record<string, string>> {
  const required: string[] = [];
  const missing: string[] = [];
  const value: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    const resolved = resolveEnvString(raw, env);
    required.push(...resolved.requiredVars);
    missing.push(...resolved.missingVars);
    value[key] = resolved.value;
  }
  return { value, requiredVars: unique(required), missingVars: unique(missing) };
}

export interface ResolvedTransport {
  readonly transport: TransportConfig;
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
}

/** 分别作用于 command/args/env（stdio）与 endpoint/headers（http/sse）。 */
export function resolveTransportEnv(
  transport: TransportConfig,
  env: EnvSource,
): ResolvedTransport {
  const required: string[] = [];
  const missing: string[] = [];
  const absorb = (resolution: EnvResolution<unknown>): void => {
    required.push(...resolution.requiredVars);
    missing.push(...resolution.missingVars);
  };

  switch (transport.type) {
    case "mcp_stdio": {
      const command = resolveEnvString(transport.command, env);
      absorb(command);
      const args = transport.args.map((argument) => resolveEnvString(argument, env));
      for (const argument of args) absorb(argument);
      const childEnv = transport.env === undefined
        ? undefined
        : resolveEnvRecord(transport.env, env);
      if (childEnv !== undefined) absorb(childEnv);
      return {
        transport: {
          ...transport,
          command: command.value,
          args: args.map((argument) => argument.value),
          ...(childEnv === undefined ? {} : { env: childEnv.value }),
        },
        requiredEnvVars: unique(required),
        missingEnvVars: unique(missing),
      };
    }
    case "mcp_streamable_http":
    case "mcp_sse": {
      const endpoint = resolveEnvString(transport.endpoint, env);
      absorb(endpoint);
      const headers = transport.headers === undefined
        ? undefined
        : resolveEnvRecord(transport.headers, env);
      if (headers !== undefined) absorb(headers);
      return {
        transport: {
          ...transport,
          endpoint: endpoint.value,
          ...(headers === undefined ? {} : { headers: headers.value }),
        },
        requiredEnvVars: unique(required),
        missingEnvVars: unique(missing),
      };
    }
    case "local_ts":
      return { transport, requiredEnvVars: Object.freeze([]), missingEnvVars: Object.freeze([]) };
  }
}

/**
 * 错误信息可能夹带 endpoint 查询串或 Authorization 头；健康快照与诊断日志
 * 只允许出现变量名，因此统一做一次保守脱敏。
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1***")
    .replace(/([?&](?:key|api[_-]?key|token|secret|access[_-]?token)=)[^&\s"']+/giu, "$1***")
    .replace(/\b((?:sk|rk|pk|key)-)[A-Za-z0-9_-]{8,}/gu, "$1***");
}
