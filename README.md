# @local/dsh-study-team v2

> **Implementation in progress.** This orphan branch is a clean rewrite, not a
> patched v1. The authoritative behavior contract is
> [docs/V2_DESIGN.md](docs/V2_DESIGN.md).

The bundle keeps the five v1 preset ids while replacing their runtime design:

- `study-lead` isolates each learner turn and brokers all memory, history, and
  course lookup before a subject turn.
- `study-summarizer` filters complete, faithful conversation transcripts.
- `study-explorer` performs read-only workspace retrieval.
- `study-executor` answers from a sectioned Markdown brief and runs Python
  through `uv run` in `.study-scratch/`.
- `study-memory` incrementally maintains the workspace's shared learning state.

The rewritten `course-knowledge-base` skill lives under
`skills/course-knowledge-base/`. It creates one workspace-level knowledge base
with document notes, source extracts, and a topic index.

## Subject turns

- Small talk and executor-thread management are answered by the lead directly.
  A subject turn has no filler text and uses exactly one executor.
- Before calling the executor, the lead retrieves relevant memory and relevant
  history with tools; course material is fetched when needed. A failed lookup is
  not retried and is recorded as a gap in the brief.
- The brief is Markdown with fixed sections: exact request, relevant history,
  relevant memory, course material with anchors, persona and style notes,
  retrieval gaps, and scope limits. The persona text is written by the learner.
- The executor does not request more context. With missing information it
  states its assumptions and limits and answers as well as it can.
- When the executor completes with non-empty text, the plugin appends that
  Markdown verbatim as the lead's reply. The lead does not reason a second
  time. Cancelled, empty, or non-completed results are not delivered and are
  not retried.

## Compatibility

- DSH `0.3.0-rc.5` is the development and verification baseline.
- Nothing is migrated from v1 or from earlier v2 runs: conversations, memory,
  scratch files, knowledge-base format, and plugin configuration.
- Runtime file boundaries are prompt-level behavioral constraints, not a claim
  of protection against malicious prompt injection.

## Development layout

| Path | Purpose |
|---|---|
| `cordis.patch.yml` | Five preset declarations and role prompts. |
| `src/` | Lead context, executor, permission, cancellation, and memory runtimes. |
| `skills/course-knowledge-base/` | Versioned knowledge-base skill source. |
| `tests/` | Controlled-async, filesystem, script, and knowledge-base tests. |
| `docs/V2_DESIGN.md` | Agreed product and implementation contract. |
| `docs/DETAIL.md` | User-facing overview. |

## Verification

```powershell
node --test tests/core
uv run --no-project tests/knowledge-base/run_tests.py
```

Verification covers offline tests, the real GLM model, and a new GUI session
(reply bubble, no second lead inference, cancellation, cold replay). Current
results and any remaining limits are recorded in
[docs/VERIFICATION.md](docs/VERIFICATION.md).
