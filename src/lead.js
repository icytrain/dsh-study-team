import { resolveConfig } from './config.js'
import { ContextBroker } from './context/broker.js'
import { HistoryReset } from './context/history-reset.js'
import { ExecutorDelivery } from './executors/delivery.js'
import { ExecutorRuntime } from './executors/runtime.js'
import { MemoryRuntime } from './memory/runtime.js'
import { ChildRuntime } from './runtime/children.js'
import { PermissionReconciler } from './runtime/permissions.js'
import { ToolPolicy } from './runtime/tool-policy.js'
import { settings } from './settings.js'

export const name = 'study-team-lead-v2'
export const inject = [
  'tools',
  'subagents',
  'agents',
  'fs',
  'sandboxPolicy',
  'approval',
  'sessionQuery',
  'systemPrompt',
]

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
  new ToolPolicy(ctx)
  const permissions = new PermissionReconciler(ctx)
  const delivery = new ExecutorDelivery(ctx, { deferPreStep: true })
  const historyReset = new HistoryReset(ctx, {
    ownsChild: (leadId, childId) => permissions.ownsChild(leadId, childId),
  })
  const children = new ChildRuntime(ctx, {
    trackChild: (args) => permissions.trackChild(args),
    untrackChild: (args) => permissions.untrackChild(args),
  })
  const memory = new MemoryRuntime({ ctx, children, config })
  const broker = new ContextBroker({
    ctx,
    children,
    config,
    memoryRuntime: memory,
  })
  const executors = new ExecutorRuntime({ ctx, children, config })

  // The learner-authored persona sits just before the preset's persona prefix.
  // It is literal text, and an empty persona renders no section at all.
  ctx.systemPrompt.section({
    name: 'study-team:lead-persona',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') - 1,
    text: () => settings.leadPersona,
    interpolate: false,
  })

  // A prepended context listener can otherwise append time/system context after
  // delivery returns an empty closing decision, waking the model again. Register
  // after loader completion so this closing listener remains outermost.
  const loader = ctx.get('loader')
  if (typeof loader?.await !== 'function') {
    delivery.registerPreStep(ctx)
  } else {
    void loader
      .await()
      .then(() => delivery.registerPreStep(ctx))
      .catch((error) => {
        ctx.logger?.warn?.(`study-team: could not register ordered executor delivery (${error})`)
      })
  }

  ctx.tools.register(
    textTool({
      name: 'ask_summarizer',
      isConcurrencySafe: () => true,
      description:
        'Retrieve relevant earlier real learner messages and lead final replies. The complete uncapped transcript is ' +
        'filtered by a one-shot summarizer; reasoning, tools, injections, and partial aborted replies are excluded. ' +
        'The unanswered turns immediately before the current turn are already in your context and not in the transcript.',
      parameters: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'The specific earlier-conversation information needed.',
          },
        },
        required: ['request'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const result = await broker.summarize(
          requireAgent(exec),
          String(args.request).trim(),
          exec.signal,
        )
        return result.text
      },
    }),
  )

  ctx.tools.register(
    textTool({
      name: 'ask_explorer',
      isConcurrencySafe: () => true,
      description:
        'Search lead-selected workspace roots read-only. Defaults to knowledge_base/ and memory/; explicit paths may ' +
        'name any existing directory inside the workspace. Returns excerpts with internal paths and source anchors.',
      parameters: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'The material to locate, phrased as a retrieval need.',
          },
          paths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional workspace-relative or workspace-contained absolute directory roots.',
          },
        },
        required: ['request'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const result = await broker.explore(
          requireAgent(exec),
          String(args.request).trim(),
          args.paths,
          exec.signal,
        )
        return result.text
      },
    }),
  )

  ctx.tools.register(
    textTool({
      name: 'ask_executor',
      description:
        'Delegate the whole learner request to one persistent executor generation. The lead supplies a self-contained ' +
        'Markdown brief after obtaining relevant memory and earlier conversation. A completed non-empty executor answer ' +
        'is delivered verbatim as the final assistant reply and immediately concludes this learner turn.',
      parameters: {
        type: 'object',
        properties: {
          brief: {
            type: 'string',
            description: 'The learner request, relevant history, grounded material, and style.',
          },
          executor: {
            type: 'string',
            description: 'Short stable subject thread name.',
          },
        },
        required: ['brief', 'executor'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const result = await executors.ask(requireAgent(exec), args, exec.signal)
        await delivery.schedule(exec, result)
        return '答题完成。'
      },
    }),
  )

  ctx.tools.register(
    textTool({
      name: 'list_executors',
      isConcurrencySafe: () => true,
      description:
        'List active executor generations for this lead and workspace, most recently used first.',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(_args, exec) {
        const entries = await executors.list(requireAgent(exec))
        if (entries.length === 0) return '当前没有活跃的答题线程。新主题需要一个新的线程名。'
        return [
          '当前活跃的答题线程（最近使用优先）：',
          ...entries.map(
            (entry, index) =>
              `${index === 0 ? '*' : '-'} ${entry.thread} — generation ${entry.generation}`,
          ),
        ].join('\n')
      },
    }),
  )

  ctx.tools.register(
    textTool({
      name: 'close_executor',
      description:
        'Logically close an active executor only when the learner explicitly asks. This releases routing/runtime state ' +
        'but keeps the Session and scratch files on disk. A later same-name call creates a new generation.',
      parameters: {
        type: 'object',
        properties: {
          executor: {
            type: 'string',
            description: 'The active thread name to close.',
          },
        },
        required: ['executor'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const result = await executors.close(requireAgent(exec), args.executor)
        return result.closed
          ? `已逻辑关闭答题线程“${result.thread}”；其 Session 和 scratch 文件仍保留。`
          : `当前没有名为“${result.thread}”的活跃答题线程。`
      },
    }),
  )

  const onSessionEvent = (session, event) => {
    children.onSessionEvent(session, event)
    permissions.onSessionEvent(session, event)
    delivery.onSessionEvent(session, event)
    memory.onSessionEvent(session, event)
  }
  try {
    ctx.on('session/event', onSessionEvent, { global: true })
  } catch (error) {
    ctx.logger?.warn?.(
      `study-team: global session listener unavailable; using scoped delivery (${error})`,
    )
    ctx.on('session/event', onSessionEvent)
  }

  ctx.effect(
    () => async () => {
      delivery.dispose()
      await children.dispose()
      await memory.dispose()
      await permissions.dispose()
    },
    'study-team runtime cleanup',
  )

  return {
    historyReset,
    children,
    permissions,
    memory,
    broker,
    executors,
    delivery,
  }
}
