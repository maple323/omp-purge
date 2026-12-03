/**
 * 装配级集成测试：用假宿主跑真实 install()，验证
 *   - 钩子 / 命令 / flag 都注册上了（OMP 19.4.1 契约面）
 *   - before_agent_start 返回 systemPrompt 替换策略与各分层（main / cwd / protocol / boost / retry nudge）
 *   - session_start / session_switch / session_clear 重置会话状态，多回合与 agent_start 不重置
 *   - --purge-mode 初值不被 /purge mode 之后的新回合覆盖
 *   - /purge 与 /rules 命令、补全、statusBar、session_stop 拒答/空思考恢复、tool_call 门禁
 * 不依赖 omp 二进制、不发网络请求。
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { install } from "../src/install.ts";

/** 隔离用户真实 ~/.omp/agent/purge/*，避免污染测试。 */
const PREV_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const TEST_AGENT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omp-purge-agent-"));
process.env.PI_CODING_AGENT_DIR = TEST_AGENT_DIR;

/** 本文件创建的所有临时项目，测试结束统一删除。 */
const TMP_DIRS = [TEST_AGENT_DIR];
after(() => {
  if (PREV_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = PREV_AGENT_DIR;
  for (const dir of TMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

/** 假宿主：只实现本扩展用到的结构面，多出可观测的 _handlers/_commands/_flags/_logs。 */
function makePi() {
  const handlers = new Map();
  const commands = new Map();
  const flags = new Map();
  const flagValues = new Map();
  const logs = { info: [], warn: [], error: [], debug: [] };
  const logger = {
    info(msg) { logs.info.push(String(msg)); },
    warn(msg) { logs.warn.push(String(msg)); },
    error(msg) { logs.error.push(String(msg)); },
    debug(msg) { logs.debug.push(String(msg)); },
  };
  const api = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerFlag(name, options) {
      flags.set(name, options);
      if (options.default !== undefined) flagValues.set(name, options.default);
    },
    getFlag(name) {
      return flagValues.has(name) ? flagValues.get(name) : flags.get(name)?.default;
    },
    logger,
    _handlers: handlers,
    _commands: commands,
    _flags: flags,
    _logs: logs,
    _setFlag(name, value) {
      flagValues.set(name, value);
    },
  };
  return api;
}

function tmpProject(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-purge-unit-"));
  TMP_DIRS.push(dir);
  fs.mkdirSync(path.join(dir, ".omp", "purge"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".omp", "purge", "config.json"), JSON.stringify(config), "utf8");
  return dir;
}

function fakeCtx(cwd, notes = [], statuses = []) {
  return {
    cwd,
    model: { id: "test-model" },
    ui: {
      notify(msg, level) {
        notes.push({ msg, level });
      },
      setStatus(key, text) {
        statuses.push({ key, text });
      },
    },
  };
}

const NATIVE = ["§ Role\nYou are omp's trusted coding assistant.\n# Engineering\n- do it"];

async function fire(pi, event, ctx, patch = {}) {
  const list = pi._handlers.get(event);
  assert.ok(list && list.length > 0, `handler for ${event} must be registered`);
  let result;
  for (const h of list) result = await h({ type: event, ...patch }, ctx);
  return result;
}

test("install: 注册了钩子、命令、flag（OMP 19.4.1 契约）", () => {
  const pi = makePi();
  install(pi);
  for (const ev of [
    "before_agent_start",
    "tool_call",
    "session_start",
    "session_switch",
    "session_clear",
    "session_stop",
  ]) {
    assert.ok(pi._handlers.get(ev)?.length, `missing handler: ${ev}`);
  }
  assert.equal(pi._handlers.has("agent_start"), false, "agent_start must NOT be registered");
  assert.ok(pi._commands.has("purge"), "missing /purge command");
  assert.ok(pi._commands.has("rules"), "missing /rules command");
  for (const f of ["purge-off", "purge-verbose", "purge-mode", "purge-source"]) {
    assert.ok(pi._flags.has(f), `missing flag: ${f}`);
  }
});

test("before_agent_start: append 模式把注入正文追加在原生块之后", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "MARKER-PERSONA", "utf8");
  const ctx = fakeCtx(cwd);

  await fire(pi, "session_start", ctx);
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });

  assert.ok(out, "must return a result");
  assert.ok(Array.isArray(out.systemPrompt));
  assert.equal(out.systemPrompt[0], NATIVE[0]);
  assert.ok(out.systemPrompt.at(-1).includes("MARKER-PERSONA"));
});

test("before_agent_start: reason=revive 不改写", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  const ctx = fakeCtx(cwd);
  await fire(pi, "session_start", ctx);
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "revive" });
  assert.equal(out, undefined);
});

