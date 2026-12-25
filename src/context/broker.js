import path from 'node:path'

import { LABELS, PRESETS, DEFAULT_SEARCH_ROOTS } from '../config.js'
import { isAbortError } from '../runtime/errors.js'
import { errorText, formatRootFailures, resolveSearchRoots, workingDirectoryOf } from '../runtime/utils.js'
import { renderSessionTranscript } from './session-events.js'

/** Lead-owned retrieval used both by lead tools and executor supplements. */
export class ContextBroker {
  constructor({ ctx, children, config, memoryRuntime }) {
    this.ctx = ctx
    this.children = children
    this.config = config
    this.memoryRuntime = memoryRuntime
  }

  mayReadMemory(agent, requested) {
    const base = workingDirectoryOf(this.ctx, agent)
    const memory = path.resolve(base, 'memory')
    const contains = (root, candidate) => {
      const step = path.relative(root, candidate)
      return step === '' || (step !== '..' && !step.startsWith(`..${path.sep}`) && !path.isAbsolute(step))
    }
    return requested.some(item => {
      const candidate = path.resolve(base, String(item))
      return contains(memory, candidate) || contains(candidate, memory)
    })
  }

  async summarize(agent, request, signal) {
    const currentTurn = this.ctx.agents.turnBoundaryOf(agent.session)?.lastTurn
    const events = await agent.session.readEvents()
    const transcript = renderSessionTranscript(events, { currentTurn })
    if (transcript === '(no earlier turns)') {
      return { text: 'No earlier conversation exists in this session.', outcome: 'not_found' }
    }
    const prompt = [
      'Select the earlier conversation needed for this specific request:',
      String(request).trim(),
      '',
      'Earlier real turns:',
      '',
      transcript,
    ].join('\n')
    const result = await this.children.run({
      preset: PRESETS.summarizer,
      label: LABELS.summarizer,
      prompt,
      parent: agent,
      cwd: workingDirectoryOf(this.ctx, agent),
      signal,
      timeoutMs: this.config.retrievalTimeoutMs,
    })
    return {
      text: result.text,
      outcome: result.text.trim() === 'NO_RELEVANT_CONTEXT' ? 'not_found' : 'ok',
      childId: result.childId,
    }
  }

  async explore(agent, request, paths, signal) {
    const requested = Array.isArray(paths) && paths.length > 0 ? paths : DEFAULT_SEARCH_ROOTS
    if (this.mayReadMemory(agent, requested)) {
      await this.memoryRuntime?.waitForReads(workingDirectoryOf(this.ctx, agent), signal)
    }
    const resolved = await resolveSearchRoots(this.ctx, agent, requested, signal)
    const failures = formatRootFailures(resolved)
    if (resolved.existing.length === 0) {
      return {
        text: ['NO_SEARCH_ROOTS', `Workspace: ${resolved.base}`, ...failures].join('\n'),
        outcome: resolved.errors.length > 0 || resolved.outside.length > 0 ? 'error' : 'not_found',
      }
    }
    const prompt = [
      'Find material for this request:',
      String(request).trim(),
      '',
      `Workspace: ${resolved.base}`,
      'Read and search ONLY inside these directories:',
      ...resolved.existing.map(root => `- ${root}`),
      ...failures.length > 0 ? ['', ...failures] : [],
      '',
      'Never widen the search to a parent, another drive, the user home, or an unlisted directory.',
      'Return relevant excerpts with full internal file paths and page/slide anchors. Do not answer the question.',
    ].join('\n')
    const result = await this.children.run({
      preset: PRESETS.explorer,
      label: LABELS.explorer,
      prompt,
      parent: agent,
      cwd: resolved.base,
      signal,
      timeoutMs: this.config.retrievalTimeoutMs,
    })
    return { text: result.text, outcome: 'ok', childId: result.childId }
  }

  async retrieve(agent, request, signal) {
    const need = [request.need, `Reason: ${request.reason}`, request.expected ? `Expected: ${request.expected}` : '']
      .filter(Boolean)
      .join('\n')
    try {
      let result
      if (request.source === 'earlier_conversation') {
        result = await this.summarize(agent, need, signal)
      } else {
        const paths = request.suggested_paths
          ?? (request.source === 'study_memory' ? ['memory'] : DEFAULT_SEARCH_ROOTS)
        result = await this.explore(agent, need, paths, signal)
      }
      return {
        request_id: request.id,
        status: result.outcome,
        content: result.text,
      }
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw error
      return {
        request_id: request.id,
        status: error?.kind === 'timeout' ? 'timeout' : 'error',
        content: `${error?.code ?? 'RETRIEVAL_ERROR'}: ${errorText(error)}`,
      }
    }
  }

  async retrieveAll(agent, requests, signal) {
    const supplements = []
    for (const request of requests) {
      supplements.push(await this.retrieve(agent, request, signal))
    }
    return supplements
  }
}
