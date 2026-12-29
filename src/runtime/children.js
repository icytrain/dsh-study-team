import { ChildResultError, HelperTimeoutError, StudyTeamError } from './errors.js'
import {
  abortError,
  errorText,
  isAppended,
  makeId,
  rawTextOf,
  textOf,
  throwIfAborted,
} from './utils.js'

function stopReasonOf(reason) {
  switch (reason?.kind) {
    case 'completed':
      return 'completed'
    case 'aborted':
    case 'interrupted':
      return 'aborted'
    case 'max-tokens':
      return 'max-tokens'
    case 'blocked':
      return 'refusal'
    default:
      return 'error'
  }
}

/** Shared initial/continuation lifecycle with explicit cancellation ownership. */
export class ChildRuntime {
  constructor(ctx, hooks = {}) {
    this.ctx = ctx
    this.hooks = hooks
    this.activations = new Map()
    this.waiters = new Map()
    this.folds = new Map()
    this.closed = false
  }

  assertOpen() {
    if (this.closed)
      throw new StudyTeamError('study-team child runtime is disposed', {
        code: 'RUNTIME_DISPOSED',
      })
  }

  async run(spec) {
    this.assertOpen()
    throwIfAborted(spec.signal)
    const controller = new AbortController()
    const requestId = makeId('activation')
    let timedOut = false
    let activation
    let requestDispose
    let primaryError
    const abortFromCaller = () => controller.abort(spec.signal.reason)
    if (spec.signal?.aborted) abortFromCaller()
    else spec.signal?.addEventListener('abort', abortFromCaller, { once: true })
    const timer =
      spec.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true
            controller.abort(new HelperTimeoutError(spec.label, spec.timeoutMs))
          }, spec.timeoutMs)

    try {
      activation = await this.ctx.subagents.startActivation({
        provider: 'spawn',
        label: spec.label,
        agentPreset: spec.preset,
        prompt: [{ type: 'text', text: spec.prompt }],
        parent: spec.parent,
        cwd: spec.cwd,
        signal: controller.signal,
        delivery: 'caller',
      })
      let disposePromise
      requestDispose = () => {
        if (disposePromise === undefined)
          disposePromise = Promise.resolve().then(() => activation.dispose())
        return disposePromise
      }
      const cancellation = new Promise((_, reject) => {
        const abort = () => {
          reject(controller.signal.reason ?? abortError())
          void requestDispose().catch((error) => {
            this.ctx.logger?.warn?.(
              `study-team: activation cancellation failed (${errorText(error)})`,
            )
          })
        }
        controller.signal.addEventListener('abort', abort, { once: true })
        if (controller.signal.aborted) abort()
        requestDispose.abortListener = abort
      })
      const resultPromise = Promise.race([activation.result, cancellation])
      // The consumer below is reached only after `trackChild`, so an abort that
      // lands inside that await must not surface as an unhandled rejection.
      void resultPromise.catch(() => {})
      this.assertOpen()
      const record = {
        activation,
        controller,
        parent: spec.parent,
        childId: activation.childId,
        requestDispose,
      }
      this.activations.set(requestId, record)
      await this.hooks.trackChild?.({
        parent: spec.parent,
        childId: activation.childId,
        persistent: spec.persistent === true,
      })
      const result = await resultPromise
      if (result?.stopReason !== 'completed')
        throw new ChildResultError(spec.label, result, activation.childId)
      const text = spec.preserveText === true ? rawTextOf(result.output) : textOf(result.output)
      if (text.trim().length === 0) {
        throw new ChildResultError(
          spec.label,
          {
            stopReason: 'error',
            diagnostic: 'completed without a non-empty text answer',
            output: result.output,
          },
          activation.childId,
        )
      }
      return { text, childId: activation.childId }
    } catch (error) {
      primaryError = error
      if (timedOut)
        throw new HelperTimeoutError(spec.label, spec.timeoutMs, {
          cause: error,
        })
      if (spec.signal?.aborted || this.closed) throw abortError()
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      spec.signal?.removeEventListener('abort', abortFromCaller)
      if (requestDispose?.abortListener)
        controller.signal.removeEventListener('abort', requestDispose.abortListener)
      this.activations.delete(requestId)
      if (activation !== undefined) {
        try {
          await requestDispose()
        } catch (error) {
          // Runs inside `finally`: a cleanup failure is rethrown only when the
          // activation itself did not already fail.
          // biome-ignore lint/correctness/noUnsafeFinally: intentional, see above
          if (primaryError === undefined) throw error
          this.ctx.logger?.warn?.(`study-team: activation cleanup failed (${errorText(error)})`)
        } finally {
          if (spec.persistent !== true) {
            await this.hooks.untrackChild?.({ childId: activation.childId })
          }
        }
      }
    }
  }

  async expectedTurnOf(childId) {
    const live = this.ctx.agents.get(childId)
    if (live !== undefined) {
      const boundary = this.ctx.agents.turnBoundaryOf(live.session)
      // sendMessage steers into an open turn; an idle child starts the next one.
      return boundary.openTurnStartSeq == null ? boundary.lastTurn + 1 : boundary.lastTurn
    }
    const query = this.ctx.get('sessionQuery')
    if (query === undefined) return undefined
    const snapshot = await query.readSession(childId)
    let last = 0
    let openTurn
    for (const event of snapshot.events ?? []) {
      if (event.type === 'turn/start') {
        last = Math.max(last, event.data.turn)
        openTurn = event.data.turn
      } else if (event.type === 'turn/end') {
        last = Math.max(last, event.data.turn)
        if (openTurn === event.data.turn) openTurn = undefined
      }
    }
    return openTurn ?? last + 1
  }

  async continue(spec) {
    this.assertOpen()
    throwIfAborted(spec.signal)
    if (this.waiters.has(spec.childId)) {
      throw new StudyTeamError(`executor ${spec.childId} already has a pending continuation`, {
        code: 'CHILD_BUSY',
        childId: spec.childId,
      })
    }
    await this.hooks.trackChild?.({
      parent: spec.parent,
      childId: spec.childId,
      persistent: true,
    })
    const expectedTurn = await this.expectedTurnOf(spec.childId)
    this.assertOpen()
    const requestId = makeId('continuation')
    let waiter
    const answer = new Promise((resolve, reject) => {
      waiter = {
        requestId,
        childId: spec.childId,
        parent: spec.parent,
        expectedTurn,
        accepted: false,
        interrupted: false,
        settled: false,
        resolve,
        reject,
      }
    })
    // The consumer below is reached only after `sendMessage` settles, so an abort
    // or unload inside that await must not surface as an unhandled rejection.
    void answer.catch(() => {})
    this.waiters.set(spec.childId, waiter)
    this.folds.set(spec.childId, { turn: expectedTurn, reply: '' })

    const abort = () => {
      if (waiter.accepted && !waiter.interrupted) {
        waiter.interrupted = true
        try {
          this.ctx.subagents.interrupt(spec.childId, {
            kind: 'ancestor',
            agent: spec.parent,
          })
        } catch (error) {
          this.ctx.logger?.warn?.(
            `study-team: could not interrupt ${spec.childId} (${errorText(error)})`,
          )
        }
      }
      if (!waiter.settled) this.settle(waiter, abortError())
    }
    if (spec.signal?.aborted) abort()
    else spec.signal?.addEventListener('abort', abort, { once: true })

    try {
      if (!waiter.settled) {
        try {
          await this.ctx.subagents.sendMessage(
            spec.parent,
            spec.childId,
            [{ type: 'text', text: spec.prompt }],
            { signal: spec.signal },
          )
          waiter.accepted = true
          if (spec.signal?.aborted) abort()
        } catch (error) {
          this.settle(waiter, error)
        }
      }
      return await answer
    } finally {
      spec.signal?.removeEventListener('abort', abort)
      if (this.waiters.get(spec.childId) === waiter) this.waiters.delete(spec.childId)
      if (this.folds.get(spec.childId)?.turn === waiter.expectedTurn)
        this.folds.delete(spec.childId)
    }
  }

  settle(waiter, error, value) {
    if (waiter.settled) return
    waiter.settled = true
    if (this.waiters.get(waiter.childId) === waiter) this.waiters.delete(waiter.childId)
    if (error !== undefined) waiter.reject(error)
    else waiter.resolve(value)
  }

  onSessionEvent(session, event) {
    const waiter = this.waiters.get(session.id)
    if (waiter === undefined) return
    // The child may finish its open turn before the steer is admitted, moving
    // this request to a newer turn than the one selected by expectedTurnOf().
    if (
      event.type === 'turn/start' &&
      (waiter.expectedTurn === undefined || event.data.turn >= waiter.expectedTurn)
    ) {
      waiter.expectedTurn = event.data.turn
      this.folds.set(session.id, { turn: event.data.turn, reply: '' })
      return
    }
    const expectedTurn = waiter.expectedTurn
    if (expectedTurn === undefined) return
    if (
      event.type === 'assistant/message' &&
      event.data?.turn === expectedTurn &&
      isAppended(event)
    ) {
      const fold = this.folds.get(session.id) ?? {
        turn: expectedTurn,
        reply: '',
      }
      const text = rawTextOf(event.data.message?.content)
      if (text.length > 0) fold.reply = text
      this.folds.set(session.id, fold)
      return
    }
    if (event.type !== 'turn/end' || event.data?.turn !== expectedTurn) return
    const stopReason = stopReasonOf(event.data.reason)
    const text = this.folds.get(session.id)?.reply ?? ''
    if (stopReason === 'completed' && text.trim().length > 0) {
      this.settle(waiter, undefined, { text, childId: waiter.childId })
      return
    }
    this.settle(
      waiter,
      new ChildResultError(
        'executor continuation',
        {
          stopReason,
          diagnostic:
            stopReason === 'completed' ? 'completed without a non-empty text answer' : undefined,
          output: text.length > 0 ? [{ type: 'text', text }] : [],
        },
        waiter.childId,
      ),
    )
  }

  async release(childId, parent) {
    const child = this.ctx.agents.get(childId)
    if (child !== undefined && parent !== undefined) {
      try {
        this.ctx.subagents.interrupt(childId, {
          kind: 'ancestor',
          agent: parent,
        })
      } catch {
        // The child may already be idle or leaving the registry.
      }
    }
    await this.hooks.untrackChild?.({ childId })
  }

  async dispose() {
    if (this.closed) return
    this.closed = true
    const pending = []
    for (const { controller, requestDispose } of this.activations.values()) {
      if (!controller.signal.aborted) controller.abort(abortError('study-team plugin was unloaded'))
      pending.push(requestDispose())
    }
    this.activations.clear()
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.accepted) {
        try {
          this.ctx.subagents.interrupt(waiter.childId, {
            kind: 'ancestor',
            agent: waiter.parent,
          })
        } catch {
          // Teardown continues with the remaining children.
        }
      }
      this.settle(waiter, abortError('study-team plugin was unloaded'))
    }
    this.waiters.clear()
    this.folds.clear()
    const results = await Promise.allSettled(pending)
    for (const result of results) {
      if (result.status === 'rejected') {
        this.ctx.logger?.warn?.(`study-team: child cleanup failed (${errorText(result.reason)})`)
      }
    }
  }
}
