import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ChildRuntime } from '../../src/runtime/children.js'

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function baseContext(overrides = {}) {
  return {
    subagents: {},
    agents: { get: () => undefined },
    get: () => undefined,
    logger: { warn: () => {} },
    ...overrides,
  }
}

const parent = { id: 'lead' }

test('initial completed result returns text and disposes exactly once', async () => {
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
        dispose: async () => { disposed += 1 },
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  const result = await runtime.run({ label: 'helper', preset: 'study-explorer', prompt: 'x', parent, signal: new AbortController().signal })
  assert.equal(result.text, 'done')
  assert.equal(disposed, 1)
})

test('non-completed output is not accepted even when text exists', async () => {
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: Promise.resolve({ stopReason: 'max-tokens', output: [{ type: 'text', text: '{"partial"' }] }),
        dispose: async () => {},
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  await assert.rejects(
    runtime.run({ label: 'executor', preset: 'study-executor', prompt: 'x', parent, signal: new AbortController().signal }),
    error => error.stopReason === 'max-tokens' && error.code === 'CHILD_NOT_COMPLETED',
  )
})

test('abort after activation calls dispose and settles the caller', async () => {
  const result = deferred()
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: result.promise,
        dispose: async () => {
          disposed += 1
          result.resolve({ stopReason: 'aborted', output: [{ type: 'text', text: 'partial' }] })
        },
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  const controller = new AbortController()
  const pending = runtime.run({ label: 'helper', preset: 'study-explorer', prompt: 'x', parent, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.equal(disposed, 1)
})

test('helper timeout has a distinct classification and still disposes once', async () => {
  const result = deferred()
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: result.promise,
        dispose: async () => {
          disposed += 1
          result.resolve({ stopReason: 'aborted', output: [] })
        },
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  await assert.rejects(
    runtime.run({ label: 'helper', preset: 'study-explorer', prompt: 'x', parent, signal: new AbortController().signal, timeoutMs: 5 }),
    error => error.code === 'HELPER_TIMEOUT' && error.kind === 'timeout',
  )
  assert.equal(disposed, 1)
})

function continuationContext(sendMessage, interrupt) {
  const child = { id: 'child-1', session: { id: 'child-1', header: {} } }
  return baseContext({
    agents: {
      get: () => child,
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    subagents: { sendMessage, interrupt },
  })
}

test('continuation resolves from the matching turn fold', async () => {
  const accepted = deferred()
  const ctx = continuationContext(async () => { accepted.resolve(); return 'message-1' }, () => {})
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({ parent, childId: 'child-1', prompt: 'next', signal: new AbortController().signal })
  await accepted.promise
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 2 } })
  runtime.onSessionEvent({ id: 'child-1' }, {
    type: 'assistant/message', surfaceOp: 'append',
    data: { turn: 2, message: { content: [{ type: 'text', text: 'continued answer' }] } },
  })
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal((await pending).text, 'continued answer')
})

test('accepted continuation abort interrupts the same child and rejects without a late answer', async () => {
  const accepted = deferred()
  const interruptions = []
  const ctx = continuationContext(
    async () => { accepted.resolve(); return 'message-1' },
    (childId, authority) => interruptions.push({ childId, authority }),
  )
  const runtime = new ChildRuntime(ctx)
  const controller = new AbortController()
  const pending = runtime.continue({ parent, childId: 'child-1', prompt: 'next', signal: controller.signal })
  await accepted.promise
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.equal(interruptions.length, 1)
  assert.equal(interruptions[0].childId, 'child-1')
  assert.equal(interruptions[0].authority.agent, parent)
})

test('runtime unload interrupts an accepted offline continuation without generic agent resume', async () => {
  const accepted = deferred()
  let disposed = 0
  let resumed = 0
  let interrupted = 0
  const ctx = baseContext({
    agents: {
      get: () => undefined,
      resume: async () => { resumed += 1; return { agent: {}, dispose: async () => { disposed += 1 } } },
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    subagents: {
      sendMessage: async () => { accepted.resolve(); return 'message-1' },
      interrupt: () => { interrupted += 1 },
    },
  })
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({ parent, childId: 'child-1', prompt: 'next', signal: new AbortController().signal })
  await accepted.promise
  await Promise.resolve()
  await runtime.dispose()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.deepEqual([resumed, disposed, interrupted], [0, 0, 1])
  await assert.rejects(
    runtime.continue({ parent, childId: 'child-1', prompt: 'later', signal: new AbortController().signal }),
    error => error.code === 'RUNTIME_DISPOSED',
  )
})

test('offline continuation derives the next turn from a read-only session query', async () => {
  const accepted = deferred()
  let resumed = 0
  const ctx = baseContext({
    agents: {
      get: () => undefined,
      resume: async () => { resumed += 1; throw new Error('generic resume must not be used') },
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    get: key => key === 'sessionQuery' ? {
      readSession: async () => ({
        session: { id: 'child-1' },
        events: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      }),
    } : undefined,
    subagents: {
      sendMessage: async () => { accepted.resolve(); return 'message-1' },
      interrupt: () => {},
    },
  })
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({ parent, childId: 'child-1', prompt: 'next', signal: new AbortController().signal })
  await accepted.promise
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 2 } })
  runtime.onSessionEvent({ id: 'child-1' }, {
    type: 'assistant/message', surfaceOp: 'append',
    data: { turn: 2, message: { content: [{ type: 'text', text: 'offline continued' }] } },
  })
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal((await pending).text, 'offline continued')
  assert.equal(resumed, 0)
})
