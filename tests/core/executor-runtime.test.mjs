import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../../src/config.js'
import { ExecutorRuntime } from '../../src/executors/runtime.js'

const defaultSource = {
  kind: 'model',
  provider: 'provider-a',
  model: 'model-a',
}
const appended = (text, source = defaultSource, extra = {}) => ({
  type: 'assistant/message',
  surfaceOp: 'append',
  data: {
    turn: 1,
    message: { role: 'assistant', content: [{ type: 'text', text }], source },
  },
  ...extra,
})

const markdown = [
  '## 积分',
  '',
  '```python',
  'from sympy import symbols, integrate',
  'x = symbols("x")',
  'print(integrate(x**2, x))',
  '```',
  '',
  '结果示例：',
  '',
  '```json',
  '{"answer": "x^3/3", "note": "不是协议封包"}',
  '```',
  '',
].join('\n')

async function harness(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'study-executor-runtime-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // The runtime canonicalizes its workspace (realpath), which can differ from the raw temp path.
  const workspace = await realpath(root)
  const runs = [...(options.runs ?? [])]
  const continuations = [...(options.continuations ?? [])]
  const calls = { runs: [], continuations: [], releases: [] }
  const sessions = new Map()
  const eventsOf = (next) => {
    if (next !== null && typeof next === 'object' && 'events' in next) return next.events
    return [appended(typeof next === 'string' ? next : next.text)]
  }
  const child = {
    id: 'child-live',
    session: { header: { cwd: workspace, agentPreset: 'study-executor' } },
  }
  const children = {
    run: async (spec) => {
      calls.runs.push(spec)
      const next = runs.length > 0 ? runs.shift() : 'default'
      if (next instanceof Error) throw next
      const childId = next.childId ?? `child-${calls.runs.length}`
      sessions.set(childId, eventsOf(next))
      return { childId, text: typeof next === 'string' ? next : next.text }
    },
    continue: async (spec) => {
      calls.continuations.push(spec)
      const next = continuations.length > 0 ? continuations.shift() : 'continued'
      if (next instanceof Error) throw next
      sessions.set(spec.childId, eventsOf(next))
      return {
        childId: spec.childId,
        text: typeof next === 'string' ? next : next.text,
      }
    },
    ensureLive: async (childId) => ({ ...child, id: childId }),
    release: async (childId) => {
      calls.releases.push(childId)
    },
  }
  const ctx = {
    get: (key) => (key === 'workingDirectory' ? { get: () => workspace } : undefined),
    agents: { get: () => undefined },
    sessionQuery: {
      readSession: async (childId) => ({
        session: { cwd: workspace, agentPreset: 'study-executor' },
        events: [...(sessions.get(childId) ?? [appended('default')])],
      }),
    },
    subagents: {
      listDescendants: async () =>
        options.descendants ?? [
          {
            kind: 'child',
            id: 'child-1',
            mode: 'continuable',
            label: 'Study Executor: integrals',
          },
        ],
    },
    logger: { warn: () => {} },
  }
  const runtime = new ExecutorRuntime({
    ctx,
    children,
    config: resolveConfig({ executorPoolSize: options.poolSize ?? 8 }),
  })
  const agent = {
    id: 'lead-1',
    session: { id: 'lead-1', header: { cwd: workspace } },
  }
  return { runtime, agent, workspace, calls, sessions }
}

const ask = (h, brief = 'brief') =>
  h.runtime.ask(h.agent, { executor: 'integrals', brief }, new AbortController().signal)

