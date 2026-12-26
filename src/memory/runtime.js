import path from 'node:path'

import { LABELS, PRESETS } from '../config.js'
import { abortError, errorText, textOf, workingDirectoryOf } from '../runtime/utils.js'
import { addAborted, listPending, settle } from './state.js'

function appended(event) {
  return event.surfaceOp === undefined || event.surfaceOp === 'append'
}

function workspaceKey(workspace) {
  return path.resolve(workspace)
}

/** Workspace-serialized incremental memory with persistent aborted-message state. */
export class MemoryRuntime {
  constructor({ ctx, children, config }) {
    this.ctx = ctx
    this.children = children
    this.config = config
    this.turns = new Map()
    this.queues = new Map()
    this.leadOperations = new Map()
    this.closed = false
  }

  isLead(session) {
    try {
      return this.ctx.get('agentPresets')?.presetForSession(session) === PRESETS.lead
    } catch {
      return false
    }
  }

  trackLeadOperation(key, operation) {
    const previous = this.leadOperations.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(operation)
    const tail = run.catch(() => {})
    this.leadOperations.set(key, tail)
    void tail.finally(() => {
      if (this.leadOperations.get(key) === tail) this.leadOperations.delete(key)
    })
    return run
  }

  enqueue(workspace, operation) {
    const key = workspaceKey(workspace)
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(operation)
    const tail = run.catch((error) => {
      this.ctx.logger?.warn?.(`study-team: memory maintenance failed (${errorText(error)})`)
    })
    this.queues.set(key, tail)
    void tail.finally(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key)
    })
    return tail
  }

  onSessionEvent(session, event) {
    if (this.closed || !this.isLead(session)) return
    if (event.type === 'turn/start') {
      const agent = this.ctx.agents.get(session.id)
      const workspace =
        agent === undefined
          ? (session.header?.cwd ?? process.cwd())
          : workingDirectoryOf(this.ctx, agent)
      this.turns.set(session.id, {
        turn: event.data.turn,
        workspace,
        prompts: [],
        reply: '',
      })
      return
    }
    const fold = this.turns.get(session.id)
    if (fold === undefined) return
    if (event.type === 'user/message' && appended(event) && event.data?.source?.kind === 'user') {
      const text = textOf(event.data.content)
      if (text.length > 0) {
        fold.prompts.push({
          id: event.data.id ?? null,
          text,
          at: typeof event.time === 'number' ? event.time : null,
        })
      }
      return
    }
    if (event.type === 'assistant/message' && appended(event) && event.data?.turn === fold.turn) {
      const text = textOf(event.data.message?.content)
      if (text.length > 0) fold.reply = text
      return
    }
    if (event.type !== 'turn/end' || event.data?.turn !== fold.turn) return
    this.turns.delete(session.id)
    const kind = event.data.reason?.kind
    if (kind === 'aborted' || kind === 'interrupted') {
      void this.persistAborted(session.id, fold).catch((error) => {
        this.ctx.logger?.warn?.(
          `study-team: could not persist aborted learner message (${errorText(error)})`,
        )
      })
      return
    }
    if (kind !== 'completed' || fold.prompts.length === 0 || fold.reply.length === 0) return
    const agent = this.ctx.agents.get(session.id)
    if (agent === undefined || agent.session.id !== session.id) return
    this.schedule(agent, fold)
  }

  persistAborted(leadSessionId, fold) {
    const key = `${leadSessionId}\u0000${workspaceKey(fold.workspace)}`
    return this.trackLeadOperation(key, async () => {
      for (const prompt of fold.prompts) {
        await addAborted({
          leadSessionId,
          workspace: fold.workspace,
          turnId: String(fold.turn),
          messageId: prompt.id,
          text: prompt.text,
          at: prompt.at,
        })
      }
    })
  }

  schedule(parent, fold) {
    const leadKey = `${parent.id}\u0000${workspaceKey(fold.workspace)}`
    const priorOperations = this.leadOperations.get(leadKey) ?? Promise.resolve()
    return this.enqueue(fold.workspace, async () => {
      if (this.closed) return
      await priorOperations
      const pending = await listPending({
        leadSessionId: parent.id,
        workspace: fold.workspace,
      })
      const included = pending.filter((entry) => {
        const turn = Number(entry.turnId)
        return Number.isFinite(turn) ? turn < fold.turn : (entry.at ?? 0) <= Date.now()
      })
      const sections = [
        'A study turn just completed. Fold only this incremental evidence into the current memory files.',
        '',
      ]
      if (included.length > 0) {
        sections.push(
          'Earlier learner messages from aborted turns (no assistant answer was delivered):',
        )
        for (const entry of included) sections.push(`- [${entry.id}] ${entry.text}`)
        sections.push('')
      }
      sections.push('Current turn learner messages:')
      for (const prompt of fold.prompts) sections.push(prompt.text)
      sections.push('', 'Final reply delivered in the current turn:', fold.reply)
      const result = await this.children.run({
        preset: PRESETS.memory,
        label: LABELS.memory,
        prompt: sections.join('\n'),
        parent,
        cwd: fold.workspace,
        signal: new AbortController().signal,
        timeoutMs: this.config.memoryTimeoutMs,
      })
      if (result.text.startsWith('MEMORY_UPDATE_FAILED')) {
        throw new Error(`memory agent reported an update failure: ${result.text}`)
      }
      if (included.length > 0) {
        await settle({
          leadSessionId: parent.id,
          workspace: fold.workspace,
          ids: included.map((entry) => entry.id),
        })
      }
    })
  }

  async waitForReads(workspace, signal) {
    const tail = this.queues.get(workspaceKey(workspace))
    if (tail === undefined) return
    if (signal?.aborted) throw abortError()
    if (signal === undefined) return tail
    let listener
    const cancelled = new Promise((_, reject) => {
      listener = () => reject(abortError())
      signal.addEventListener('abort', listener, { once: true })
    })
    try {
      await Promise.race([tail, cancelled])
    } finally {
      signal.removeEventListener('abort', listener)
    }
  }

  async dispose() {
    this.closed = true
    this.turns.clear()
    const pending = [...this.queues.values(), ...this.leadOperations.values()]
    await Promise.allSettled(pending)
  }
}
