# v2 verification record

> Status: the plain-Markdown executor/direct-delivery redesign passes offline
> tests and real GLM initial, continuation, and cold-resume checks. The learner
> reports that the GUI happy path works. Stop-generation and the remaining
> detailed GUI checks are not fully recorded. CUA was not used, and the older
> independent acceptance items remain out of scope.

## Baseline and implementation contract

- Runtime: DSH `0.3.0-rc.5`, Windows Desktop and isolated headless profile.
- Model route for the live checks: `easycompute / GLM-5.4`, reasoning effort `low`.
- The strict JSON envelope, context-request/supplement loop, and protocol
  correction rounds are removed. No migration or compatibility path is assumed.
- Successful executor text is delivered in a model-less closing step:
  `step/start -> assistant/message -> step/end`. The message contains the exact
  executor text, the executor's real provider/model, and `stream: []`.
- Internal-only helper turns enter with zero messages and finish `completed`
  without a model call rather than being misreported as `blocked`.

## Offline verification

Run from the v2 worktree:

```powershell
node --test "tests/core/*.test.mjs"
uv run --no-project tests/knowledge-base/run_tests.py
```

Final results:

- **107/107 core tests pass**.
- **24/24 knowledge-base tests pass**.
- JavaScript entry points, integration runners, `package.json`, and locale JSON
  pass syntax parsing.
- `cordis.patch.yml` parses as one patch containing the five expected presets.

New direct-delivery coverage includes:

- Exact Markdown, code-block, JSON-example, Unicode, and leading/trailing
  whitespace preservation; blank output remains an error.
- Real executor model-source extraction and missing-source failure.
- Closing-step ordering, one-time delivery, duplicate executor rejection, and
  continuation-notice pre-step delivery with zero model calls.
- Real learner steering deferred to the next turn without a second lead step or
  input loss, including a second post-delivery steer.
- Mixed internal notification and learner steering composed through the real
  history-reset/delivery listener chain without refilling messages or handling
  the steer twice.
- No delivery after cancellation, disposal, a blocked tool result, or a
  successful result without `concludesTurn`.
- The delivered event is recognized as the completed turn's final reply by the
  real transcript adapter.
- Quiet completion of internal-only helper-notification turns.
- Existing registry, cold-recovery, permission, cancellation, memory, scratch,
  and knowledge-base behavior remains covered by the regression suite.

## v2.1.1 continuation and delivery fixes

- Live and cold-resumed executors with an unfinished turn now continue in that
  turn instead of waiting forever for a nonexistent next turn. A newer turn is
  also accepted when admission races the previous turn ending.
- Delivery requeues only real learner steering. Internal settlement notices and
  runtime-context messages are not fed back into the lead inbox, preventing an
  extra empty completed turn while preserving learner input.
- Regression coverage includes live open turns, persisted open turns, the
  newer-turn admission race, and the real claimed-plus-runtime-context listener
  chain with mixed settlement and learner messages.

## v2.1.2 parallel retrieval update

- `ask_summarizer`, `ask_explorer`, and `list_executors` declare
  `isConcurrencySafe`; executor creation and close remain exclusive barriers.
- The lead prompt requires a parallel first retrieval batch, allows one
  gap-specific second batch, and forbids repeated, widened, or retry retrieval.
- Registration tests verify the concurrency declarations. DSH's batch scheduler
  provides overlapping dispatch, model-ordered results, and whole-batch waiting;
  no separate real-model timing claim is added by this offline change.

## v2.1.3 delivery listener ordering

- A real continued-executor failure showed that an outer time-context listener
  could refill an empty closing decision, causing another lead model step and a
  second executor call whose answer was then rejected as a duplicate delivery.
- Delivery now registers its prepended closing listener after loader completion,
  keeping it outermost. Regression coverage checks loader ordering and an inner
  listener that appends time-context after the delivery's downstream call.

## Real GLM initial and cold-resume verification

Test workspace: `.tmp/direct-md-real-de91239722fc4933a6b9c9acc49200ca/`

Lead Session: `session-ff2f60e6-d487-40ce-a1ff-5d249736917e`.

### Initial subject turn

The learner requested a Markdown explanation of the derivative of `x^2 / 2`, a
short numeric example, and a natural JSON code block, while forbidding scripts.

Observed:

- Lead called `ask_summarizer`, then `ask_explorer` with `paths: ["memory"]`.
- Lead called exactly one executor with a sectioned Markdown brief.
- No answer-generation or verification script was created or run.
- The executor answer appeared verbatim after its tool result in a new closing
  step. There was no subsequent lead model step or rewrite.
- The final answer contained normal Markdown mathematics and a JSON code block;
  the whole answer was not wrapped in JSON.
- The turn ended `completed`.

### Continuation and cold replay

The same Session was resumed in fresh DSH processes for several short numeric
follow-ups. Observed:

- Cold resume accepted the persisted closing-step event sequence.
- The existing `微积分-导数基础` executor remained at generation 1 and its
  `lastUsedAt` advanced on reuse.
- The latest continuation ended with `reason.kind === "completed"`. Its prompt
  was the context-dependent “那 x = 8 呢？”, which was answered correctly from
  the earlier subject history without repeating the subject.
- The final event was `seq: 173`, `finalStreamRecords: 0`, with source
  `{ kind: "model", provider: "easycompute", model: "GLM-5.4" }`.
- Internal settlement notifications no longer produced a trailing `blocked`
  turn.

An earlier implementation placed the final assistant event after `step/end`;
the first cold-resume check correctly rejected that log as not matching an open
turn/step. The model-less closing-step implementation above fixed that defect
and passed subsequent cold resumes. That discarded test Session is not a
migration compatibility requirement.

## GUI verification assigned to the learner

CUA access was denied and the learner explicitly chose to operate the GUI. The
learner subsequently reported that the happy path works. Full GUI acceptance is
not claimed here. Use a fresh DSH process if necessary to ensure the linked
worktree is loaded, then use a new Session with **Study lead**, an empty
workspace, and `GLM-5.4` at low effort for the remaining checks:

1. Ask the derivative question above. Confirm that the final Markdown appears as
   a normal assistant bubble, including the JSON code block, with no lead preface
   or follow-up rewrite.
2. Ask a same-subject follow-up without repeating the subject, such as “那 x = 7
   呢？”. Confirm the existing executor thread is reused and the short follow-up
   is understood through the retrieved history.
3. Start a longer request and click **Stop generating**. Confirm that no late
   executor answer appears and no partial answer is written to memory.
4. Close/reopen or resume the Session. Confirm that the delivered assistant
   bubble and its contents remain present, earlier learner turns are still
   visible, and no synthetic `[study-team]` user bubble appears.
5. During continuation and memory maintenance, confirm that internal empty turns
   produce no blank bubble, spinner, or extra completion notice. Also check that
   retrieval has a visible pending/activity state and tool outputs stay collapsed
   rather than appearing as lead prose.

Record the remaining results here before calling full GUI acceptance complete.

## Out of scope for this change

The following pre-existing independent acceptance items were not expanded into
this redesign's verification run:

- Full Desktop lifecycle acceptance beyond the directly affected flow.
- Online hot permission propagation with a running child.
- Real memory timeout and cross-lead queue acceptance.
- Unrelated legacy prompt/executor behavior not exercised by the new direct path.
