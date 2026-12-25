// Spike runtime under test: ONE owner for every pending helper call.
//
// Purpose (V2_DESIGN §6.3, §6.4, §7.2, §10): establish the shape of a runtime
// whose pending operations are all ended by (a) the lead tool's `exec.signal`,
// (b) a helper timeout, (c) plugin unload, leaving no waiter, timer, listener or
// running child behind, and whose only success gate is `stopReason === 'completed'`.
//
// DSH facts this runtime relies on (citations in fake/dsh-fake.mjs, rules R1-R10):
//  - `exec.signal` is the lead turn's cancel signal (dsh-agent-loop/src/agent.ts:573).
//  - `startActivation(spec.signal)` cancels STARTUP only; afterwards the plugin
//    must call `activation.dispose()` itself (R1, R4).
//  - `sendMessage(..., { signal })` cancels before inbox acceptance only; the
//    continuation result arrives through `subagent/end` (R6).
//  - a started tool body must settle by itself; DSH never abandons it (R9).

export class HelperCalls {
  #ctx
  #subagents
  #timers
  #timeoutMs
  #pending = new Map() // op id -> op
  #serial = new Map() // childId -> tail of the per-thread queue (§7.2)
  #unloaded = false
  #nextId = 1
  teardownFailures = []

  constructor(ctx, subagents, { timers = realTimers(), timeoutMs = 300_000 } = {}) {
    this.#ctx = ctx
    this.#subagents = subagents
    this.#timers = timers
    this.#timeoutMs = timeoutMs
    // Plugin unload cleanup (§10.3): timers, waiters, pending activations,
    // continuations and listeners all hang off this one effect.
    ctx.effect(() => () => this.#disposeAll())
  }

  get pendingCount() { return this.#pending.size }
  get unloaded() { return this.#unloaded }

  /** Initial activation of a helper. Always resolves to an Outcome; never rejects for a cancellation. */
  start(exec, spec) {
    const op = this.#begin(exec, { kind: 'initial', childId: spec.childId }, spec.timeoutMs ?? this.#timeoutMs)
    if (!op) return Promise.resolve(this.#refusal(exec))
    return this.#run(op, async () => {
      let activation
      try {
        // `delivery: 'caller'`: no settlement notice is injected into the lead
        // (dsh-subagent/src/manager.ts:1324); the result travels only through here.
        activation = await this.#subagents.startActivation({ ...spec, signal: op.signal, delivery: 'caller' })
      } catch (error) {
        throw this.#isAbort(error, op) ? op.abortError() : error
      }
      op.activation = activation
      op.childId = activation.childId
      // DSH has now detached spec.signal (R1): the plugin owns cancellation.
      if (op.signal.aborted) {
        this.#cancelOwned(op)
        throw op.abortError()
      }
      activation.result.catch(() => undefined) // an unload may stop listening first
      return await activation.result
    })
  }

  /** Continuation of an existing thread; strictly serial per child (§7.2). */
  continue(exec, childId, content) {
    const previous = this.#serial.get(childId) ?? Promise.resolve()
    const tail = previous.then(() => {
      const op = this.#begin(exec, { kind: 'continuation', childId }, this.#timeoutMs)
      if (!op) return Promise.resolve(this.#refusal(exec))
      return this.#run(op, async () => {
        let settle
        const arrived = new Promise(resolve => { settle = resolve })
        // Listen BEFORE sending: the epoch may end right after acceptance (R6).
        op.cleanup.push(this.#ctx.on('subagent/end', info => {
          if (info.id !== childId) return // another child's epoch: not this request
          settle({ output: info.lastAssistantMessage ?? [], stopReason: info.stopReason })
        }))
        try {
          op.messageId = await this.#subagents.sendMessage(exec.agent, childId, content, { signal: op.signal })
        } catch (error) {
          throw this.#isAbort(error, op) ? op.abortError() : error
        }
        return await arrived
      })
    })
    this.#serial.set(childId, tail)
    void tail.then(() => { if (this.#serial.get(childId) === tail) this.#serial.delete(childId) })
    return tail
  }

  // ------------------------------------------------------------------ internals

  #begin(exec, meta, timeoutMs) {
    if (this.#unloaded) return undefined
    if (exec.signal.aborted) return undefined
    const controller = new AbortController()
    const op = {
      id: this.#nextId++, ...meta, lead: exec.agent, controller, signal: controller.signal, cause: undefined,
      cleanup: [], activation: undefined, messageId: undefined, ownedDisposal: undefined,
      abortError: () => Object.assign(new Error(`helper call ended (${op.cause?.kind})`), { name: 'AbortError', cause: op.cause }),
    }
    const abort = cause => {
      if (controller.signal.aborted) return
      op.cause = cause
      controller.abort(cause)
    }
    const onExecAbort = () => abort({ kind: 'exec', lead: exec.signal.reason })
    exec.signal.addEventListener('abort', onExecAbort, { once: true })
    op.cleanup.push(() => exec.signal.removeEventListener('abort', onExecAbort))
    if (timeoutMs !== undefined && timeoutMs !== null) {
      const handle = this.#timers.set(() => abort({ kind: 'timeout' }), timeoutMs)
      op.cleanup.push(() => this.#timers.clear(handle))
    }
    controller.signal.addEventListener('abort', () => this.#cancelOwned(op), { once: true })
    this.#pending.set(op.id, op)
    return op
  }

  /** End the child work an aborted operation owns (§10.1). */
  #cancelOwned(op) {
    if (op.activation) {
      // dispose() is memoized by DSH and stops the child with cause {kind:'parent'} (R4).
      op.ownedDisposal = Promise.resolve(op.activation.dispose()).catch(error => {
        this.teardownFailures.push({ op: op.id, error: String(error?.message ?? error) })
      })
    } else if (op.kind === 'continuation' && op.messageId !== undefined) {
      // A restored epoch exposes no handle: interrupt leaves it to settle by itself (R8).
      this.#subagents.interrupt(op.childId, { kind: 'ancestor', agent: op.lead })
    }
  }

  async #run(op, body) {
    const aborted = new Promise(resolve => op.signal.addEventListener('abort', () => resolve(Symbol.for('aborted')), { once: true }))
    try {
      if (op.signal.aborted) throw op.abortError()
      // Race the wait against our own abort so the tool body settles promptly even
      // if the child is slow to quiesce (R9); disposal keeps running on its own.
      const result = await Promise.race([body(), aborted])
      if (result === Symbol.for('aborted') || op.signal.aborted) throw op.abortError()
      if (result.stopReason !== 'completed') {
        // Non-completed with text (§5.6): the text is partial; never a success.
        // §10.2: model/network failure and other non-completed reasons are told apart.
        return outcome({
          ok: false,
          kind: result.stopReason === 'error' ? 'error' : 'non-completed',
          stopReason: result.stopReason,
          partialText: textOf(result.output),
          diagnostic: result.diagnostic,
        })
      }
      return outcome({ ok: true, kind: 'completed', stopReason: 'completed', text: textOf(result.output) })
    } catch (error) {
      if (op.signal.aborted || error?.name === 'AbortError') {
        const cause = op.cause ?? { kind: 'exec', lead: error?.cause?.lead }
        return outcome({
          ok: false, kind: cause.kind === 'timeout' ? 'timeout' : cause.kind === 'unload' ? 'unload' : 'cancelled',
          stopReason: 'aborted', leadCause: cause.lead?.kind, error: error === op.signal.reason ? undefined : String(error?.message ?? error),
        })
      }
      return outcome({ ok: false, kind: 'error', error: String(error?.message ?? error), code: error?.code })
    } finally {
      for (const undo of op.cleanup.splice(0)) undo()
      this.#pending.delete(op.id)
    }
  }

  #isAbort(error, op) {
    return op.signal.aborted && (error === op.signal.reason || error?.name === 'AbortError')
  }

  #refusal(exec) {
    return this.#unloaded
      ? outcome({ ok: false, kind: 'unloaded', error: 'plugin is unloaded; no helper call was started' })
      : outcome({ ok: false, kind: 'cancelled', leadCause: exec.signal.reason?.kind, error: 'lead turn already cancelled; no helper call was started' })
  }

