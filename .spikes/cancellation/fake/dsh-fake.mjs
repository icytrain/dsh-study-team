// Controllable async FAKE of the DSH pieces a helper-orchestrating plugin touches.
//
// Every behavioural rule below mirrors a rule read in the installed DSH 0.3.0-rc.5
// sources (cited as `file:line`, relative to `@deepseek-ai/dsh-*/src/`). The fake
// exists so lifecycle tests can drive pending promises, event order, resume,
// dispose and errors by hand. It is a model, not proof: the cited source lines
// are the evidence; this file only reproduces them deterministically.
//
// Mirrored rules
//  R1 dsh-agent-loop/src/index.ts:413   the caller signal passed to agents.create() is detached once creation
//     dsh-subagent/src/manager.ts:1047  succeeded; the subagent manager passes `spec.signal` there, so an abort
//                                      of `spec.signal` cancels startActivation() only while it is still pending.
//  R2 dsh-subagent/src/manager.ts:1360  startActivation() returns {childId, name, messageId?, result, dispose}.
//  R3 dsh-subagent/src/activation.ts:209  result = {output, stopReason, diagnostic?}; `output` is the last
//     dsh-subagent/src/assistant-output.ts:1  non-empty assistant message regardless of stopReason; stopReason
//     dsh-subagent/src/types.ts:257   derives from the epoch's turn/end through the REAL epochStopReason()
//                                      (vendored); "a non-completed reason means output may be partial".
//  R4 dsh-subagent/src/manager.ts:1241 dispose() cancels the child with {kind:'parent'}, waits for idle, captures
//                                      the result, resolves `result`, and is memoized (manager.ts:928).
//  R5 dsh-agent-loop/src/agent.ts:189 cancel(cause) clears the inbox unless keepInbox and aborts the running
//     dsh-agent-loop/src/agent.ts:385 turn, which ends with turn/end {kind:'aborted', reason:<cause>} and commits
//                                      the streamed text as an interrupted assistant message.
//  R6 dsh-subagent/src/manager.ts:582 sendMessage() returns only the accepted message id; it delivers with
//     dsh-subagent/src/manager.ts:1370 'steer' and restores a cold target as a NEW epoch whose delivery is
//     dsh-subagent/src/manager.ts:1088 'parent' and whose `result` handle the caller never receives.
//  R7 dsh-subagent/src/manager.ts:1323 every accepted 'parent'-delivery epoch sends the parent a settled notice:
//     dsh-subagent/src/continuation-messages.ts:141  steer when the parent is running, followup (opening a new
//                                      parent turn) when it is idle. dispose() does not suppress it.
//  R8 dsh-subagent/src/manager.ts:215 interrupt() cancels the live child with {kind:'parent'} and keepInbox:true.
//  R9 dsh-tools/src/pipeline.ts:368  a started tool body is never abandoned: its promise settles before the
//                                      outcome becomes ABORTED.
// R10 dsh-doc references/practices.md:8,19  registrations are effects owned by a context; plugin unload runs the
//                                      effect disposers and removes the listeners the context registered.

import { epochStopReason } from '../vendor/dsh/lifecycle.ts'
import { foldConsumedWorkForEvent } from '../vendor/dsh/consumed-work.ts'

export class SubagentError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'SubagentError'
    this.code = code
  }
}

/** Let every already-scheduled microtask/immediate run. Not a sleep: nothing is timed. */
export const drain = async (rounds = 8) => {
  for (let index = 0; index < rounds; index++) await new Promise(resolve => setImmediate(resolve))
}

class FakeSession {
  constructor(id) {
    this.id = id
    this.events = []
    this.header = { id, origin: id === 'lead' ? undefined : 'subagent', parentSession: id === 'lead' ? undefined : 'lead' }
  }

  get seq() {
    return this.events.length
  }
}

/** One agent (the lead or a child). A turn stays pending until the test commands it or it is cancelled (R5). */
class FakeAgent {
  constructor(harness, id) {
    this.harness = harness
    this.id = id
    this.session = new FakeSession(id)
    this.ctx = { fiber: { state: 'ACTIVE' } }
    this.status = 'idle'
    this.lastTurn = 0
    this.inbox = []
    this.run = undefined // { abort, done }
    this.streaming = ''
  }

