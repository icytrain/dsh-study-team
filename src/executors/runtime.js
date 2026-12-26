import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { LABELS, PRESETS } from '../config.js'
import { isSessionUnavailableError, StudyTeamError } from '../runtime/errors.js'
import { errorText, rawTextOf, threadNameOf, workingDirectoryOf } from '../runtime/utils.js'
import { createExecutorRegistry } from './registry.js'

async function canonical(directory) {
  const resolved = path.resolve(directory)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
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

/** Persistent executor routing with one plain-Markdown answer per call. */
export class ExecutorRuntime {
  constructor({ ctx, children, config }) {
    this.ctx = ctx
    this.children = children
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
      registry = createExecutorRegistry({
        workspace,
        maxActivePerLead: this.config.executorPoolSize,
      })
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
    if (brief.length === 0)
      throw new StudyTeamError('ask_executor needs a non-empty brief', {
        code: 'EMPTY_BRIEF',
      })
    if (thread === undefined)
      throw new StudyTeamError('ask_executor needs a valid thread name', {
        code: 'INVALID_THREAD',
      })
    const workspace = await this.workspaceOf(agent)
    return this.enqueue(queueKey(agent.id, workspace, thread), async () => {
      const registry = this.registryFor(workspace)
      const existing = await registry.getActive({
        leadSessionId: agent.id,
        thread,
      })
      if (existing !== null) {
        await this.validateExisting(agent, existing, workspace, signal)
        await registry.touch({ id: existing.id }).catch(() => null)
      }
      if (existing === null)
        return this.startNew({
          agent,
          registry,
          workspace,
          thread,
          brief,
          signal,
        })
      try {
        return await this.runOnce({
          agent,
          registry,
          entry: existing,
          brief,
          signal,
          route: 'continued',
        })
      } catch (error) {
        if (isSessionUnavailableError(error)) return this.unavailable(existing, errorText(error))
        throw error
      }
    })
  }

  async validateExisting(agent, entry, workspace, signal) {
    if (!this.catalogValidated.has(entry.id)) {
      const rows = await this.ctx.subagents.listDescendants(agent.session.id, signal)
      const row = rows.find(
        (candidate) => candidate.kind === 'child' && candidate.id === entry.childId,
      )
      if (row === undefined || row.mode !== 'continuable')
        return this.unavailable(entry, 'child is missing or not continuable')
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
    if (childWorkspace !== workspace)
      return this.unavailable(entry, 'child working directory differs from the registry')
    return snapshot.session
  }

  async unavailable(entry, reason) {
    await this.registryFor(entry.workspace).markUnavailable({
      id: entry.id,
      reason,
    })
    await this.children
      .release(entry.childId, this.ctx.agents.get(entry.leadSessionId))
      .catch(() => {})
    throw new StudyTeamError(
      `Executor thread "${entry.thread}" could not be resumed: ${reason}. ` +
        'It was removed from the active list; its Session remains on disk. ' +
        'Do not retry in this learner turn. On the next learner request, use the same name to create a new generation, ' +
        'or choose a new name.',
      {
        code: 'EXECUTOR_UNAVAILABLE',
        kind: 'unavailable',
        childId: entry.childId,
      },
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
        preserveText: true,
      })
    } catch (error) {
      if (error.childId === undefined) throw error
      started = { childId: error.childId }
      await this.registerStarted({
        agent,
        registry,
        thread,
        scratchDir,
        started,
      })
      throw error
    }
    const registration = await this.registerStarted({
      agent,
      registry,
      thread,
      scratchDir,
      started,
    })
    return this.runOnce({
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
      throw new StudyTeamError(`executor thread "${thread}" was registered concurrently`, {
        code: 'CONCURRENT_CREATION',
      })
    }
    for (const evicted of registration.evicted) {
      await this.children.release(evicted.childId, agent).catch((error) => {
        this.ctx.logger?.warn?.(
          `study-team: could not release LRU executor ${evicted.thread} (${errorText(error)})`,
        )
      })
    }
    return registration
  }

  async continueTurn(agent, entry, prompt, signal) {
    return this.children.continue({
      parent: agent,
      childId: entry.childId,
      prompt,
      signal,
    })
  }

  async sourceOf(childId) {
    const snapshot = await this.ctx.sessionQuery.readSession(childId)
    for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
      const event = snapshot.events[index]
      if (event.type !== 'assistant/message' || event.surfaceOp !== 'append') continue
      const source = event.data?.message?.source
      if (source?.kind !== 'model' || !source.provider || !source.model) continue
      if (rawTextOf(event.data.message.content).trim().length === 0) continue
      return { kind: 'model', provider: source.provider, model: source.model }
    }
    throw new StudyTeamError('executor completed without identifiable model source metadata', {
      code: 'EXECUTOR_SOURCE_MISSING',
      childId,
    })
  }

  async runOnce({ agent, registry, entry, initialText, brief, signal, route, reason }) {
    if (signal?.aborted)
      throw new StudyTeamError('executor call was aborted', {
        code: 'ABORTED',
        kind: 'abort',
      })
    const result =
      initialText !== undefined
        ? { text: initialText }
        : await this.continueTurn(agent, entry, withRuntimeScope(brief, entry), signal)
    if (signal?.aborted)
      throw new StudyTeamError('executor call was aborted', {
        code: 'ABORTED',
        kind: 'abort',
      })
    if (result.text.trim().length === 0) {
      throw new StudyTeamError('executor completed with an empty answer', {
        code: 'EXECUTOR_EMPTY_ANSWER',
        childId: entry.childId,
      })
    }
    const source = await this.sourceOf(entry.childId)
    await registry.touch({ id: entry.id })
    return { text: result.text, source, entry, route, reason }
  }

  async list(agent) {
    const workspace = await this.workspaceOf(agent)
    return this.registryFor(workspace).listActive({ leadSessionId: agent.id })
  }

  async close(agent, rawThread) {
    const thread = threadNameOf(rawThread)
    if (thread === undefined)
      throw new StudyTeamError('close_executor needs a valid thread name', {
        code: 'INVALID_THREAD',
      })
    const workspace = await this.workspaceOf(agent)
    return this.enqueue(queueKey(agent.id, workspace, thread), async () => {
      const registry = this.registryFor(workspace)
      const active = await registry.getActive({
        leadSessionId: agent.id,
        thread,
      })
      if (active === null) return { closed: false, thread }
      const result = await registry.close({ id: active.id })
      await this.children.release(active.childId, agent)
      return { closed: result.closed, thread, entry: active }
    })
  }
}
