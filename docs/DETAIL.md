# Study team v2

Study team provides five agent presets for course learning. Select **Study lead**
(`study-lead`) for the composed workflow. The other four presets remain available
for isolated diagnostics.

## What it does

- Isolates each lead turn while retaining the complete underlying Session log.
- Retrieves earlier real learner/final-reply history through a summarizer.
- Searches course material and shared learning memory through a read-only explorer.
- Delegates subject-matter reasoning to persistent executor generations.
- Lets an executor request specific missing context and resume after a lead supplement.
- Creates and runs Python scripts with `uv run` under `.study-scratch/`.
- Updates concise learning state incrementally after completed lead turns.

## Roles

| Preset | Responsibility |
|---|---|
| `study-lead` | Scheduling, retrieval, management replies, and final delivery. |
| `study-summarizer` | Faithful filtering of earlier real turns; no artificial input/output character caps. |
| `study-explorer` | Read-only retrieval from selected workspace directories. |
| `study-executor` | Reasoning, strict answer/context protocol, and scratch Python execution. |
| `study-memory` | Evidence-based incremental updates to the workspace's shared `memory/`. |

## Executor threads

Each lead Session and workspace has at most eight active executor generations by
default. The least recently used generation is logically closed above that limit.
Closing or eviction does not delete the persistent Session or scratch files.
A later same-name call creates a new generation rather than claiming to continue
the old reasoning.

The executor protocol supports two context-supplement rounds and one protocol
correction. Internal JSON envelopes and settled helper notices are not shown as
learner answers.

## Python and files

Executors use Python only through `uv run --no-project`. PEP 723 inline
dependencies are allowed. The uv cache is `.study-scratch/uv-cache/`; each thread
generation gets a separate script directory. Scratch files are not automatically
deleted.

The plugin uses prompt-level file-purpose constraints for benign inputs. It does
not claim protection against malicious prompt injection. Delegated children
follow the lead's sandbox permissions, while approval remains `never`.

## Memory

All lead conversations in one workspace share `memory/`. Writes serialize per
workspace. Memory updates time out after 120 seconds; a timed-out increment is
abandoned, later turns start new incremental agents, and edits already written
remain on disk. Aborted learner messages persist as pending until included in a
successful later update.

## Course knowledge base

The repository also versions `skills/course-knowledge-base/`. It creates one
workspace-level `knowledge_base/` with document notes, anchored source extracts,
and a topic index. PDF, PPTX, DOCX, and XLSX are supported. Updates use source
paths and SHA-256 hashes. Old knowledge bases and old memory formats are not
migrated.

## Compatibility and verification

The development baseline is DSH `0.3.0-rc.5` on Windows. v1 executor sessions,
memory, and knowledge bases are not migrated. Update installation requires a
fresh DSH Session; formal verification includes a full DSH restart.

See [V2_DESIGN.md](V2_DESIGN.md) for the behavior contract and
[VERIFICATION.md](VERIFICATION.md) for the current evidence and any remaining
live-verification limits.
