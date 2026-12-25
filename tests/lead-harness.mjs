/**
 * Offline harness for the study-team lead plugin.
 *
 * It builds a fake Cordis context, applies `lead.js`, and exercises the three
 * helper tools plus the turn-end memory trigger against a synthetic session log.
 * Run with: node .tmp/study-team-harness.mjs
 */

import { apply, name, inject } from '../lead.js'

const results = []
let failures = 0

function check(label, condition, detail = '') {
  results.push(`${condition ? 'PASS' : 'FAIL'}  ${label}${condition || detail === '' ? '' : ` — ${detail}`}`)
  if (!condition) failures += 1
}

// ---------------------------------------------------------------------------
// Synthetic session log: two settled turns, plus an open third turn.
// ---------------------------------------------------------------------------

const seq = (n) => n

const events = [
  { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
  {
    type: 'user/message',
    seq: 2,
    time: 2,
    data: {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: '什么是梯度下降？' }],
      source: { kind: 'user' },
    },
  },
  {
    type: 'user/message',
    seq: 3,
    time: 3,
    data: {
      id: 'inj1',
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>skill catalog…</system-reminder>' }],
      source: { kind: 'skill-invocation' },
    },
  },
  {
    type: 'assistant/message',
    seq: 4,
    time: 4,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'reasoning', text: '我先想想…' }],
        source: { kind: 'model' },
      },
      stream: [],
    },
  },
  {
    type: 'assistant/message',
    seq: 5,
    time: 5,
    data: {
      turn: 1,
      step: 2,
      message: {
        id: 'a2',
        role: 'assistant',
        content: [
          { type: 'text', text: '梯度下降沿负梯度方向迭代更新参数。' },
          { type: 'tool-call', id: 't1', name: 'read', arguments: '{}' },
        ],
        source: { kind: 'model' },
      },
      stream: [],
    },
  },
  { type: 'tool/result', seq: 6, time: 6, data: { turn: 1, step: 2, message: { id: 'tr1' } } },
  { type: 'turn/end', seq: 7, time: 7, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 8, time: 8, data: { turn: 2 } },
  {
    type: 'user/message',
    seq: 9,
    time: 9,
    data: {
      id: 'u2',
      role: 'user',
      content: [{ type: 'text', text: '我还是不懂学习率。' }],
      source: { kind: 'user' },
    },
  },
  {
    type: 'assistant/message',
    seq: 10,
    time: 10,
    data: {
      turn: 2,
      step: 1,
      message: {
        id: 'a3',
        role: 'assistant',
        content: [{ type: 'text', text: '学习率决定每步走多远。' }],
        source: { kind: 'model' },
      },
      stream: [],
    },
  },
  { type: 'turn/end', seq: 11, time: 11, data: { turn: 2, reason: { kind: 'completed' } } },
  // A compaction replacement shadows the early turns; its summary is not part
  // of the human-facing transcript and must not replace turn 2's reply.
  {
    type: 'assistant/message',
    seq: 15,
    time: 15,
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 11 },
    data: {
      turn: 2,
      step: 2,
      message: {
        id: 'a-compact',
        role: 'assistant',
        content: [{ type: 'text', text: '（压缩摘要：早期对话已折叠）' }],
        source: { kind: 'model' },
      },
      stream: [],
    },
  },
  { type: 'turn/start', seq: 12, time: 12, data: { turn: 3 } },
  {
    type: 'user/message',
    seq: 13,
    time: 13,
    data: {
      id: 'u3',
      role: 'user',
      content: [{ type: 'text', text: '那批量大小呢？' }],
      source: { kind: 'user' },
    },
  },
  {
    type: 'assistant/message',
    seq: 14,
    time: 14,
    data: {
      turn: 3,
      step: 1,
      message: {
        id: 'a4',
        role: 'assistant',
        content: [{ type: 'text', text: '（这一步还在进行中，正在决定要查什么）' }],
        source: { kind: 'model' },
      },
      stream: [],
    },
  },
]

