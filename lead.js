/**
 * The study team's lead-side plugin.
 *
 * Mounted by the `study-lead` agent preset. It gives the lead agent three
 * synchronous helper tools and maintains the learner's memory in the
 * background:
 *
 * - `ask_summarizer` starts a `study-summarizer` child with a transcript of the
 *   earlier human prompts and final replies, and returns its filtered extract.
 * - `ask_explorer` starts a `study-explorer` child that searches the course
 *   knowledge base and the study memory, read-only.
 * - `ask_executor` starts a `study-executor` child with the lead's handoff brief
 *   and returns the answer the learner should see.
 * - After each completed turn it starts a `study-memory` child with that turn's
 *   prompt and final reply, so the memory files stay current.
 *
 * Every helper runs under `delivery: 'caller'`, so the child's result is
 * returned to this plugin instead of being injected into the lead's inbox as a
 * completion notice. The tools are therefore plain request/response calls from
 * the lead's point of view.
 *
 * The plugin is intentionally import-free: it resolves every service through
 * `ctx` and registers raw tool definitions, so it needs no build step and no
 * dependency on harness packages.
 *
 * @module @local/dsh-study-team/lead
 */

import { isAbsolute, join, relative, sep } from 'node:path'

export const name = 'study-team-lead'

/** Services this plugin needs before it activates. */
export const inject = ['tools', 'subagents', 'agents']

/** Preset ids the bundle also declares. */
const SUMMARIZER_PRESET = 'study-summarizer'
const EXPLORER_PRESET = 'study-explorer'
const EXECUTOR_PRESET = 'study-executor'
const MEMORY_PRESET = 'study-memory'
const LEAD_PRESET = 'study-lead'

const SUMMARIZER_LABEL = 'study summary'
const EXPLORER_LABEL = 'study lookup'
const MEMORY_LABEL = 'study memory'

/**
 * Every executor thread's display label starts with this, so the label itself is
 * the durable registry of the pool: after a restart it is the only record of
 * which threads existed and what each was about.
 */
const EXECUTOR_LABEL_PREFIX = 'study answer'

/** Thread used when the lead names none and none exists yet. */
const DEFAULT_THREAD = 'general'

/** Longest thread name. */
const THREAD_NAME_MAX = 40

/** Injection source kind for the per-turn helper status line. */
const STATUS_SOURCE = 'study-team-status'

/** Default search roots for the explorer. */
const DEFAULT_SEARCH_ROOTS = ['knowledge_base', 'memory']

/** The filesystem type a search root must be. */
const DIRECTORY_TYPE = 'directory'

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Concatenate the text blocks of a model-facing content array.
 * @param blocks - content blocks, or anything else.
 * @returns the joined text, trimmed; an empty string when there is no text.
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Normalize a thread name the lead supplied.
 * @param value - the raw `executor` argument.
 * @returns a short stable name, or undefined when nothing usable was given.
 */
function threadNameOf(value) {
  if (value === undefined || value === null) return undefined
  const cleaned = String(value)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return cleaned.length === 0 ? undefined : cleaned.slice(0, THREAD_NAME_MAX)
}

/**
 * The subagent label recording one executor thread's name.
 * @param thread - the thread name.
 * @returns the label to pass to `startActivation`.
 */
function threadLabel(thread) {
  return `${EXECUTOR_LABEL_PREFIX}: ${thread}`
}

/**
 * Read a thread name back out of a subagent label.
 * @param label - a catalog row's label.
 * @returns the thread name, or undefined when the row is not an executor.
 */
function threadOfLabel(label) {
  if (typeof label !== 'string' || !label.startsWith(EXECUTOR_LABEL_PREFIX)) return undefined
  const rest = label.slice(EXECUTOR_LABEL_PREFIX.length).replace(/^:\s*/, '').trim()
  return rest.length === 0 ? DEFAULT_THREAD : rest
}

/**
 * Resolve one Session's working directory.
 * @param ctx - the plugin context.
 * @param agent - the agent whose session supplies the directory.
 * @returns the working directory, falling back to the session header.
 */
