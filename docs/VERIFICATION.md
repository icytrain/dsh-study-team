# v2 verification record

> Status: offline tests and isolated real-model headless acceptance cover the
> cold-resume, scratch, context-protocol, and cold permission-reconciliation
> paths. A Desktop happy-path trial exposed excessive executor scripting, which
> is now constrained in the prompt and has not been model-retested. Full Desktop
> acceptance remains pending; headless evidence is not GUI coverage.

## Technical gates

### Surface isolation

`.spikes/surface/` mounts the real installed DSH session store, JSONL
persistence, agent loop, system prompt, tools, and optional compaction with a
scripted model adapter.

- `user/message` replacement at `agent/pre-step`, with `prepend: true`: 24/24
  run checks and 7/7 cold-replay checks.
- With compaction and `prepend: true`: 26/26 run checks and 7/7 replay checks.
- Original user/assistant/tool events remain in the log, tool pairing remains
  balanced, and subsequent first-step requests contain only the system prompt,
  the internal reset note, and the current input.
- An empty `system/message` at pre-step was rejected as a design option: it runs
  in memory but fails the next cold open because `step/start` is not open yet.
- `prepend: true` is required to prevent compaction from summarizing history
  that is about to be hidden.

### Permissions

`.spikes/permissions/` uses the installed DSH policy modules and real projection
folds: 23/23 checks pass.

- Delegation pins sandbox from the lead and approval to `never`.
- Online sandbox downgrade takes effect on the next policy resolution without
  changing approval or cancelling the turn.
- Cold resume reconciles before new input; approval is re-pinned to `never`.
- Permission-preset setters are not used because they can restore `ask`.
- Extra writable roots require per-Session registration and disposal. Windows
  sandboxed `pwsh` does not honor those extra roots.

### Cancellation

`.spikes/cancellation/` has 19/19 controlled-async checks.

- Activation disposal, pre-acceptance cancellation, post-acceptance interrupt,
  timeout classification, unload cleanup, and non-completed partial output.
- Initial `delivery: caller` suppresses settlement notices.
- Continuation settlement notices require filtering/rejection at
  `agent/pre-step` to avoid waking an extra lead turn.

## Repository tests

Run from the v2 worktree:

```powershell
node --test tests/core
uv run --no-project tests/knowledge-base/run_tests.py
```

Current results:

- **102/102 core tests pass**, including strict protocol, real Session transcript
  adaptation, replay-safe history replacement, notice filtering, controlled
  cancellation, online/cold permission reconciliation, executor generations and
  recovery, memory queues and pending settlement, real registry files, and a
  real `uv run` PEP 723 scratch execution.
- **24/24 knowledge-base tests pass**, generating and reading PDF, PPTX, DOCX,
  and XLSX fixtures; checking anchors, complete spreadsheet coverage, source
  preservation, hash increments, index/verify, old-schema rejection, and safe
  full rebuild.
- The five-preset YAML parses successfully and the package/locale JSON and
  JavaScript entry points pass syntax checks.

## Installation state

- `@local/dsh-study-team` `2.0.0` is installed from this v2 worktree; the old
  linked v1 bundle was removed without deleting its files.
- Removing the old unmanaged preset required `restart-required`.
- The personal `course-knowledge-base` skill was synchronized with byte-for-byte
  SHA-256 verification and successfully reloaded through DSH's skill loader.
- The isolated `study-v2-test` profile now includes `@local/dsh-study-team` in
  `dsh.profile.bundles`; a dependency link alone did not mount the five presets.

## Isolated real-model acceptance

The following checks used fresh DSH processes, the installed `0.3.0-rc.5`
runtime, and the `easycompute / GLM-5.4` test route:

- Lead `session-86f3363a-7d2b-48f5-85e8-6e57661ff013` resumed the registered
  `calculus-integration` executor without changing generation 1 or child
  `9b7e566d-fada-46c3-9d33-c9b1d0b78ade`. `lastUsedAt` advanced and no
  `EXECUTOR_UNAVAILABLE` or missing-`sessionQuery` error occurred.
- That executor created and ran `int_x2_0_3.py` inside its registered scratch
  directory through `uv run --no-project`, with the workspace scratch UV cache.
  The analytic and numerical results were 9. A later process delivered the
  answer with lead stop reason `completed`, covering the continuation-notice
  regression that previously ended the lead as `blocked`.
- Lead `session-c7698391-5e77-4e55-b928-d3474df59abf` exercised
  `context_request -> context_supplement -> answer` on one executor child. The
  strict protocol correction also rejected non-JSON prefixes and a string-valued
  version instead of delivering invalid envelopes.
- A resumed lead switched to `read-only`; the offline executor appended
  `sandbox/mode: read-only` before its new `turn/start`, while its approval
  remained `never`. A later run restored `workspace-write`.
- A completed preference turn started a real memory child, which added the new
  preference to `memory/learner_preferences.md`. Its internal `agent-message`
  completion notice did not wake another lead turn; the learner received one
  `completed` response and the write remained on disk.

## Desktop trial and prompt follow-up

A learner trial reached the expected basic answer path but exposed an
unnecessary execution pattern: executor `547e8ee1-2ace-4e86-a962-513e44617a31`
used 42 steps in one turn, repeatedly created `verify.py` through
`verify9.py`, and wrote `build_answer.py` to generate the final JSON envelope.

The prompt now limits unsolicited validation and forbids generating or escaping
protocol JSON with scripts. This behavior change is prompt-level only and, at
the learner's request, has not been retested against a model. The current
runtime still uses the context protocol described in `docs/V2_DESIGN.md`; no
redesigned communication mechanism has been implemented.

## Remaining acceptance work

1. Complete full Desktop acceptance, including the learner-visible stop button
   in a fresh GUI Session.
2. Verify online hot permission propagation with a running child; the real
   headless check above covers offline cold reconciliation, while online
   propagation currently has spike and unit coverage.
3. Complete real memory timeout and cross-lead queue checks. Their
   controlled-async and filesystem behavior is covered offline, but headless
   process-exit timing is not a substitute for all Desktop lifecycle behavior.
4. Review and model-test the latest prompt constraints against unsolicited
   executor scripting and answer-file generation.
