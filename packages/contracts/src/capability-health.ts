/**
 * 能力健康快照。
 *
 * 外部 MCP 是 fail-soft 的：缺密钥、超时或不可达只把能力标为 DEGRADED，
 * 绝不阻断进程启动。快照只允许出现环境变量“名字”，任何情况下都不得携带
 * 变量值、请求头或子进程环境内容（与 bot.llm.status() 的口径一致）。
 */
export type CapabilityHealthState = "HEALTHY" | "DEGRADED" | "DISABLED";

export interface CapabilityHealthSnapshot {
  readonly capId: string;
  readonly domain: string;
  readonly transportType: string;
  readonly state: CapabilityHealthState;
  readonly enabled: boolean;
  /** 该能力引用的全部 ${ENV_VAR} 变量名；严禁含密钥值。 */
  readonly requiredEnvVars: readonly string[];
  readonly missingEnvVars: readonly string[];
  /** 探活后实际命中的 allowedTools 交集。 */
  readonly exposedTools: readonly string[];
  /** 最近一次探活耗时。 */
  readonly latencyMs?: number;
  readonly lastCheckedAt: string;
  /** DEGRADED 原因摘要。 */
  readonly error?: string;
}

export interface CapabilitiesStatusSummary {
  readonly total: number;
  readonly healthy: number;
  readonly degraded: number;
  readonly disabled: number;
  readonly lastReloadAt?: string;
  /** 最近一次重载失败时非空，此时仍沿用旧配置与旧连接。 */
  readonly reloadError?: string;
  readonly items: readonly CapabilityHealthSnapshot[];
}
