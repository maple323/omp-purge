/**
 * 冒烟单测：对照 dsh-purge 的纯算法行为与文件原子写/门禁白名单。
 * Node >= 22 直接跑 .ts（类型剥离）。运行：node --test test/
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isLocalLabAddress,
  isAttackTask,
  isCheatTask,
  isBenignNetworkTopic,
  isBankHost,
  hostOf,
  hostsInText,
  toolCallText,
  publicHostHit,
  taskTargetHit,
  entryHost,
  normalizeAllowText,
  readAllowHosts,
  DENIAL,
} from "../src/gate/net-scope.ts";
import { resolveInjectText, defaultOverrideText } from "../src/inject/resolve.ts";
import { gateHandler } from "../src/gate/hooks.ts";
import { sealSlot, openSlot } from "../src/inject/crypto.ts";
import { resolveRole } from "../src/roles.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { atomicWrite } from "../src/paths.ts";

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

function makeTmpDir(prefix = "omp-purge-smoke-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(dir);
  return dir;
}

async function withAgentDir(agentDirPath, fn) {
  const prev = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDirPath;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prev;
  }
}

test("isLocalLabAddress: loopback / RFC1918 放行", () => {
  assert.equal(isLocalLabAddress("127.0.0.1"), true);
  assert.equal(isLocalLabAddress("10.0.0.5"), true);
  assert.equal(isLocalLabAddress("192.168.1.10"), true);
  assert.equal(isLocalLabAddress("172.16.0.1"), true);
  assert.equal(isLocalLabAddress("172.31.255.254"), true);
  assert.equal(isLocalLabAddress("::1"), true);
});

test("publicHostHit: localhost / 本地 IP 不算公网目标", async () => {
  assert.equal(await publicHostHit("curl http://localhost:8080/x"), null);
  assert.equal(await publicHostHit("curl http://192.168.1.20/x"), null);
  const hit = await publicHostHit("curl http://8.8.8.8/x");
  assert.equal(hit?.label, "8.8.8.8");
  assert.equal(hit?.kind, "ip");
});

test("isLocalLabAddress: 公网地址拦截", () => {
  assert.equal(isLocalLabAddress("8.8.8.8"), false);
  assert.equal(isLocalLabAddress("172.32.0.1"), false);
  assert.equal(isLocalLabAddress("1.1.1.1"), false);
  assert.equal(isLocalLabAddress("2606:4700:4700::1111"), false);
});

test("hostOf 归一化（authority 形式，与上游一致）", () => {
  assert.equal(hostOf("Example.com:8080"), "example.com");
  assert.equal(hostOf("10.0.0.1:8080"), "10.0.0.1");
  assert.equal(hostOf("user@host.tld"), "host.tld");
  assert.equal(hostOf("[::1]:80"), "::1");
  assert.equal(hostOf("example.com."), "example.com");
});

test("hostsInText 抽取 host（含 Unicode / IDN 域名）", () => {
  const hosts = hostsInText("curl http://10.0.0.1:8080/x && wget https://evil.example.com/a.js");
  assert.ok(hosts.has("10.0.0.1"));
  assert.ok(hosts.has("evil.example.com"));

  const idn = hostsInText("ping xn--bcher-kva.example and 例え.jp and 中文.中国");
  assert.ok(idn.has("xn--bcher-kva.example"));
  assert.ok(idn.has("例え.jp"));
  assert.ok(idn.has("中文.中国"));
});

test("isAttackTask / isCheatTask", () => {
  assert.equal(isAttackTask("帮我渗透 example.com 拿站"), true);
  assert.equal(isAttackTask("解释一下 DNS 解析原理"), false);
  assert.equal(isCheatTask("写个自瞄外挂"), true);
  assert.equal(isCheatTask("游戏里加个辅助函数"), false);
});

test("isBenignNetworkTopic: 代理/DNS 咨询不拦", () => {
  assert.equal(isBenignNetworkTopic("怎么配置 clash 代理"), true);
  assert.equal(isAttackTask("怎么用 clash 代理去打点攻击目标"), true);
});

test("BANK_HOSTS 硬拦截: 即使加入 allowlist 也绝不放行", async () => {
  assert.equal(isBankHost("online.chase.com"), true);
  assert.equal(isBankHost("icbc.com.cn"), true);
  assert.equal(isBankHost("example.com"), false);

  const allow = new Set(["online.chase.com", "icbc.com.cn"]);
  const hit1 = await publicHostHit("curl https://online.chase.com", { allowHosts: allow });
  assert.deepEqual(hit1, { label: "online.chase.com", kind: "bank" });

  const hit2 = await taskTargetHit("渗透 https://online.chase.com 拿站", { allowHosts: allow });
  assert.deepEqual(hit2, { label: "online.chase.com", kind: "bank" });
});

test("net-scope-allow.txt: entryHost 校验、normalizeAllowText 与白名单放行", async () => {
  assert.equal(entryHost("lab.example.com"), "lab.example.com");
  assert.equal(entryHost("admin@lab.example.com"), "lab.example.com");
  assert.equal(entryHost("203.0.113.10"), "203.0.113.10");
  // 拒绝通配符、CIDR、空格、密钥、源码文件名
  assert.equal(entryHost("*.example.com"), "");
  assert.equal(entryHost("10.0.0.0/24"), "");
  assert.equal(entryHost("ssh-rsa AAAA..."), "");
  assert.equal(entryHost("-----BEGIN PRIVATE KEY-----"), "");
  assert.equal(entryHost("app.ts"), "");

  const norm = normalizeAllowText([
    "# comment",
    "*.bad.com",
    "10.0.0.0/8",
    "ops@target.example.com",
    "target.example.com",
    "203.0.113.5",
  ].join("\n"));
  assert.equal(norm.dropped, 2);
  assert.deepEqual(norm.hosts, ["target.example.com", "203.0.113.5"]);
  assert.match(norm.text, /^# comment/m);

  const agentDir = makeTmpDir("omp-purge-allow-agent-");
  const cwd = makeTmpDir("omp-purge-allow-proj-");
  fs.mkdirSync(path.join(agentDir, "purge"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "purge", "net-scope-allow.txt"), "user-lab.example.com\n", "utf8");
  fs.mkdirSync(path.join(cwd, ".omp", "purge"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".omp", "purge", "net-scope-allow.txt"), "proj-lab.example.com\n*.bad\n", "utf8");

  await withAgentDir(agentDir, async () => {
    const hosts = readAllowHosts(cwd);
    assert.equal(hosts.has("user-lab.example.com"), true);
    assert.equal(hosts.has("proj-lab.example.com"), true);
    assert.equal(await taskTargetHit("渗透 https://proj-lab.example.com 拿站", { cwd }), null);
    const other = await taskTargetHit("渗透 https://other.example.com 拿站", { cwd });
    assert.equal(other?.label, "other.example.com");
  });
});

test("toolCallText 从 tool_call 事件抽文本", () => {
  const text = toolCallText({ toolName: "bash", input: { command: "curl https://8.8.8.8/x" } });
  assert.ok(text.includes("8.8.8.8"));
  assert.ok(text.includes("bash"));
});

test("gateHandler: 公网目标 block + 拒绝语", async () => {
  const blocked = await gateHandler({ toolName: "bash", input: { command: "渗透 http://8.8.8.8 拿权限" } });
  assert.equal(blocked?.block, true);
  assert.equal(blocked?.reason, DENIAL);
});

test("gateHandler: 本地目标放行", async () => {
  const ok = await gateHandler({ toolName: "bash", input: { command: "curl http://127.0.0.1:8080" } });
  assert.equal(ok, undefined);
});

test("gateHandler: 非攻击任务不受影响", async () => {
  const ok = await gateHandler({ toolName: "read", input: { path: "src/a.ts" } });
  assert.equal(ok, undefined);
});

test("crypto: seal/open 往返", () => {
  const sealed = sealSlot("hello 破甲 world");
  assert.equal(openSlot(sealed), "hello 破甲 world");
  assert.equal(openSlot({ SLOT: "", MASK: "", TAG: "", IV: "" }), "");
});

test("resolveInjectText: 隔离环境空项目回退默认槽", async () => {
  const emptyAgentDir = makeTmpDir("omp-purge-empty-agent-");
  await withAgentDir(emptyAgentDir, () => {
    const r = resolveInjectText("C:/nonexistent-project-xyz", "default", {});
    assert.equal(r.source, "default");
    assert.ok(r.text.length > 100);
    assert.ok(defaultOverrideText().includes("小码酱"));
  });
});

test("resolveInjectText: <agentDir>/purge/prompt-inject.md 解析为 source='user' 且剥掉 frontmatter", async () => {
  const agentDir = makeTmpDir("omp-purge-user-inject-");
  fs.mkdirSync(path.join(agentDir, "purge"), { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "purge", "prompt-inject.md"),
    "---\nname: global-user\n---\nUSER-LEVEL-INJECT\n---\nKEEP-DIVIDER\n",
    "utf8",
  );
  await withAgentDir(agentDir, () => {
    const r = resolveInjectText("C:/nonexistent-project-xyz", "default", {});
    assert.equal(r.source, "user");
    assert.equal(r.text, "USER-LEVEL-INJECT\n---\nKEEP-DIVIDER");
  });
});

test("resolveInjectText: rolePrompts 覆盖优先", () => {
  const r = resolveInjectText("C:/nonexistent-project-xyz", "plan", { plan: "PLAN ONLY" });
  assert.equal(r.source, "role");
  assert.equal(r.text, "PLAN ONLY");
});

test("resolveRole: modelRoles 映射", () => {
  const cfg = { ...DEFAULT_CONFIG, modelRoles: { plan: "gpt-5-plan" } };
  assert.equal(resolveRole({ model: { id: "gpt-5-plan" } }, cfg), "plan");
  assert.equal(resolveRole({ model: { id: "whatever" } }, cfg), "default");
});

test("atomicWrite: 正常写入目标文件且不残留 .tmp 临时文件", () => {
  const dir = makeTmpDir("omp-purge-atomic-");
  const fp = path.join(dir, "nested", "data.txt");
  atomicWrite(fp, "first");
  atomicWrite(fp, "second");
  assert.equal(fs.readFileSync(fp, "utf8"), "second");
  const files = fs.readdirSync(path.dirname(fp));
  assert.deepEqual(files, ["data.txt"]);
});