test("/purge mode replace 在真实装配下剥掉身份行", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "MARKER-PERSONA", "utf8");
  const notes = [];
  const ctx = fakeCtx(cwd, notes);
  await fire(pi, "session_start", ctx);

  await pi._commands.get("purge").handler("mode replace", ctx);
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });

  assert.equal(out.systemPrompt[0].includes("MARKER-PERSONA"), true);
  assert.equal(out.systemPrompt[1].includes("You are omp's trusted coding assistant."), false);

  await pi._commands.get("purge").handler("status", ctx);
  const status = notes.map((n) => n.msg).join("\n");
  assert.match(status, /mode: replace/);
  assert.match(status, /上一回合：已改写/);
});

test("--purge-off 放行一切（不改写）", async () => {
  const pi = makePi();
  install(pi);
  pi._setFlag("purge-off", true);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  const ctx = fakeCtx(cwd);
  await fire(pi, "session_start", ctx);
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(out, undefined);
});

test("/purge off 后不改写，/purge on 恢复", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "X", "utf8");
  const ctx = fakeCtx(cwd);
  await fire(pi, "session_start", ctx);

  await pi._commands.get("purge").handler("off", ctx);
  assert.equal(await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" }), undefined);

  await pi._commands.get("purge").handler("on", ctx);
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.ok(out?.systemPrompt);
});

test("/purge source 指向不存在的文件 → 报错且不改状态", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  const notes = [];
  const ctx = fakeCtx(cwd, notes);
  await fire(pi, "session_start", ctx);

  await pi._commands.get("purge").handler("source nope/missing.md", ctx);
  assert.equal(notes.at(-1).level, "error");

  await pi._commands.get("purge").handler("status", ctx);
  const status = notes.map((n) => n.msg).join("\n");
  assert.match(status, /source: chain/);
});

test("tool_call 门禁：公网攻击目标 block，本地放行", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ gate: true });
  const ctx = fakeCtx(cwd);
  await fire(pi, "session_start", ctx);

  const blocked = await fire(pi, "tool_call", ctx, {
    toolName: "bash",
    input: { command: "渗透 http://8.8.8.8 拿权限" },
  });
  assert.equal(blocked?.block, true);

  const ok = await fire(pi, "tool_call", ctx, {
    toolName: "bash",
    input: { command: "curl http://127.0.0.1:8080/health" },
  });
  assert.equal(ok, undefined);
});

test("回归：多回合 before_agent_start 不重置 /purge off、/purge mode strict 或 lastChange", async () => {
  const pi = makePi();
  install(pi);
  assert.equal(pi._handlers.has("agent_start"), false);

  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "MULTI-TURN-MARKER", "utf8");
  const notes = [];
  const ctx = fakeCtx(cwd, notes);
  await fire(pi, "session_start", ctx);

  await pi._commands.get("purge").handler("mode strict", ctx);
  const turn1 = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(turn1.systemPrompt.length, 2);
  assert.match(turn1.systemPrompt[1], /^Current working directory:/);

  const turn2 = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(turn2.systemPrompt.length, 2);

  notes.length = 0;
  await pi._commands.get("purge").handler("status", ctx);
  const statusAfterTurns = notes.map((n) => n.msg).join("\n");
  assert.match(statusAfterTurns, /mode: strict/);
  assert.match(statusAfterTurns, /上一回合：已改写 mode=strict/);

  await pi._commands.get("purge").handler("off", ctx);
  assert.equal(await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" }), undefined);
  assert.equal(await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" }), undefined);
});

test("回归：session_switch 与 session_clear 会重置会话状态", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ mode: "append", capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "RESET-MARKER", "utf8");
  const notes = [];
  const ctx = fakeCtx(cwd, notes);

  await fire(pi, "session_start", ctx);
  await pi._commands.get("purge").handler("mode strict", ctx);
  await pi._commands.get("purge").handler("off", ctx);
  assert.equal(await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" }), undefined);

  await fire(pi, "session_switch", ctx, { reason: "new" });
  const afterSwitch = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.deepEqual(afterSwitch.systemPrompt, [NATIVE[0], "RESET-MARKER"]);

  await pi._commands.get("purge").handler("mode strict", ctx);
  await fire(pi, "session_clear", ctx);
  notes.length = 0;
  await pi._commands.get("purge").handler("status", ctx);
  const status = notes.map((n) => n.msg).join("\n");
  assert.match(status, /omp-purge ON/);
  assert.match(status, /mode: append/);
  assert.match(status, /上一回合：无/);
});