function makeSession(id = 'session-lead') {
  return {
    id,
    readEvents: async () => events,
  }
}

// ---------------------------------------------------------------------------
// Fake context
// ---------------------------------------------------------------------------

const registered = new Map()
const activations = []
const listeners = []
const warnings = []
const injected = []
const logger = { warn: (message) => warnings.push(String(message)), info: () => {}, error: () => {} }

const leadAgent = { id: 'session-lead', session: null, inject: (message) => injected.push(message) }
leadAgent.session = makeSession()
const contextSession = { id: 'ctx-1' }

/** Directories the fake filesystem reports as existing. */
const existingDirs = new Set(['C:\\study\\knowledge_base', 'C:\\study\\memory', 'C:\\study\\notes'])
/** Directory that is named but absent. */
existingDirs.delete('C:\\study\\notes')
/** The session's working directory, which a test may change. */
let currentDirectory = 'C:\\study'

let childReply = 'stub child reply'
let childStopReason = 'completed'
const childPrompts = []
/** The answer a continued executor returns. */
let executorReply = 'continued executor reply'
/** Every message the plugin sent to an already-running child. */
const sentMessages = []
/** Durable child ids handed back by startActivation, in activation order. */
const activationChildIds = []
/** Set once the plugin registers its listener, so a fake send can replay a turn. */
const listenerRef = { current: null }

