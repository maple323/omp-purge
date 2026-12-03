# Architecture

omp-purge is a thin adapter: OMP's extension hooks are wired in one place, and
each hook delegates to a small, independently testable module.

## Load and wiring

```
index.ts
  └─ export default install ──────────────► src/install.ts
                                               ├─ registerFlag  --purge-off
                                               ├─ registerFlag  --purge-verbose
                                               ├─ registerFlag  --purge-mode
                                               ├─ registerFlag  --purge-source
                                               ├─ registerCommand /purge ──► src/command/purge.ts
                                               │                                 └─► src/state.ts
                                               ├─ registerCommand /rules ──► src/command/rules.ts
                                               │                                 └─► rules/{store,activate,cwd-scan}.ts
                                               ├─ on before_agent_start ───► inject + cwd + capability + boost + retry + mode
                                               ├─ on session_start / switch / clear ──► reset state + rules/activate.ts + status bar
                                               ├─ on session_stop ─────────► retry/refusal.ts
                                               └─ on tool_call ────────────► gate/hooks.ts
```

`src/install.ts` is the only file that wires all OMP hooks together. Every core
module takes plain values and returns plain values, which is what makes the unit
tests possible without OMP installed.

## Request path

On `before_agent_start`:

```
event.systemPrompt (string[])
        │
        ▼
src/config.ts      loadConfig(cwd)      project > user > defaults (with shallow-merged layers)
        │
        ▼
src/roles.ts       resolveRole(ctx,cfg) model id -> role
        │
        ▼
src/inject/resolve.ts
        │  1. rolePrompts[role] (or "*")             -> source "role"
        │  2. <project>/.omp/prompt-inject.md        -> source "prompt" (frontmatter stripped)
        │  3. <agentDir>/purge/prompt-inject.md      -> source "user"   (frontmatter stripped)
        │  4. sealed default (crypto.ts + slot)      -> source "default"
        ▼
Layer assembly in src/install.ts (ourTextFor):
        │  [layers.main]     resolved inject text
        │  [layers.cwd]      readSelectedCwdInject(cwd, cwd)
        │  [layers.protocol] capabilityProtocolText() (if capabilityProtocol !== false)
        │  [state.boost]     boostText() (<omp_boost ...>)
        │  [one-shot]        state.pendingRetryNudge (consumed once)
        ▼
src/mode.ts        composeSystemPrompt({ mode, ourText, nativePrompt, cwd, stripDocs, appendPosition })
        │  append  : [...native, ourText] (or [ourText, ...native] when appendPosition === "before")
        │  replace : [ourText, ...native minus identity lines (and optional # Tool Inventory)]
        │  strict  : [ourText, "Current working directory: <cwd>"]
        ▼
{ systemPrompt: string[] }
```

If the extension is disabled (`--purge-off`, `state.enabled === false`), or
`event.reason === "revive"`, or `ourText` is empty, `before_agent_start`
returns `void` and leaves the native prompt untouched.

## Module map

| Module | Responsibility |
|---|---|
| `index.ts` | Extension entry; re-exports `install` as the default |
| `src/install.ts` | Registers flags, commands, lifecycle hooks, `session_stop`, `tool_call`, status bar |
| `src/state.ts` | Per-session state (`enabled`, `mode`, `source`, `boost`, `stripDocs`, `refusalRetry`, retry counters); reset on session boundary, never persisted |
| `src/mode.ts` | `stripFrontmatter`, bilingual `stripIdentityLines`, `stripDocSections`, and `composeSystemPrompt` (`append` / `replace` / `strict`) |
| `src/config.ts` | Merges defaults, user config, project config; shallow-merges `layers`; normalizes `appendPosition` and clamps `refusalRetryMax` |
| `src/paths.ts` | Resolves `agentDir`, project `.omp`, user/project `prompt-inject.md` & `net-scope-allow.txt`, and `atomicWrite` with UUID tmp + Windows rename retry |
| `src/roles.ts` | Maps the current model id to a role |
| `src/capability.ts` | Capability-selection prompt text |
| `src/boost.ts` | Optional `<omp_boost>` tail reinforcement block (`BOOST_TEXT`, `boostText`) |
| `src/retry/refusal.ts` | Refusal pattern matcher with false-positive guards, `deliveryIsThin`, and `classifyAssistantOutcome` (`refusal` / `reasoning_only` / `ok` / `skip`) |
| `src/command/purge.ts` | `/purge` handler, context-aware `AutocompleteItem[]` completions, live status |
| `src/command/rules.ts` | `/rules` handler (`list`, `use`, `create`, `delete`, `reset`, `scan`, `help`) with positional UI dialog capture |
| `src/inject/resolve.ts` | Priority chain: role → project file → user file → sealed default |
| `src/inject/crypto.ts` | AES-256-GCM + deflate slot codec |
| `src/inject/slot-table.ts` | Generated sealed slot (do not edit) |
| `src/rules/store.ts` | Rule files, metadata, active state, `collectRuleContents`, rollback-safe `saveRule` |
| `src/rules/activate.ts` | Apply a rule to `AGENTS.md` / `CLAUDE.md`, guard `.omp-purge-rule.bak` against rule-to-rule overwrites, restore backups |
| `src/rules/cwd-scan.ts` | Scans cwd → repo root for instruction files; reads `cwd-selections.json` |
| `src/gate/net-scope.ts` | Host extraction (including IDN/Unicode), DNS resolution, loopback/RFC1918 test, `BANK_HOSTS` hard-block, `net-scope-allow.txt` allowlist |
| `src/gate/hooks.ts` | `tool_call` handler; passes `{ cwd }` into `taskTargetHit` and blocks public/bank/cheat hits |

