import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { resolveConfig } from '../../src/config.js'
import { ContextBroker } from '../../src/context/broker.js'

function fixture(options = {}) {
  const workspace = 'C:\\study'
  const existing = new Set(options.existing ?? ['C:\\study\\knowledge_base', 'C:\\study\\memory'])
  const calls = { runs: [], waits: 0 }
  const children = {
    run: async (spec) => {
      calls.runs.push(spec)
      if (options.error !== undefined) throw options.error
      return {
        childId: `child-${calls.runs.length}`,
        text: options.reply ?? 'retrieved text',
      }
    },
  }
  const ctx = {
    get: (key) => {
      if (key === 'workingDirectory') return { get: () => workspace }
      if (key === 'fs')
        return {
          resolve: async (value) => ({ displayPath: value, targetKey: value }),
          processPath: (target) => target.displayPath,
          contains: (base, target) => {
            const root = base.displayPath
            const candidate = target.displayPath
            const step = path.relative(root, candidate)
            return (
              step === '' ||
              (step !== '..' && !step.startsWith(`..${path.sep}`) && !path.isAbsolute(step))
            )
          },
          stat: async (target) => {
            if (options.statError !== undefined) throw options.statError
            return existing.has(target.displayPath) ? { type: 'directory' } : undefined
          },
        }
      return undefined
    },
    agents: { turnBoundaryOf: () => ({ lastTurn: 2 }) },
  }
  const agent = {
    id: 'lead',
    session: {
      id: 'lead',
      header: { cwd: workspace },
      readEvents: async () => [
        { type: 'turn/start', time: 1, data: { turn: 1 } },
        {
          type: 'user/message',
          time: 2,
          surfaceOp: 'append',
          data: {
            content: [{ type: 'text', text: 'old question' }],
            source: { kind: 'user' },
          },
        },
        {
          type: 'assistant/message',
          time: 3,
          surfaceOp: 'append',
          data: {
            turn: 1,
            message: {
              content: [{ type: 'text', text: 'old final' }],
              source: { kind: 'model' },
            },
          },
        },
        {
          type: 'turn/end',
          time: 4,
          data: { turn: 1, reason: { kind: 'completed' } },
        },
        { type: 'turn/start', time: 5, data: { turn: 2 } },
        {
          type: 'user/message',
          time: 6,
          surfaceOp: 'append',
          data: {
            content: [{ type: 'text', text: 'current question' }],
            source: { kind: 'user' },
          },
        },
      ],
    },
  }
  const memoryRuntime = {
    waitForReads: async () => {
      calls.waits += 1
    },
  }
  const broker = new ContextBroker({
    ctx,
    children,
    config: resolveConfig(),
    memoryRuntime,
  })
  return { broker, agent, calls }
}

test('summarizer uses real earlier turns and excludes the current turn', async () => {
  const h = fixture()
  const result = await h.broker.summarize(h.agent, 'old context', new AbortController().signal)
  assert.equal(result.outcome, 'ok')
  const prompt = h.calls.runs[0].prompt
  assert.match(prompt, /Summarize the earlier conversation needed for this specific request:/)
  assert.match(prompt, /old question/)
  assert.match(prompt, /old final/)
  assert.doesNotMatch(prompt, /current question/)
  assert.equal(h.calls.runs[0].preset, 'study-summarizer')
  assert.equal(h.calls.runs[0].label, 'Study Summarizer')
})

test('explorer defaults wait for memory and passes only resolved roots', async () => {
  const h = fixture()
  await h.broker.explore(h.agent, 'find material', undefined, new AbortController().signal)
  assert.equal(h.calls.waits, 1)
  assert.match(h.calls.runs[0].prompt, /C:\\study\\knowledge_base/)
  assert.match(h.calls.runs[0].prompt, /C:\\study\\memory/)
  assert.equal(h.calls.runs[0].label, 'Study Explorer')
})

test('knowledge-base-only retrieval does not wait for memory', async () => {
  const h = fixture()
  await h.broker.explore(h.agent, 'find material', ['knowledge_base'], new AbortController().signal)
  assert.equal(h.calls.waits, 0)
})

test('missing and outside roots have distinct outcomes and start no child', async () => {
  const missing = fixture({ existing: [] })
  const noRoots = await missing.broker.explore(
    missing.agent,
    'x',
    ['absent'],
    new AbortController().signal,
  )
  assert.equal(noRoots.outcome, 'not_found')
  assert.equal(missing.calls.runs.length, 0)
  assert.match(noRoots.text, /Missing directories/)

  const outside = fixture()
  const refused = await outside.broker.explore(
    outside.agent,
    'x',
    ['D:\\elsewhere'],
    new AbortController().signal,
  )
  assert.equal(refused.outcome, 'error')
  assert.match(refused.text, /Outside the workspace/)
})

test('broker exposes only summarize and explore; no retrieve entry points remain', () => {
  const h = fixture()
  assert.equal(typeof h.broker.summarize, 'function')
  assert.equal(typeof h.broker.explore, 'function')
  assert.equal(h.broker.retrieve, undefined)
  assert.equal(h.broker.retrieveAll, undefined)
})

test('summarize and explore pass the retrieval timeout and reject with the helper error without retry', async () => {
  const timeout = new Error('late')
  timeout.kind = 'timeout'
  timeout.code = 'HELPER_TIMEOUT'
  const h = fixture({ error: timeout })
  const signal = new AbortController().signal
  await assert.rejects(
    h.broker.summarize(h.agent, 'old context', signal),
    (error) => error.code === 'HELPER_TIMEOUT',
  )
  assert.equal(h.calls.runs.length, 1)
  assert.equal(h.calls.runs[0].timeoutMs, resolveConfig().retrievalTimeoutMs)

  const explorer = fixture({ error: timeout })
  await assert.rejects(
    explorer.broker.explore(explorer.agent, 'find material', undefined, signal),
    (error) => error.code === 'HELPER_TIMEOUT',
  )
  assert.equal(explorer.calls.runs.length, 1)
  assert.equal(explorer.calls.runs[0].timeoutMs, resolveConfig().retrievalTimeoutMs)
})
