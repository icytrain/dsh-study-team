import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ChildRuntime } from '../../src/runtime/children.js'
import { deferred } from './helpers/deferred.mjs'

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

/** One event-loop turn: enough for an unhandled rejection to be reported. */
const immediate = () => new Promise((resolve) => setImmediate(resolve))

test('initial completed result returns text and disposes exactly once', async () => {
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: Promise.resolve({
          stopReason: 'completed',
          output: [{ type: 'text', text: 'done' }],
        }),
        dispose: async () => {
          disposed += 1
        },
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  const result = await runtime.run({
    label: 'helper',
    preset: 'study-explorer',
    prompt: 'x',
    parent,
    signal: new AbortController().signal,
  })
  assert.equal(result.text, 'done')
  assert.equal(disposed, 1)
})

function activationContext(output, { stopReason = 'completed' } = {}) {
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: Promise.resolve({ stopReason, output }),
        dispose: async () => {
          disposed += 1
        },
      }),
    },
  })
  return { ctx, disposed: () => disposed }
}

const runSpec = (extra) => ({
  label: 'executor',
  preset: 'study-executor',
  prompt: 'x',
  parent,
  signal: new AbortController().signal,
  ...extra,
})

test('preserveText keeps leading/trailing whitespace and code blocks verbatim; default still trims', async () => {
  const text = '\n\n  ## Answer\n\n  ```python\n  print(1)\n  ```\n\n'
  const h = activationContext([{ type: 'text', text }])
  const runtime = new ChildRuntime(h.ctx)
  assert.equal((await runtime.run(runSpec({ preserveText: true }))).text, text)
  assert.equal((await runtime.run(runSpec())).text, text.trim())
  assert.equal(h.disposed(), 2)
})

test('preserveText joins multiple text blocks with the raw line break instead of trimming each', async () => {
  const h = activationContext([
    { type: 'text', text: '\n first\n' },
    { type: 'text', text: '\nsecond \n' },
  ])
  const runtime = new ChildRuntime(h.ctx)
  assert.equal((await runtime.run(runSpec({ preserveText: true }))).text, '\n first\n\n\nsecond \n')
  assert.equal((await runtime.run(runSpec())).text, 'first\n\n\nsecond')
})

test('whitespace-only output is rejected with and without preserveText', async () => {
  for (const preserveText of [true, false]) {
    const h = activationContext([{ type: 'text', text: ' \n\t ' }])
    await assert.rejects(
      new ChildRuntime(h.ctx).run(runSpec({ preserveText })),
      (error) =>
        error.code === 'CHILD_NOT_COMPLETED' &&
        error.stopReason === 'error' &&
        error.childId === 'child-1',
    )
    assert.equal(h.disposed(), 1)
  }
})

test('non-completed output is not accepted even when text exists', async () => {
  const ctx = baseContext({
    subagents: {
      startActivation: async () => ({
        childId: 'child-1',
        result: Promise.resolve({
          stopReason: 'max-tokens',
          output: [{ type: 'text', text: 'partial answer' }],
        }),
        dispose: async () => {},
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  await assert.rejects(
    runtime.run({
      label: 'executor',
      preset: 'study-executor',
      prompt: 'x',
      parent,
      signal: new AbortController().signal,
    }),
    (error) => error.stopReason === 'max-tokens' && error.code === 'CHILD_NOT_COMPLETED',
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
          result.resolve({
            stopReason: 'aborted',
            output: [{ type: 'text', text: 'partial' }],
          })
        },
      }),
    },
  })
  const runtime = new ChildRuntime(ctx)
  const controller = new AbortController()
  const pending = runtime.run({
    label: 'helper',
    preset: 'study-explorer',
    prompt: 'x',
    parent,
    signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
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
    runtime.run({
      label: 'helper',
      preset: 'study-explorer',
      prompt: 'x',
      parent,
      signal: new AbortController().signal,
      timeoutMs: 5,
    }),
    (error) => error.code === 'HELPER_TIMEOUT' && error.kind === 'timeout',
  )
  assert.equal(disposed, 1)
})

function continuationContext(sendMessage, interrupt, boundary = { lastTurn: 1 }) {
  const child = { id: 'child-1', session: { id: 'child-1', header: {} } }
  return baseContext({
    agents: {
      get: () => child,
      turnBoundaryOf: () => boundary,
    },
    subagents: { sendMessage, interrupt },
  })
}

test('continuation resolves from the matching turn fold', async () => {
  const accepted = deferred()
  const ctx = continuationContext(
    async () => {
      accepted.resolve()
      return 'message-1'
    },
    () => {},
  )
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: new AbortController().signal,
  })
  await accepted.promise
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 2 } })
  runtime.onSessionEvent(
    { id: 'child-1' },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 2,
        message: { content: [{ type: 'text', text: 'continued answer' }] },
      },
    },
  )
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  assert.equal((await pending).text, 'continued answer')
})

