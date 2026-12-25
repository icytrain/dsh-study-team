# Study team agent presets

This bundle adds five agent presets that split a study conversation into one
scheduling agent and four narrowly scoped helpers.

## The presets

| Preset | Role | Tools |
|---|---|---|
| Preset | Role | Tools |
|---|---|---|
| `study-lead` | Schedules the turn: gathers context and hands the thinking to an executor thread. Never solves the problem itself. | `ask_summarizer`, `ask_explorer`, `ask_executor`, `list_executors` |
| `study-summarizer` | Filters the earlier conversation down to what the current request needs. | none |
| `study-explorer` | Finds relevant material in the course knowledge base and the study memory, read-only. | `read` |
| `study-executor` | Does the subject-matter thinking and writes the explanation. One agent per named thread. | `read` |
| `study-memory` | Folds each finished turn into the learner's memory files. | `read`, `write`, `edit` |

Select **Study lead** for the study session. The other four can also be
selected directly for an ordinary single-agent conversation.

## How a turn flows

1. The learner's message reaches `study-lead`.
2. The lead decides what the executor needs, then calls `ask_summarizer` (earlier
   conversation) and/or `ask_explorer` (course material and memory).
3. It writes one self-contained brief and calls `ask_executor`.
4. It presents the executor's answer.
5. When the turn ends, a `study-memory` agent runs in the background with the
   learner's message and the reply, and updates the memory files.

The three `ask_*` tools wait for the helper and return its answer directly, so
the lead sees them as ordinary calls rather than as background delegations.
Helpers are therefore not reported as "running" agents, and the lead never has
to wait on an inbox notice.

## Executor threads

Thinking is kept, not discarded. The lead names a **thread** for each subject in
`ask_executor`'s `executor` field:

```text
ask_executor({ brief: "讲一下瑕积分的 Abel 判别法", executor: "improper-integrals" })
ask_executor({ brief: "接着上面那个，给一个例子",     executor: "improper-integrals" })   # same agent
ask_executor({ brief: "讲一下一阶线性常微分方程",     executor: "odes" })                 # new agent
```

The name is **required**: a call without one is refused with a message pointing at
`list_executors`, because silently continuing whatever ran last is exactly how an
unrelated subject ends up sharing another executor's reasoning.

The first question in a thread starts that executor; later questions in the same
thread continue the same agent, which still has everything it worked out before
— including its own reasoning. So a follow-up can be a short brief rather than a
restatement. `list_executors` reports the threads that already exist so the lead
can route a new question to the right one instead of guessing.

Threads also survive restarting DSH: each executor's subagent label records its
thread name, so the next session picks up yesterday's threads rather than
starting from nothing.

The summarizer and the explorer are one-shot: they are asked a narrow question
and their answer is consumed, so nothing is gained by keeping them.

If continuing a thread fails (its session was removed, for instance), the lead
starts a fresh executor for that thread and logs the reason; the learner still
gets an answer. If the session's working directory changes, the threads restart
too, because an executor's own file tools resolve against the directory it began
in.

## Memory layout

The memory agent keeps everything under `memory/` in the session's working
directory, next to the course knowledge base:

```text
memory/
├── MEMORY.md              # outline: one line per entry, linking each file
├── learning-profile.md    # explanation-style preferences and observed reactions
├── topics/*.md            # one file per subject, with how well it seems understood
└── questions/*.md         # open, settled, and deliberately dropped questions
```

Entries distinguish what a turn showed from what was inferred: a learner saying
"I get it" is evidence, a single explanation having been given is not, and
inferred items are marked as inferred.

## What the lead can and cannot do

- Its tool list is exactly the three helper calls, so it has no file, shell,
  search, or web access of its own.
- Its reply is assembled from what the executor produced. It is told not to
  derive or calculate the answer itself.
- The helper tools are registered inside the `study-lead` preset scope, so
  helpers and other presets never see them.

## Search bounds

`ask_explorer` resolves the requested roots against the session's working
directory, refuses anything outside it, and checks which roots actually exist
before starting a child. When none exist, it answers `NO_SEARCH_ROOTS` and
starts nothing, so a missing `knowledge_base/` can never turn into a search
across other drives.

## Limitations

- The lead's transcript is rebuilt from the session log: human prompts plus each
  settled turn's final reply. Reasoning and tool activity are excluded.
- A turn that shows nothing worth remembering updates nothing; the memory agent
  is told to say so rather than invent an entry.
- Memory is per working directory. A different session directory is a different
  memory.
- Memory maintenance runs in the background after the reply, so the learner may
  send the next message before it finishes; runs for one session are serialized.
- The explorer and executor get no write access, and the memory agent is told to
  write only under `memory/`. That last bound is a prompt instruction, not a
  sandbox.
