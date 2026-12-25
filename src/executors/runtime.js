import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { LABELS, PRESETS } from '../config.js'
import { createExecutorRegistry } from './registry.js'
import {
  applyExecutorResult,
  buildSupplement,
  createContextState,
  recordSupplement,
} from './protocol.js'
import { isAbortError, isSessionUnavailableError, StudyTeamError } from '../runtime/errors.js'
import { errorText, threadNameOf, workingDirectoryOf } from '../runtime/utils.js'

async function canonical(directory) {
  const resolved = path.resolve(directory)
  try { return await realpath(resolved) } catch { return resolved }
}

function queueKey(leadId, workspace, thread) {
  return `${leadId}\u0000${workspace}\u0000${thread}`
}

function withRuntimeScope(prompt, { workspace, scratchDir }) {
  return [
    prompt,
    '',
    'Runtime file scope (follow the executor system prompt):',
    `Workspace: ${workspace}`,
    `Your scratch directory: ${scratchDir}`,
    `UV_CACHE_DIR: ${path.join(workspace, '.study-scratch', 'uv-cache')}`,
  ].join('\n')
}

/** Persistent executor routing plus the strict answer/context loop. */
export class ExecutorRuntime {
  constructor({ ctx, children, broker, config }) {
    this.ctx = ctx
    this.children = children
    this.broker = broker
    this.config = config
    this.registries = new Map()
    this.queues = new Map()
    this.catalogValidated = new Set()
  }

  async workspaceOf(agent) {
    return canonical(workingDirectoryOf(this.ctx, agent))
  }

  registryFor(workspace) {
    let registry = this.registries.get(workspace)
    if (registry === undefined) {
      registry = createExecutorRegistry({ workspace, maxActivePerLead: this.config.executorPoolSize })
      this.registries.set(workspace, registry)
    }
    return registry
  }

