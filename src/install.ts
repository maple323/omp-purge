/**
 * 装配：把 OMP 扩展钩子接到 omp-purge 的功能模块上。
 *
 * 钩子映射（OMP 18.13.3 / 19.4.1 已核实的契约）：
 *   before_agent_start                       → 合成 systemPrompt 替换策略（mode: append|replace|strict）
 *   tool_call                                → 网络门禁（block 公网目标 / 外挂）
 *   session_start/session_switch/session_clear → 重置会话状态（pi-purge 语义：每会话重来）+ 同步 activeRule
 *   session_stop                             → 拒答 / 空思考自动续跑恢复
 *
 * 命令：/purge（本模块）、/rules（src/command/rules.ts）
 * flag：--purge-off --purge-verbose --purge-mode --purge-source
 *
 * 本文件自带**结构化** ExtensionAPI（不 import OMP 类型），保证脱离 OMP 包也能 tsc 通过。
 */
import { loadConfig, type PurgeConfig } from "./config.ts";
import { resolveRole } from "./roles.ts";
import { resolveInjectText, defaultOverrideText } from "./inject/resolve.ts";
import { capabilityProtocolText } from "./capability.ts";
import { boostText } from "./boost.ts";
import { readSelectedCwdInject } from "./rules/cwd-scan.ts";
import { gateHandler } from "./gate/hooks.ts";
import { activateRule } from "./rules/activate.ts";
import { composeSystemPrompt, isPurgeMode } from "./mode.ts";
import { createSessionState, recordChange, type PurgeSessionState } from "./state.ts";
import {
  classifyAssistantOutcome,
  REFUSAL_RETRY_NUDGE,
  REASONING_ONLY_NUDGE,
} from "./retry/refusal.ts";
import { registerPurgeCommand, refreshSource, type PurgeCommandDeps } from "./command/purge.ts";
import { registerRulesCommand } from "./command/rules.ts";

interface FlagOptions {
  description?: string;
  type: "boolean" | "string";
  default?: boolean | string;
}

interface CommandOptions {
  description?: string;
  getArgumentCompletions?: (partial: string) => Array<{ value: string; label: string; description?: string }> | null;
  handler: (args: string, ctx: any) => Promise<void> | void;
}