  wake(message, target = 'next-turn') {
    if (this.status === 'running') {
      // dsh-agent-loop/src/agent.ts:171-174: waking input cannot join an aborted activity.
      if (target === 'next-step' && this.run?.abort?.signal?.aborted) target = 'next-turn'
      this.inbox.push({ ...message, target })
      return
    }
    const abort = new AbortController()
    this.run = { abort, done: Promise.withResolvers() }
    this.status = 'running'
    this.lastTurn += 1
    this.harness.pluginEmit('agent/status', { agent: this, status: 'running' })
    this.record('turn/start', { turn: this.lastTurn })
    const claimed = this.inbox.splice(0).concat([{ ...message, target }])
    this.record('step/start', { turn: this.lastTurn, step: 1 })
    for (const item of claimed) {
      this.harness.pluginEmit('agent/inbox/claimed', { agent: this, message: item, turn: this.lastTurn })
    }
    abort.signal.addEventListener('abort', () => this.endTurn({ kind: 'aborted', reason: abort.signal.reason }), { once: true })
  }

  followup(message) { this.wake(message, 'next-turn') }
  steer(message) { this.wake(message, 'next-step') }

  record(type, data) {
    const event = { type, seq: this.session.events.length, time: 0, data }
    this.session.events.push(event)
    this.harness.pluginEmit('session/event', this.session, event)
    return event
  }

  endTurn(reason) {
    if (this.streaming.length > 0) {
      this.record('assistant/message', {
        turn: this.lastTurn,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: this.streaming }] },
        interrupted: reason.kind === 'aborted' ? true : undefined,
      })
      this.streaming = ''
    }
    this.record('turn/end', { turn: this.lastTurn, reason })
    this.status = 'idle'
    this.harness.pluginEmit('agent/status', { agent: this, status: 'idle' })
    const { done } = this.run
    this.run = undefined
    done.resolve()
  }

  // ---- real Agent surface used by the manager (R5) ----
  cancel(cause, { keepInbox = false } = {}) {
    if (!keepInbox && this.inbox.length > 0) {
      const removedCount = this.inbox.length
      this.inbox = []
      this.record('agent/inbox/spliced', { removedCount, outcome: 'canceled', inserted: [] })
    }
    if (this.run && !this.run.abort.signal.aborted) this.run.abort.abort(cause)
  }

  whenIdle() {
    return this.run?.done.promise ?? Promise.resolve()
  }

  // ---- test controller: nothing advances unless a test commands it ----
  get ctl() {
    const agent = this
    return {
      get running() { return agent.status === 'running' },
      get turn() { return agent.lastTurn },
      streamText(text) { agent.streaming += text },
      /** Model finished the turn; `finalText` is appended to what already streamed. */
      complete(finalText = '') { agent.streaming += finalText; agent.endTurn({ kind: 'completed' }) },
      endTurn(reason) { agent.endTurn(reason) },
    }
  }
}