  /** Plugin unload (§10.3): abort every pending operation, await child quiescence, drop listeners and timers. */
  #disposeAll() {
    this.#unloaded = true
    const disposals = []
    for (const op of [...this.#pending.values()]) {
      op.cause = { kind: 'unload' }
      op.controller.abort(op.cause)
      if (op.ownedDisposal) disposals.push(op.ownedDisposal)
    }
    return Promise.all(disposals).then(() => undefined)
  }
}

const textOf = blocks => (blocks ?? []).filter(block => block.type === 'text').map(block => block.text).join('')

function outcome(value) {
  return value
}

export function realTimers() {
  return {
    set: (callback, delay) => setTimeout(callback, delay),
    clear: handle => clearTimeout(handle),
  }
}

/** Hand-driven timers: a test fires them explicitly; nothing is ever scheduled on the clock. */
export function manualTimers() {
  const timers = new Map()
  let next = 1
  return {
    set(callback, delay) { const id = next++; timers.set(id, { callback, delay, fired: false }); return id },
    clear(handle) { timers.delete(handle) },
    fire(handle) { const timer = timers.get(handle); if (timer && !timer.fired) { timer.fired = true; timer.callback() } },
    fireAll() { for (const id of [...timers.keys()]) this.fire(id) },
    get liveCount() { return timers.size },
    get delays() { return [...timers.values()].map(timer => timer.delay) },
  }
}
