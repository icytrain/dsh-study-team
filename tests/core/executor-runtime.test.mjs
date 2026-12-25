import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../../src/config.js'
import { ExecutorRuntime } from '../../src/executors/runtime.js'

const answer = text => JSON.stringify({ version: 1, kind: 'answer', answer: text })
const request = (id, source = 'course_material') => JSON.stringify({
  version: 1,
  kind: 'context_request',
  requests: [{ id, source, need: `need ${id}`, reason: `reason ${id}` }],
})

async function harness(t, options = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'study-executor-runtime-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const runs = [...(options.runs ?? [])]
  const continuations = [...(options.continuations ?? [])]
  const calls = { runs: [], continuations: [], releases: [], retrievals: [] }
  const child = {
    id: 'child-live',
    session: { header: { cwd: workspace, agentPreset: 'study-executor' } },
  }
  const children = {
    run: async spec => {
      calls.runs.push(spec)
      const next = runs.length > 0 ? runs.shift() : answer('default')
      if (next instanceof Error) throw next
      return { childId: next.childId ?? `child-${calls.runs.length}`, text: typeof next === 'string' ? next : next.text }
    },
    continue: async spec => {
      calls.continuations.push(spec)
      const next = continuations.length > 0 ? continuations.shift() : answer('continued')
      if (next instanceof Error) throw next
      return { childId: spec.childId, text: typeof next === 'string' ? next : next.text }
    },
    ensureLive: async childId => ({ ...child, id: childId }),
    release: async childId => { calls.releases.push(childId) },
  }
  const broker = {
    retrieveAll: async (_agent, requests) => {
      calls.retrievals.push(requests)
      return requests.map(item => ({ request_id: item.id, status: 'ok', content: `material ${item.id}` }))
    },
  }
  const ctx = {
    get: key => key === 'workingDirectory' ? { get: () => workspace } : undefined,
    agents: { get: () => undefined },
    sessionQuery: {
      readSession: async childId => ({
        session: { cwd: workspace, agentPreset: 'study-executor' },
        events: [],
      }),
    },
    subagents: {
      listDescendants: async () => (options.descendants ?? [
        { kind: 'child', id: 'child-1', mode: 'continuable', label: 'study answer v2: integrals' },
      ]),
    },
    logger: { warn: () => {} },
  }
  const runtime = new ExecutorRuntime({
    ctx,
    children,
    broker,
    config: resolveConfig({ executorPoolSize: options.poolSize ?? 8 }),
  })
  const agent = { id: 'lead-1', session: { id: 'lead-1', header: { cwd: workspace } } }
  return { runtime, agent, workspace, calls }
}

test('initial answer creates one persistent generation', async t => {
  const h = await harness(t, { runs: [answer('积分答案')] })
  const result = await h.runtime.ask(h.agent, { executor: 'integrals', brief: '解释积分' }, new AbortController().signal)
  assert.equal(result.text, '积分答案')
  assert.equal(result.route, 'new')
  assert.equal(result.entry.generation, 1)
  assert.match(h.calls.runs[0].prompt, /Your scratch directory:/)
  assert.ok(h.calls.runs[0].prompt.includes(result.entry.scratchDir))
  assert.ok(h.calls.runs[0].prompt.includes(path.join(h.workspace, '.study-scratch', 'uv-cache')))
  assert.equal((await h.runtime.list(h.agent)).length, 1)
})

test('two context supplements reuse one child and mark round two final', async t => {
  const h = await harness(t, {
    runs: [request('req-1')],
    continuations: [request('req-2', 'earlier_conversation'), answer('补充后的答案')],
  })
  const result = await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'brief' }, new AbortController().signal)
  assert.equal(result.text, '补充后的答案')
  assert.equal(h.calls.continuations.length, 2)
  assert.ok(h.calls.continuations.every(call => call.childId === 'child-1'))
  const first = JSON.parse(h.calls.continuations[0].prompt)
  const second = JSON.parse(h.calls.continuations[1].prompt)
  assert.deepEqual([first.round, first.final], [1, false])
  assert.deepEqual([second.round, second.final], [2, true])
  assert.deepEqual(h.calls.retrievals.map(items => items[0].source), ['course_material', 'earlier_conversation'])
})

