import { PRESETS } from '../config.js'
import { makeId } from '../runtime/utils.js'
import { normalizeSessionEvents } from './session-events.js'
import { findCarriedTurns } from './transcript.js'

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
        if (step === 1) await this.hideEarlier(agent.session, turn)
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

  async hideEarlier(session, turn) {
    const nodes = [...session.surface.nodes]
    const headIsSystem = nodes.length > 0 && session.eventAt(nodes[0]).type === 'system/message'
    const hideFrom = headIsSystem ? 1 : 0
    if (hideFrom >= nodes.length) return { hidden: 0 }

    // At step 1 the current user message is still claimed inbox input, so every
    // non-head surface node belongs to earlier turns (including earlier markers).
    // Unanswered turns right before this one stay visible as one big turn
    // (DESIGN §3.1): the range hides only what precedes them, and they keep
    // their place on the surface.
    // The host appends the system prompt inside the first turn, after its
    // turn/start. When that turn is carried, the head's seq is above the turn
    // start; the head is never part of the range.
    const carried = await this.carriedTurns(session, turn)
    let hideTo = nodes.length - 1
    if (carried.length > 0) {
      const carriedFrom = nodes.findIndex(
        (seq, index) => index >= hideFrom && seq > carried[0].startSeq,
      )
      // Nothing of the carried turn is on the surface (it was replaced before):
      // hide everything as if nothing were carried.
      if (carriedFrom > hideFrom) hideTo = carriedFrom - 1
      else if (carriedFrom >= 0) return { hidden: 0, carried: carried.length }
    }
    if (hideTo < hideFrom) return { hidden: 0 }

    const startSeq = nodes[hideFrom]
    const endSeq = nodes[hideTo]
    const shadowed = nodes.slice(hideFrom, hideTo + 1)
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

  /** Unreadable history falls back to hiding everything before this turn. */
  async carriedTurns(session, turn) {
    try {
      if (typeof session.readEvents !== 'function') return []
      const events = await session.readEvents()
      return findCarriedTurns(normalizeSessionEvents(events), { currentTurnId: turn })
    } catch (error) {
      this.ctx.logger?.warn?.(`study-team: could not read history for the lead (${error})`)
      return []
    }
  }
}
