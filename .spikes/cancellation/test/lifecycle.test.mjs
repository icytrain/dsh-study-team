// Controllable-async lifecycle tests for the helper cancellation spike.
// Run from .spikes/cancellation:  node --test --test-reporter=spec test/
//
// No test sleeps or waits on wall-clock time: pending promises, events, resume,
// dispose, timers and unload are driven by hand (V2_DESIGN §16.1).

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHarness, dispatchTool, drain } from '../fake/dsh-fake.mjs'
import { HelperCalls, manualTimers } from '../runtime/helper-calls.mjs'
import { epochStopReason } from '../vendor/dsh/lifecycle.ts'
import { foldConsumedWork } from '../vendor/dsh/consumed-work.ts'

const SPEC = { provider: 'spawn', label: 'explorer', prompt: [{ type: 'text', text: 'find the integral formula' }] }
const CONTENT = [{ type: 'text', text: '{"version":1,"kind":"context_supplement"}' }]
const ABORTED = { isError: true, error: { info: { code: 'ABORTED' } } }
const ANSWER = '{"version":1,"kind":"answer","answer":"ok"}'

function setup(options = {}) {
  const harness = createHarness()
  const timers = manualTimers()
  const calls = new HelperCalls(harness.ctx, harness.subagents, { timers, ...options })
  const controller = new AbortController()
  const exec = { signal: controller.signal, agent: harness.lead }
  return {
    harness, timers, calls, exec,
    stop: (cause = { kind: 'user' }) => controller.abort(cause),
    /** Run one helper call as the lead's tool body; returns both promises. */
    dispatched(body) {
      const outcome = body(exec)
      const toolResult = dispatchTool(harness, exec.signal, () => outcome)
      return { outcome, toolResult }
    },
  }
}

const childEvents = (env, id = 'child-1') => env.harness.childEvents(id)
const lastTurnEnd = (env, id = 'child-1') => childEvents(env, id).findLast(event => event.type === 'turn/end')?.data

// ---------------------------------------------------------------- initial activation

test('initial pending activation: learner Stop ends the wait, disposes the child, leaves nothing behind', async () => {
  const env = setup()
  const { outcome, toolResult } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  assert.equal(env.harness.childCtl('child-1').running, true, 'child turn is pending')
  assert.equal(env.calls.pendingCount, 1)

  env.stop() // the learner clicks "Stop generation"
  await drain()

  assert.equal(env.harness.lastDispatch.settled, true, 'tool body settled (R9)')
  assert.deepEqual(await toolResult, ABORTED, 'pipeline reports ABORTED, not a late child text')
  const result = await outcome
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'cancelled')
  assert.equal(result.leadCause, 'user')
  assert.equal(env.calls.pendingCount, 0)
  assert.equal(env.harness.residentCount(), 0, 'activation released')
  assert.equal(env.harness.calls.dispose, 1, 'dispose called exactly once')
  assert.deepEqual(lastTurnEnd(env), { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } }, 'child log keeps an aborted turn/end')
  assert.equal(env.harness.ctx.listenerCount(), 0, 'no listener left')
  assert.equal(env.timers.liveCount, 0, 'no timer left')
  assert.equal(env.harness.notices.length, 0, "delivery 'caller' injects nothing into the lead")
})

test('initial: streamed text of a cancelled child stays partial; the outcome is still cancelled', async () => {
  const env = setup()
  const { outcome } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  env.harness.childCtl('child-1').streamText('{"version":1,"kind":"ans')
  env.stop()
  await drain()
  const result = await outcome
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'cancelled')
  assert.equal(result.text, undefined, 'partial text is not surfaced as an answer')
  const message = childEvents(env).find(event => event.type === 'assistant/message')
  assert.equal(message.data.interrupted, true, 'DSH commits streamed text as an interrupted assistant message')
  assert.equal(env.harness.trace.at(-1), 'settled:child-1:aborted')
})

test('initial: learner Stop while startActivation is still pending starts no child at all', async () => {
  const env = setup()
  env.harness.holdStartup(true)
  const { outcome, toolResult } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  env.stop()
  await drain()
  env.harness.holdStartup(false)
  await drain()
  assert.equal((await outcome).kind, 'cancelled')
  assert.deepEqual(await toolResult, ABORTED)
  assert.equal(env.harness.residentCount(), 0, 'no activation was published')
  assert.equal(env.harness.calls.dispose, 0, 'nothing to dispose')
  assert.equal(env.calls.pendingCount, 0)
  assert.equal(env.harness.calls.create, 0)
})

