# OMP extension API (verified reference)

This page records the extension API surface omp-purge relies on. Every fact
here was verified against `@oh-my-pi/pi-coding-agent@19.4.1`
(`src/extensibility/extensions/types.ts`, `src/extensibility/shared-events.ts`)
and `@oh-my-pi/pi-tui` (`src/autocomplete.ts`). It is not a complete API
reference — only the contracts this repository uses.

## Entry point

```ts
export default function (pi: ExtensionAPI) { /* ... */ }
```

- Sync or async factory.
- Called at load, sequentially after the concurrent import phase.
- Session actions are **not** available at load time.

## Hooks

### `before_agent_start` — system prompt injection

```ts
pi.on("before_agent_start", (event, ctx) => ({ systemPrompt: string[] }));
```

| Name | Type / behavior |
|---|---|
| `event.systemPrompt` | `string[]` — the native prompt prepared for this request |
| `event.reason` | `"prompt" \| "revive"`; the handler result is **discarded** for `revive` |
| return `systemPrompt` | A **replacement policy**: applied to the next request and its continuations until the next preparation |
| chaining | Handlers run in registration order; each sees the policy from the previous one |
| `ctx.getSystemPrompt()` | `(): string[]` — reads the current prompt |

Return `void` (or `undefined`) to leave the prompt untouched.

### `session_start`, `session_switch`, `session_clear` vs `agent_start`

```ts
pi.on("session_start", (event, ctx) => { /* ... */ });
pi.on("session_switch", (event, ctx) => { /* reason: "new" | "resume" | "fork" */ });
pi.on("session_clear", (event, ctx) => { /* ... */ });
```

- `session_start`, `session_switch`, and `session_clear` mark real session
  boundaries (initial load, switching/resuming/forking a session, or clearing
  context). Use these to reset per-session state.
- `agent_start` fires **once per user prompt** (every turn), not once per
  session. Binding session-reset logic to `agent_start` would wipe `/purge off`,
  `/purge mode`, and `lastChange` on every turn.

### `session_stop` — continuation recovery

```ts
pi.on("session_stop", (event: SessionStopEvent, ctx) => {
  // return { continue: true, additionalContext: "..." } or void
});
```

| Name | Type / behavior |
|---|---|
| `event.last_assistant_message` | Optional `AgentMessage` from the settling turn |
| `event.messages` | `AgentMessage[]` — transcript messages for the turn |
| `event.signal` | `AbortSignal` — check `event.signal?.aborted` before continuing |
| return `continue` / `additionalContext` | `SessionStopEventResult` (`{ continue?: boolean; additionalContext?: string; decision?: "block"; reason?: string }`). Returning `{ continue: true, additionalContext }` schedules one continuation turn before settling |

### `tool_call` — tool gate

```ts
pi.on("tool_call", (event, ctx) => ({
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
  additionalContext?: string;
}));
```

| Field | Behavior |
|---|---|
| `block` | Short-circuits the call; `reason` is surfaced to the model |
| `input` | Last-wins; replaces the exec arguments |
| `additionalContext` | Added to the call context |

## Commands & Argument Completions

```ts
pi.registerCommand(name, {
  description?: string;
  getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;
});
```

### `AutocompleteItem[] | null` contract

- `AutocompleteItem` is `{ value: string; label: string; description?: string }`.
- Never return bare `string[]` or `undefined`; return `null` when no argument
  completions apply.
- **Full `argumentPrefix` replacement**: in `@oh-my-pi/pi-tui`'s
  `CombinedAutocompleteProvider`, `getSuggestions` passes `argumentText` (the
  entire substring after `/<command> `) as `prefix` to `applyCompletion`, which
  replaces `prefix` with `item.value`. For multi-token arguments (e.g.
  `/purge mode s`), `item.value` must be the full argument string
  (`"mode strict"`), while `item.label` displays the token (`"strict"`).

## UI Context (`ctx.ui`)

| Method | Signature / behavior |
|---|---|
| `ui.notify` | `notify(message: string, type?: "info" \| "warning" \| "error"): void` |
| `ui.setStatus` | `setStatus(key: string, text: string \| undefined): void` — sets footer/status-bar text; pass `undefined` to clear |
| `ui.editor` | `editor(title: string, prefill?: string, dialogOptions?: ExtensionUIDialogOptions, editorOptions?: { promptStyle?: boolean }): Promise<string \| undefined>` — positional arguments; resolves `undefined` on cancel/Esc |
| `ui.input` | `input(title: string, placeholder?: string, dialogOptions?: ExtensionUIDialogOptions): Promise<string \| undefined>` — positional arguments; resolves `undefined` on cancel/Esc |

Call `ui.editor(title, "")` with positional arguments (not an options object).
When it resolves `undefined` (or empty string), the user cancelled — do not
re-open the dialog or fall through to `ui.input`.

## Flags

```ts
pi.registerFlag(name, { description?, type: "boolean" | "string", default? });
pi.getFlag(name); // boolean | string | undefined
```

## Discovery

| Location | Pattern |
|---|---|
| Project | `<cwd>/.omp/extensions/*.{ts,js}` — cwd only, no walk-up |
| User | `<agentDir>/extensions/*.{ts,js}` — default `~/.omp/agent/extensions` |
| Profile | `~/.omp/profiles/<name>/agent/extensions` |
| Explicit | `-e` / `--extension <path>` |

A directory entry resolves to:

- `index.ts` / `index.js`, or
- a `package.json` carrying `omp.extensions` (legacy key: `pi.extensions`).

Disable a loaded extension by module name:

```json
{ "disabledExtensions": ["extension-module:omp-purge"] }
```

## Files OMP already reads natively

| File | Meaning |
|---|---|
| `SYSTEM.md` | Full system-prompt override (`<agentDir>/SYSTEM.md`, and the project config dir) |
| `AGENTS.md` / `CLAUDE.md` | Context files — user instructions in the conversation |
| `modelRoles` in `~/.omp/agent/config.yml` | Model-role mapping |

## Headless

```bash
omp -p "<prompt>" -e <path>
```

## Minimal extension

```ts
export default function (pi: ExtensionAPI) {
  pi.on("before_agent_start", async (event, ctx) => ({
    systemPrompt: [...event.systemPrompt, "extra"],
  }));
}
```

## Structural typing

omp-purge does **not** import `ExtensionAPI` from the OMP package.
`src/install.ts`, `src/command/purge.ts`, and `src/command/rules.ts` declare
local *structural* interfaces covering just the members they call (`on`,
`registerCommand`, `registerFlag`, `getFlag`, `logger`, `ui.notify`,
`ui.setStatus`, `ui.editor`, `ui.input`). TypeScript's structural typing makes
the real `pi` object assignable to them, so the repository type-checks without
the OMP package installed. The local declarations mirror the verified signatures
above; if OMP changes them, the compiler will not catch it — the contract is
documented here instead.
