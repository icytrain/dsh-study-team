# Study team v2

Study team provides five agent presets for course learning. Select **Study lead**
(`study-lead`) for the composed workflow. The other four presets remain available
for isolated diagnostics.

## What it does

- Isolates each lead turn while retaining the complete underlying Session log.
- Answers small talk and executor-thread management itself.
- Before a subject turn, retrieves relevant shared memory and earlier real
  learner/final-reply history with tools, plus course material when needed.
- Passes these to exactly one executor per subject turn in a sectioned Markdown brief.
- Delivers the executor's Markdown reply verbatim, without rewriting it.
- Creates and runs Python scripts with `uv run` under `.study-scratch/`.
- Updates concise learning state incrementally after completed lead turns.

## Roles

| Preset | Responsibility |
|---|---|
| `study-lead` | Scheduling, retrieval, management replies, and final delivery. |
| `study-summarizer` | Faithful filtering of earlier real turns; no artificial input/output character caps. |
| `study-explorer` | Read-only retrieval from selected workspace directories. |
| `study-executor` | Reasoning and scratch Python execution from the lead's brief. |
| `study-memory` | Evidence-based incremental updates to the workspace's shared `memory/`. |

## Subject turns

A subject turn has no filler text. The lead first retrieves relevant memory and
relevant history; course material is fetched only when needed. A failed lookup is
not retried, and the brief records it as a gap. When sources disagree, the most
recent successfully retrieved context wins.

The brief always has the same Markdown sections: exact request, relevant
history, relevant memory, course material with anchors, persona and style notes,
retrieval gaps, and scope limits. The persona and tone text is written by you.

The executor does not ask for more context. If information is missing, it states
its assumptions and limits and answers as well as it can. When the executor
finishes with a non-empty reply, that reply becomes the lead's answer word for
word; the lead adds nothing before or after it. A cancelled, empty, or failed
run produces no answer and is not retried automatically; you can ask again.

## Executor threads

Each lead Session and workspace has at most eight active executor generations by
default. The least recently used generation is logically closed above that limit.
Closing or eviction does not delete the persistent Session or scratch files.
A later same-name call creates a new generation rather than claiming to continue
the old reasoning.

Helper completion notices are not shown as learner answers.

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
successful later update. Partial executor output never enters memory. A turn
without any completed lead reply does not trigger a memory update; a completed
lead error explanation follows the ordinary completed-turn rule.

## Course knowledge base

The repository also versions `skills/course-knowledge-base/`. It creates one
workspace-level `knowledge_base/` with document notes, anchored source extracts,
and a topic index. PDF, PPTX, DOCX, and XLSX are supported. Updates use source
paths and SHA-256 hashes. Old knowledge bases and old memory formats are not
migrated.

## Compatibility and verification

The development baseline is DSH `0.3.0-rc.5` on Windows. Nothing is migrated:
conversations, memory, scratch files, knowledge bases, and configuration. The
current change (offline tests, the real GLM model, and a new GUI session) is
pending verification in this round.

See [V2_DESIGN.md](V2_DESIGN.md) for the behavior contract and
[VERIFICATION.md](VERIFICATION.md) for the current evidence and any remaining
live-verification limits.