test('initial answer creates one persistent generation and returns text with its real model source', async (t) => {
  const h = await harness(t, { runs: [markdown] })
  const result = await ask(h, '解释积分')
  assert.equal(result.text, markdown)
  assert.deepEqual(result.source, {
    kind: 'model',
    provider: 'provider-a',
    model: 'model-a',
  })
  assert.equal(result.route, 'new')
  assert.equal(result.entry.generation, 1)
  assert.match(h.calls.runs[0].prompt, /Your scratch directory:/)
  assert.ok(
    h.calls.runs[0].prompt.includes(result.entry.scratchDir),
    'the run prompt must name the scratch directory',
  )
  assert.ok(
    h.calls.runs[0].prompt.includes(path.join(h.workspace, '.study-scratch', 'uv-cache')),
    'the run prompt must name the shared uv cache',
  )
  assert.equal(h.calls.runs[0].preserveText, true)
  assert.equal((await h.runtime.list(h.agent)).length, 1)
  assert.equal(h.calls.runs[0].label, 'Study Executor: integrals')
})

test('plain Markdown with code blocks is delivered byte-for-byte without any continuation round', async (t) => {
  const text = `\n\n${markdown}  \n\n`
  const h = await harness(t, { runs: [text] })
  const result = await ask(h)
  assert.equal(result.text, text)
  assert.equal(h.calls.runs.length, 1)
  assert.equal(h.calls.continuations.length, 0)
})

test('text shaped like the old protocol envelope or a bare JSON value is returned as-is', async (t) => {
  const bare = ['{', '  "kind": "context_request",', '  "requests": [{"id": "req-1"}]', '}'].join(
    '\n',
  )
  for (const text of [
    JSON.stringify({ version: 1, kind: 'answer', answer: 'wrapped' }),
    bare,
    'not json',
  ]) {
    const h = await harness(t, { runs: [text] })
    const result = await ask(h)
    assert.equal(result.text, text)
    assert.equal(h.calls.continuations.length, 0)
  }
})

test('source is the last appended non-empty assistant message that carries model metadata', async (t) => {
  const older = {
    kind: 'model',
    provider: 'older-provider',
    model: 'older-model',
  }
  const latest = {
    kind: 'model',
    provider: 'latest-provider',
    model: 'latest-model',
  }
  const toolOnly = {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: {
      turn: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call' }] },
    },
  }
  const h = await harness(t, {
    runs: [
      {
        text: 'answer',
        events: [
          appended('older answer', older),
          appended('   \n', latest),
          appended('replaced surface', latest, { surfaceOp: 'replace' }),
          appended('tool metadata only', { kind: 'tool', name: 'read' }),
          appended('model metadata without a model id', {
            kind: 'model',
            provider: 'p',
          }),
          toolOnly,
          appended('final answer', latest),
        ],
      },
    ],
  })
  const result = await ask(h)
  assert.deepEqual(result.source, {
    kind: 'model',
    provider: 'latest-provider',
    model: 'latest-model',
  })

  const onlyEmptyTail = await harness(t, {
    runs: [
      {
        text: 'answer',
        events: [appended('older answer', older), appended('', latest)],
      },
    ],
  })
  const fallback = await ask(onlyEmptyTail)
  assert.deepEqual(fallback.source, {
    kind: 'model',
    provider: 'older-provider',
    model: 'older-model',
  })
})

test('an existing generation continues after cwd/preset/catalog validation', async (t) => {
  const text = `\n${markdown}\n`
  const source = { kind: 'model', provider: 'p2', model: 'm2' }
  const h = await harness(t, {
    runs: ['first'],
    continuations: [{ text, events: [appended(text, source)] }],
  })
  await ask(h, 'first')
  const result = await ask(h, 'second')
  assert.equal(result.text, text)
  assert.deepEqual(result.source, source)
  assert.equal(result.route, 'continued')
  assert.equal(h.calls.runs.length, 1)
  assert.equal(h.calls.continuations.length, 1)
  assert.equal(h.calls.continuations[0].childId, 'child-1')
  assert.equal(h.calls.continuations[0].preserveText, undefined)
  assert.ok(
    h.calls.continuations[0].prompt.includes(result.entry.scratchDir),
    'the continuation prompt must name the scratch directory',
  )
  assert.ok(
    h.calls.continuations[0].prompt.includes(path.join(h.workspace, '.study-scratch', 'uv-cache')),
    'the continuation prompt must name the shared uv cache',
  )
})