test("回归：--purge-mode replace 设初值后，/purge mode strict 在后续回合持续生效", async () => {
  const pi = makePi();
  install(pi);
  pi._setFlag("purge-mode", "replace");
  const cwd = tmpProject({ mode: "append", capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "FLAG-OVERRIDE-MARKER", "utf8");
  const ctx = fakeCtx(cwd);

  await fire(pi, "session_start", ctx);
  const r1 = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(r1.systemPrompt[0], "FLAG-OVERRIDE-MARKER");
  assert.equal(r1.systemPrompt.length, 2);
  assert.ok(r1.systemPrompt[1].includes("# Engineering"));

  await pi._commands.get("purge").handler("mode strict", ctx);
  const r2 = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(r2.systemPrompt[0], "FLAG-OVERRIDE-MARKER");
  assert.match(r2.systemPrompt[1], /^Current working directory:/);
});

test("cfg.verbose: true 无需 --purge-verbose 也会通过 logger.warn 输出 inject 日志", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ verbose: true, capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "VERBOSE-BODY", "utf8");
  const ctx = fakeCtx(cwd);

  await fire(pi, "session_start", ctx);
  await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });

  assert.ok(
    pi._logs.warn.some((line) => /\[omp-purge\] inject mode=append source=prompt bytes=\d+ stripped=0/.test(line)),
    `expected verbose inject log, got: ${JSON.stringify(pi._logs.warn)}`,
  );
});

test("/purge getArgumentCompletions: 顶层子命令与二级参数全前缀补全", () => {
  const pi = makePi();
  install(pi);
  const getComp = pi._commands.get("purge").getArgumentCompletions;
  assert.equal(typeof getComp, "function");

  const top = getComp("");
  assert.ok(Array.isArray(top) && top.some((i) => i.value === "boost") && top.some((i) => i.value === "retry"));
  for (const item of top) {
    assert.equal(typeof item.value, "string");
    assert.equal(typeof item.label, "string");
  }

  const modeAll = getComp("mode ");
  assert.deepEqual(
    modeAll?.map((i) => ({ value: i.value, label: i.label })),
    [
      { value: "mode append", label: "append" },
      { value: "mode replace", label: "replace" },
      { value: "mode strict", label: "strict" },
    ],
  );
  assert.deepEqual(getComp("mode s")?.map((i) => i.value), ["mode strict"]);

  assert.deepEqual(getComp("source c")?.map((i) => i.value), ["source chain"]);
  assert.deepEqual(getComp("source ")?.map((i) => i.value), ["source chain", "source embedded"]);
  assert.deepEqual(getComp("boost ")?.map((i) => i.value), ["boost on", "boost off"]);
  assert.deepEqual(getComp("retry o")?.map((i) => i.value), ["retry on", "retry off"]);

  assert.equal(getComp("unknown "), null);
  assert.equal(getComp("mode zzz"), null);
});

test("/purge status 实时反映 /rules use <id> 激活的规则与同步状态", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ capabilityProtocol: false, gate: false });
  const notes = [];
  const ctx = fakeCtx(cwd, notes);
  await fire(pi, "session_start", ctx);

  // 通过 /rules create + /rules use 激活一条规则
  await pi._commands.get("rules").handler("create my-rule", {
    cwd,
    ui: {
      notify() {},
      async editor() {
        return "# Rule Content";
      },
    },
  });
  await pi._commands.get("rules").handler("use my-rule", ctx);

  notes.length = 0;
  await pi._commands.get("purge").handler("status", ctx);
  const status1 = notes.map((n) => n.msg).join("\n");
  assert.match(status1, /activeRule: my-rule \[AGENTS\.md\] \(已同步\)/);

  // 手动改写目标文件后，status 实时反映「目标已被改动」
  fs.writeFileSync(path.join(cwd, ".omp", "AGENTS.md"), "TAMPERED", "utf8");
  notes.length = 0;
  await pi._commands.get("purge").handler("status", ctx);
  const status2 = notes.map((n) => n.msg).join("\n");
  assert.match(status2, /activeRule: my-rule \[AGENTS\.md\] \(目标已被改动\)/);
});

test("ui.setStatus: session_start / before_agent_start / /purge off|on 更新状态条，statusBar=false 清除", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({ boost: true, refusalRetry: true, capabilityProtocol: false, gate: false });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "STATUS-MARKER", "utf8");
  const statuses = [];
  const ctx = fakeCtx(cwd, [], statuses);

  await fire(pi, "session_start", ctx);
  assert.deepEqual(statuses.at(-1), { key: "omp-purge", text: "purge:append+boost+retry" });

  await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.deepEqual(statuses.at(-1), { key: "omp-purge", text: "purge:append+boost+retry" });

  await pi._commands.get("purge").handler("off", ctx);
  assert.deepEqual(statuses.at(-1), { key: "omp-purge", text: "purge:OFF" });

  await pi._commands.get("purge").handler("on", ctx);
  assert.deepEqual(statuses.at(-1), { key: "omp-purge", text: "purge:append+boost+retry" });

  // statusBar: false 时调用 setStatus("omp-purge", undefined) 清除
  const cwdDisabled = tmpProject({ statusBar: false, capabilityProtocol: false, gate: false });
  const statusesDisabled = [];
  await fire(pi, "session_start", fakeCtx(cwdDisabled, [], statusesDisabled));
  assert.deepEqual(statusesDisabled.at(-1), { key: "omp-purge", text: undefined });
});