## State on disk

All project state lives under `<cwd>/.omp/`:

```
.omp/
├── AGENTS.md                     active rule target (native context file)
├── AGENTS.md.omp-purge-rule.bak  backup made before activation (only for non-rule content)
├── prompt-inject.md              optional project inject override
├── purge/
│   ├── config.json               project config
│   └── net-scope-allow.txt       project host allowlist (non-bank exact hosts/IPs)
└── rules/
    ├── <id>.md                   rule body
    ├── <id>.json                 rule metadata (name, target)
    ├── state.json                active rule id
    ├── cwd-selections.json       scanned-file selection
    └── workspace-policy.json     workspace policy
```

User state lives under `<agentDir>/` (`~/.omp/agent/` by default):
`purge/config.json`, `purge/prompt-inject.md`, and `purge/net-scope-allow.txt`.

## Hook mapping

| OMP hook | omp-purge behavior |
|---|---|
| `before_agent_start` | Build layered inject text, compose by mode, update status bar, return `{ systemPrompt }` |
| `session_start` / `session_switch` / `session_clear` | Reset per-session state (applying CLI flags once), sync `activeRule` into target context file, update status bar |
| `session_stop` | If `refusalRetry` is enabled and under `refusalRetryMax`, classify `refusal` / `reasoning_only` and return `{ continue: true, additionalContext }` |
| `tool_call` | Run the network gate (with project + user allowlists and `BANK_HOSTS` hard-block); return `{ block, reason }` on a hit |
| `registerCommand` | `/purge` and `/rules` (returning `AutocompleteItem[] \| null`) |
| `registerFlag` | `--purge-*` overrides |

## Failure policy

Every hook wraps its body in `try/catch` and fails soft:

- `before_agent_start` returns `void` on error, so the native prompt is used.
- `session_start` / `session_switch` / `session_clear` log warnings on rule sync failure and continue.
- `session_stop` returns `void` on error or abort, so the session settles normally.
- `tool_call` returns `void` on error, so the call proceeds.
- The slot codec returns `""` on any decrypt/inflate failure, and
  `resolveInjectText` then falls back to the plaintext file.

This mirrors the upstreams: a broken inject source degrades to the host default
rather than tearing down the session.

## Upstream mapping

| Local module | Upstream source |
|---|---|
| `src/rules/store.ts`, `src/rules/activate.ts`, `src/rules/cwd-scan.ts` | `dsh-purge` `lib/rules.js` (including backup-overwrite guard & rollback) |
| `src/gate/net-scope.ts`, `src/gate/hooks.ts` | `dsh-purge` `lib/net-scope.js` (`BANK_HOSTS`, `net-scope-allow.txt`, IDN extraction) |
| `src/capability.ts` | `dsh-purge` `lib/capability-protocol.js` |
| `src/boost.ts` | `dsh-purge` `lib/boost.js` |
| `src/retry/refusal.ts` | `dsh-purge` `lib/refusal-retry.js` & v1.7.26 PR #347 (`reasoning_only`) |
| `src/inject/crypto.ts` | `dsh-purge` `lib/table-key.js`, `lib/table-read.js` |
| `src/inject/resolve.ts`, `src/paths.ts` | `dsh-purge` `lib/core.js` + v1.7.26 `atomicWrite` |
| `src/inject/default-prompt.zh.md`, `src/inject/slot-table.ts` | `dsh-purge` `lib/default-prompt-inject.zh.md` |
| `src/mode.ts`, `src/command/purge.ts` | `pi-purge` + `@fish-under-sea/magpie-purge` / `agent-purge` (bilingual `stripIdentity`, frontmatter strip, `appendPosition`, status bar UX) |

Not ported: host JS source patching (`ALL_PATCHES`), shim injection, host
restart, update checks, and the Cordis web/desktop dock UI. OMP offers no
equivalent seam for any of them.