test('a previous executor label is unavailable and replaced on the next explicit call', async (t) => {
  const h = await harness(t, { runs: ['first', 'replacement'] })
  await ask(h, 'first')
  h.runtime.ctx.subagents.listDescendants = async () => [
    {
      kind: 'child',
      id: 'child-1',
      mode: 'continuable',
      label: 'study answer v2: integrals',
    },
  ]
  await assert.rejects(ask(h, 'again'), (error) => error.code === 'EXECUTOR_UNAVAILABLE')
  const replacement = await ask(h, 'new')
  assert.equal(replacement.entry.generation, 2)
  assert.equal(replacement.reason, 'unavailable')
})

test('blank answers fail with EXECUTOR_EMPTY_ANSWER on both routes and keep the thread', async (t) => {
  const initial = await harness(t, { runs: [' \n\t '] })
  await assert.rejects(
    ask(initial),
    (error) => error.code === 'EXECUTOR_EMPTY_ANSWER' && error.childId === 'child-1',
  )
  assert.equal(initial.calls.continuations.length, 0)

  const continued = await harness(t, {
    runs: ['first'],
    continuations: ['\n  \n'],
  })
  await ask(continued, 'first')
  await assert.rejects(ask(continued, 'second'), (error) => error.code === 'EXECUTOR_EMPTY_ANSWER')
  assert.equal(continued.calls.runs.length, 1)
  assert.equal((await continued.runtime.list(continued.agent)).length, 1)
})

test('an answer without identifiable model source metadata fails with EXECUTOR_SOURCE_MISSING', async (t) => {
  const noEvents = await harness(t, { runs: [{ text: 'answer', events: [] }] })
  await assert.rejects(
    ask(noEvents),
    (error) => error.code === 'EXECUTOR_SOURCE_MISSING' && error.childId === 'child-1',
  )

  const unattributed = await harness(t, {
    runs: [
      {
        text: 'answer',
        events: [
          appended('no source at all', null),
          appended('provider only', { kind: 'model', provider: 'p' }),
        ],
      },
    ],
  })
  await assert.rejects(ask(unattributed), (error) => error.code === 'EXECUTOR_SOURCE_MISSING')
})

test('cold recovery failure removes active routing and a later explicit call creates generation two', async (t) => {
  const h = await harness(t, { runs: ['first', 'replacement'] })
  await ask(h, 'first')
  h.runtime.ctx.subagents.listDescendants = async () => []
  await assert.rejects(ask(h, 'again'), (error) => error.code === 'EXECUTOR_UNAVAILABLE')
  assert.equal((await h.runtime.list(h.agent)).length, 0)
  const replacement = await ask(h, 'new')
  assert.equal(replacement.entry.generation, 2)
  assert.equal(replacement.reason, 'unavailable')
  assert.equal(replacement.route, 'new-generation')
})

test('a missing persisted child session marks the generation unavailable before rebuilding', async (t) => {
  const h = await harness(t, { runs: ['first', 'replacement'] })
  await ask(h, 'first')
  h.runtime.ctx.sessionQuery.readSession = async (childId) => {
    if (childId !== 'child-1') {
      return {
        session: { cwd: h.workspace, agentPreset: 'study-executor' },
        events: [...h.sessions.get(childId)],
      }
    }
    const error = new Error('missing child session')
    error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
    throw error
  }
  await assert.rejects(ask(h, 'again'), (error) => error.code === 'EXECUTOR_UNAVAILABLE')
  assert.equal((await h.runtime.list(h.agent)).length, 0)
  const replacement = await ask(h, 'new')
  assert.equal(replacement.entry.generation, 2)
  assert.equal(replacement.reason, 'unavailable')
})

