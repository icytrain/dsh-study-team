import { PRESETS } from '../config.js'
import { makeId } from '../runtime/utils.js'

/**
 * Hide earlier turns from the lead's model surface without deleting their log.
 * Runs before compaction at each turn's first pre-step.
 */
export class HistoryReset {
  constructor(ctx, { ownsChild } = {}) {
    this.ctx = ctx
    this.ownsChild = ownsChild ?? (() => false)
    ctx.on(
      'agent/pre-step',
      async ({ agent, messages, step, turn }, next) => {
        if (!this.isLead(agent.session)) return next()
        const remaining = messages.filter((message) => {
          const source = message.source
          // Continuations settle as subagent-settled; one-shot helpers can instead
          // deliver their internal result as agent-message. Neither is learner input.
          const internal = source?.kind === 'subagent-settled' || source?.kind === 'agent-message'
          return !internal || !this.ownsChild(agent.id, source.senderSessionId)
        })
        // Internal helper notices can wake an otherwise empty turn. Entering with
        // no messages closes it as completed without a model call; reject would
        // misreport that quiet cleanup as a blocked learner turn.
        if (step === 1 && remaining.length === 0 && messages.length > 0)
          return { kind: 'enter', messages: [] }
        if (step === 1) this.hideEarlier(agent.session, turn, step)
        const decision = await next()
        return remaining.length === messages.length ||
          decision.kind !== 'enter' ||
          decision.messages.length === 0
          ? decision
          : { ...decision, messages: remaining }
      },
      { prepend: true },
    )
  }

  isLead(session) {
    try {
      return this.ctx.get('agentPresets')?.presetForSession(session) === PRESETS.lead
    } catch {
      return false
    }
  }

  hideEarlier(session, _turn, _step) {
    const nodes = [...session.surface.nodes]
    const headIsSystem = nodes.length > 0 && session.eventAt(nodes[0]).type === 'system/message'
    const hideFrom = headIsSystem ? 1 : 0
    if (hideFrom >= nodes.length) return { hidden: 0 }

    const startSeq = nodes[hideFrom]
    const endSeq = nodes[nodes.length - 1]
    const shadowed = nodes.slice(hideFrom)
    // At step 1 the current user message is still claimed inbox input, so every
    // non-head surface node belongs to earlier turns (including earlier markers).
    const event = session.append(
      'user/message',
      {
        id: makeId('study-team-history-reset'),
        role: 'user',
        content: [
          {
            type: 'text',
            text: '[study-team] Earlier turns are hidden from this lead turn. Use ask_summarizer for earlier history.',
          },
        ],
        source: { kind: 'study-team-history-reset' },
      },
      {
        surfaceOp: { op: 'replace', startSeq, endSeq },
        sourceEventSeqs: shadowed,
      },
    )
    return { hidden: shadowed.length, startSeq, endSeq, eventSeq: event.seq }
  }
}