export function createHarness() {
  const trace = []
  const notes = message => trace.push(message)
  const notices = [] // messages the lead received outside any tool result (R7)
  const pluginListeners = new Map()
  const effects = []
  const state = { unloaded: false, holdStartup: false, startupGate: Promise.withResolvers() }
  const resident = new Map() // childId -> activation
  const children = new Map() // childId -> FakeAgent, kept after release like a durable Session
  const durable = new Set() // child Session ids that exist on disk
  const calls = { startActivation: 0, sendMessage: 0, interrupt: 0, dispose: 0, create: 0, resume: 0 }
  let childCounter = 0

  const pluginEmit = (name, ...args) => {
    for (const listener of [...(pluginListeners.get(name) ?? [])]) listener(...args)
  }

  // Plugin context: effect-scoped registrations (R10).
  const ctx = {
    get unloaded() { return state.unloaded },
    effect(setup) {
      if (state.unloaded) throw new Error('plugin context is disposed')
      const dispose = setup()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
    on(name, listener) {
      if (state.unloaded) throw new Error('plugin context is disposed')
      if (!pluginListeners.has(name)) pluginListeners.set(name, new Set())
      pluginListeners.get(name).add(listener)
      return () => pluginListeners.get(name)?.delete(listener)
    },
    listenerCount(name) {
      return name === undefined
        ? [...pluginListeners.values()].reduce((sum, set) => sum + set.size, 0)
        : pluginListeners.get(name)?.size ?? 0
    },
    /** Plugin unload: run effect disposers LIFO, then drop every listener this context registered. */
    async dispose() {
      state.unloaded = true
      for (const dispose of effects.reverse()) await dispose()
      effects.length = 0
      pluginListeners.clear()
      notes('plugin-unloaded')
    },
  }

  const harness = { ctx, pluginEmit, notices, trace, notes, state, calls, resident, durable }
  harness.lead = new FakeAgent(harness, 'lead')

  // ---- result capture (R3): the REAL stop-reason fold over the epoch's own events ----
  const endingDiagnostic = ending => {
    if (ending?.kind === 'error') return `Subagent failure (code: ${ending.error.code})`
    if (ending?.kind === 'aborted' && ending.reason.kind === 'user') return 'The user stopped this subagent.'
    return undefined
  }
  const captureLocalResult = activation => {
    const output = activation.messages.at(-1) ?? []
    const work = activation.work ?? { droppedUnrun: false }
    const stopReason = epochStopReason(work)
    const diagnostic = endingDiagnostic(work.end?.data.reason)
    return diagnostic === undefined ? { output, stopReason } : { output, stopReason, diagnostic }
  }
  const fold = (activation, event) => {
    if (event.type === 'assistant/message' && event.data.message.content.length > 0) activation.messages.push(event.data.message.content)
    activation.work = foldConsumedWorkForEvent(activation.work, event)
  }

  const notifySettlement = (activation, result) => {
    const message = {
      id: `notice-${notices.length + 1}`,
      source: { kind: 'subagent-settled', form: 'notice', stopReason: result.stopReason, senderSessionId: activation.childId },
      content: [{ type: 'text', text: `Background subagent ${activation.childId} ${result.stopReason === 'completed' ? 'finished' : 'was stopped'}.` },
        ...result.output],
    }
    if (harness.lead.status === 'idle') {
      harness.lead.followup(message)
      notes(`lead-turn-opened-by-settlement:${result.stopReason}`)
    } else {
      harness.lead.steer(message)
      notes(`lead-steered-by-settlement:${result.stopReason}`)
    }
    notices.push(message)
  }

  const finishDisposal = async (activation, stop) => {
    if (stop) {
      activation.child.cancel({ kind: 'parent' })
      await activation.child.whenIdle()
    }
    const result = captureLocalResult(activation)
    resident.delete(activation.childId)
    harness.pluginEmit('subagent/end', {
      id: activation.childId, runId: activation.runId, stopReason: result.stopReason,
      lastAssistantMessage: result.output.length === 0 ? undefined : result.output,
    })
    if (activation.accepted && activation.delivery === 'parent') notifySettlement(activation, result)
    activation.result.resolve(result)
    notes(`settled:${activation.childId}:${result.stopReason}`)
  }
  const close = (activation, stop) => {
    if (activation.closing) return activation.closing
    activation.closing = finishDisposal(activation, stop)
    return activation.closing
  }
  const watch = activation => {
    void (async () => {
      await activation.child.whenIdle()
      if (activation.closing || activation.child.inbox.length > 0) return
      close(activation, false)
    })()
  }
  const gate = async signal => {
    if (state.holdStartup) await state.startupGate.promise
    signal.throwIfAborted()
  }
  const newActivation = (childId, delivery, create) => {
    calls[create ? 'create' : 'resume'] += 1
    durable.add(childId)
    const activation = {
      childId, child: undefined, delivery, accepted: false, closing: undefined, watchStarted: false,
      runId: `run-${childId}-${calls.create + calls.resume}`, result: Promise.withResolvers(), messages: [], work: undefined,
    }
    const child = new FakeAgent({ ...harness, pluginEmit: (name, ...args) => {
      if (name === 'session/event') fold(activation, args[1])
      pluginEmit(name, ...args)
    } }, childId)
    activation.child = child
    resident.set(childId, activation)
    children.set(childId, child)
    return activation
  }
  const receipt = activation => ({
    childId: activation.childId,
    name: `agent-${activation.childId}`,
    messageId: activation.messageId,
    result: activation.result.promise,
    dispose: () => { calls.dispose += 1; return close(activation, true) }, // R4
  })

  const subagents = {
    // R1, R2
    async startActivation(spec) {
      calls.startActivation += 1
      notes('startActivation')
      spec.signal.throwIfAborted()
      await gate(spec.signal)
      const childId = `child-${++childCounter}`
      const activation = newActivation(childId, spec.delivery ?? 'parent', true)
      pluginEmit('subagent/start', { id: childId, runId: activation.runId })
      activation.messageId = `msg-${childId}`
      activation.child.followup({ id: activation.messageId, content: spec.prompt })
      activation.accepted = true
      watch(activation)
      notes(`activation-returned:${childId}`)
      return receipt(activation)
    },
    // R6
    async sendMessage(sender, targetId, content, { signal }) {
      calls.sendMessage += 1
      notes('sendMessage')
      signal.throwIfAborted()
      await gate(signal)
      let activation = resident.get(targetId)
      if (activation?.closing) {
        await Promise.allSettled([activation.closing])
        activation = undefined
      }
      if (!activation) {
        if (!durable.has(targetId)) throw new SubagentError(`subagent "${targetId}" is unavailable`, 'NOT_RESUMABLE')
        activation = newActivation(targetId, 'parent', false)
        activation.accepted = true
      }
      const message = { id: `msg-${targetId}-${calls.sendMessage}`, content }
      activation.child.steer(message)
      if (!activation.watchStarted) {
        activation.watchStarted = true
        watch(activation)
      }
      notes(`message-accepted:${message.id}`)
      return message.id
    },
    // R8
    interrupt(targetSessionId, authority) {
      calls.interrupt += 1
      notes(`interrupt:${authority.kind}`)
      const activation = resident.get(targetSessionId)
      if (!activation || activation.closing) return
      activation.child.cancel({ kind: authority.kind === 'user' ? 'user' : 'parent' }, { keepInbox: true })
    },
  }

  Object.assign(harness, {
    subagents,
    child: id => resident.get(id)?.child.ctl,
    /** Durable view: the child's committed events, readable after its activation was released. */
    childEvents: id => children.get(id)?.session.events ?? [],
    childCtl: id => children.get(id)?.ctl,
    /** Cancel a durable child directly, the way `interrupt()` or another ancestor would. */
    cancelChild: (id, cause) => children.get(id)?.cancel(cause),
    residentCount: () => resident.size,
    holdStartup(hold) {
      state.holdStartup = hold
      if (!hold) state.startupGate.resolve()
    },
    /** The learner clicks Stop: the lead's running turn signal aborts with cause {kind:'user'}. */
    learnerStops() { harness.lead.cancel({ kind: 'user' }); notes('learner-stop') },
  })
  return harness
}

/** Model of dsh-tools pipeline.dispatchToolBody (R9): the lead is running for the body; the body settles first. */
export async function dispatchTool(harness, signal, body) {
  const record = { settled: false, result: undefined }
  harness.lastDispatch = record
  const lead = harness.lead
  lead.run = { abort: { signal }, done: Promise.withResolvers() }
  lead.status = 'running'
  try {
    const value = await body({ signal, agent: lead })
    record.settled = true
    record.result = signal.aborted ? { isError: true, error: { info: { code: 'ABORTED' } } } : { isError: false, value }
  } catch (error) {
    record.settled = true
    const cancelled = signal.aborted && (error === signal.reason || error?.name === 'AbortError')
    record.result = cancelled
      ? { isError: true, error: { info: { code: 'ABORTED' } } }
      : { isError: true, error: { message: String(error?.message ?? error) } }
  } finally {
    lead.status = 'idle'
    lead.record('turn/end', { turn: lead.lastTurn, reason: signal.aborted ? { kind: 'aborted', reason: signal.reason } : { kind: 'completed' } })
    lead.run = undefined
    // dsh-agent-loop/src/agent.ts:279-281: a wake latched during the aborted turn opens the next one.
    if (lead.inbox.length > 0) {
      lead.wake(lead.inbox.shift())
      harness.notes('lead-turn-opened-by-settlement')
    }
  }
  return record.result
}