test('pool limit releases the LRU child and explicit close creates a later generation', async (t) => {
  const h = await harness(t, { poolSize: 1, runs: ['one', 'two', 'three'] })
  await ask(h, 'one')
  await h.runtime.ask(h.agent, { executor: 'odes', brief: 'two' }, new AbortController().signal)
  assert.deepEqual(h.calls.releases, ['child-1'])
  assert.deepEqual(
    (await h.runtime.list(h.agent)).map((entry) => entry.thread),
    ['odes'],
  )
  assert.equal(await h.runtime.close(h.agent, 'odes').then((result) => result.closed), true)
  const third = await h.runtime.ask(
    h.agent,
    { executor: 'odes', brief: 'three' },
    new AbortController().signal,
  )
  assert.equal(third.entry.generation, 2)
  assert.equal(third.reason, 'retired')
})

test('an empty or whitespace-only brief is rejected before any child starts', async (t) => {
  for (const brief of [undefined, '', '   ', '\n\t ']) {
    const h = await harness(t)
    await assert.rejects(
      h.runtime.ask(h.agent, { executor: 'integrals', brief }, new AbortController().signal),
      (error) => error.code === 'EMPTY_BRIEF',
    )
    assert.equal(h.calls.runs.length, 0)
  }
})

test('invalid thread names are rejected by both ask and close', async (t) => {
  const h = await harness(t)
  for (const thread of ['', '  ', '///', '-', '.', null, undefined]) {
    await assert.rejects(
      h.runtime.ask(h.agent, { executor: thread, brief: 'brief' }, new AbortController().signal),
      (error) => error.code === 'INVALID_THREAD',
    )
    await assert.rejects(
      h.runtime.close(h.agent, thread),
      (error) => error.code === 'INVALID_THREAD',
    )
  }
  assert.equal(h.calls.runs.length, 0)
  // A path separator is cleaned to a hyphen, so it is not an invalid thread name.
  const accepted = await h.runtime.ask(
    h.agent,
    { executor: 'a/b', brief: 'brief' },
    new AbortController().signal,
  )
  assert.equal(accepted.entry.thread, 'a-b')
  assert.equal(h.calls.runs.length, 1)
})

test('a persisted child with a different preset or cwd is marked unavailable', async (t) => {
  const preset = await harness(t, { runs: ['first'] })
  await ask(preset, 'first')
  preset.runtime.ctx.sessionQuery.readSession = async (childId) => ({
    session: { cwd: preset.workspace, agentPreset: 'study-explorer' },
    events: [...preset.sessions.get(childId)],
  })
  await assert.rejects(ask(preset, 'again'), (error) => error.code === 'EXECUTOR_UNAVAILABLE')
  assert.equal((await preset.runtime.list(preset.agent)).length, 0)

  const cwd = await harness(t, { runs: ['first'] })
  await ask(cwd, 'first')
  cwd.runtime.ctx.sessionQuery.readSession = async (childId) => ({
    session: {
      cwd: path.join(cwd.workspace, 'elsewhere'),
      agentPreset: 'study-executor',
    },
    events: [...cwd.sessions.get(childId)],
  })
  await assert.rejects(ask(cwd, 'again'), (error) => error.code === 'EXECUTOR_UNAVAILABLE')
  assert.equal((await cwd.runtime.list(cwd.agent)).length, 0)
})

test('an already aborted signal rejects the continued route without steering the child', async (t) => {
  const h = await harness(t, { runs: ['first'] })
  await ask(h, 'first')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    h.runtime.ask(h.agent, { executor: 'integrals', brief: 'second' }, controller.signal),
    (error) => error.code === 'ABORTED' && error.kind === 'abort',
  )
  assert.equal(h.calls.runs.length, 1)
  assert.equal(h.calls.continuations.length, 0)
  assert.equal((await h.runtime.list(h.agent)).length, 1)
})