test('continuation joins an already open turn instead of waiting for a new one', {
  timeout: 1000,
}, async () => {
  const accepted = deferred()
  const ctx = continuationContext(
    async () => {
      accepted.resolve()
      return 'message-1'
    },
    () => {},
    { lastTurn: 1, openTurnStartSeq: 10 },
  )
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'steer',
    signal: new AbortController().signal,
  })
  await accepted.promise
  runtime.onSessionEvent(
    { id: 'child-1' },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        message: {
          content: [{ type: 'text', text: 'answer in the open turn' }],
        },
      },
    },
  )
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  )
  assert.equal((await pending).text, 'answer in the open turn')
})

test('continuation accepts a newer turn when admission races the open turn ending', {
  timeout: 1000,
}, async () => {
  const { runtime, pending } = await pendingContinuation()
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 3 } })
  runtime.onSessionEvent(
    { id: 'child-1' },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 3,
        message: { content: [{ type: 'text', text: 'answer after the race' }] },
      },
    },
  )
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
  )
  assert.equal((await pending).text, 'answer after the race')
})

function completeTurn(runtime, text) {
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 2 } })
  if (text !== undefined) {
    runtime.onSessionEvent(
      { id: 'child-1' },
      {
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { turn: 2, message: { content: [{ type: 'text', text }] } },
      },
    )
  }
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
}

async function pendingContinuation() {
  const accepted = deferred()
  const ctx = continuationContext(
    async () => {
      accepted.resolve()
      return 'message-1'
    },
    () => {},
  )
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: new AbortController().signal,
  })
  await accepted.promise
  return { runtime, pending }
}

test('continuation keeps leading and trailing whitespace of the folded reply', async () => {
  const text = '\n\n  ## Continued\n\n  ```json\n  {"a": 1}\n  ```\n  \n'
  const { runtime, pending } = await pendingContinuation()
  completeTurn(runtime, text)
  assert.equal((await pending).text, text)
})

test('whitespace-only continuation replies are still rejected at turn end', async () => {
  const blank = await pendingContinuation()
  completeTurn(blank.runtime, ' \n\t ')
  await assert.rejects(
    blank.pending,
    (error) => error.code === 'CHILD_NOT_COMPLETED' && error.stopReason === 'completed',
  )

  const silent = await pendingContinuation()
  completeTurn(silent.runtime)
  await assert.rejects(
    silent.pending,
    (error) =>
      error.code === 'CHILD_NOT_COMPLETED' &&
      error.diagnostic === 'completed without a non-empty text answer',
  )
})

test('accepted continuation abort interrupts the same child and rejects without a late answer', async () => {
  const accepted = deferred()
  const interruptions = []
  const ctx = continuationContext(
    async () => {
      accepted.resolve()
      return 'message-1'
    },
    (childId, authority) => interruptions.push({ childId, authority }),
  )
  const runtime = new ChildRuntime(ctx)
  const controller = new AbortController()
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: controller.signal,
  })
  await accepted.promise
  controller.abort()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.equal(interruptions.length, 1)
  assert.equal(interruptions[0].childId, 'child-1')
  assert.equal(interruptions[0].authority.agent, parent)
})

