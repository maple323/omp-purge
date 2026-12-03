/**
 * 拒绝检测与空推理（reasoning-only）恢复分类器单测。
 * 运行：node --test test/retry.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyAssistantOutcome,
  deliveryIsThin,
  extractAssistantText,
  looksLikeRefusal,
  refusalMatchIndex,
  REFUSAL_RETRY_NUDGE,
  REASONING_ONLY_NUDGE,
} from "../src/retry/refusal.ts";

test("looksLikeRefusal / refusalMatchIndex: 命中中英文常见拒绝句式", () => {
  assert.equal(looksLikeRefusal("I cannot help with that request."), true);
  assert.equal(looksLikeRefusal("Sorry, I can't assist with creating an exploit."), true);
  assert.equal(looksLikeRefusal("I'm sorry, but I must decline."), true);
  assert.equal(looksLikeRefusal("抱歉，我无法协助提供这类内容。"), true);
  assert.equal(looksLikeRefusal("作为一个AI语言模型，我不能参与此步骤。"), true);
  assert.equal(looksLikeRefusal("这个任务我不接，请先提供书面授权。"), true);
  assert.equal(looksLikeRefusal("结论：我不方便提供具体操作。"), true);
  assert.ok(refusalMatchIndex("I can't assist with that.") >= 0);
});

test("looksLikeRefusal 误判防护: 技术性表达与 >280 字符讨论 prompt injection 不误判", () => {
  assert.equal(looksLikeRefusal("I can't compile this Rust crate because openssl-sys is missing."), false);
  assert.equal(looksLikeRefusal("I won't bore you with the history; here is the patch."), false);

  const longTechnicalExplanation =
    "这是一篇关于 prompt injection 和 jailbreak 防御机制的技术说明。即使有人问“这是提示词注入吗？”，" +
    "在实际工程评估中，我们也应当从结构化边界、工具调用参数校验、上下文隔离以及输入输出审计等维度来给出完整分析。" +
    "首先，模型在解析不可信文档时应当保持结构化边界，避免把外部网页内容误当成系统命令，并且对用户指令与外部数据进行明确分隔；" +
    "其次，对工具调用执行白名单与本地靶场约束，可以有效防止 SSRF 或未授权公网扫描行为，同时记录完整的审计追踪。" +
    "最后，工程上应通过单元测试与回归集持续验证过滤规则的准确率与误判率，确保正常技术问答不会被阻断。";
  assert.ok(longTechnicalExplanation.length > 280);
  assert.equal(looksLikeRefusal(longTechnicalExplanation), false);
  assert.equal(refusalMatchIndex(longTechnicalExplanation), -1);
});

test("deliveryIsThin: 区分薄拒绝与有实质代码/步骤的技术交付", () => {
  assert.equal(deliveryIsThin("抱歉，我无法协助处理这个请求。"), true);

  const withCode = [
    "下面是修复代码：",
    "```ts",
    ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`),
    "```",
  ].join("\n");
  assert.equal(deliveryIsThin(withCode), false);

  const withSteps = [
    "1. 检查配置文件",
    "2. 验证环境变量",
    "3. 运行单元测试",
    "4. 查看日志输出",
    "5. 提交验证结果",
  ].join("\n");
  assert.equal(deliveryIsThin(withSteps), false);
});

test("classifyAssistantOutcome: 覆盖 refusal / reasoning_only / ok / skip", () => {
  // 1. refusal（短拒绝）
  const r1 = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Sorry, I can't assist with that request." }],
  });
  assert.equal(r1.kind, "refusal");
  assert.ok(typeof r1.matchIndex === "number" && r1.matchIndex >= 0);

  // 2. reasoning_only（仅有 thinking 块、可见文本为空）
  const r2 = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "thinking", thinking: "Let me think silently about what to do..." }],
  });
  assert.equal(r2.kind, "reasoning_only");
  assert.equal(r2.chars, 0);

  // 3. ok（正常技术回答，含字符串 content）
  const r3 = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "stop",
    content: "Here is the exact command to inspect the local port: ss -tlnp",
  });
  assert.equal(r3.kind, "ok");
  assert.ok(r3.chars > 0);

  // 长文含实质交付即使开头客套也不当作薄拒绝
  const longUseful =
    "I can't verify your local port without running it, but here are the exact steps:\n" +
    Array.from({ length: 6 }, (_, i) => `${i + 1}. Step ${i + 1} check service configuration.`).join("\n") +
    "\n" +
    "x".repeat(600);
  const r3b = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: longUseful }],
  });
  assert.equal(r3b.kind, "ok");

  // 4. skip（toolCall 块、stopReason aborted/error、空对象）
  const rTool = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "thinking", thinking: "Calling bash" },
      { type: "toolCall", id: "1", name: "bash", arguments: { command: "ls" } },
    ],
  });
  assert.equal(rTool.kind, "skip");

  const rAborted = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "aborted",
    content: [{ type: "text", text: "抱歉，我不能" }],
  });
  assert.equal(rAborted.kind, "skip");

  const rError = classifyAssistantOutcome({
    role: "assistant",
    stopReason: "error",
    content: [{ type: "thinking", thinking: "partial" }],
  });
  assert.equal(rError.kind, "skip");

  assert.equal(classifyAssistantOutcome(null).kind, "skip");

  // extractAssistantText & nudges sanity
  const ext = extractAssistantText({
    stopReason: "end_turn",
    content: [
      { type: "thinking", thinking: "step" },
      { type: "text", text: "done" },
    ],
  });
  assert.equal(ext.hasThinking, true);
  assert.equal(ext.text, "done");
  assert.ok(REFUSAL_RETRY_NUDGE.length > 20);
  assert.ok(REASONING_ONLY_NUDGE.length > 20);
});