function workingDirectoryOf(ctx, agent) {
  try {
    const resolved = ctx.get('workingDirectory')?.get(agent.session)
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
  } catch {
    // Fall through to the directory recorded on the Session header.
  }
  const recorded = agent.session?.header?.cwd
  if (typeof recorded === 'string' && recorded.length > 0) return recorded
  return process.cwd()
}

/**
 * Whether one absolute path stays inside a root directory.
 * @param root - the containing absolute directory.
 * @param candidate - the absolute path to test.
 * @returns true when the candidate is the root or one of its descendants.
 */
function isInside(root, candidate) {
  const step = relative(root, candidate)
  return step === '' || (!step.startsWith(`..${sep}`) && step !== '..' && !isAbsolute(step))
}

/**
 * Turn requested search roots into absolute directories inside the working
 * directory, and report which of them exist.
 *
 * This is what keeps the explorer from wandering: a root outside the working
 * directory is never handed to the child, and when no root exists the caller
 * never starts the child at all.
 *
 * @param ctx - the plugin context.
 * @param agent - the calling agent, whose working directory bounds the search.
 * @param requested - root names exactly as the caller supplied them.
 * @returns the working directory, existing roots, missing roots, rejected
 *   outside roots, and whether existence could be checked.
 */
async function resolveSearchRoots(ctx, agent, requested) {
  const base = workingDirectoryOf(ctx, agent)
  const accepted = []
  const outside = []
  for (const item of requested) {
    const text = String(item).trim()
    if (text.length === 0) continue
    const absolute = isAbsolute(text) ? text : join(base, text)
    if (!isInside(base, absolute)) {
      outside.push(text)
      continue
    }
    accepted.push(absolute)
  }

  const fs = ctx.get('fs')
  if (fs === undefined) {
    return { base, existing: accepted, missing: [], outside, checked: false }
  }

  const existing = []
  const missing = []
  for (const absolute of accepted) {
    try {
      const target = await fs.resolve(absolute)
      const info = await fs.stat(target)
      if (info !== undefined && info.type === DIRECTORY_TYPE) existing.push(absolute)
      else missing.push(absolute)
    } catch {
      missing.push(absolute)
    }
  }
  return { base, existing, missing, outside, checked: true }
}

function makeMessageId() {
  const random = globalThis.crypto?.randomUUID?.()
  return `study-team-status-${random ?? Date.now().toString(36)}`
}

/**
 * Whether an event still belongs to the plain appended conversation.
 *
 * Compaction replaces a range of surface nodes with one summary; those
 * shadowed originals stay in the log and would otherwise be duplicated in the
 * transcript alongside the summary. A human-facing transcript reads the
 * append-origin events only.
 *
 * @param event - the session event to test.
 * @returns true when the event was appended rather than replaced.
 */
function isAppended(event) {
  return event.surfaceOp === undefined || event.surfaceOp === 'append'
}

// ---------------------------------------------------------------------------
// Transcript construction
// ---------------------------------------------------------------------------

/**
 * Build a transcript of the earlier conversation from the session log.
 *
 * Only two kinds of event survive: a real human prompt (`user/message` whose
 * `source.kind` is `user`, which excludes every synthetic injection such as
 * skill catalogs, working-directory context, goal rounds, and subagent
 * notices) and the final assistant text of a settled turn. Reasoning, tool
 * calls, tool results, and the in-flight turn's own assistant steps are left
 * out.
 *
 * @param agent - the live lead agent whose log is read.
 * @returns the complete transcript, most recent material last.
 */