test('DSH fact R1: after startActivation resolved, aborting spec.signal does NOT stop the child; a naive waiter hangs the tool', async () => {
  const env = setup()
  // Anti-pattern on purpose: written against the raw API.
  const naive = dispatchTool(env.harness, env.exec.signal, async exec => {
    const activation = await env.harness.subagents.startActivation({ ...SPEC, signal: exec.signal, delivery: 'caller' })
    return await activation.result // no race, no dispose
  })
  await drain()
  env.stop()
  await drain()
  assert.equal(env.harness.childCtl('child-1').running, true, 'child keeps running: DSH detached spec.signal (agent-loop index.ts:413)')
  assert.equal(env.harness.lastDispatch.settled, false, 'the tool body is still pending (tools pipeline.ts:370)')
  env.harness.childCtl('child-1').complete('late answer')
  await drain()
  assert.deepEqual(await naive, ABORTED, 'even then the pipeline reports ABORTED: the wait bought nothing')
})

test('initial: a stop followed by a late timeout fires dispose once (memoised)', async () => {
  const env = setup()
  const { outcome } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  env.stop()
  await drain()
  env.timers.fireAll() // a timer that was already cleared cannot fire
  await outcome
  assert.equal(env.harness.calls.dispose, 1)
})

test('initial: helper timeout disposes the child and is reported as timeout, not as a learner cancel', async () => {
  const env = setup({ timeoutMs: 300_000 })
  const { outcome, toolResult } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  assert.deepEqual(env.timers.delays, [300_000])
  env.timers.fireAll()
  await drain()
  assert.equal(env.exec.signal.aborted, false, 'the lead turn itself was not cancelled')
  const result = await outcome
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'timeout')
  assert.equal(env.harness.calls.dispose, 1)
  assert.equal(env.harness.residentCount(), 0)
  assert.equal(env.harness.trace.at(-1), 'settled:child-1:aborted', 'the child log records an aborted turn/end')
  assert.deepEqual(await toolResult, { isError: false, value: result }, 'lead receives the typed failure, not ABORTED')
  assert.equal(env.timers.liveCount, 0)
})

test('initial: completed result passes the text through; nothing is injected into the lead', async () => {
  const env = setup()
  const { outcome, toolResult } = env.dispatched(exec => env.calls.start(exec, SPEC))
  await drain()
  env.harness.childCtl('child-1').complete(ANSWER)
  await drain()
  const result = await outcome
  assert.deepEqual(result, { ok: true, kind: 'completed', stopReason: 'completed', text: ANSWER })
  assert.deepEqual(await toolResult, { isError: false, value: result })
  assert.equal(env.harness.notices.length, 0)
  assert.equal(env.harness.calls.dispose, 0, 'natural settlement needs no dispose')
})

test('initial: non-completed stop reasons with text are never a success (§5.6)', async () => {
  const cases = [
    [{ kind: 'max-tokens' }, 'non-completed', 'max-tokens'],
    [{ kind: 'error', error: { message: 'boom', code: 'E_API', status: 503 } }, 'error', 'error'],
    [{ kind: 'aborted', reason: { kind: 'user' } }, 'non-completed', 'aborted'],
    [{ kind: 'blocked' }, 'non-completed', 'refusal'],
  ]
  for (const [reason, kind, stopReason] of cases) {
    const env = setup()
    const { outcome } = env.dispatched(exec => env.calls.start(exec, SPEC))
    await drain()
    env.harness.childCtl('child-1').streamText('partial text that looks like an answer')
    env.harness.childCtl('child-1').endTurn(reason)
    await drain()
    const result = await outcome
    assert.equal(result.ok, false, `${stopReason}: not ok`)
    assert.equal(result.kind, kind)
    assert.equal(result.stopReason, stopReason)
    assert.equal(result.text, undefined, `${stopReason}: partial text is not an answer`)
    assert.equal(result.partialText, 'partial text that looks like an answer', `${stopReason}: kept for diagnostics`)
    assert.equal(env.harness.calls.dispose, 0)
  }
})

// ---------------------------------------------------------------- continuation

async function createThread(env) {
  const first = env.calls.start(env.exec, SPEC)
  await drain()
  env.harness.childCtl('child-1').complete('first answer')
  await drain()
  assert.equal((await first).kind, 'completed')
  assert.equal(env.harness.residentCount(), 0, 'the initial epoch settled; the next message cold-resumes it')
}

test('continuation: learner Stop before acceptance sends nothing', async () => {
  const env = setup()
  env.harness.durable.add('thread-1')
  env.harness.holdStartup(true)
  const { outcome, toolResult } = env.dispatched(exec => env.calls.continue(exec, 'thread-1', CONTENT))
  await drain()
  env.stop()
  await drain()
  env.harness.holdStartup(false)
  await drain()
  assert.equal((await outcome).kind, 'cancelled')
  assert.deepEqual(await toolResult, ABORTED)
  assert.equal(env.harness.residentCount(), 0)
  assert.equal(env.calls.pendingCount, 0)
  assert.ok(!env.harness.trace.some(entry => entry.startsWith('message-accepted')), 'nothing was accepted')
})

