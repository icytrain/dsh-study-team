import { resolveConfig } from './config.js'
import { ContextBroker } from './context/broker.js'
import { HistoryReset } from './context/history-reset.js'
import { ExecutorRuntime } from './executors/runtime.js'
import { MemoryRuntime } from './memory/runtime.js'
import { ChildRuntime } from './runtime/children.js'
import { PermissionReconciler } from './runtime/permissions.js'

export const name = 'study-team-lead-v2'
export const inject = ['tools', 'subagents', 'agents', 'fs', 'sandboxPolicy', 'approval', 'sessionQuery']

function textTool(definition) {
  return {
    ...definition,
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
  }
}

function requireAgent(exec) {
  if (exec.agent === undefined) throw new Error('study-team tools need a calling lead agent')
  return exec.agent
}

/** Compose the lead-side study-team runtime. */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const permissions = new PermissionReconciler(ctx)
  const historyReset = new HistoryReset(ctx, {
    ownsChild: (leadId, childId) => permissions.ownsChild(leadId, childId),
  })
  const children = new ChildRuntime(ctx, {
    trackChild: args => permissions.trackChild(args),
    untrackChild: args => permissions.untrackChild(args),
  })
  const memory = new MemoryRuntime({ ctx, children, config })
  const broker = new ContextBroker({ ctx, children, config, memoryRuntime: memory })
  const executors = new ExecutorRuntime({ ctx, children, broker, config })

  ctx.tools.register(textTool({
    name: 'ask_summarizer',
    description:
      'Retrieve relevant earlier real learner messages and lead final replies. The complete uncapped transcript is '
      + 'filtered by a one-shot summarizer; reasoning, tools, injections, and partial aborted replies are excluded.',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'The specific earlier-conversation information needed.' },
      },
      required: ['request'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const result = await broker.summarize(requireAgent(exec), String(args.request).trim(), exec.signal)
      return result.text
    },
  }))

  ctx.tools.register(textTool({
    name: 'ask_explorer',
    description:
      'Search lead-selected workspace roots read-only. Defaults to knowledge_base/ and memory/; explicit paths may '
      + 'name any existing directory inside the workspace. Returns excerpts with internal paths and source anchors.',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'The material to locate, phrased as a retrieval need.' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional workspace-relative or workspace-contained absolute directory roots.',
        },
      },
      required: ['request'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const result = await broker.explore(requireAgent(exec), String(args.request).trim(), args.paths, exec.signal)
      return result.text
    },
  }))

  ctx.tools.register(textTool({
    name: 'ask_executor',
    description:
      'Delegate subject-matter thinking to a persistent executor generation. The lead supplies a self-contained brief. '
      + 'Context requests, up to two retrieval supplements, and one protocol correction are brokered internally. '
      + 'Use a coarse stable subject name for an existing thread or a new name for a genuinely different subject.',
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: 'The learner request, relevant history, grounded material, and style.' },
        executor: { type: 'string', description: 'Short stable subject thread name.' },
      },
      required: ['brief', 'executor'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const result = await executors.ask(requireAgent(exec), args, exec.signal)
      const route = result.route === 'continued' ? 'continued' : result.route
      const reason = result.reason === undefined || result.reason === 'new' ? '' : `; reason=${result.reason}`
      return [
        `[executor ${route}; thread=${result.entry.thread}; generation=${result.entry.generation}${reason}]`,
        result.text,
      ].join('\n')
    },
  }))

  ctx.tools.register(textTool({
    name: 'list_executors',
    description: 'List active executor generations for this lead and workspace, most recently used first.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_args, exec) {
      const entries = await executors.list(requireAgent(exec))
      if (entries.length === 0) return 'No active executor threads. A new subject needs a new executor name.'
      return [
        'Active executor threads, most recently used first:',
        ...entries.map((entry, index) => `${index === 0 ? '*' : '-'} ${entry.thread} — generation ${entry.generation}`),
      ].join('\n')
    },
  }))

  ctx.tools.register(textTool({
    name: 'close_executor',
    description:
      'Logically close an active executor only when the learner explicitly asks. This releases routing/runtime state '
      + 'but keeps the Session and scratch files on disk. A later same-name call creates a new generation.',
    parameters: {
      type: 'object',
      properties: { executor: { type: 'string', description: 'The active thread name to close.' } },
      required: ['executor'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const result = await executors.close(requireAgent(exec), args.executor)
      return result.closed
        ? `Closed executor thread "${result.thread}" logically. Its Session and scratch files remain on disk.`
        : `No active executor thread named "${result.thread}" exists.`
    },
  }))

  const onSessionEvent = (session, event) => {
    children.onSessionEvent(session, event)
    permissions.onSessionEvent(session, event)
    memory.onSessionEvent(session, event)
  }
  try {
    ctx.on('session/event', onSessionEvent, { global: true })
  } catch (error) {
    ctx.logger?.warn?.(`study-team: global session listener unavailable; using scoped delivery (${error})`)
    ctx.on('session/event', onSessionEvent)
  }

  ctx.effect(() => async () => {
    await children.dispose()
    await memory.dispose()
    await permissions.dispose()
  }, 'study-team runtime cleanup')

  return { historyReset, children, permissions, memory, broker, executors }
}
