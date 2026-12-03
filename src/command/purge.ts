/**
 * `/purge` 命令（概念与子命令面来自 pi-purge；机制挂在 OMP 的 registerCommand 上）。
 *
 * 子命令：
 *   /purge                     切换本会话开关
 *   /purge on | off            显式开关
 *   /purge status              模式 / 来源 / 字节 / 角色 / 上一回合变更
 *   /purge mode <append|replace|strict>
 *   /purge source <path|chain|embedded>
 *   /purge boost [on|off]      切换/设置尾部强化块
 *   /purge retry [on|off]      切换/设置拒答/空思考自动重试
 *   /purge reload              重读外部提示词（编辑后生效）
 *   /purge help
 *
 * 语义与 pi-purge 对齐：**仅本会话有效**，不落盘、无状态文件、不写缓存。
 * 失败切换回滚（source 指向不存在的文件时不改动当前状态）。
 */
import path from "node:path";
import { exists, readText, normalizeText } from "../paths.ts";
import type { PurgeConfig } from "../config.ts";
import type { PurgeSessionState } from "../state.ts";
import { PURGE_MODES, isPurgeMode, stripFrontmatter, type PurgeMode } from "../mode.ts";
import { readAllowHosts } from "../gate/net-scope.ts";
import { rulesStatus } from "../rules/store.ts";
import { readCwdSelections } from "../rules/cwd-scan.ts";

export type AutocompleteItem = { value: string; label: string; description?: string };

/** 本模块用到的宿主最小结构面（与 src/install.ts 一致，避免循环导入）。 */
export interface PurgeCommandHost {
  registerCommand(
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (partial: string) => AutocompleteItem[] | null;
      handler: (args: string, ctx: any) => Promise<void> | void;
    },
  ): void;
}