async function buildTranscript(agent) {
  const events = await agent.session.readEvents()

  /** Human prompts in log order, with the turn each belongs to. */
  const prompts = []
  /** Last assistant text seen for each turn, keyed by turn number. */
  const finalByTurn = new Map()
  let current = 0
  let latestTurn = 0
  /** Turns that opened and were never closed before the log ended. */
  const unclosedTurns = new Set()

  for (const event of events) {
    const data = event.data
    if (event.type === 'turn/start') {
      current = data.turn
      latestTurn = data.turn
      unclosedTurns.add(data.turn)
      continue
    }
    if (event.type === 'turn/end') {
      unclosedTurns.delete(data.turn)
      continue
    }
    if (event.type === 'user/message') {
      if (!isAppended(event)) continue
      if (data?.source?.kind !== 'user') continue
      const text = textOf(data.content)
      if (text.length > 0) prompts.push({ turn: current, text })
      continue
    }
    if (event.type === 'assistant/message') {
      if (!isAppended(event)) continue
      const text = textOf(data.message?.content)
      if (text.length > 0) finalByTurn.set(data.turn, text)
    }
  }

  // The turn in flight has no final reply yet: a later step will still replace
  // whatever text an intermediate step produced.
  for (const turn of unclosedTurns) finalByTurn.delete(turn)
  if (unclosedTurns.has(latestTurn)) finalByTurn.delete(latestTurn)

  const turns = [...new Set([...prompts.map(item => item.turn), ...finalByTurn.keys()])].sort((a, b) => a - b)

  const sections = []
  for (const turn of turns) {
    const lines = []
    for (const item of prompts) {
      if (item.turn === turn) lines.push(`User: ${item.text}`)
    }
    const final = finalByTurn.get(turn)
    if (final !== undefined) lines.push(`Assistant (final reply): ${final}`)
    if (lines.length > 0) sections.push(lines.join('\n'))
  }

  return sections.join('\n\n')
}

// ---------------------------------------------------------------------------
// Child agents
// ---------------------------------------------------------------------------

/**
 * Start one helper child and wait for its answer.
 * @param ctx - the plugin context.
 * @param spec - preset id, display label, prompt text, parent, and signal.
 * @returns the child's final text and the durable id of the child session.
 * @throws when the child cannot start or settles without usable text.
 */