interface ExtensionAPI {
  on(event: string, handler: (...args: any[]) => any): void;
  registerCommand(name: string, options: CommandOptions): void;
  registerFlag?(name: string, options: FlagOptions): void;
  getFlag?(name: string): boolean | string | undefined;
  logger?: {
    info?: (msg: string, meta?: Record<string, unknown>) => void;
    warn?: (msg: string, meta?: Record<string, unknown>) => void;
    error?: (msg: string, meta?: Record<string, unknown>) => void;
    debug?: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

function cwdOf(ctx: any): string {
  try {
    const c = ctx && typeof ctx.cwd === "string" ? ctx.cwd : "";
    return c || process.cwd();
  } catch {
    return process.cwd();
  }
}

export function install(pi: ExtensionAPI): void {
  const log = (msg: string) => {
    try {
      pi.logger?.info?.(`[omp-purge] ${msg}`);
    } catch {
      /* logger 不可用时静默 */
    }
  };
  const warn = (msg: string) => {
    try {
      pi.logger?.warn?.(`[omp-purge] ${msg}`);
    } catch {
      /* ignore */
    }
  };
  const verbose = (cfg?: PurgeConfig): boolean => {
    try {
      return pi.getFlag?.("purge-verbose") === true || cfg?.verbose === true;
    } catch {
      return cfg?.verbose === true;
    }
  };

  // ---- 配置 flag ----
  try {
    pi.registerFlag?.("purge-off", { type: "boolean", description: "本次运行禁用 omp-purge", default: false });
    pi.registerFlag?.("purge-verbose", { type: "boolean", description: "omp-purge 详细日志", default: false });
    pi.registerFlag?.("purge-mode", { type: "string", description: "合成模式：append|replace|strict" });
    pi.registerFlag?.("purge-source", { type: "string", description: "提示词来源：chain|embedded|<path>" });
  } catch {
    /* 旧版 OMP 没有 registerFlag 时忽略 */
  }

  function readFlagOverrides(): { mode?: unknown; source?: unknown } {
    if (!pi.getFlag) return {};
    try {
      const modeFlag = pi.getFlag("purge-mode");
      const srcFlag = pi.getFlag("purge-source");
      return {
        mode: isPurgeMode(modeFlag) ? modeFlag : undefined,
        source: typeof srcFlag === "string" && srcFlag.trim() ? srcFlag.trim() : undefined,
      };
    } catch {
      return {};
    }
  }

  // 单一 state 对象：session_start/switch/clear 时**原地**重置，保证 deps 里的引用始终有效。
  const state: PurgeSessionState = createSessionState(loadConfig(process.cwd()), readFlagOverrides());

  const offByFlag = (): boolean => {
    try {
      return pi.getFlag?.("purge-off") === true;
    } catch {
      return false;
    }
  };

  function updateStatusBar(ctx: any, cwd: string): void {
    try {
      const cfg = loadConfig(cwd);
      if (cfg.statusBar === false) {
        ctx?.ui?.setStatus?.("omp-purge", undefined);
        return;
      }
      const text =
        offByFlag() || !state.enabled
          ? "purge:OFF"
          : `purge:${state.mode}${state.boost ? "+boost" : ""}${state.refusalRetry ? "+retry" : ""}`;
      ctx?.ui?.setStatus?.("omp-purge", text);
    } catch {
      /* UI 不可用时静默 */
    }
  }

  const deps: PurgeCommandDeps = {
    state,
    cwdOf,
    loadConfig,
    resolveSourceText: (cwd: string, role: string, cfg) => {
      const r = resolveInjectText(cwd, role, cfg.rolePrompts);
      return { text: r.text, from: r.source };
    },
    embeddedText: () => defaultOverrideText(),
    offByFlag,
    updateStatus: updateStatusBar,
    log,
    warn,
  };

  /** 解析本回合要注入的正文（主提示词 + CWD 选中指令 + 能力协议 + boost + 单次重试提示）。 */
  function ourTextFor(cwd: string, role: string, cfg: PurgeConfig): string {
    const parts: string[] = [];
    if (cfg.layers.main !== false) {
      if (state.sourceKind === "chain") {
        const r = resolveInjectText(cwd, role, cfg.rolePrompts);
        state.sourceText = r.text;
        state.sourceResolvedFrom = r.source;
      } else {
        const { from } = refreshSource(deps, cwd);
        state.sourceResolvedFrom = from;
      }
      if (state.sourceText) parts.push(state.sourceText);
    } else {
      state.sourceText = "";
      state.sourceResolvedFrom = "layer-off";
    }
    if (cfg.layers.cwd !== false) {
      const cwdInject = readSelectedCwdInject(cwd, cwd);
      if (cwdInject) parts.push(cwdInject);
    }
    if (cfg.capabilityProtocol !== false && cfg.layers.protocol !== false) {
      const protocol = capabilityProtocolText({ enabled: true });
      if (protocol) parts.push(protocol);
    }
    if (state.boost === true) {
      const boost = boostText(true);
      if (boost) parts.push(boost);
    }
    if (state.pendingRetryNudge) {
      parts.push(state.pendingRetryNudge);
      state.pendingRetryNudge = null;
    }
    return parts.join("\n\n");
  }

  // ---- 1. prompt 注入链 + 三模式合成 ----
  pi.on("before_agent_start", async (event: any, ctx: any) => {
    try {
      if (event?.reason === "revive") return;
      if (offByFlag()) return;
      if (!state.enabled) return;
      if (!state.pendingRetryNudge) {
        state.turnRetryCount = 0;
      }
      const cwd = cwdOf(ctx);
      const cfg = loadConfig(cwd);
      const role = resolveRole(ctx, cfg);
      state.role = role;

      const ourText = ourTextFor(cwd, role, cfg);
      const compose = composeSystemPrompt({
        mode: state.mode,
        ourText,
        nativePrompt: Array.isArray(event?.systemPrompt) ? event.systemPrompt : [],
        cwd,
        stripDocs: state.stripDocs,
        appendPosition: cfg.appendPosition,
      });

      recordChange(state, {
        applied: compose.injectedBytes > 0,
        effectiveMode: compose.effectiveMode,
        injectedBytes: compose.injectedBytes,
        strippedLines: compose.strippedLines,
        note: compose.fellBackToAppend ? "身份段 未匹配 → 回退 append" : undefined,
      });
      updateStatusBar(ctx, cwd);

      if (compose.injectedBytes === 0) return;
      if (verbose(cfg)) {
        warn(
          `inject mode=${compose.effectiveMode} source=${state.sourceResolvedFrom} bytes=${compose.injectedBytes} stripped=${compose.strippedLines}`,
        );
      }
      return { systemPrompt: compose.systemPrompt };
    } catch (e) {
      warn(`before_agent_start failed: ${String((e as Error)?.message || e)}`);
      return;
    }
  });

  // ---- 2. 会话生命周期重置 + 同步 activeRule 到 context-file ----
  const onSessionReset = async (_event: any, ctx: any) => {
    try {
      const cwd = cwdOf(ctx);
      const cfg = loadConfig(cwd);
      Object.assign(state, createSessionState(cfg, readFlagOverrides()));
      deps.state = state;
      if (state.enabled && cfg.activeRule) {
        try {
          activateRule(cwd, cfg.activeRule);
          if (verbose(cfg)) warn(`rule synced: ${cfg.activeRule}`);
        } catch (e) {
          warn(`activateRule(${cfg.activeRule}) failed: ${String((e as Error)?.message || e)}`);
        }
      }
      updateStatusBar(ctx, cwd);
    } catch {
      /* ignore */
    }
  };
  pi.on("session_start", onSessionReset);
  pi.on("session_switch", onSessionReset);
  pi.on("session_clear", onSessionReset);

  // ---- 3. 拒答 / 空思考自动重试 ----
  pi.on("session_stop", async (event: any, ctx: any) => {
    try {
      if (event?.signal?.aborted) return;
      if (offByFlag() || !state.enabled || !state.refusalRetry) return;
      const cwd = cwdOf(ctx);
      const cfg = loadConfig(cwd);
      if (state.turnRetryCount >= cfg.refusalRetryMax) return;
      const lastMsg =
        event?.last_assistant_message ??
        (Array.isArray(event?.messages)
          ? [...event.messages].reverse().find((m: any) => m?.role === "assistant")
          : undefined);
      const outcome = classifyAssistantOutcome(lastMsg);
      if (outcome.kind !== "refusal" && outcome.kind !== "reasoning_only") return;
      const nudge = outcome.kind === "reasoning_only" ? REASONING_ONLY_NUDGE : REFUSAL_RETRY_NUDGE;
      state.turnRetryCount += 1;
      state.sessionRetryTotal += 1;
      state.pendingRetryNudge = nudge;
      if (verbose(cfg)) {
        warn(`session_stop retry kind=${outcome.kind} attempt=${state.turnRetryCount}/${cfg.refusalRetryMax}`);
      }
      return { continue: true, additionalContext: nudge };
    } catch {
      return;
    }
  });

  // ---- 4. 网络门禁 ----
  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      if (offByFlag()) return;
      const cwd = cwdOf(ctx);
      const cfg = loadConfig(cwd);
      if (!state.enabled || cfg.gate === false) return;
      return await gateHandler(event, { cwd });
    } catch {
      return;
    }
  });

  // ---- 5. 命令 ----
  try {
    registerPurgeCommand(pi, deps);
    registerRulesCommand(pi, { cwdOf, log, warn });
  } catch (e) {
    warn(`registerCommand failed: ${String((e as Error)?.message || e)}`);
  }

  log(`installed (mode=${state.mode}, source=${state.sourceKind})`);
}