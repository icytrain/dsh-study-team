# @local/dsh-study-team v2

> **Implementation in progress.** This orphan branch is a clean rewrite, not a
> patched v1. The authoritative behavior contract is
> [docs/V2_DESIGN.md](docs/V2_DESIGN.md).

The bundle keeps the five v1 preset ids while replacing their runtime design:

- `study-lead` isolates each learner turn and brokers all course/history lookup.
- `study-summarizer` filters complete, faithful conversation transcripts.
- `study-explorer` performs read-only workspace retrieval.
- `study-executor` reasons, uses a strict context protocol, and runs Python
  through `uv run` in `.study-scratch/`.
- `study-memory` incrementally maintains the workspace's shared learning state.

The rewritten `course-knowledge-base` skill lives under
`skills/course-knowledge-base/`. It creates one workspace-level knowledge base
with document notes, source extracts, and a topic index.

## Compatibility

- DSH `0.3.0-rc.5` is the development and verification baseline.
- v1 executor sessions, v1 memory, and the old knowledge-base format are not
  migrated.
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

## Verification

```powershell
node --test tests/core
uv run --no-project tests/knowledge-base/run_tests.py
```

The current suite covers 102 core checks and 24 knowledge-base checks. See
[docs/VERIFICATION.md](docs/VERIFICATION.md) for the technical-gate evidence and
remaining live acceptance work. Installation requires a fresh DSH session; the
formal verification plan includes a full DSH restart.