test('continuation: learner Stop after acceptance aborts the waiter and interrupts the child', async () => {
  const env = setup()
  await createThread(env)
  const { outcome, toolResult } = env.dispatched(exec => env.calls.continue(exec, 'child-1', CONTENT))
  await drain()
  assert.equal(env.harness.calls.resume, 1, 'cold resume (manager.ts:1389)')
  assert.equal(env.harness.childCtl('child-1').running, true)

  env.stop()
  await drain()
  assert.equal(env.harness.lastDispatch.settled, true)
  assert.deepEqual(await toolResult, ABORTED)
  assert.equal((await outcome).kind, 'cancelled')
  assert.equal(env.harness.calls.interrupt, 1)
  assert.equal(env.harness.childCtl('child-1').running, false)
  assert.equal(env.calls.pendingCount, 0)
  assert.equal(env.harness.ctx.listenerCount(), 0, "'subagent/end' listener removed")
  assert.equal(env.timers.liveCount, 0)
  assert.equal(env.harness.calls.dispose, 0, 'a restored epoch exposes no handle to dispose')
})

test('KNOWN LIMITATION: a cancelled continuation still hands the lead a settled notice (manager.ts:1323)', async () => {
  const env = setup()
  await createThread(env)
  const { outcome } = env.dispatched(exec => env.calls.continue(exec, 'child-1', CONTENT))
  await drain()
  env.stop()
  await drain()
  await outcome
  assert.equal(env.harness.notices.length, 1, 'the notice exists although the waiter was aborted')
  assert.equal(env.harness.notices[0].source.kind, 'subagent-settled')
  assert.equal(env.harness.notices[0].source.stopReason, 'aborted')
  // The notice is steered into the aborted lead turn, re-targeted to next-turn
  // (agent.ts:171-174) and opens a new lead turn once the cancelled one closes (agent.ts:279-281).
  assert.equal(env.harness.lead.status, 'running', 'an idle lead is woken into a new turn')
  assert.ok(env.harness.trace.includes('lead-turn-opened-by-settlement'))
})

test('continuation: the result arrives through subagent/end; another child ending does not settle the waiter', async () => {
  const env = setup()
  env.harness.durable.add('child-1')
  const { outcome } = env.dispatched(exec => env.calls.continue(exec, 'child-1', CONTENT))
  await drain()
  env.harness.pluginEmit('subagent/end', { id: 'child-other', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'wrong thread' }] })
  await drain()
  assert.equal(env.calls.pendingCount, 1, 'waiter still pending: request/child association held')
  env.harness.childCtl('child-1').complete(ANSWER)
  await drain()
  assert.deepEqual(await outcome, { ok: true, kind: 'completed', stopReason: 'completed', text: ANSWER })
})

test('continuation: max-tokens with text is non-completed, never parsed as an answer', async () => {
  const env = setup()
  env.harness.durable.add('child-1')
  const { outcome } = env.dispatched(exec => env.calls.continue(exec, 'child-1', CONTENT))
  await drain()
  env.harness.childCtl('child-1').streamText('{"version":1,"kind":"ans')
  env.harness.childCtl('child-1').endTurn({ kind: 'max-tokens' })
  await drain()
  const result = await outcome
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'non-completed')
  assert.equal(result.stopReason, 'max-tokens')
  assert.equal(result.partialText, '{"version":1,"kind":"ans')
})

test('continuation: same thread is serial; a second message is not sent before the first settles (§7.2)', async () => {
  const env = setup()
  env.harness.durable.add('child-1')
  const a = env.calls.continue(env.exec, 'child-1', CONTENT)
  const b = env.calls.continue(env.exec, 'child-1', CONTENT)
  await drain()
  assert.equal(env.harness.calls.sendMessage, 1)
  env.harness.childCtl('child-1').complete('a')
  await drain()
  assert.equal((await a).kind, 'completed')
  assert.equal(env.harness.calls.sendMessage, 2)
  env.harness.childCtl('child-1').complete('b')
  await drain()
  assert.equal((await b).kind, 'completed')
})

test('continuation: a non-resumable thread is an error, not a cancellation (§10.2)', async () => {
  const env = setup()
  const outcome = await env.calls.continue(env.exec, 'missing-thread', CONTENT)
  assert.equal(outcome.kind, 'error')
  assert.equal(outcome.code, 'NOT_RESUMABLE')
  assert.equal(env.calls.pendingCount, 0)
  assert.equal(env.harness.ctx.listenerCount(), 0)
})

