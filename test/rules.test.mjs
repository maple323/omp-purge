/**
 * 规则集存储、激活/还原、以及 /rules 命令单测。
 * 运行：node --test test/rules.test.mjs
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BACKUP_SUFFIX,
  deleteRule,
  listRules,
  readActive,
  readRule,
  readRuleMeta,
  ruleMetaPath,
  rulePath,
  rulesStatus,
  saveRule,
  targetPath,
} from "../src/rules/store.ts";
import { activateRule, resetToOriginal } from "../src/rules/activate.ts";
import { registerRulesCommand } from "../src/command/rules.ts";

const TMP_DIRS = [];
after(() => {
  for (const dir of TMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-purge-rules-"));
  TMP_DIRS.push(dir);
  return dir;
}

function makeRulesCmd(cwd) {
  let registered = null;
  const logs = [];
  const warns = [];
  const pi = {
    registerCommand(name, options) {
      if (name === "rules") registered = options;
    },
  };
  registerRulesCommand(pi, {
    cwdOf: () => cwd,
    log: (m) => logs.push(m),
    warn: (m) => warns.push(m),
  });
  assert.ok(registered, "/rules command should be registered");
  return { cmd: registered, logs, warns };
}

test("store: saveRule / listRules / readRule / deleteRule", () => {
  const cwd = makeProject();
  saveRule(cwd, "alpha", "# Alpha\nBody A", { name: "Alpha Rule", target: "AGENTS.md" });
  saveRule(cwd, "beta", "# Beta\nBody B", { target: "CLAUDE.md" });

  const list = listRules(cwd);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((r) => r.id), ["alpha", "beta"]);
  assert.equal(list[0].name, "Alpha Rule");
  assert.equal(list[0].target, "AGENTS.md");
  assert.equal(list[1].name, "beta");
  assert.equal(list[1].target, "CLAUDE.md");

  assert.equal(readRule(cwd, "alpha"), "# Alpha\nBody A");
  assert.equal(readRuleMeta(cwd, "beta").target, "CLAUDE.md");

  deleteRule(cwd, "alpha");
  assert.equal(readRule(cwd, "alpha"), null);
  assert.equal(listRules(cwd).length, 1);
});

test("store: saveRule 写入失败时回滚已有与新建规则", () => {
  const cwd = makeProject();

  // 新建规则在写 meta 时失败（metaPath 是目录）→ rule 文件也被回滚删除
  const failId = "broken-new";
  fs.mkdirSync(ruleMetaPath(cwd, failId), { recursive: true });
  assert.throws(() => saveRule(cwd, failId, "NEW CONTENT", { target: "AGENTS.md" }));
  assert.equal(fs.existsSync(rulePath(cwd, failId)), false);

  // 更新已激活规则在写 target 时失败 → 回滚 rule 与 meta
  saveRule(cwd, "existing", "OLD BODY", { name: "Old Name", target: "AGENTS.md" });
  activateRule(cwd, "existing");
  const agents = targetPath(cwd, "AGENTS.md");
  fs.rmSync(agents, { force: true });
  fs.mkdirSync(agents, { recursive: true });

  assert.throws(() => saveRule(cwd, "existing", "UPDATED BODY", { name: "New Name", target: "AGENTS.md" }));
  assert.equal(readRule(cwd, "existing"), "OLD BODY");
  assert.equal(readRuleMeta(cwd, "existing").name, "Old Name");
});

test("activateRule 回归：无原生 AGENTS.md 时 A -> B 切换不把 A 写入 .bak，resetToOriginal 干净删除", () => {
  const cwd = makeProject();
  saveRule(cwd, "rule-a", "# Rule A\nContent A", { target: "AGENTS.md" });
  saveRule(cwd, "rule-b", "# Rule B\nContent B", { target: "AGENTS.md" });

  const agents = targetPath(cwd, "AGENTS.md");
  const bak = `${agents}${BACKUP_SUFFIX}`;

  activateRule(cwd, "rule-a");
  assert.equal(readActive(cwd), "rule-a");
  assert.equal(fs.readFileSync(agents, "utf8"), "# Rule A\nContent A");
  assert.equal(fs.existsSync(bak), false);

  activateRule(cwd, "rule-b");
  assert.equal(readActive(cwd), "rule-b");
  assert.equal(fs.readFileSync(agents, "utf8"), "# Rule B\nContent B");
  assert.equal(fs.existsSync(bak), false, "switching Rule A -> Rule B must not create .bak containing Rule A");

  const status = rulesStatus(cwd);
  assert.equal(status.active, "rule-b");
  assert.equal(status.agents_exists, true);
  assert.equal(status.agents_synced, true);

  const reset = resetToOriginal(cwd);
  assert.deepEqual(reset.removed, [agents]);
  assert.deepEqual(reset.restored, []);
  assert.equal(fs.existsSync(agents), false);
  assert.equal(readActive(cwd), null);
});

test("activateRule + resetToOriginal: 备份并还原预存在的 AGENTS.md", () => {
  const cwd = makeProject();
  const agents = targetPath(cwd, "AGENTS.md");
  const bak = `${agents}${BACKUP_SUFFIX}`;
  fs.mkdirSync(path.dirname(agents), { recursive: true });
  fs.writeFileSync(agents, "# Original Project Instructions\nKeep me.\n", "utf8");

  saveRule(cwd, "rule-a", "# Rule A", { target: "AGENTS.md" });
  saveRule(cwd, "rule-b", "# Rule B", { target: "AGENTS.md" });

  activateRule(cwd, "rule-a");
  assert.equal(fs.existsSync(bak), true);
  assert.equal(fs.readFileSync(bak, "utf8"), "# Original Project Instructions\nKeep me.\n");
  assert.equal(fs.readFileSync(agents, "utf8"), "# Rule A");

  // 切换到另一条规则，备份必须仍然保持原始文件而不是被 Rule A 覆盖
  activateRule(cwd, "rule-b");
  assert.equal(fs.readFileSync(bak, "utf8"), "# Original Project Instructions\nKeep me.\n");
  assert.equal(fs.readFileSync(agents, "utf8"), "# Rule B");

  const reset = resetToOriginal(cwd);
  assert.deepEqual(reset.restored, [agents]);
  assert.equal(fs.existsSync(bak), false);
  assert.equal(fs.readFileSync(agents, "utf8"), "# Original Project Instructions\nKeep me.\n");
  assert.equal(readActive(cwd), null);
});

test("/rules getArgumentCompletions: 前缀返回 AutocompleteItem[]，带空格或无匹配返回 null", () => {
  const cwd = makeProject();
  const { cmd } = makeRulesCmd(cwd);

  const all = cmd.getArgumentCompletions("");
  assert.ok(Array.isArray(all) && all.length >= 6);
  for (const item of all) {
    assert.equal(typeof item, "object");
    assert.equal(typeof item.value, "string");
    assert.equal(typeof item.label, "string");
    assert.equal(typeof item.description, "string");
  }

  const sc = cmd.getArgumentCompletions("sc");
  assert.deepEqual(sc?.map((i) => i.value), ["scan"]);

  assert.equal(cmd.getArgumentCompletions("use "), null);
  assert.equal(cmd.getArgumentCompletions("use alpha"), null);
  assert.equal(cmd.getArgumentCompletions("zzz-no-match"), null);
});

test("/rules create <id>: Issue #2 位置参数调用 editor(title, '') 且取消不二次弹窗", async () => {
  const cwd = makeProject();
  const { cmd } = makeRulesCmd(cwd);

  // 1) 成功：位置参数 (title, "")，绝不传对象
  const editorCalls = [];
  const inputCalls = [];
  const notes = [];
  await cmd.handler("create r1", {
    cwd,
    ui: {
      notify(msg, level) {
        notes.push({ msg, level });
      },
      async editor(...args) {
        editorCalls.push(args);
        return "# My Rule Body\n";
      },
      async input(...args) {
        inputCalls.push(args);
        return "SHOULD NOT RUN";
      },
    },
  });
  assert.equal(editorCalls.length, 1);
  assert.equal(typeof editorCalls[0][0], "string");
  assert.equal(editorCalls[0][1], "");
  assert.equal(inputCalls.length, 0);
  assert.equal(readRule(cwd, "r1"), "# My Rule Body");

  // 2) 用户按 Esc / 返回 undefined：只调用一次 editor，不重开也不弹 ui.input
  const cancelEditorCalls = [];
  const cancelInputCalls = [];
  const cancelNotes = [];
  await cmd.handler("create r2", {
    cwd,
    ui: {
      notify(msg, level) {
        cancelNotes.push({ msg, level });
      },
      async editor(...args) {
        cancelEditorCalls.push(args);
        return undefined;
      },
      async input(...args) {
        cancelInputCalls.push(args);
        return "SHOULD NOT POP UP";
      },
    },
  });
  assert.equal(cancelEditorCalls.length, 1);
  assert.equal(cancelInputCalls.length, 0);
  assert.equal(readRule(cwd, "r2"), null);
  assert.equal(cancelNotes.at(-1)?.level, "warning");

  // 3) editor 抛错：回退到无参 editor()；若仍抛错再回退到 ui.input(title, "")
  const fallbackEditorCalls = [];
  const fallbackInputCalls = [];
  await cmd.handler("create r3", {
    cwd,
    ui: {
      notify() {},
      async editor(...args) {
        fallbackEditorCalls.push(args);
        throw new Error("editor unavailable");
      },
      async input(...args) {
        fallbackInputCalls.push(args);
        return "INPUT FALLBACK BODY";
      },
    },
  });
  assert.equal(fallbackEditorCalls.length, 2);
  assert.deepEqual(fallbackEditorCalls[1], []);
  assert.equal(fallbackInputCalls.length, 1);
  assert.equal(typeof fallbackInputCalls[0][0], "string");
  assert.equal(fallbackInputCalls[0][1], "");
  assert.equal(readRule(cwd, "r3"), "INPUT FALLBACK BODY");
});

test("/rules create <id>: 无 UI（headless）输出手动落盘路径指引", async () => {
  const cwd = makeProject();
  const { cmd, warns } = makeRulesCmd(cwd);
  await cmd.handler("create headless-rule CLAUDE.md", { cwd });

  const out = warns.join("\n");
  assert.match(out, /headless-rule\.md/);
  assert.match(out, /headless-rule\.json/);
  assert.match(out, /CLAUDE\.md/);
  assert.equal(readRule(cwd, "headless-rule"), null);
});

test("/rules scan: 在含 .git + AGENTS.md 的目录中发现指令文件", async () => {
  const root = makeProject();
  const sub = path.join(root, "packages", "app");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# Root Agents", "utf8");
  fs.writeFileSync(path.join(sub, "CLAUDE.md"), "# App Claude", "utf8");

  const notes = [];
  const { cmd } = makeRulesCmd(sub);
  await cmd.handler("scan", {
    cwd: sub,
    ui: {
      notify(msg, level) {
        notes.push({ msg, level });
      },
    },
  });

  const msg = notes.map((n) => n.msg).join("\n");
  assert.match(msg, /发现 2 个文件/);
  assert.match(msg, /\[root\].*AGENTS\.md/);
  assert.match(msg, /\[cwd\].*CLAUDE\.md/);
});