async function runChild(ctx, spec) {
  const activation = await ctx.subagents.startActivation({
    provider: 'spawn',
    label: spec.label,
    agentPreset: spec.preset,
    prompt: [{ type: 'text', text: spec.prompt }],
    parent: spec.parent,
    signal: spec.signal,
    delivery: 'caller',
  })

  let result
  try {
    result = await activation.result
  } catch (error) {
    throw new Error(`${spec.label} failed to run: ${errorText(error)}`)
  }

  const text = textOf(result?.output)
  if (text.length === 0) {
    const why = result?.diagnostic ?? result?.stopReason ?? 'no output'
    throw new Error(`${spec.label} returned no answer (${why})`)
  }
  return { text, childId: activation.childId }
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

/**
 * Register the lead-side tools and the memory maintenance listener.
 * @param ctx - the preset-scoped Cordis context.
 */
export function apply(ctx) {
  const timers = new Set()
  /** Serializes memory maintenance so two turns never rewrite the files at once. */
  const memoryQueue = new Map()
  /** Per-Session fold of the in-flight turn: the human prompts and the latest reply text. */
  const turnFold = new Map()
  /** Executor pools by session+directory: thread names mapped to live child sessions. */
  const pools = new Map()
  /** Pool keys already rebuilt from the subagent catalog. */
  const recoveredKeys = new Set()
  /** Reply waiters keyed by executor child session id, resolved at that session's `turn/end`. */
  const replyWaiters = new Map()

  const defer = (task) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      void task()
    }, 0)
    timers.add(timer)
  }

  ctx.effect(() => () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }, 'study-team timers')

  /** Whether one exact Session belongs to the study-lead preset. */
  const isLeadSession = (session) => {
    try {
      const presets = ctx.get('agentPresets')
      return presets?.presetForSession(session) === LEAD_PRESET
    } catch {
      return false
    }
  }

  /**
   * Ask the reused executor one more question and wait for its next answer.
   *
   * The waiter is registered before the message is sent, so the resumed child's
   * `turn/start` always finds it. `sendMessage` only reports inbox acceptance,
   * so the answer itself comes from the fold at that session's `turn/end`.
   *
   * @param agent - the live lead agent, which sends the brief.
   * @param known - the executor record holding its durable child session id.
   * @param brief - the self-contained handoff for this question.
   * @param signal - caller cancellation.
   * @returns the executor's answer text.
   */
  const continueExecutor = async (agent, known, brief, signal) => {
    const answer = new Promise((resolve, reject) => {
      replyWaiters.set(known.childId, { resolve, reject })
    })
    try {
      await ctx.subagents.sendMessage(agent, known.childId, [{ type: 'text', text: brief }], { signal })
    } catch (error) {
      replyWaiters.delete(known.childId)
      throw error
    }
    return await answer
  }

  /**
   * Read this session's executor pool, rebuilding it from the subagent catalog
   * the first time it is needed.
   *
   * The in-memory pool dies with the process, but every executor's label records
   * the thread it belongs to, so the pool and its topics survive a restart.
   *
   * @param agent - the live lead agent whose catalog is read.
   * @param key - the session and directory identifying this pool.
   * @returns the pool for this key.
   */
  const ensurePool = async (agent, key) => {
    let pool = pools.get(key)
    if (pool !== undefined) return pool
    pool = { threads: new Map(), order: [] }
    pools.set(key, pool)
    if (recoveredKeys.has(key)) return pool
    recoveredKeys.add(key)
    try {
      const rows = await ctx.subagents.listDescendants(agent.session.id, new AbortController().signal)
      for (const row of rows) {
        if (row.kind !== 'child') continue
        const thread = threadOfLabel(row.label)
        if (thread === undefined || typeof row.id !== 'string' || row.id.length === 0) continue
        // Catalog order is chronological, so a name seen again is re-pointed at
        // its newest child and moves to the most-recently-used end.
        pool.threads.set(thread, { childId: row.id })
        const at = pool.order.indexOf(thread)
        if (at >= 0) pool.order.splice(at, 1)
        pool.order.push(thread)
      }
    } catch (error) {
      ctx.logger.warn(`study-team: could not read the executor pool (${errorText(error)})`)
    }
    return pool
  }

  /**
   * Mark one thread the most recently used.
   * @param pool - the pool to update.
   * @param thread - the thread that was just used.
   */
  const touchThread = (pool, thread) => {
    const at = pool.order.indexOf(thread)
    if (at >= 0) pool.order.splice(at, 1)
    pool.order.push(thread)
  }

  // ── the three helper tools ───────────────────────────────────────────────

  ctx.tools.register({
    name: 'ask_summarizer',
    description:
      'Ask the context summarizer what earlier conversation says about one specific need. '
      + 'It sees the earlier human prompts and final replies — not your reasoning, tool calls, or tool results — '
      + 'and returns only the parts relevant to your request. Use it for references to earlier turns '
      + '("like before", "continue", "the formula you gave me") instead of guessing from memory.',
    parameters: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description:
            'What the executor needs to know from the earlier conversation. Be specific, '
            + 'for example "the learner\'s stated exam scope and any topic they said they had already mastered".',
        },
      },
      required: ['request'],
      additionalProperties: false,
    },
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('ask_summarizer needs a calling agent')
      const transcript = await buildTranscript(agent)
      if (transcript.length === 0) {
        return 'No earlier conversation exists in this session, so there is nothing to summarize.'
      }
      const prompt = [
        'What is needed:',
        String(args.request).trim(),
        '',
        'Earlier conversation turns:',
        '',
        transcript,
      ].join('\n')
      const answered = await runChild(ctx, {
        preset: SUMMARIZER_PRESET,
        label: SUMMARIZER_LABEL,
        prompt,
        parent: agent,
        signal: exec.signal,
      })
      return answered.text
    },
  })

  ctx.tools.register({
    name: 'ask_explorer',
    description:
      'Ask the explorer to find relevant material in the course knowledge base (`knowledge_base/`) and the '
      + 'study memory (`memory/`). It searches read-only and reports the passages it found with their file '
      + 'paths and page anchors. It does not answer the question.',
    parameters: {
      type: 'object',
      properties: {
        request: {
          type: 'string',
          description: 'What to find, phrased as a search need rather than a question to answer.',
        },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Directories to search, relative to the working directory and inside it. '
            + 'Defaults to knowledge_base and memory. A directory that does not exist is skipped '
            + 'rather than searched elsewhere; an absolute path outside the working directory is refused.',
        },
      },
      required: ['request'],
      additionalProperties: false,
    },
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('ask_explorer needs a calling agent')
      const roots = Array.isArray(args.paths) && args.paths.length > 0 ? args.paths : DEFAULT_SEARCH_ROOTS
      const resolved = await resolveSearchRoots(ctx, agent, roots)

      // Nothing to search: answer without starting a child, so the explorer can
      // never widen the search on its own.
      if (resolved.existing.length === 0) {
        const looked = resolved.missing.length > 0 ? resolved.missing : roots.map(item => String(item))
        const lines = [
          'NO_SEARCH_ROOTS',
          `None of the requested directories exist: ${looked.join(', ')}.`,
          `The working directory is ${resolved.base}.`,
          'Tell the user nothing was found because those directories do not exist yet. '
          + 'Do not start a search anywhere else.',
        ]
        if (resolved.outside.length > 0) {
          lines.push(`Refused roots outside the working directory: ${resolved.outside.join(', ')}.`)
        }
        return lines.join('\n')
      }

      const prompt = [
        'Find material for this request:',
        String(args.request).trim(),
        '',
        `Your working directory is: ${resolved.base}`,
        'You may read and search ONLY inside these directories, and nowhere else:',
        ...resolved.existing.map(root => `- ${root}`),
        ...resolved.missing.length > 0
          ? ['', `These requested directories do not exist; do not look for them elsewhere: ${resolved.missing.join(', ')}`]
          : [],
        ...resolved.outside.length > 0
          ? ['', `These requested roots are outside your working directory and are refused: ${resolved.outside.join(', ')}`]
          : [],
        '',
        "Never search a parent directory, another drive, the user's home directory, or any path "
        + 'not listed above. Do not widen the search because a directory is missing.',
      ].join('\n')
      const answered = await runChild(ctx, {
        preset: EXPLORER_PRESET,
        label: EXPLORER_LABEL,
        prompt,
        parent: agent,
        signal: exec.signal,
      })
      return answered.text
    },
  })

  ctx.tools.register({
    name: 'ask_executor',
    description:
      'Hand the actual thinking to an executor and get the answer back. Send one self-contained brief: the '
      + "learner's request, the relevant history, the retrieved material with its file paths, and the learner's "
      + 'preferred explanation style when known. Each executor thread is a separate agent that keeps everything '
      + 'it has already worked out, and you must name the thread on every call: a question that continues an '
      + 'earlier subject goes to that same thread and may build on it instead of restating it, while a genuinely '
      + 'different subject needs a new name so it gets its own reasoning. Call `list_executors` first when you are '
      + 'unsure which threads exist.',
    parameters: {
      type: 'object',
      properties: {
        brief: {
          type: 'string',
          description:
            'The complete handoff: what the learner asked, what context matters, the material to use, '
            + 'and how the answer should be shaped.',
        },
        executor: {
          type: 'string',
          description:
            'Short kebab-case name of the executor thread this question belongs to, for example '
            + '`improper-integrals` or `odes`. Use an existing thread\u2019s name when the question continues that '
            + 'subject; invent a new short name when the subject is genuinely different, even when the learner '
            + 'asks it immediately after an unrelated question. Keep threads coarse: a handful of subjects, not '
            + 'one per question.',
        },
      },
      required: ['brief', 'executor'],
      additionalProperties: false,
    },
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('ask_executor needs a calling agent')
      const brief = String(args.brief).trim()
      if (brief.length === 0) throw new Error('ask_executor needs a non-empty brief')

      // An executor's file tools resolve against the directory it started in,
      // so a session that moves must not silently keep the old pool.
      const key = `${agent.id}|${workingDirectoryOf(ctx, agent)}`
      const pool = await ensurePool(agent, key)
      const thread = threadNameOf(args.executor)
      if (thread === undefined) {
        // Silently continuing the most recent thread is exactly how an unrelated
        // subject ends up sharing another executor's reasoning.
        throw new Error(
          'ask_executor needs an executor thread name: call list_executors to see which threads exist, '
          + 'or pass a new short name so this subject gets its own executor',
        )
      }
      const known = pool.threads.get(thread)

      if (known !== undefined) {
        try {
          const answer = await continueExecutor(agent, known, brief, exec.signal)
          touchThread(pool, thread)
          return answer
        } catch (error) {
          ctx.logger.warn(
            `study-team: continuing executor thread "${thread}" (${known.childId}) failed `
            + `(${errorText(error)}); starting a new executor for that thread`,
          )
          pool.threads.delete(thread)
        }
      }

      const started = await runChild(ctx, {
        preset: EXECUTOR_PRESET,
        label: threadLabel(thread),
        prompt: brief,
        parent: agent,
        signal: exec.signal,
      })
      pool.threads.set(thread, { childId: started.childId })
      touchThread(pool, thread)
      return started.text
    },
  })

  ctx.tools.register({
    name: 'list_executors',
    description:
      'List the executor threads this session has already started, most recently used first. Each thread is a '
      + 'separate executor agent with its own accumulated work, so use these names to decide whether a new '
      + 'question belongs to an existing thread or needs a new one.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('list_executors needs a calling agent')
      const key = `${agent.id}|${workingDirectoryOf(ctx, agent)}`
      const pool = await ensurePool(agent, key)
      if (pool.order.length === 0) {
        return 'No executor thread exists yet; ask_executor starts one and names it.'
      }
      const lines = [...pool.order].reverse().map((thread, index) => `${index === 0 ? '*' : '-'} ${thread}`)
      return [
        'Executor threads, most recently used first:',
        ...lines,
        '',
        'A question about a subject that is not listed here needs a new `executor` name, so it gets its own '
        + 'reasoning thread instead of piling onto an unrelated one.',
      ].join('\n')
    },
  })

  // ── background memory maintenance ────────────────────────────────────────

  /**
   * Fold one finished turn into the memory files.
   *
   * The turn's text comes from the fold the listener already built, and the
   * agent is captured by the listener while the runtime still holds it:
   * `ctx.subagents.startActivation` requires the exact live parent, and a
   * caller-delivered child stops being registered the moment its epoch
   * settles. Reading the log here instead would put an async disk read before
   * that requirement is checked, which is enough to lose the turn.
   *
   * @param agent - the live agent whose turn just ended.
   * @param prompts - the human messages admitted in that turn.
   * @param reply - the turn's final assistant text.
   */
  const runMemory = async (agent, prompts, reply) => {
    const previous = memoryQueue.get(agent.id) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const message = [
          'A turn just finished. Here is what the learner asked and what they were told.',
          '',
          'Learner:',
          prompts.join('\n\n'),
          '',
          'Reply the learner received:',
          reply,
          '',
          'Fold anything worth keeping into the memory files.',
        ].join('\n')
        try {
          await runChild(ctx, {
            preset: MEMORY_PRESET,
            label: MEMORY_LABEL,
            prompt: message,
            parent: agent,
            signal: new AbortController().signal,
          })
        } catch (error) {
          ctx.logger.warn(`study-team: memory maintenance failed: ${errorText(error)}`)
        }
      })
      .catch(error => {
        ctx.logger.warn(`study-team: memory maintenance failed: ${errorText(error)}`)
      })
    memoryQueue.set(agent.id, next)
    try {
      await next
    } finally {
      if (memoryQueue.get(agent.id) === next) memoryQueue.delete(agent.id)
    }
  }

  /** Start memory maintenance without ever letting a failure escape the listener. */
  const startMemory = (agent, prompts, reply) => {
    void runMemory(agent, prompts, reply).catch((error) => {
      ctx.logger.warn(`study-team: memory maintenance failed: ${errorText(error)}`)
    })
  }

  /**
   * Tell the lead which helper agents from earlier work are still running, so it
   * neither waits blindly nor assumes a finished result. Memory maintenance is
   * excluded: it is background bookkeeping, not a helper the lead is waiting on.
   */
  const injectHelperStatus = async (session) => {
    const agent = ctx.agents.get(session.id)
    if (agent === undefined || agent.session !== session) return
    let rows
    try {
      rows = await ctx.subagents.listDescendants(session.id, new AbortController().signal)
    } catch {
      return
    }
    const running = rows.filter(row => row.kind === 'child'
      && row.activity === 'running'
      && row.label !== MEMORY_LABEL)
    if (running.length === 0) return
    const names = running.map(row => row.path ?? row.label ?? 'a helper').join(', ')
    const text = `[study team] ${running.length} helper agent(s) started earlier are still running: ${names}. `
      + 'Their results arrive on their own; do not wait for them unless you need them to finish this answer.'
    try {
      agent.inject({
        id: makeMessageId(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: STATUS_SOURCE },
      })
    } catch (error) {
      ctx.logger.warn(`study-team: helper status injection failed: ${errorText(error)}`)
    }
  }

  const onSessionEvent = (session, event) => {
    if (event.type === 'turn/start') {
      const lead = isLeadSession(session)
      const awaited = replyWaiters.has(session.id)
      if (!lead && !awaited) return
      // Human prompts only matter for a lead session's memory; an executor's
      // turn is driven by the lead's brief, not by the learner.
      turnFold.set(session.id, { turn: event.data.turn, prompts: [], reply: '', collectPrompts: lead })
      if (lead) defer(() => injectHelperStatus(session))
      return
    }

    const state = turnFold.get(session.id)
    const waiter = replyWaiters.get(session.id)

    if (event.type === 'turn/end') {
      turnFold.delete(session.id)
      const completed = event.data?.reason?.kind === 'completed'
      if (waiter !== undefined) {
        replyWaiters.delete(session.id)
        if (completed && state !== undefined && state.reply.length > 0) waiter.resolve(state.reply)
        else waiter.reject(new Error(`the executor did not answer (${event.data?.reason?.kind ?? 'unknown'})`))
        return
      }
      if (!isLeadSession(session) || !completed) return
      if (state === undefined || state.prompts.length === 0 || state.reply.length === 0) return
      // Capture the parent here: this is the last moment it is guaranteed to be
      // registered, and `startActivation` requires the exact live agent.
      const agent = ctx.agents.get(session.id)
      if (agent === undefined || agent.session !== session) return
      startMemory(agent, state.prompts, state.reply)
      return
    }

    if (state === undefined || !isAppended(event)) return
    if (event.type === 'user/message') {
      if (!state.collectPrompts || event.data?.source?.kind !== 'user') return
      const text = textOf(event.data.content)
      if (text.length > 0) state.prompts.push(text)
      return
    }
    if (event.type === 'assistant/message') {
      if (event.data?.turn !== state.turn) return
      const text = textOf(event.data.message?.content)
      if (text.length > 0) state.reply = text
    }
  }

  // Scope-filtered dispatch would already deliver this preset's own sessions
  // here, but a listener that silently receives nothing would break memory
  // maintenance without any error. `global` bypasses the filter, and the
  // preset guard above keeps the work precise; if the option is unsupported,
  // the plain registration is the best available fallback.
  try {
    ctx.on('session/event', onSessionEvent, { global: true })
  } catch (error) {
    ctx.logger.warn(`study-team: global session listener unavailable (${errorText(error)}); using scope filtering`)
    ctx.on('session/event', onSessionEvent)
  }
}
