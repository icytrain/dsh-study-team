# v2 verification record

> Status: offline and in-process verification has passed. The v2 bundle and
> personal skill are installed. A manual full Desktop restart and subsequent
> real-model integration acceptance are pending and must not be inferred from
> these results.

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

- **94/94 core tests pass**, including strict protocol, real Session transcript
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

## Remaining acceptance work

1. The user manually restarts DSH to eliminate old preset revisions and caches.
2. Create fresh Sessions and verify the real-model answer/context loop.
3. Verify real stop, permission propagation, memory timing, scratch execution,
   cold resume, and a second restart.
4. Record any behavior that could not be exercised rather than claiming full
   coverage from offline tests.