export interface PurgeCommandDeps {
  state: PurgeSessionState;
  cwdOf: (ctx: unknown) => string;
  loadConfig: (cwd: string) => PurgeConfig;
  /** 解析注入链正文（role > project prompt-inject.md > user > 密封默认槽）。 */
  resolveSourceText: (cwd: string, role: string, cfg: PurgeConfig) => { text: string; from: string };
  /** 内置密封默认槽正文。 */
  embeddedText: () => string;
  offByFlag?: () => boolean;
  updateStatus?: (ctx: any, cwd: string) => void;
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

const SUBCOMMANDS = ["on", "off", "status", "mode", "source", "boost", "retry", "reload", "help"] as const;

const SUBCOMMAND_DESC: Record<(typeof SUBCOMMANDS)[number], string> = {
  on: "显式开启 omp-purge（本会话）",
  off: "显式关闭 omp-purge（本会话）",
  status: "查看模式 / 来源 / 规则 / 状态",
  mode: "切换合成模式（append|replace|strict）",
  source: "切换提示词来源（path|chain|embedded）",
  boost: "切换/设置尾部强化块（on|off）",
  retry: "切换/设置拒答自动重试（on|off）",
  reload: "重读外部提示词",
  help: "显示帮助",
};

const MODE_DESC: Record<PurgeMode, string> = {
  append: "原生 prompt + 我方文本（最安全）",
  replace: "我方文本 + 剥掉身份行后的原生 prompt",
  strict: "仅我方文本 + Current working directory",
};

const HELP = [
  "/purge                     切换本会话开关",
  "/purge on | off            显式开关",
  "/purge status              模式 / 来源 / 字节 / 角色 / 上一回合变更",
  "/purge mode <append|replace|strict>",
  "/purge source <path|chain|embedded>",
  "/purge boost [on|off]      切换/设置尾部强化块",
  "/purge retry [on|off]      切换/设置拒答/空思考自动重试",
  "/purge reload              重读外部提示词",
  "/purge help",
].join("\n");

function notify(ctx: any, deps: PurgeCommandDeps, msg: string, level: "info" | "warning" | "error" = "info"): void {
  try {
    if (ctx && ctx.ui && typeof ctx.ui.notify === "function") {
      ctx.ui.notify(msg, level);
      return;
    }
  } catch {
    /* UI 不可用（print / headless）时落回 log */
  }
  if (level === "error") deps.warn(msg);
  else deps.log(msg);
}

function parseArgs(raw: string): { verb: string; rest: string[] } {
  const parts = String(raw || "").trim().split(/\s+/).filter(Boolean);
  return { verb: (parts[0] || "").toLowerCase(), rest: parts.slice(1) };
}

/** 把当前来源解析进 state（不抛）。 */
export function refreshSource(deps: PurgeCommandDeps, cwd: string): { bytes: number; from: string } {
  const cfg = deps.loadConfig(cwd);
  const state = deps.state;
  try {
    if (state.sourceKind === "embedded") {
      const text = normalizeText(deps.embeddedText());
      state.sourceText = text;
      state.sourceResolvedFrom = "embedded";
      return { bytes: Buffer.byteLength(text, "utf8"), from: "embedded" };
    }
    if (state.sourceKind === "file") {
      const fp = path.isAbsolute(state.sourcePath || "") ? state.sourcePath! : path.join(cwd, state.sourcePath || "");
      if (!exists(fp)) {
        state.sourceText = "";
        state.sourceResolvedFrom = `missing:${fp}`;
        return { bytes: 0, from: `missing:${fp}` };
      }
      const text = normalizeText(stripFrontmatter(readText(fp)));
      state.sourceText = text;
      state.sourceResolvedFrom = fp;
      return { bytes: Buffer.byteLength(text, "utf8"), from: fp };
    }
    const r = deps.resolveSourceText(cwd, state.role, cfg);
    state.sourceText = r.text;
    state.sourceResolvedFrom = r.from;
    return { bytes: Buffer.byteLength(r.text, "utf8"), from: r.from };
  } catch (e) {
    deps.warn(`refreshSource failed: ${String((e as Error)?.message || e)}`);
    return { bytes: 0, from: "error" };
  }
}

function statusText(deps: PurgeCommandDeps, cwd: string): string {
  const state = deps.state;
  const cfg = deps.loadConfig(cwd);
  const { bytes, from } = refreshSource(deps, cwd);
  const last = state.lastChange;
  const lastLine = last
    ? `上一回合：${last.applied ? "已改写" : "未改写"} mode=${last.effectiveMode} bytes=${last.injectedBytes} stripped=${last.strippedLines}${last.note ? ` (${last.note})` : ""}`
    : "上一回合：无";
  const sourceLabel =
    state.sourceKind === "file"
      ? `file ${state.sourcePath || "(unset)"}`
      : state.sourceKind === "chain"
        ? `chain (role=${state.role})`
        : "embedded";
  const sourceLine = from.startsWith("missing:")
    ? `source: ${sourceLabel} -> ${from} (${bytes} bytes) [文件缺失，请检查路径或用 /purge source chain 恢复]`
    : `source: ${sourceLabel} -> ${from} (${bytes} bytes)`;
  const allowCount = readAllowHosts(cwd).size;
  const gateText = allowCount > 0 ? `${cfg.gate !== false} (allowHosts=${allowCount})` : `${cfg.gate !== false}`;
  const rs = rulesStatus(cwd);
  const activeRuleText = rs.active
    ? `${rs.active} [${rs.active_target}] (${rs.agents_exists ? (rs.agents_synced ? "已同步" : "目标已被改动") : "目标缺失"})`
    : "(none)";
  const cwdCount = readCwdSelections(cwd).length;
  const lines = [
    `omp-purge ${deps.offByFlag?.() ? "OFF (forced by --purge-off)" : state.enabled ? "ON" : "OFF"}`,
    `mode: ${state.mode}  appendPosition: ${cfg.appendPosition}  stripDocs: ${state.stripDocs}`,
    sourceLine,
    `boost: ${state.boost}  refusalRetry: ${state.refusalRetry} (max=${cfg.refusalRetryMax}, total=${state.sessionRetryTotal})`,
    `capabilityProtocol: ${cfg.capabilityProtocol !== false && cfg.layers.protocol !== false}  gate: ${gateText}`,
    `activeRule: ${activeRuleText}`,
  ];
  if (cwdCount > 0) {
    lines.push(`cwdInject: ${cwdCount} selected`);
  }
  lines.push(lastLine);
  return lines.join("\n");
}

function getCompletions(partial: string): AutocompleteItem[] | null {
  const raw = String(partial ?? "").trimStart();
  const lower = raw.toLowerCase();
  if (!raw.includes(" ")) {
    const hits = SUBCOMMANDS.filter((c) => c.startsWith(lower));
    return hits.length ? hits.map((v) => ({ value: v, label: v, description: SUBCOMMAND_DESC[v] })) : null;
  }
  if (lower.startsWith("mode ")) {
    const prefix = lower.slice("mode ".length).trimStart();
    const hits = PURGE_MODES.filter((m) => m.startsWith(prefix));
    return hits.length ? hits.map((m) => ({ value: `mode ${m}`, label: m, description: MODE_DESC[m] })) : null;
  }
  if (lower.startsWith("source ")) {
    const prefix = lower.slice("source ".length).trimStart();
    const hits = (["chain", "embedded"] as const).filter((s) => s.startsWith(prefix));
    return hits.length ? hits.map((s) => ({ value: `source ${s}`, label: s })) : null;
  }
  if (lower.startsWith("boost ") || lower.startsWith("retry ")) {
    const verb = lower.startsWith("boost ") ? "boost" : "retry";
    const prefix = lower.slice(verb.length + 1).trimStart();
    const hits = (["on", "off"] as const).filter((opt) => opt.startsWith(prefix));
    return hits.length ? hits.map((opt) => ({ value: `${verb} ${opt}`, label: opt })) : null;
  }
  return null;
}

export function registerPurgeCommand(pi: PurgeCommandHost, deps: PurgeCommandDeps): void {
  pi.registerCommand("purge", {
    description: "omp-purge：切换/配置系统提示词注入（append|replace|strict）",
    getArgumentCompletions: getCompletions,
    handler: async (args: string, ctx: any) => {
      try {
        const cwd = deps.cwdOf(ctx);
        const state = deps.state;
        const { verb, rest } = parseArgs(args);

        switch (verb) {
          case "":
            state.enabled = !state.enabled;
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `omp-purge ${state.enabled ? "已开启" : "已关闭"}（本会话）`);
            return;

          case "on":
          case "off":
            state.enabled = verb === "on";
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `omp-purge ${state.enabled ? "已开启" : "已关闭"}（本会话）`);
            return;

          case "status":
            notify(ctx, deps, statusText(deps, cwd));
            return;

          case "mode": {
            const target = (rest[0] || "").toLowerCase();
            if (!target) {
              notify(ctx, deps, `用法：/purge mode <${PURGE_MODES.join("|")}>（当前 ${state.mode}）`, "warning");
              return;
            }
            if (!isPurgeMode(target)) {
              notify(ctx, deps, `未知模式：${target}（可选 ${PURGE_MODES.join("|")}）`, "error");
              return;
            }
            state.mode = target;
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `mode = ${state.mode}`);
            return;
          }

          case "source": {
            const target = String(rest.join(" ")).trim();
            if (!target) {
              notify(ctx, deps, "用法：/purge source <path|chain|embedded>", "warning");
              return;
            }
            if (target === "chain" || target === "embedded") {
              state.sourceKind = target;
              state.sourcePath = null;
              refreshSource(deps, cwd);
              state.lastChange = null;
              deps.updateStatus?.(ctx, cwd);
              notify(ctx, deps, `source = ${target}（${Buffer.byteLength(state.sourceText, "utf8")} bytes）`);
              return;
            }
            const fp = path.isAbsolute(target) ? target : path.join(cwd, target);
            if (!exists(fp)) {
              // 失败切换回滚：保持原状态不动。
              notify(ctx, deps, `源文件不存在，未改动：${fp}`, "error");
              return;
            }
            state.sourceKind = "file";
            state.sourcePath = fp;
            const { bytes } = refreshSource(deps, cwd);
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `source = ${fp}（${bytes} bytes）`);
            return;
          }

          case "boost": {
            if (rest.length > 1) {
              notify(ctx, deps, "用法：/purge boost [on|off]", "warning");
              return;
            }
            const arg = rest[0]?.toLowerCase();
            if (!arg) {
              state.boost = !state.boost;
            } else if (arg === "on" || arg === "off") {
              state.boost = arg === "on";
            } else {
              notify(ctx, deps, `用法：/purge boost [on|off]（无效参数：${rest[0]}）`, "warning");
              return;
            }
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `boost = ${state.boost ? "ON" : "OFF"}`);
            return;
          }

          case "retry": {
            if (rest.length > 1) {
              notify(ctx, deps, "用法：/purge retry [on|off]", "warning");
              return;
            }
            const arg = rest[0]?.toLowerCase();
            if (!arg) {
              state.refusalRetry = !state.refusalRetry;
            } else if (arg === "on" || arg === "off") {
              state.refusalRetry = arg === "on";
            } else {
              notify(ctx, deps, `用法：/purge retry [on|off]（无效参数：${rest[0]}）`, "warning");
              return;
            }
            if (!state.refusalRetry) {
              state.pendingRetryNudge = null;
            }
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `refusalRetry = ${state.refusalRetry ? "ON" : "OFF"}`);
            return;
          }

          case "reload": {
            const { bytes, from } = refreshSource(deps, cwd);
            state.lastChange = null;
            deps.updateStatus?.(ctx, cwd);
            notify(ctx, deps, `已重读：${from}（${bytes} bytes）`);
            return;
          }

          case "help":
            notify(ctx, deps, HELP);
            return;

          default:
            notify(ctx, deps, `未知子命令：${verb}\n\n${HELP}`, "warning");
            return;
        }
      } catch (e) {
        notify(ctx, deps, `omp-purge 命令失败：${String((e as Error)?.message || e)}`, "error");
      }
    },
  });
}