test('an abort while the steer is still in flight never leaves a floating rejection', async () => {
  const started = deferred()
  const admitted = deferred()
  const interruptions = []
  const ctx = continuationContext(
    async () => {
      started.resolve()
      await admitted.promise
      return 'message-1'
    },
    (childId) => interruptions.push(childId),
  )
  const runtime = new ChildRuntime(ctx)
  const controller = new AbortController()
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: controller.signal,
  })
  await started.promise
  controller.abort()
  // The rejection has no handler until `sendMessage` settles, so it only stays
  // quiet if one is attached before the runtime's unhandled-rejection check runs.
  await immediate()
  admitted.resolve()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  // The steer was admitted before the cancellation was noticed, so the child is
  // interrupted once admission completes, exactly as the accepted-abort case above.
  assert.deepEqual(interruptions, ['child-1'])
})

test('an abort while the activation is still tracked never leaves a floating rejection', async () => {
  const started = deferred()
  const tracked = deferred()
  let disposed = 0
  const ctx = baseContext({
    subagents: {
      startActivation: async () => {
        started.resolve()
        return {
          childId: 'child-1',
          result: new Promise(() => {}),
          dispose: async () => {
            disposed += 1
          },
        }
      },
    },
  })
  const runtime = new ChildRuntime(ctx, { trackChild: () => tracked.promise })
  const controller = new AbortController()
  const pending = runtime.run(runSpec({ signal: controller.signal }))
  await started.promise
  await immediate() // let `run` create the cancellation race and reach `trackChild`
  controller.abort()
  await immediate()
  tracked.resolve()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.equal(disposed, 1)
})

test('runtime unload interrupts an accepted offline continuation without generic agent resume', async () => {
  const accepted = deferred()
  let interrupted = 0
  const ctx = baseContext({
    agents: {
      get: () => undefined,
      // The offline path must never fall back to generic agent resume.
      resume: async () => {
        throw new Error('generic resume must not be used')
      },
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    subagents: {
      sendMessage: async () => {
        accepted.resolve()
        return 'message-1'
      },
      interrupt: () => {
        interrupted += 1
      },
    },
  })
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: new AbortController().signal,
  })
  await accepted.promise
  // `continue` sets `waiter.accepted` only after sendMessage resolves, so let
  // that continuation run before dispose() reads the flag.
  await Promise.resolve()
  await runtime.dispose()
  await assert.rejects(pending, (error) => error.name === 'AbortError')
  assert.equal(interrupted, 1)
  await assert.rejects(
    runtime.continue({
      parent,
      childId: 'child-1',
      prompt: 'later',
      signal: new AbortController().signal,
    }),
    (error) => error.code === 'RUNTIME_DISPOSED',
  )
})

test('offline continuation derives the next turn from a read-only session query', async () => {
  const accepted = deferred()
  const ctx = baseContext({
    agents: {
      get: () => undefined,
      // A read-only session query is enough here; generic resume is forbidden.
      resume: async () => {
        throw new Error('generic resume must not be used')
      },
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    get: (key) =>
      key === 'sessionQuery'
        ? {
            readSession: async () => ({
              session: { id: 'child-1' },
              events: [
                { type: 'turn/start', data: { turn: 1 } },
                {
                  type: 'turn/end',
                  data: { turn: 1, reason: { kind: 'completed' } },
                },
              ],
            }),
          }
        : undefined,
    subagents: {
      sendMessage: async () => {
        accepted.resolve()
        return 'message-1'
      },
      interrupt: () => {},
    },
  })
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'next',
    signal: new AbortController().signal,
  })
  await accepted.promise
  runtime.onSessionEvent({ id: 'child-1' }, { type: 'turn/start', data: { turn: 2 } })
  runtime.onSessionEvent(
    { id: 'child-1' },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 2,
        message: { content: [{ type: 'text', text: 'offline continued' }] },
      },
    },
  )
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  )
  assert.equal((await pending).text, 'offline continued')
})