/** Build the events a continued child produces for one reply. */
function continuedTurnEvents(childId, reply) {
  return [
    { type: 'turn/start', seq: 100, time: 100, data: { turn: 2 } },
    {
      type: 'assistant/message',
      seq: 101,
      time: 101,
      surfaceOp: 'append',
      data: {
        turn: 2,
        step: 1,
        message: {
          id: 'a-continued',
          role: 'assistant',
          content: [{ type: 'text', text: reply }],
          source: { kind: 'model' },
        },
        stream: [],
      },
    },
    { type: 'turn/end', seq: 102, time: 102, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
}

const ctx = {
  logger,
  tools: { register: (definition) => registered.set(definition.name, definition) },
  subagents: {
    startActivation: async (spec) => {
      activations.push(spec)
      childPrompts.push(spec.prompt.map(part => part.text).join(''))
      const index = activations.length
      const childId = `child-${index}`
      activationChildIds.push(childId)
      return {
        childId,
        name: `agent-${index}`,
        result: Promise.resolve({
          output: [{ type: 'text', text: childReply }],
          stopReason: childStopReason,
        }),
        dispose: async () => {},
      }
    },
    // A continued child answers on its own session, so the fake replays that
    // session's turn through the plugin's listener after accepting the message.
    sendMessage: async (_sender, targetId, content) => {
      sentMessages.push({ targetId, text: content.map(part => part.text).join('') })
      const events = continuedTurnEvents(targetId, executorReply)
      setTimeout(() => {
        for (const event of events) listenerRef.current?.({ id: targetId }, event)
      }, 0)
      return 'message-1'
    },
    listDescendants: async () => [],
  },
  agents: { get: (id) => (id === 'session-lead' ? leadAgent : undefined) },
  get: (key) => {
    if (key === 'agentPresets') {
      return { presetForSession: (session) => (session.id === 'session-lead' ? 'study-lead' : 'standard') }
    }
    if (key === 'workingDirectory') return { get: () => currentDirectory }
    if (key === 'fs') {
      return {
        resolve: async (path) => ({ displayPath: path, targetKey: path }),
        stat: async (target) => (existingDirs.has(target.displayPath) ? { type: 'directory' } : undefined),
      }
    }
    return undefined
  },
  on: (event, listener) => listeners.push({ event, listener }),
  effect: (factory) => {
    factory()
    return () => {}
  },
}

// ---------------------------------------------------------------------------
// Apply and inspect the registrations
// ---------------------------------------------------------------------------

apply(ctx)
// The plugin registers its session listener during apply; the fake sendMessage
// replays a continued child's turn through it.
listenerRef.current = listeners.find(entry => entry.event === 'session/event')?.listener ?? null

check('plugin name', name === 'study-team-lead', name)
check('injected services', Array.isArray(inject) && inject.includes('subagents'), JSON.stringify(inject))
check('four tools registered', registered.size === 4, [...registered.keys()].join(','))
check('ask_summarizer present', registered.has('ask_summarizer'))
check('ask_explorer present', registered.has('ask_explorer'))
check('ask_executor present', registered.has('ask_executor'))
check('list_executors present', registered.has('list_executors'))

for (const [toolName, definition] of registered) {
  check(`${toolName} declares host independent`, definition.host === 'independent', String(definition.host))
  check(`${toolName} has object parameters`, definition.parameters?.type === 'object', JSON.stringify(definition.parameters)?.slice(0, 80))
  check(`${toolName} has output.render`, typeof definition.output?.render === 'function')
  check(
    `${toolName} renders text`,
    Array.isArray(definition.output.render({}, 'hello')) && definition.output.render({}, 'hello')[0].text === 'hello',
  )
}

check('ask_summarizer requires request', registered.get('ask_summarizer').parameters.required.includes('request'))
check('ask_explorer allows paths', Boolean(registered.get('ask_explorer').parameters.properties.paths))
check('ask_executor requires brief', registered.get('ask_executor').parameters.required.includes('brief'))
check('ask_executor requires a thread name', registered.get('ask_executor').parameters.required.includes('executor'))

// ---------------------------------------------------------------------------
// Exercise ask_summarizer with the synthetic log
// ---------------------------------------------------------------------------

const exec = { agent: leadAgent, signal: new AbortController().signal, callId: 'call-1', name: 'x', arguments: {} }

childReply = '第二轮的结论：学习率决定每步走多远。'
const summary = await registered.get('ask_summarizer').execute({ request: '学习者对学习率的困惑' }, exec)

check('summarizer returned child text', summary.includes('学习率决定每步走多远'), summary)
const summaryPrompt = childPrompts.at(-1)
check('summary prompt carries the request', summaryPrompt.includes('学习者对学习率的困惑'))
check('transcript keeps early human prompt', summaryPrompt.includes('什么是梯度下降？'))
check('transcript keeps first turn final reply', summaryPrompt.includes('梯度下降沿负梯度方向迭代更新参数。'))
check('transcript keeps second turn final reply', summaryPrompt.includes('学习率决定每步走多远。'))
check('transcript keeps the open turn prompt', summaryPrompt.includes('那批量大小呢？'))
check('transcript drops reasoning', !summaryPrompt.includes('我先想想'), summaryPrompt)
check('transcript drops tool calls', !summaryPrompt.includes('tool-call') && !summaryPrompt.includes('read'))
check('transcript drops injected skill catalog', !summaryPrompt.includes('skill catalog'), summaryPrompt)
check('transcript drops the in-flight step text', !summaryPrompt.includes('正在决定要查什么'), summaryPrompt)
check('transcript drops compaction replacements', !summaryPrompt.includes('压缩摘要'), summaryPrompt)

const summarizerActivation = activations.at(-1)
check('summarizer uses its preset', summarizerActivation.agentPreset === 'study-summarizer', summarizerActivation.agentPreset)
check('summarizer delivery is caller', summarizerActivation.delivery === 'caller', summarizerActivation.delivery)
check('summarizer provider is spawn', summarizerActivation.provider === 'spawn', summarizerActivation.provider)
check('summarizer parent is the lead', summarizerActivation.parent === leadAgent)

// The summarizer receives the complete transcript, even when it exceeds the
// removed legacy character cap. Use a separate readEvents source so the rest
// of the harness keeps its small synthetic log.
const longHumanText = '很长的历史内容'.repeat(5000)
const longSession = {
  id: 'session-lead',
  readEvents: async () => [...events,
    { type: 'turn/start', seq: 1000, time: 1000, data: { turn: 99 } },
    { type: 'user/message', seq: 1001, time: 1001, data: { content: [{ type: 'text', text: longHumanText }], source: { kind: 'user' } } },
    { type: 'turn/end', seq: 1002, time: 1002, data: { turn: 99, reason: { kind: 'completed' } } },
  ],
}
const originalLeadSession = leadAgent.session
leadAgent.session = longSession
await registered.get('ask_summarizer').execute({ request: '完整历史' }, exec)
leadAgent.session = originalLeadSession
const longSummaryPrompt = childPrompts.at(-1)
check('transcript has no character cap', longSummaryPrompt.includes(longHumanText), `prompt length ${longSummaryPrompt.length}`)
check('uncapped transcript keeps earliest context', longSummaryPrompt.includes('什么是梯度下降？'), `prompt length ${longSummaryPrompt.length}`)

// ---------------------------------------------------------------------------
// Exercise ask_explorer and ask_executor
// ---------------------------------------------------------------------------

childReply = 'knowledge_base/notes/第2讲.md: 学习率过大会震荡。'
const explorerActivationsBefore = activations.length
await registered.get('ask_explorer').execute({ request: '学习率的影响' }, exec)
const explorerPrompt = childPrompts.at(-1)
check(
  'explorer lists the existing roots as absolute paths',
  explorerPrompt.includes('C:\\study\\knowledge_base') && explorerPrompt.includes('C:\\study\\memory'),
  explorerPrompt,
)
check(
  'explorer forbids searching outside the roots',
  explorerPrompt.includes('ONLY inside these directories') && explorerPrompt.includes('Never search a parent directory'),
  explorerPrompt,
)
check('explorer uses its preset', activations.at(-1).agentPreset === 'study-explorer')
check('explorer started exactly one child', activations.length === explorerActivationsBefore + 1)

// A root that does not exist must not become a wider search.
const missingRootActivations = activations.length
childReply = 'should never be requested'
const missingAnswer = await registered.get('ask_explorer').execute({ request: 'x', paths: ['absent'] }, exec)
check('missing root returns NO_SEARCH_ROOTS', missingAnswer.startsWith('NO_SEARCH_ROOTS'), missingAnswer)
check('missing root starts no child', activations.length === missingRootActivations)
check('missing root is reported', missingAnswer.includes('C:\\study\\absent'), missingAnswer)

// A root outside the working directory is refused.
const outsideActivations = activations.length
const outsideAnswer = await registered.get('ask_explorer').execute({ request: 'x', paths: ['D:\\课件'] }, exec)
check('outside root returns NO_SEARCH_ROOTS', outsideAnswer.startsWith('NO_SEARCH_ROOTS'), outsideAnswer)
check('outside root starts no child', activations.length === outsideActivations)
check('outside root is refused by name', outsideAnswer.includes('D:\\课件'), outsideAnswer)

// A mix keeps the good root and reports the refused one.
childReply = 'memory/MEMORY.md: nothing yet.'
await registered.get('ask_explorer').execute({ request: 'x', paths: ['memory', 'D:\\课件'] }, exec)
const mixedPrompt = childPrompts.at(-1)
check('mixed roots keep the allowed directory', mixedPrompt.includes('- C:\\study\\memory'), mixedPrompt)
check('mixed roots refuse the outside directory', mixedPrompt.includes('D:\\课件') && mixedPrompt.includes('refused'), mixedPrompt)
check('mixed roots never list the outside directory as allowed', !mixedPrompt.includes('- D:\\课件'), mixedPrompt)

childReply = '答案是……'
await registered.get('ask_executor').execute({ brief: '给这位学习者解释批量大小。', executor: 'improper-integrals' }, exec)
check('executor passes the brief verbatim', childPrompts.at(-1) === '给这位学习者解释批量大小。', childPrompts.at(-1))
check('executor uses its preset', activations.at(-1).agentPreset === 'study-executor')
check('the executor thread is recorded in its label', activations.at(-1).label === 'study answer: improper-integrals', activations.at(-1).label)

// ── executor pool: the lead routes a question to a related thread ───────────
const firstExecutorChild = activationChildIds.at(-1)
const reuseActivationsBefore = activations.length
executorReply = '复用后的新回答：学习率就是步长。'
const reusedAnswer = await registered.get('ask_executor').execute({ brief: '接着刚才的话题讲学习率。', executor: 'improper-integrals' }, exec)
check('a reused thread returns its answer', reusedAnswer === executorReply, reusedAnswer)
check('reuse starts no new child', activations.length === reuseActivationsBefore, `got ${activations.length - reuseActivationsBefore}`)
check('reuse targets that thread\u2019s executor', sentMessages.at(-1)?.targetId === firstExecutorChild, `${sentMessages.at(-1)?.targetId} vs ${firstExecutorChild}`)
check('reuse hands over the new brief', sentMessages.at(-1)?.text === '接着刚才的话题讲学习率。', sentMessages.at(-1)?.text)

// An unrelated subject opens a second thread instead of joining the first.
const secondThreadBefore = activations.length
childReply = '常微分方程的回答'
const otherAnswer = await registered.get('ask_executor').execute({ brief: '讲一下一阶线性常微分方程。', executor: 'odes' }, exec)
check('a new subject starts a second executor', activations.length === secondThreadBefore + 1, `got ${activations.length - secondThreadBefore}`)
check('the second thread has its own label', activations.at(-1).label === 'study answer: odes', activations.at(-1).label)
check('the second thread answers', otherAnswer === '常微分方程的回答', otherAnswer)
check('the first thread is untouched by the second', activations.length === secondThreadBefore + 1)
childReply = 'stub child reply'

// A missing name is refused loudly instead of silently joining the last thread:
// that silent default is what let an unrelated subject share another executor.
let unnamedRefused = false
let unnamedMessage = ''
try {
  await registered.get('ask_executor').execute({ brief: '再举一个例子。' }, exec)
} catch (error) {
  unnamedRefused = true
  unnamedMessage = String(error.message)
}
check('a missing thread name is refused', unnamedRefused, unnamedMessage)
check('the refusal points at list_executors', unnamedMessage.includes('list_executors'), unnamedMessage)

// The lead can ask what already exists, and the answer tells it how to route.
const listing = await registered.get('list_executors').execute({}, exec)
check('list_executors names both threads', listing.includes('improper-integrals') && listing.includes('odes'), listing)
check('list_executors lists the most recent first', listing.indexOf('odes') < listing.indexOf('improper-integrals'), listing)
check('list_executors explains the new-subject rule', listing.includes('needs a new `executor` name'), listing)
// A session that moves directory must not keep an executor pointed at the old one.
const movedBefore = activations.length
currentDirectory = 'D:\\另一门课'
childReply = '新目录里的回答'
const movedAnswer = await registered.get('ask_executor').execute({ brief: '换个目录再问。', executor: 'improper-integrals' }, exec)
check('a moved directory starts a fresh executor', activations.length === movedBefore + 1, `got ${activations.length - movedBefore}`)
check('the fresh executor answers', movedAnswer === '新目录里的回答', movedAnswer)
currentDirectory = 'C:\\study'
childReply = 'stub child reply'

// A continuation that fails must fall back to a fresh executor for that thread.
const fallbackWarnings = warnings.length
executorReply = ''
childReply = '新执行 agent 的回答'
const fallbackAnswer = await registered.get('ask_executor').execute({ brief: '再问一次。', executor: 'improper-integrals' }, exec)
check('a failed continuation is reported', warnings.slice(fallbackWarnings).some(item => item.includes('continuing executor')), warnings.slice(fallbackWarnings).join(' | '))
check('a failed continuation falls back to spawning', activations.length > reuseActivationsBefore, `got ${activations.length - reuseActivationsBefore}`)
check('the fallback returns the fresh answer', fallbackAnswer === '新执行 agent 的回答', fallbackAnswer)

// An empty child answer must surface as a tool error, not a silent empty string.
childReply = ''
let threw = false
try {
  await registered.get('ask_explorer').execute({ request: '空回答测试', paths: ['memory'] }, exec)
} catch (error) {
  threw = true
  check('empty child answer reports the stop reason', String(error.message).includes('returned no answer'), String(error.message))
}
check('empty child answer throws', threw)
childReply = 'stub child reply'

// ---------------------------------------------------------------------------
// Memory trigger
// ---------------------------------------------------------------------------

const memoryBefore = activations.length
const sessionEventListener = listeners.find(entry => entry.event === 'session/event')
check('session/event listener registered', Boolean(sessionEventListener))
listenerRef.current = sessionEventListener?.listener ?? null

childReply = 'memory files updated: memory/topics/optimisation.md'
// Only warnings raised from here on belong to memory maintenance.
warnings.length = 0
// Replay the whole synthetic log: the turn fold is built from the event stream,
// exactly as it is live, with no log read at turn end.
for (const event of events) sessionEventListener.listener(leadAgent.session, event)
await new Promise(resolve => setTimeout(resolve, 120))

const memoryActivations = activations.slice(memoryBefore)
const memoryPrompts = memoryActivations.map(item => item.prompt.map(part => part.text).join(''))
check('one memory activation per completed turn', memoryActivations.length === 2, `got ${memoryActivations.length}`)
check('every activation is the memory preset', memoryActivations.every(item => item.agentPreset === 'study-memory'))
check('first turn carries its learner prompt', memoryPrompts[0]?.includes('什么是梯度下降？'), memoryPrompts[0])
check('first turn carries its reply', memoryPrompts[0]?.includes('梯度下降沿负梯度方向迭代更新参数。'), memoryPrompts[0])
check('second turn carries its learner prompt', memoryPrompts[1]?.includes('我还是不懂学习率。'), memoryPrompts[1])
check('second turn carries its reply', memoryPrompts[1]?.includes('学习率决定每步走多远。'), memoryPrompts[1])
check('memory prompts exclude reasoning', memoryPrompts.every(text => !text.includes('我先想想')), memoryPrompts.join(' | '))
check('memory prompts exclude compaction replacements', memoryPrompts.every(text => !text.includes('压缩摘要')), memoryPrompts.join(' | '))
check('the open turn produced no activation', memoryActivations.length === 2)

// An aborted turn must not update memory.
const abortedBefore = activations.length
const abortedTurn = [
  { type: 'turn/start', seq: 20, time: 20, data: { turn: 4 } },
  { type: 'user/message', seq: 21, time: 21, surfaceOp: 'append', data: { id: 'u4', role: 'user', content: [{ type: 'text', text: '临时问题' }], source: { kind: 'user' } } },
  { type: 'assistant/message', seq: 22, time: 22, surfaceOp: 'append', data: { turn: 4, step: 1, message: { id: 'a4b', role: 'assistant', content: [{ type: 'text', text: '临时回答' }], source: { kind: 'model' } }, stream: [] } },
  { type: 'turn/end', seq: 23, time: 23, data: { turn: 4, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
]
for (const event of abortedTurn) sessionEventListener.listener(leadAgent.session, event)
await new Promise(resolve => setTimeout(resolve, 60))
check('an aborted turn does not update memory', activations.length === abortedBefore, `got ${activations.length - abortedBefore}`)

// A session that is not driven by the study-lead preset must stay silent.
const childSession = makeSession('session-child')
const childBefore = activations.length
for (const event of events) sessionEventListener.listener(childSession, event)
await new Promise(resolve => setTimeout(resolve, 60))
check('child sessions do not trigger memory', activations.length === childBefore, `got ${activations.length - childBefore}`)

// A turn that admitted no human prompt must stay silent.
const promptlessBefore = activations.length
sessionEventListener.listener(leadAgent.session, { type: 'turn/start', seq: 30, time: 30, data: { turn: 5 } })
sessionEventListener.listener(leadAgent.session, { type: 'assistant/message', seq: 31, time: 31, surfaceOp: 'append', data: { turn: 5, step: 1, message: { id: 'a5', role: 'assistant', content: [{ type: 'text', text: '只有回复没有问题' }], source: { kind: 'model' } }, stream: [] } })
sessionEventListener.listener(leadAgent.session, { type: 'turn/end', seq: 32, time: 32, data: { turn: 5, reason: { kind: 'completed' } } })
await new Promise(resolve => setTimeout(resolve, 60))
check('a turn with no human prompt does not update memory', activations.length === promptlessBefore, `got ${activations.length - promptlessBefore}`)
check('memory maintenance logs no warnings', warnings.length === 0, warnings.join(' | '))

// Status injection path (no running helpers) must stay silent.
sessionEventListener.listener(leadAgent.session, { type: 'turn/start', seq: 12, time: 12, data: { turn: 3 } })
await new Promise(resolve => setTimeout(resolve, 50))
check('no status injection without running helpers', injected.length === 0, String(injected.length))

// ---------------------------------------------------------------------------
// Executor recovery after a DSH restart
// ---------------------------------------------------------------------------

// A second apply() stands for a fresh process: its in-memory executor map is
// empty, but the previous executor is still named in the session's catalog.
const recovered = { registered: new Map(), activations: [], sends: [], listener: null, warnings: [] }
const recoveredCtx = {
  logger: { warn: (message) => recovered.warnings.push(String(message)), info: () => {}, error: () => {} },
  tools: { register: (definition) => recovered.registered.set(definition.name, definition) },
  subagents: {
    startActivation: async (spec) => {
      recovered.activations.push(spec)
      return {
        childId: 'child-brand-new',
        name: 'agent-new',
        result: Promise.resolve({ output: [{ type: 'text', text: 'fresh spawn' }], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
    sendMessage: async (_sender, targetId, content) => {
      recovered.sends.push({ targetId, text: content.map(part => part.text).join('') })
      const events = continuedTurnEvents(targetId, 'recovered executor answer')
      setTimeout(() => {
        for (const event of events) recovered.listener?.({ id: targetId }, event)
      }, 0)
      return 'message-recovered'
    },
    listDescendants: async () => [
      {
        kind: 'child',
        id: 'child-from-yesterday',
        parentId: 'session-lead',
        depth: 1,
        mode: 'continuable',
        label: 'study answer: improper-integrals',
        activity: 'inactive',
        hasChildren: false,
      },
    ],
  },
  agents: { get: (id) => (id === 'session-lead' ? leadAgent : undefined) },
  get: (key) => {
    if (key === 'agentPresets') return { presetForSession: (session) => (session.id === 'session-lead' ? 'study-lead' : 'standard') }
    if (key === 'workingDirectory') return { get: () => 'C:\\study' }
    if (key === 'fs') return { resolve: async (path) => ({ displayPath: path }), stat: async () => undefined }
    return undefined
  },
  on: (event, listener) => { if (event === 'session/event') recovered.listener = listener },
  effect: (factory) => { factory(); return () => {} },
}

apply(recoveredCtx)
const recoveredAnswer = await recovered.registered.get('ask_executor').execute({ brief: '昨天那道题接着讲。', executor: 'improper-integrals' }, exec)
check('a fresh process recovers the earlier executor', recoveredAnswer === 'recovered executor answer', recoveredAnswer)
check('recovery starts no new child', recovered.activations.length === 0, `got ${recovered.activations.length}`)
check('recovery continues the recorded child', recovered.sends.at(-1)?.targetId === 'child-from-yesterday', `${recovered.sends.at(-1)?.targetId}`)
check('recovery hands over the new brief', recovered.sends.at(-1)?.text === '昨天那道题接着讲。', recovered.sends.at(-1)?.text)
const recoveredListing = await recovered.registered.get('list_executors').execute({}, exec)
check('recovery restores the thread name as well', recoveredListing.includes('improper-integrals'), recoveredListing)
check('recovery raised no warnings', recovered.warnings.length === 0, recovered.warnings.join(' | '))

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

console.log(results.join('\n'))
console.log(`\n${results.length - failures}/${results.length} checks passed`)
process.exit(failures === 0 ? 0 : 1)
