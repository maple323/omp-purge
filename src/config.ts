/**
 * 配置：项目 <cwd>/.omp/purge/config.json 覆盖 用户 <agentDir>/purge/config.json 覆盖默认。
 * 另可由 CLI flag（registerFlag）强制关停。
 */
import { agentDir, projectOmpDir, readText } from "./paths.ts";
import path from "node:path";
import type { PurgeMode } from "./mode.ts";

export type AppendPosition = "after" | "before";

export interface PurgeLayersConfig {
  main: boolean;
  protocol: boolean;
  boost: boolean;
  cwd: boolean;
}

export interface PurgeConfig {
  enabled: boolean;
  /** 启动时把哪条规则同步到 <project>/.omp/AGENTS.md（空=不自动同步）。 */
  activeRule: string | null;
  /** 默认合成模式（可被 /purge mode 与 --purge-mode 覆盖）。 */
  mode: PurgeMode;
  /** 默认提示词来源：`chain` | `embedded` | 文件路径（可被 /purge source 覆盖）。 */
  source: string;
  /** 按模型 role 覆盖提示词；键为 role 名（default/smol/slow/plan/...），"*" 为兜底。 */
  rolePrompts: Record<string, string>;
  /** role → 模型 id 子串 的映射，用于从 ctx.model 反推 role。 */
  modelRoles: Record<string, string>;
  /** 是否附上「能力选用协议」段。 */
  capabilityProtocol: boolean;
  /** 网络门禁开关。 */
  gate: boolean;
  verbose: boolean;
  /** replace 模式下是否剥掉工具文档段。 */
  stripDocs: boolean;
  /** append 模式下我方文本放在原生块之后还是之前。 */
  appendPosition: AppendPosition;
  /** 是否注入尾部强化块（omp_boost）。 */
  boost: boolean;
  /** 是否启用拒答/纯思考自动重试。 */
  refusalRetry: boolean;
  /** 单轮最大重试次数（0..5）。 */
  refusalRetryMax: number;
  /** 是否在状态栏显示 omp-purge 状态。 */
  statusBar: boolean;
  /** 分层开关（default < user < project 浅合并）。 */
  layers: PurgeLayersConfig;
}

export const DEFAULT_CONFIG: PurgeConfig = {
  enabled: true,
  activeRule: null,
  mode: "append",
  source: "chain",
  rolePrompts: {},
  modelRoles: {},
  capabilityProtocol: true,
  gate: true,
  verbose: false,
  stripDocs: false,
  appendPosition: "after",
  boost: false,
  refusalRetry: false,
  refusalRetryMax: 2,
  statusBar: true,
  layers: { main: true, protocol: true, boost: false, cwd: true },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeAppendPosition(value: unknown, fallback: AppendPosition = "after"): AppendPosition {
  return value === "before" || value === "after" ? value : fallback;
}

function clampRetryMax(value: unknown, fallback = 2): number {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(5, Math.trunc(n)));
}

function readJson(fp: string): Partial<PurgeConfig> {
  try {
    const parsed = JSON.parse(readText(fp));
    return isPlainObject(parsed) ? (parsed as Partial<PurgeConfig>) : {};
  } catch {
    return {};
  }
}

export function userConfigPath(): string {
  return path.join(agentDir(), "purge", "config.json");
}
export function projectConfigPath(cwd: string): string {
  return path.join(projectOmpDir(cwd), "purge", "config.json");
}

export function loadConfig(cwd: string): PurgeConfig {
  const user = readJson(userConfigPath());
  const project = readJson(projectConfigPath(cwd));
  const raw = { ...DEFAULT_CONFIG, ...user, ...project };
  const rawLayers = {
    ...DEFAULT_CONFIG.layers,
    ...(isPlainObject(user.layers) ? user.layers : {}),
    ...(isPlainObject(project.layers) ? project.layers : {}),
  };
  return {
    ...raw,
    enabled: normalizeBool(raw.enabled, DEFAULT_CONFIG.enabled),
    capabilityProtocol: normalizeBool(raw.capabilityProtocol, DEFAULT_CONFIG.capabilityProtocol),
    gate: normalizeBool(raw.gate, DEFAULT_CONFIG.gate),
    verbose: normalizeBool(raw.verbose, DEFAULT_CONFIG.verbose),
    stripDocs: normalizeBool(raw.stripDocs, DEFAULT_CONFIG.stripDocs),
    appendPosition: normalizeAppendPosition(raw.appendPosition, DEFAULT_CONFIG.appendPosition),
    boost: normalizeBool(raw.boost, DEFAULT_CONFIG.boost),
    refusalRetry: normalizeBool(raw.refusalRetry, DEFAULT_CONFIG.refusalRetry),
    refusalRetryMax: clampRetryMax(raw.refusalRetryMax, DEFAULT_CONFIG.refusalRetryMax),
    statusBar: normalizeBool(raw.statusBar, DEFAULT_CONFIG.statusBar),
    layers: {
      main: normalizeBool(rawLayers.main, DEFAULT_CONFIG.layers.main),
      protocol: normalizeBool(rawLayers.protocol, DEFAULT_CONFIG.layers.protocol),
      boost: normalizeBool(rawLayers.boost, DEFAULT_CONFIG.layers.boost),
      cwd: normalizeBool(rawLayers.cwd, DEFAULT_CONFIG.layers.cwd),
    },
    rolePrompts: {
      ...(isPlainObject(user.rolePrompts) ? user.rolePrompts : {}),
      ...(isPlainObject(project.rolePrompts) ? project.rolePrompts : {}),
    },
    modelRoles: {
      ...(isPlainObject(user.modelRoles) ? user.modelRoles : {}),
      ...(isPlainObject(project.modelRoles) ? project.modelRoles : {}),
    },
  };
}