  enqueue(key, task) {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    const tail = run.catch(() => {})
    this.queues.set(key, tail)
    void tail.finally(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key)
    })
    return run
  }

  async ask(agent, args, signal) {
    const brief = String(args.brief ?? '').trim()
    const thread = threadNameOf(args.executor)
    if (brief.length === 0) throw new StudyTeamError('ask_executor needs a non-empty brief', { code: 'EMPTY_BRIEF' })
    if (thread === undefined) throw new StudyTeamError('ask_executor needs a valid thread name', { code: 'INVALID_THREAD' })
    const workspace = await this.workspaceOf(agent)
    return this.enqueue(queueKey(agent.id, workspace, thread), async () => {
      const registry = this.registryFor(workspace)
      const existing = await registry.getActive({ leadSessionId: agent.id, thread })
      if (existing !== null) {
        await this.validateExisting(agent, existing, workspace, signal)
        await registry.touch({ id: existing.id }).catch(() => null)
      }
      if (existing === null) return this.startNew({ agent, registry, workspace, thread, brief, signal })
      try {
        return await this.runProtocol({ agent, registry, entry: existing, brief, signal, route: 'continued' })
      } catch (error) {
        if (isSessionUnavailableError(error)) return this.unavailable(existing, errorText(error))
        throw error
      }
    })
  }

  async validateExisting(agent, entry, workspace, signal) {
    if (!this.catalogValidated.has(entry.id)) {
      const rows = await this.ctx.subagents.listDescendants(agent.session.id, signal)
      const row = rows.find(candidate => candidate.kind === 'child' && candidate.id === entry.childId)
      if (row === undefined || row.mode !== 'continuable') return this.unavailable(entry, 'child is missing or not continuable')
      if (row.label !== `${LABELS.executorPrefix}: ${entry.thread}`) {
        return this.unavailable(entry, 'child label does not match the registered thread')
      }
      this.catalogValidated.add(entry.id)
    }
    let snapshot
    try {
      snapshot = await this.ctx.sessionQuery.readSession(entry.childId)
    } catch (error) {
      if (isSessionUnavailableError(error)) return this.unavailable(entry, errorText(error))
      throw error
    }
    if (snapshot.session.agentPreset !== PRESETS.executor) {
      return this.unavailable(entry, 'child preset is not study-executor')
    }
    const childWorkspace = await canonical(snapshot.session.cwd ?? workspace)
    if (childWorkspace !== workspace) return this.unavailable(entry, 'child working directory differs from the registry')
    return snapshot.session
  }

  async unavailable(entry, reason) {
    await this.registryFor(entry.workspace).markUnavailable({ id: entry.id, reason })
    await this.children.release(entry.childId, this.ctx.agents.get(entry.leadSessionId)).catch(() => {})
    throw new StudyTeamError(
      `Executor thread "${entry.thread}" could not be resumed: ${reason}. `
      + 'It was removed from the active list; its Session remains on disk. '
      + 'Call ask_executor again with the same name to create a new generation, or choose a new name.',
      { code: 'EXECUTOR_UNAVAILABLE', kind: 'unavailable', childId: entry.childId },
    )
  }

  async startNew({ agent, registry, workspace, thread, brief, signal }) {
    const scratchDir = path.join(workspace, '.study-scratch', `${thread}-${randomUUID()}`)
    const prompt = withRuntimeScope(brief, { workspace, scratchDir })
    let started
    try {
      started = await this.children.run({
        preset: PRESETS.executor,
        label: `${LABELS.executorPrefix}: ${thread}`,
        prompt,
        parent: agent,
        cwd: workspace,
        signal,
        persistent: true,
      })
    } catch (error) {
      if (error.childId === undefined) throw error
      started = { childId: error.childId }
      await this.registerStarted({ agent, registry, thread, scratchDir, started })
      throw error
    }
    const registration = await this.registerStarted({ agent, registry, thread, scratchDir, started })
    return this.runProtocol({
      agent,
      registry,
      entry: registration.entry,
      initialText: started.text,
      signal,
      route: registration.newGeneration ? 'new-generation' : 'new',
      reason: registration.reason,
    })
  }

  async registerStarted({ agent, registry, thread, scratchDir, started }) {
    const registration = await registry.register({
      leadSessionId: agent.id,
      thread,
      childId: started.childId,
      scratchDir,
    })
    if (!registration.created) {
      await this.children.release(started.childId, agent).catch(() => {})
      throw new StudyTeamError(`executor thread "${thread}" was registered concurrently`, { code: 'CONCURRENT_CREATION' })
    }
    for (const evicted of registration.evicted) {
      await this.children.release(evicted.childId, agent).catch(error => {
        this.ctx.logger?.warn?.(`study-team: could not release LRU executor ${evicted.thread} (${errorText(error)})`)
      })
    }
    return registration
  }

  async continueTurn(agent, entry, prompt, signal) {
    const continued = await this.children.continue({ parent: agent, childId: entry.childId, prompt, signal })
    return { stopReason: 'completed', text: continued.text }
  }

  async runProtocol({ agent, registry, entry, initialText, brief, signal, route, reason }) {
    let state = createContextState({
      maxRounds: this.config.contextSupplementRounds,
      maxCorrections: this.config.protocolCorrectionRounds,
    })
    let result = initialText !== undefined
      ? { stopReason: 'completed', text: initialText }
      : await this.continueTurn(agent, entry, withRuntimeScope(brief, entry), signal)

    for (;;) {
      if (signal?.aborted) throw new StudyTeamError('executor call was aborted', { code: 'ABORTED', kind: 'abort' })
      let transition
      try {
        transition = applyExecutorResult(state, result)
      } catch (error) {
        if (isAbortError(error)) throw error
        throw error
      }
      state = transition.state
      if (transition.action === 'answer') {
        await registry.touch({ id: entry.id })
        return { text: transition.answerText, entry, route, reason }
      }
      if (transition.action === 'fail') {
        throw transition.error ?? new StudyTeamError(`executor did not complete (${transition.stopReason ?? transition.reason})`, {
          code: 'EXECUTOR_TURN_FAILED',
          stopReason: transition.stopReason,
          childId: entry.childId,
        })
      }
      if (transition.action === 'correct') {
        result = await this.continueTurn(agent, entry, transition.correctionMessage, signal)
        continue
      }
      if (transition.action === 'context_request') {
        const supplements = await this.broker.retrieveAll(agent, transition.envelope.requests, signal)
        const envelope = buildSupplement(state, supplements)
        result = await this.continueTurn(agent, entry, JSON.stringify(envelope), signal)
        state = recordSupplement(state, envelope)
        continue
      }
      throw new StudyTeamError(`unknown executor protocol action: ${transition.action}`, { code: 'PROTOCOL_STATE_ERROR' })
    }
  }

  async list(agent) {
    const workspace = await this.workspaceOf(agent)
    return this.registryFor(workspace).listActive({ leadSessionId: agent.id })
  }

  async close(agent, rawThread) {
    const thread = threadNameOf(rawThread)
    if (thread === undefined) throw new StudyTeamError('close_executor needs a valid thread name', { code: 'INVALID_THREAD' })
    const workspace = await this.workspaceOf(agent)
    return this.enqueue(queueKey(agent.id, workspace, thread), async () => {
      const registry = this.registryFor(workspace)
      const active = await registry.getActive({ leadSessionId: agent.id, thread })
      if (active === null) return { closed: false, thread }
      const result = await registry.close({ id: active.id })
      await this.children.release(active.childId, agent)
      return { closed: result.closed, thread, entry: active }
    })
  }
}
