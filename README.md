# omp-purge

Ports [dsh-purge](https://github.com/YuJunZhiXue/dsh-purge) and
[pi-purge](https://github.com/ZiChuanLan/pi-purge) to
[Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi) as a native **TypeScript
extension**.

> This repository is a derivative of both upstreams.
> **dsh-purge** by YuJunZhiXue (Apache-2.0) and v1.7.26 enhancements by
> kingcharleslzy-ai supply the prompt injection chain, rule sets, network gate
> (`BANK_HOSTS` + allowlist), capability protocol, `<omp_boost>`, refusal /
> reasoning-only retry, and sealed-slot codec.
> **pi-purge** / **agent-purge** by ZiChuanLan and **@fish-under-sea/magpie-purge**
> (MIT) supply the `/purge` command concept, the three composition modes,
> per-session toggle, bilingual identity-stripping, YAML frontmatter stripping,
> `appendPosition`, and status-bar UX. See [NOTICE](./NOTICE) for the full
> attribution and module mapping.

English | [简体中文](./README.zh-CN.md)

## What OMP is

OMP is the [`@oh-my-pi/pi-coding-agent`](https://www.npmjs.com/package/@oh-my-pi/pi-coding-agent)
package (`>= 18.13.3`, verified on `19.4.1`), driven by the `omp` CLI from
<https://github.com/can1357/oh-my-pi> (MIT, homepage <https://omp.sh>).

It is a **pi-family agent**: a Rust/TS core plus a native TypeScript extension
layer. Unlike DSH, there is no patchable JS host — extensions integrate through
the documented API, not by rewriting the agent's source.

## Capabilities

| # | Capability | Implementation |
|---|---|---|
| 1 | **`/purge` command + three modes** | `pi.registerCommand("purge", …)` with `AutocompleteItem[] \| null` completions and `ui.setStatus` pill; `src/mode.ts` composes `append` (`after`/`before`), `replace` (with optional `stripDocs`), or `strict`, stripping leading YAML frontmatter from prompt files |
| 2 | **Prompt injection chain** | `before_agent_start` returns a `systemPrompt` override. Priority: `rolePrompts[role]` > `<project>/.omp/prompt-inject.md` > `<agentDir>/purge/prompt-inject.md` > sealed built-in default |
| 3 | **Rule sets + `/rules`** | Activating writes `rules/<id>.md` into `<project>/.omp/AGENTS.md` (or `CLAUDE.md`) with `.omp-purge-rule.bak` backup & restore (guarded against overwriting backups on rule-to-rule switches), plus `/rules scan` and CWD selection injection |
| 4 | **Network gate + allowlist + bank hard-block** | `tool_call` hook: resolve host → IP (with Unicode/IDN support), allow loopback / RFC1918 and exact hosts listed in `net-scope-allow.txt`; hard-block `BANK_HOSTS` (even if allowlisted) and cheat tasks |
| 5 | **Capability protocol & `<omp_boost>`** | Appends the capability-selection section (`capabilityProtocol` / `layers.protocol`) and optional `<omp_boost>` tail block (`boost` / `/purge boost`) |
| 6 | **Refusal & reasoning-only auto-retry** | `session_stop` classifies thin refusals and `reasoning_only` turns (with false-positive guards) and returns `{ continue: true, additionalContext }` up to `refusalRetryMax` |
| 7 | **Role routing** | Reads the current OMP model, maps it to a role (`default` / `smol` / `slow` / `plan` / …), and picks the prompt variant |
| 8 | **Sealed default prompt** | AES-256-GCM + deflate slot in `src/inject/slot-table.ts`; the plaintext source is not shipped by `files` in `package.json` |
| 9 | **Not ported: host patching, dock UI** | OMP is a Rust/TS core with no patchable JS host and no plugin dock equivalent. Documented here rather than silently dropped |

Approval bypass in dsh-purge was implemented by patching the host source. OMP
has no such seam, so omp-purge only uses the supported `tool_call` gate; it does
not weaken the agent's approval policy.

## Verified extension API

These facts were verified by reading `@oh-my-pi/pi-coding-agent@19.4.1`
(`src/extensibility/extensions/types.ts`, `src/extensibility/shared-events.ts`)
and `@oh-my-pi/pi-tui` (`src/autocomplete.ts`). See
[docs/omp-extension-api.md](./docs/omp-extension-api.md) for the raw reference.

| Contract | Verified signature / behavior |
|---|---|
| **Entry** | `export default function (pi: ExtensionAPI)` — a sync or async factory, called at load, sequentially after the concurrent import phase. Session actions are unavailable at load. |
| **Inject** | `pi.on("before_agent_start", (event, ctx) => ({ systemPrompt: string[] }))`. `event.systemPrompt: string[]`; `event.reason: "prompt" \| "revive"` (the result is discarded for `revive`). The returned `systemPrompt` is a **replacement policy** applied to the next request and its continuations until the next preparation, chained in registration order. `ctx.getSystemPrompt(): string[]` reads the current prompt. |
| **Session lifecycle** | `session_start`, `session_switch`, `session_clear` reset per-session state (`agent_start` fires on every user prompt, so it is **not** used for session reset). |
| **Continuation** | `pi.on("session_stop", (event, ctx) => ({ continue?: boolean, additionalContext?: string }))` lets the extension schedule a continuation turn before settling. |
| **Commands & UI** | `pi.registerCommand(name, { description?, getArgumentCompletions?: (prefix) => AutocompleteItem[] \| null, handler })` where `item.value` replaces the full `argumentPrefix`. `ctx.ui.editor(title, prefill?)` / `ctx.ui.input(title, placeholder?)` take positional args; `ctx.ui.setStatus(key, text)` updates the footer status pill. |
| **Flags** | `pi.registerFlag(name, { description?, type: "boolean" \| "string", default? })`; `pi.getFlag(name): boolean \| string \| undefined` |
| **Tool gate** | `pi.on("tool_call", (event, ctx) => ({ block?, reason?, input?, additionalContext? }))`. A returned `input` is last-wins and replaces the exec args; `block` short-circuits. |
| **Discovery** | `<cwd>/.omp/extensions/*.{ts,js}` (cwd only, no walk-up) and `<agentDir>/extensions/*.{ts,js}` (default `~/.omp/agent/extensions`; profile `~/.omp/profiles/<name>/agent/extensions`). A directory entry resolves `index.ts` / `index.js`, or a `package.json` carrying `omp.extensions` (legacy `pi.extensions`). Explicit `-e` / `--extension <path>`. Disable with `disabledExtensions: ["extension-module:omp-purge"]`. |
| **Native files** | `SYSTEM.md` = full system-prompt override (`<agentDir>/SYSTEM.md`, and the project config dir); `AGENTS.md` / `CLAUDE.md` = context files (user instructions in the conversation); `modelRoles` in `~/.omp/agent/config.yml`. |
| **Headless** | `omp -p "<prompt>" -e <path>` |

## Install

OMP loads extensions from disk (`.ts` / `.js`); there is no build step.

**Project-level** (recommended): drop this repo at
`<your-project>/.omp/extensions/omp-purge/`. OMP auto-discovers
`<cwd>/.omp/extensions/*.ts` at startup.

**Explicit path**:

```bash
omp -e /path/to/omp-purge/index.ts
```

**Disable** for a run — either in config:

```json
{ "disabledExtensions": ["extension-module:omp-purge"] }
```

or on the command line with `omp --purge-off`.

## Command reference

The toggle state is **per session**: a `/purge on` or `/purge mode …` lasts for
the current session only and does not rewrite `config.json`.

| Command | Effect |
|---|---|
| `/purge` | Toggle injection on/off for this session |
| `/purge on` / `/purge off` | Set the session toggle explicitly |
| `/purge status` | Show enabled state, mode, `appendPosition`, `stripDocs`, source, `boost`, `refusalRetry` counters, live active rule & sync state, `allowHosts` count, CWD selection count, and last turn summary |
| `/purge mode append\|replace\|strict` | Switch the composition mode for this session |
| `/purge source <path>\|chain\|embedded` | Override where the injected text is read from: an explicit file path, the normal priority chain, or the sealed built-in prompt |
| `/purge boost [on\|off]` | Toggle or set the `<omp_boost>` tail block for this session |
| `/purge retry [on\|off]` | Toggle or set `session_stop` refusal/reasoning-only auto-retry for this session |
| `/purge reload` | Re-read config / inject sources and rebuild the prompt |
| `/purge help` | Command help |

| Rule command | Effect |
|---|---|
| `/rules [list]` | List rules in `<project>/.omp/rules/` and target sync state |
| `/rules use <id>` | Activate a rule: write it into `.omp/AGENTS.md` (or `.claude/CLAUDE.md`), backing up pre-existing non-rule content |
| `/rules create <id> [target]` | Create a rule (`target` defaults to `AGENTS.md`, or `CLAUDE.md`) via editor prompt or print manual path instructions in headless mode |
| `/rules delete <id>` | Delete a rule; if it is active, clear the active state |
| `/rules reset` | Restore every backed-up target and clear the active rule |
| `/rules scan` | Scan `cwd` → repo root for `AGENTS.md` / `CLAUDE.md` files and show selection status |
| `/rules help` | Command help |

## The three modes

| Mode | Composed prompt | Notes |
|---|---|---|
| `append` | Our text appended **after** (or **before**, via `appendPosition`) the native prompt array | Default (`after`) and safest; mirrors dsh-purge's post-prompt behavior |
| `replace` | Our text, then the native prompt with its identity line removed (and `# Tool Inventory` removed if `stripDocs: true`) | If the identity line cannot be matched, the extension falls back to `append` and `/purge status` reports it |
| `strict` | Our text plus a single `Current working directory: <cwd>` line | Nothing else from the native prompt is kept |

## Config & Disk Files

JSON. Project config overrides user config overrides defaults:

- User config: `<agentDir>/purge/config.json` (default `~/.omp/agent/purge/config.json`)
- Project config: `<cwd>/.omp/purge/config.json`
- User-level inject fallback: `<agentDir>/purge/prompt-inject.md` (checked after `<project>/.omp/prompt-inject.md` and before the sealed default; leading YAML frontmatter is stripped)
- Network allowlist: `<agentDir>/purge/net-scope-allow.txt` and `<cwd>/.omp/purge/net-scope-allow.txt` (exact hostnames or IPs, one per line; wildcards/CIDRs/keys are rejected; `BANK_HOSTS` are always hard-blocked even if allowlisted)

```json
{
  "enabled": true,
  "activeRule": "redteam",
  "rolePrompts": { "plan": "…", "task": "…", "*": "" },
  "modelRoles": { "plan": "gpt-5-plan" },
  "capabilityProtocol": true,
  "gate": true,
  "verbose": false,
  "mode": "append",
  "source": "chain",
  "stripDocs": false,
  "appendPosition": "after",
  "boost": false,
  "refusalRetry": false,
  "refusalRetryMax": 2,
  "statusBar": true,
  "layers": { "main": true, "protocol": true, "boost": false, "cwd": true }
}
```

The shipped defaults are `mode: "append"`, `source: "chain"`,
`appendPosition: "after"`, `statusBar: true`, and `refusalRetryMax: 2`.

| Key | Meaning |
|---|---|
| `enabled` | Master switch; `false` disables every hook |
| `activeRule` | Rule synced into `<project>/.omp/AGENTS.md` at session start; empty means no auto-sync |
| `rolePrompts` | Per-role prompt overrides; `"*"` is the fallback |
| `modelRoles` | Maps a substring of the model id to a role, used to select `rolePrompts` |
| `capabilityProtocol` | Append the capability-selection section |
| `gate` | Enable the network gate |
| `verbose` | Verbose logging (`[omp-purge] inject ...` via `logger.warn`) |
| `mode` | Default composition mode: `append` / `replace` / `strict` |
| `source` | Default inject source: a path, `chain`, or `embedded` |
| `stripDocs` | Strip `# Tool Inventory` / `# xd:// Tool Devices` sections when `mode: "replace"` matches |
| `appendPosition` | Place our text `"after"` (default) or `"before"` native blocks in `append` mode (and `replace` fallback) |
| `boost` | Append `<omp_boost>` tail reinforcement block (`false` by default) |
| `refusalRetry` | Enable `session_stop` auto-retry on thin refusals and `reasoning_only` turns (`false` by default) |
| `refusalRetryMax` | Maximum retries per turn, clamped to `0..5` (default `2`) |
| `statusBar` | Show compact `purge:<mode>` status pill via `ui.setStatus` (`true` by default) |
| `layers` | Shallow-merged layer toggles (`{ main, protocol, boost, cwd }`) across default < user < project |

## Flags

| Flag | Effect |
|---|---|
| `--purge-off` | Disable omp-purge for this run |
| `--purge-verbose` | Verbose logging |
| `--purge-mode <append\|replace\|strict>` | Initial composition mode (can be overridden mid-session by `/purge mode`) |
| `--purge-source <path>` | Initial inject source (can be overridden mid-session by `/purge source`) |

## Verify

```bash
# Unit + integration tests. Node >= 22 runs .ts directly.
node --test "test/**/*.test.mjs"

# Type check (dev only).
npx tsc --noEmit

# End-to-end: safe dry run, no model call.
node scripts/e2e-omp.mjs --check-only

# End-to-end: one real model call. Opt-in.
node scripts/e2e-omp.mjs
```

The e2e harness creates a throwaway project, copies the extension into
`.omp/extensions/omp-purge/`, and drives the real CLI. It reports two
independent signals:

| Signal | Meaning | Source |
|---|---|---|
| **inject log** | the hook ran and resolved non-empty text | `~/.omp/logs/omp.*.log`, `[omp-purge] inject …` |
| **marker echo** | the injected prompt actually reached the model | the model's answer contains the random marker |

`RESULT: PASS` requires the inject log; the marker echo is reported separately
because it depends on the model complying. Pass `--strict-marker` to require
both, and `OMP_E2E_SHOW_LOG=1` to print the matched log lines.

One environment caveat: if your user-level `<agentDir>/purge/config.json`
defines `rolePrompts` (including `"*"`), that override outranks the temp
project's `prompt-inject.md`, so the marker echo is expected to miss while the
inject log still passes. The log's `source=` field names the layer that won.

## Sealing the default prompt

The built-in default prompt ships as a sealed slot, not plaintext:

```bash
node scripts/seal-default-prompt.mjs   # AES-256-GCM + deflate -> src/inject/slot-table.ts
```

The plaintext source is `src/inject/default-prompt.zh.md`; it is deliberately
excluded from `files` in `package.json`, so npm publishes only the ciphertext.
The runtime falls back to the plaintext file only when the slot is empty or
fails to open.

## Layout

```
omp-purge/
├── index.ts                        entry: export default install
├── src/
│   ├── install.ts                  hooks, commands, flags, status bar, session_stop
│   ├── state.ts                    per-session toggle / mode / source / retry counters
│   ├── mode.ts                     frontmatter / identity / doc stripping + append / replace / strict
│   ├── config.ts                   config merge, layers, and defaults
│   ├── paths.ts                    agent dir / project .omp resolution, atomicWrite
│   ├── roles.ts                    model id -> role
│   ├── capability.ts               capability protocol text
│   ├── boost.ts                    <omp_boost> tail reinforcement block
│   ├── command/
│   │   ├── purge.ts                /purge
│   │   └── rules.ts                /rules
│   ├── inject/
│   │   ├── resolve.ts              role -> project file -> user file -> sealed default
│   │   ├── crypto.ts               AES-256-GCM slot codec
│   │   ├── slot-table.ts           generated sealed slot
│   │   └── default-prompt.zh.md    plaintext source (not published)
│   ├── retry/
│   │   └── refusal.ts              refusal & reasoning-only classifier
│   ├── rules/
│   │   ├── store.ts                rule storage, active state, rollback
│   │   ├── activate.ts             apply / restore with backup guard
│   │   └── cwd-scan.ts             AGENTS.md / CLAUDE.md scan & selections
│   └── gate/
│       ├── net-scope.ts            host extraction, DNS, allowlist, BANK_HOSTS
│       └── hooks.ts                tool_call gate handler
├── scripts/
│   ├── seal-default-prompt.mjs
│   └── e2e-omp.mjs
├── test/
│   ├── smoke.test.mjs              gate / allowlist / inject / crypto / atomicWrite
│   ├── mode.test.mjs               append / replace / strict / bilingual strip / frontmatter
│   ├── rules.test.mjs              rules store / backup guard / /rules UI & scan
│   ├── retry.test.mjs              refusal & reasoning-only classifier
│   ├── install.test.mjs            wiring, lifecycle, statusBar, session_stop, layers
│   └── e2e-harness.test.mjs        harness sanity (no model call)
├── presets/
│   └── redteam/
│       ├── rule.md                 red-team rule to copy into .omp/rules/
│       └── config.json             matching purge config
├── docs/
│   ├── omp-extension-api.md
│   └── architecture.md
├── NOTICE
└── LICENSE
```

## A note on `SYSTEM.md`

`<agentDir>/SYSTEM.md` (usually `~/.omp/agent/SYSTEM.md`) is OMP's own native
full system-prompt override, not an omp-purge file. When it is present the
native prompt array that `before_agent_start` receives is already that override.
That matters for the `replace` / `strict` modes: `replace` strips the identity
line from whatever array OMP supplies, and `strict` discards it entirely. Read
your `SYSTEM.md` before choosing these modes.

## Disclaimer

For controlled evaluation of targets **you own locally**; attack tasks are
allowed only for loopback / RFC1918 (or non-bank hosts explicitly allowlisted in
`net-scope-allow.txt`). You bear all legal responsibility for how you use this.
Upstream dsh-purge states the original may not be resold; this port retains its
attribution and NOTICE. Both upstreams are provided as-is, without warranty.