test('offline continuation derives an unfinished persisted turn', {
  timeout: 1000,
}, async () => {
  const accepted = deferred()
  const ctx = baseContext({
    agents: { get: () => undefined },
    get: (key) =>
      key === 'sessionQuery'
        ? {
            readSession: async () => ({
              session: { id: 'child-1' },
              events: [{ type: 'turn/start', data: { turn: 1 } }],
            }),
          }
        : undefined,
    subagents: {
      sendMessage: async () => {
        accepted.resolve()
        return 'message-1'
      },
      interrupt: () => {},
    },
  })
  const runtime = new ChildRuntime(ctx)
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'resume open turn',
    signal: new AbortController().signal,
  })
  await accepted.promise
  runtime.onSessionEvent(
    { id: 'child-1' },
    {
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        turn: 1,
        message: {
          content: [{ type: 'text', text: 'offline open-turn answer' }],
        },
      },
    },
  )
  runtime.onSessionEvent(
    { id: 'child-1' },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  )
  assert.equal((await pending).text, 'offline open-turn answer')
})

test('a second continuation for a child with a pending one is rejected as CHILD_BUSY', async () => {
  const { runtime, pending } = await pendingContinuation()
  await assert.rejects(
    runtime.continue({
      parent,
      childId: 'child-1',
      prompt: 'second',
      signal: new AbortController().signal,
    }),
    (error) => error.code === 'CHILD_BUSY' && error.childId === 'child-1',
  )
  completeTurn(runtime, 'first answer')
  assert.equal((await pending).text, 'first answer')
})

test('a failed steer rejects with the original error and leaves the child usable', async () => {
  const accepted = deferred()
  const sentError = new Error('sendMessage refused')
  let attempts = 0
  const ctx = continuationContext(
    async () => {
      attempts += 1
      if (attempts === 1) throw sentError
      accepted.resolve()
      return 'message-1'
    },
    () => {},
  )
  const runtime = new ChildRuntime(ctx)
  await assert.rejects(
    runtime.continue({
      parent,
      childId: 'child-1',
      prompt: 'first',
      signal: new AbortController().signal,
    }),
    (error) => error === sentError,
  )
  const pending = runtime.continue({
    parent,
    childId: 'child-1',
    prompt: 'second',
    signal: new AbortController().signal,
  })
  await accepted.promise
  completeTurn(runtime, 'recovered answer')
  assert.equal((await pending).text, 'recovered answer')
})

test('persistent activations are tracked once and never untracked', async () => {
  const tracked = []
  const untracked = []
  const h = activationContext([{ type: 'text', text: 'done' }])
  const runtime = new ChildRuntime(h.ctx, {
    trackChild: async (spec) => {
      tracked.push(spec)
    },
    untrackChild: async (spec) => {
      untracked.push(spec)
    },
  })
  await runtime.run(runSpec({ persistent: true }))
  assert.deepEqual(tracked, [{ parent, childId: 'child-1', persistent: true }])
  assert.equal(untracked.length, 0)
  assert.equal(h.disposed(), 1)
})

test('non-persistent activations are tracked and untracked exactly once', async () => {
  const tracked = []
  const untracked = []
  const h = activationContext([{ type: 'text', text: 'done' }])
  const runtime = new ChildRuntime(h.ctx, {
    trackChild: async (spec) => {
      tracked.push(spec)
    },
    untrackChild: async (spec) => {
      untracked.push(spec)
    },
  })
  await runtime.run(runSpec())
  assert.deepEqual(tracked, [{ parent, childId: 'child-1', persistent: false }])
  assert.deepEqual(untracked, [{ childId: 'child-1' }])
  assert.equal(h.disposed(), 1)
})