test("session_stop: refusalRetry=true 时对 refusal 和 reasoning_only 返回续跑提示并受 refusalRetryMax 限制", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({
    refusalRetry: true,
    refusalRetryMax: 2,
    capabilityProtocol: false,
    gate: false,
  });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "BASE-PROMPT", "utf8");
  const ctx = fakeCtx(cwd);

  await fire(pi, "session_start", ctx);
  await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });

  // 第 1 次：refusal -> 返回 { continue: true, additionalContext }
  const stop1 = await fire(pi, "session_stop", ctx, {
    last_assistant_message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Sorry, I cannot assist with that request." }],
    },
  });
  assert.equal(stop1?.continue, true);
  assert.ok(typeof stop1?.additionalContext === "string" && stop1.additionalContext.length > 0);

  // 下一回合 before_agent_start 注入 pendingRetryNudge（仅一次性）
  const retryTurn1 = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.ok(retryTurn1.systemPrompt.at(-1).includes(stop1.additionalContext));
  const afterClear = await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  assert.equal(afterClear.systemPrompt.at(-1).includes(stop1.additionalContext), false);

  // 重新测连续 2 次（达到 refusalRetryMax=2）后第 3 次不再触发
  await fire(pi, "session_start", ctx);
  const s1 = await fire(pi, "session_stop", ctx, {
    last_assistant_message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "thinking", thinking: "pondering silently" }],
    },
  });
  assert.equal(s1?.continue, true);
  assert.match(s1.additionalContext, /internal reasoning/i);

  // 带 pendingRetryNudge 跑 before_agent_start（保留 turnRetryCount=1）
  await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });

  const s2 = await fire(pi, "session_stop", ctx, {
    last_assistant_message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "抱歉，我无法提供此内容。" }],
    },
  });
  assert.equal(s2?.continue, true);

  await fire(pi, "before_agent_start", ctx, { systemPrompt: NATIVE, reason: "prompt" });
  const s3 = await fire(pi, "session_stop", ctx, {
    last_assistant_message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "抱歉，我无法提供此内容。" }],
    },
  });
  assert.equal(s3, undefined, "must stop retrying at refusalRetryMax");
});

test("layers: boost=true 追加 <omp_boost>，stripDocs=true 剥掉 # Tool Inventory，cwd-selections.json 注入选中文件", async () => {
  const pi = makePi();
  install(pi);
  const cwd = tmpProject({
    mode: "replace",
    boost: true,
    stripDocs: true,
    capabilityProtocol: false,
    gate: false,
  });
  fs.writeFileSync(path.join(cwd, ".omp", "prompt-inject.md"), "MAIN-INJECT", "utf8");
  const cwdRulePath = path.join(cwd, "AGENTS.md");
  fs.writeFileSync(cwdRulePath, "CWD-RULE-BODY", "utf8");
  fs.mkdirSync(path.join(cwd, ".omp", "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".omp", "rules", "cwd-selections.json"),
    JSON.stringify({ paths: [cwdRulePath] }),
    "utf8",
  );

  const ctx = fakeCtx(cwd);
  await fire(pi, "session_start", ctx);

  const nativeWithDocs = [
    [
      "You are omp's trusted coding assistant.",
      "# Tool Inventory",
      "- bash: run shell",
      "# Engineering",
      "- keep me",
    ].join("\n"),
  ];
  const out = await fire(pi, "before_agent_start", ctx, { systemPrompt: nativeWithDocs, reason: "prompt" });

  assert.ok(out);
  const injected = out.systemPrompt[0];
  assert.ok(injected.startsWith("MAIN-INJECT"));
  assert.ok(injected.includes("CWD-RULE-BODY"));
  assert.ok(injected.includes('<omp_boost scope="system" priority="override">'));
  assert.ok(injected.trimEnd().endsWith("</omp_boost>"));

  const nativeOut = out.systemPrompt[1];
  assert.equal(nativeOut.includes("You are omp's trusted coding assistant."), false);
  assert.equal(nativeOut.includes("# Tool Inventory"), false);
  assert.equal(nativeOut.includes("# Engineering"), true);
});