test('one malformed answer gets one same-thread correction', async t => {
  const h = await harness(t, { runs: ['not json'], continuations: [answer('纠正后的答案')] })
  const result = await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'brief' }, new AbortController().signal)
  assert.equal(result.text, '纠正后的答案')
  assert.match(h.calls.continuations[0].prompt, /PROTOCOL ERROR/)
  assert.equal(h.calls.continuations[0].childId, 'child-1')
})

test('an existing generation continues after cwd/preset/catalog validation', async t => {
  const h = await harness(t, { runs: [answer('first')], continuations: [answer('second')] })
  await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'first' }, new AbortController().signal)
  const result = await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'second' }, new AbortController().signal)
  assert.equal(result.text, 'second')
  assert.equal(result.route, 'continued')
  assert.equal(h.calls.runs.length, 1)
  assert.equal(h.calls.continuations[0].childId, 'child-1')
  assert.ok(h.calls.continuations[0].prompt.includes(result.entry.scratchDir))
  assert.ok(h.calls.continuations[0].prompt.includes(path.join(h.workspace, '.study-scratch', 'uv-cache')))
})

test('cold recovery failure removes active routing and a later explicit call creates generation two', async t => {
  const h = await harness(t, { runs: [answer('first'), answer('replacement')] })
  await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'first' }, new AbortController().signal)
  h.runtime.ctx.subagents.listDescendants = async () => []
  await assert.rejects(
    h.runtime.ask(h.agent, { executor: 'integrals', brief: 'again' }, new AbortController().signal),
    error => error.code === 'EXECUTOR_UNAVAILABLE',
  )
  assert.equal((await h.runtime.list(h.agent)).length, 0)
  const replacement = await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'new' }, new AbortController().signal)
  assert.equal(replacement.entry.generation, 2)
  assert.equal(replacement.reason, 'unavailable')
})

test('a missing persisted child session marks the generation unavailable before rebuilding', async t => {
  const h = await harness(t, { runs: [answer('first'), answer('replacement')] })
  await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'first' }, new AbortController().signal)
  h.runtime.ctx.sessionQuery.readSession = async () => {
    const error = new Error('missing child session')
    error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
    throw error
  }
  await assert.rejects(
    h.runtime.ask(h.agent, { executor: 'integrals', brief: 'again' }, new AbortController().signal),
    error => error.code === 'EXECUTOR_UNAVAILABLE',
  )
  assert.equal((await h.runtime.list(h.agent)).length, 0)
  const replacement = await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'new' }, new AbortController().signal)
  assert.equal(replacement.entry.generation, 2)
  assert.equal(replacement.reason, 'unavailable')
})

test('pool limit releases the LRU child and explicit close creates a later generation', async t => {
  const h = await harness(t, { poolSize: 1, runs: [answer('one'), answer('two'), answer('three')] })
  await h.runtime.ask(h.agent, { executor: 'integrals', brief: 'one' }, new AbortController().signal)
  await h.runtime.ask(h.agent, { executor: 'odes', brief: 'two' }, new AbortController().signal)
  assert.deepEqual(h.calls.releases, ['child-1'])
  assert.deepEqual((await h.runtime.list(h.agent)).map(entry => entry.thread), ['odes'])
  assert.equal(await h.runtime.close(h.agent, 'odes').then(result => result.closed), true)
  const third = await h.runtime.ask(h.agent, { executor: 'odes', brief: 'three' }, new AbortController().signal)
  assert.equal(third.entry.generation, 2)
  assert.equal(third.reason, 'retired')
})
