# @local/dsh-study-team

> **v1 legacy baseline:** this snapshot is kept for reference and as the starting
> point for a rewrite. It does not yet implement the newer requirements around
> executor context isolation, script execution, or live permission propagation.
> Read [HANDOFF.md](HANDOFF.md) before continuing development.

A DeepSeek Harness bundle that adds five agent presets for a study assistant, and
a lead-side plugin that makes the four helper roles work as ordinary calls.

Read [docs/DETAIL.md](docs/DETAIL.md) for the user-facing description.

## Layout

| File | Purpose |
|---|---|
| `cordis.patch.yml` | Inserts the five preset declarations. |
| `lead.js` | The plugin mounted by the `study-lead` preset: the three `ask_*` tools, the memory trigger, and the helper-status context. |
| `index.js` | Package root export; contributes nothing. |
| `tests/lead-harness.mjs` | Offline harness that drives `lead.js` against a fake context. |
| `locale/*.json`, `icon.svg`, `docs/DETAIL.md` | Plugin Manager display metadata. |

## Why the plugin is import-free

`lead.js` registers raw tool definitions instead of using `defineTool`, and
reaches every service through `ctx`. The bundle therefore needs no build step,
no dependencies, and no resolution of harness packages from a linked directory.
Only `node:path` and `node:fs` are imported.

## Design notes

- **Caller delivery.** Each `ask_*` tool calls
  `ctx.subagents.startActivation({ provider: 'spawn', agentPreset, prompt, parent, signal, delivery: 'caller' })`
  and awaits `activation.result`. Caller delivery suppresses the completion
  notice, so the helper's answer arrives as the tool result and nothing is
  injected into the lead's inbox.
- **Executor pool.** `ask_executor` requires a thread name on every call. The
  first question in a thread remembers that executor's durable `childId`; later
  questions in the same thread continue it with
  `ctx.subagents.sendMessage(lead, childId, [brief], { signal })`. The answer
  cannot come from a promise — `sendMessage` reports inbox acceptance only — so
  the plugin registers a reply waiter keyed by that child session and resolves
  it from the same turn fold at the child's `turn/end`. A failed continuation is
  logged and falls back to a fresh executor for that thread, and a changed
  working directory starts a new pool.
- **Thread recovery.** The in-memory pool dies with the process, so the first
  `ask_executor` or `list_executors` call of a session also rebuilds it from
  `ctx.subagents.listDescendants()`: every executor's label is
  `study answer: <thread>`, which is the only durable record of which threads
  existed and what each was about.
- **Transcript.** `buildTranscript` reads the session log through
  `session.readEvents()` and keeps only `user/message` events whose
  `source.kind === 'user'` (the human prompt, which excludes skill catalogs,
  working-directory context, goal rounds, and subagent notices) plus the last
  non-empty `assistant/message` text of each settled turn. Compaction
  replacements are skipped so shadowed turns are not duplicated.
- **Memory trigger.** A `session/event` listener folds the in-flight turn as it
  streams — the human prompts and the latest reply text of that turn — and on
  `turn/end` with `reason.kind === 'completed'` starts a `study-memory` child
  with that text. It deliberately does **not** read the log at `turn/end`:
  `ctx.subagents.startActivation` requires the exact live parent, and an async
  disk read before that check is long enough for the parent's residency to end,
  which silently loses the turn. Runs are serialized per session. The listener
  is registered with `{ global: true }` and falls back to plain scope-filtered
  registration if that option is unavailable, because a listener that silently
  receives nothing would disable memory maintenance without an error.
- **Search bounds.** `ask_explorer` resolves roots against the session working
  directory, refuses paths outside it, and stats each root first; with no
  existing root it returns `NO_SEARCH_ROOTS` without starting a child.

## Verification

`tests/lead-harness.mjs` applies `lead.js` against a fake context and exercises
the tool schemas, transcript filtering, search-root bounds, helper prompts, and
the memory trigger. Run it with:

```powershell
node tests/lead-harness.mjs
```

Live behaviour was checked with a temporary host-plane probe tool that spawned
one preset-scoped child and returned its result: `study-executor`,
`study-summarizer`, and `study-memory` were each verified, including the memory
files the last one writes. The probe was removed once it had done its job.

**Preset plugin code does not hot-reload.** A preset revision is activated once
and its child rows live in an in-memory tree outside the Loader, so editing
`lead.js` requires a DSH restart before the new code runs — `plugin_manager`
reports this as `restart-required` with `restartReason: unmanaged-plugin`.