// ---------------------------------------------------------------- plugin unload

test('unload: every pending initial, continuation and queued call ends; late events start nothing (§10.3, §16.1-11)', async () => {
  const env = setup()
  env.harness.durable.add('child-2')
  const initial = env.calls.start(env.exec, SPEC)
  const continuation = env.calls.continue(env.exec, 'child-2', CONTENT)
  const queued = env.calls.continue(env.exec, 'child-2', CONTENT)
  await drain()
  assert.equal(env.harness.residentCount(), 2)
  assert.equal(env.calls.pendingCount, 2, 'initial + first continuation; the second is queued')

  await env.harness.ctx.dispose() // plugin unload

  assert.equal((await initial).kind, 'unload')
  assert.equal((await continuation).kind, 'unload')
  assert.equal((await queued).kind, 'unloaded', 'the queued call was never started; it is refused, not aborted')
  assert.equal(env.harness.calls.dispose, 1, 'the owned activation was disposed')
  assert.equal(env.harness.calls.interrupt, 1, 'the accepted continuation was interrupted')
  assert.equal(env.harness.residentCount(), 0)
  assert.equal(env.calls.pendingCount, 0)
  assert.equal(env.harness.ctx.listenerCount(), 0)
  assert.equal(env.timers.liveCount, 0)

  const sends = env.harness.calls.startActivation + env.harness.calls.sendMessage
  env.harness.pluginEmit('subagent/end', { id: 'child-2', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'late' }] })
  await drain()
  assert.equal((await env.calls.start(env.exec, SPEC)).kind, 'unloaded', 'a new call after unload is refused')
  assert.equal((await env.calls.continue(env.exec, 'child-1', CONTENT)).kind, 'unloaded')
  assert.equal(env.harness.calls.startActivation + env.harness.calls.sendMessage, sends, 'no new child after unload')
  assert.equal(env.harness.residentCount(), 0)
})

// ---------------------------------------------------------------- vendored DSH code (byte-exact copies)

test('real DSH epochStopReason + foldConsumedWork: turn/end vocabulary maps to stopReason', () => {
  const ev = (type, data) => ({ type, seq: 0, time: 0, data })
  const end = reason => [ev('turn/start', { turn: 1 }), ev('step/start', { turn: 1, step: 1 }), ev('turn/end', { turn: 1, reason })]
  const stop = events => epochStopReason(foldConsumedWork(events))
  assert.equal(stop(end({ kind: 'completed' })), 'completed')
  assert.equal(stop(end({ kind: 'max-tokens' })), 'max-tokens')
  assert.equal(stop(end({ kind: 'aborted', reason: { kind: 'parent' } })), 'aborted')
  assert.equal(stop(end({ kind: 'aborted', reason: { kind: 'user' } })), 'aborted')
  assert.equal(stop(end({ kind: 'interrupted' })), 'aborted')
  assert.equal(stop(end({ kind: 'error', error: { message: 'x', code: 'E' } })), 'error')
  assert.equal(stop(end({ kind: 'blocked' })), 'refusal')
  assert.equal(stop([]), 'completed', 'no turn at all is an empty completed epoch')
  // Cancelled before any turn opened: no turn/end exists; only the inbox record says it.
  const dropped = [ev('agent/inbox/spliced', { removedCount: 1, outcome: 'canceled', inserted: [] })]
  assert.equal(stop(dropped), 'aborted')
  // A failure recorded before the cancel still wins over the cancellation.
  assert.equal(stop([...end({ kind: 'error', error: { message: 'x', code: 'E' } }), ...dropped]), 'error')
})

test('fake agrees with the vendored DSH fold: dispose() settles the epoch as aborted with cause parent', async () => {
  const env = setup()
  const activation = await env.harness.subagents.startActivation({ ...SPEC, signal: new AbortController().signal, delivery: 'caller' })
  env.harness.childCtl('child-1').streamText('half')
  const result = await activation.dispose().then(() => activation.result)
  assert.deepEqual(result, { output: [{ type: 'text', text: 'half' }], stopReason: 'aborted' }, 'aborted AND non-empty output')
  assert.deepEqual(lastTurnEnd(env), { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } })
})

test('fake agrees with the vendored DSH fold: a user stop carries a diagnostic, a parent cancel does not', async () => {
  const env = setup()
  const activation = await env.harness.subagents.startActivation({ ...SPEC, signal: new AbortController().signal, delivery: 'caller' })
  env.harness.cancelChild('child-1', { kind: 'user' })
  const result = await activation.result
  assert.deepEqual(result, { output: [], stopReason: 'aborted', diagnostic: 'The user stopped this subagent.' })
})
