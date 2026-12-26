import { StudyTeamError } from '../runtime/errors.js'
import { makeId, throwIfAborted } from '../runtime/utils.js'

function recordKey(agentId, turn) {
  return `${agentId}\u0000${turn}`
}

/** Deliver one executor result as the lead turn's formal closing assistant message. */
export class ExecutorDelivery {
  constructor(ctx, { deferPreStep = false } = {}) {
    this.ctx = ctx
    this.records = new Map()
    this.preStepRegistered = false
    this.closed = false

    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (!signal.aborted) await this.finalize(agent, turn)
    })
    if (!deferPreStep) this.registerPreStep(ctx)
    ctx.on('tools/result', (exec, result) => {
      const agent = exec.agent
      if (agent === undefined || exec.name !== 'ask_executor') return
      for (const record of this.records.values()) {
        if (
          record.agent.id === agent.id &&
          record.callId === exec.callId &&
          (result.isError || result.concludesTurn !== true)
        ) {
          this.records.delete(recordKey(record.agent.id, record.turn))
        }
      }
    })
  }

  registerPreStep(ctx) {
    if (this.closed || this.preStepRegistered) return
    this.preStepRegistered = true
    // Next-step input skips turn-stopping. Close through a model-less step here;
    // defer real learner steering, but never requeue helper/runtime notifications.
    ctx.on(
      'agent/pre-step',
      async ({ agent, turn, signal }, next) => {
        const decision = await next()
        if (signal.aborted || decision.kind !== 'enter' || !this.hasDelivery(agent, turn))
          return decision
        await this.finalize(agent, turn)
        for (const message of decision.messages) {
          if (message.source.kind === 'user') agent.followup(message)
        }
        return { ...decision, messages: [] }
      },
      { prepend: true },
    )
  }

  async schedule(exec, result) {
    if (this.closed)
      throw new StudyTeamError('study-team executor delivery is disposed', {
        code: 'RUNTIME_DISPOSED',
      })
    const agent = exec.agent
    if (agent === undefined)
      throw new StudyTeamError('executor delivery needs a calling lead agent', {
        code: 'MISSING_LEAD',
      })
    throwIfAborted(exec.signal)
    const events = await agent.session.readEvents()
    throwIfAborted(exec.signal)
    let call
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event.type === 'tool/call' && event.data?.callId === exec.callId) {
        call = event
        break
      }
    }
    if (call === undefined) {
      throw new StudyTeamError('could not locate the ask_executor call in the lead Session', {
        code: 'EXECUTOR_CALL_NOT_FOUND',
      })
    }
    const { turn, step } = call.data
    const key = recordKey(agent.id, turn)
    if (this.records.has(key)) {
      throw new StudyTeamError('only one executor answer may be delivered in a learner turn', {
        code: 'MULTIPLE_EXECUTOR_ANSWERS',
        childId: result.entry.childId,
      })
    }
    const source = result.source
    if (source?.kind !== 'model' || !source.provider || !source.model) {
      throw new StudyTeamError('executor answer is missing model source metadata', {
        code: 'EXECUTOR_SOURCE_MISSING',
      })
    }
    this.records.set(key, {
      agent,
      turn,
      step,
      callId: exec.callId,
      text: result.text,
      source: { kind: 'model', provider: source.provider, model: source.model },
      status: 'pending',
    })
    try {
      throwIfAborted(exec.signal)
      exec.concludeTurn()
    } catch (error) {
      this.records.delete(key)
      throw error
    }
  }

  async finalize(agent, turn) {
    if (this.closed) return
    const key = recordKey(agent.id, turn)
    const record = this.records.get(key)
    if (
      record === undefined ||
      record.status !== 'pending' ||
      record.agent.session !== agent.session
    )
      return
    record.status = 'finalizing'
    try {
      const step = record.step + 1
      agent.session.append([
        ['step/start', { turn: record.turn, step }],
        [
          'assistant/message',
          {
            turn: record.turn,
            step,
            message: {
              id: makeId('study-executor-final'),
              role: 'assistant',
              content: [{ type: 'text', text: record.text }],
              source: record.source,
            },
            stream: [],
          },
          { surfaceOp: 'append' },
        ],
        ['step/end', { turn: record.turn, step }],
      ])
      record.status = 'delivered'
    } catch (error) {
      record.status = 'pending'
      throw error
    }
  }

  hasDelivery(agent, turn) {
    const record = this.records.get(recordKey(agent.id, turn))
    return (
      record !== undefined &&
      ['pending', 'delivered'].includes(record.status) &&
      record.agent.session === agent.session
    )
  }

  onSessionEvent(session, event) {
    if (event.type === 'turn/end') this.records.delete(recordKey(session.id, event.data.turn))
  }

  dispose() {
    this.closed = true
    this.records.clear()
  }
}
