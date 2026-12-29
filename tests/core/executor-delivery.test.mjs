import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HistoryReset } from '../../src/context/history-reset.js'
import { buildSessionTranscript } from '../../src/context/session-events.js'
import { ExecutorDelivery } from '../../src/executors/delivery.js'

function fixture(text = '## 答案\n\n包含 `{"kind":"answer"}` 示例。\n') {
  const listeners = { preStep: [], stopping: [], toolResult: [] }
  const ctx = {
    on: (event, listener, options) => {
      if (event === 'agent/pre-step') listeners.preStep.push({ listener, options })
      if (event === 'agent/turn-stopping') listeners.stopping.push(listener)
      if (event === 'tools/result') listeners.toolResult.push(listener)
    },
  }
  const events = [
    { seq: 0, time: 1, type: 'turn/start', data: { turn: 3 } },
    {
      seq: 1,
      time: 2,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        content: [{ type: 'text', text: 'question' }],
        source: { kind: 'user' },
      },
    },
    {
      seq: 2,
      time: 3,
      type: 'tool/call',
      data: { turn: 3, step: 2, callId: 'call-1', name: 'ask_executor' },
    },
    {
      seq: 3,
      time: 4,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        turn: 3,
        step: 2,
        message: { content: [{ type: 'text', text: 'ready' }] },
      },
    },
    { seq: 4, time: 5, type: 'step/end', data: { turn: 3, step: 2 } },
  ]
  const session = {
    id: 'lead-1',
    readEvents: async () => [...events],
    append(type, data, options) {
      if (Array.isArray(type))
        return type.map(([eventType, eventData, eventOptions]) =>
          this.append(eventType, eventData, eventOptions),
        )
      const event = {
        seq: events.length,
        time: 6 + events.length,
        type,
        data,
        ...options,
      }
      events.push(event)
      return event
    },
  }
  const followups = []
  const agent = {
    id: 'lead-1',
    session,
    followup: (message) => followups.push(message),
  }
  let conclusions = 0
  const controller = new AbortController()
  const exec = {
    agent,
    name: 'ask_executor',
    callId: 'call-1',
    signal: controller.signal,
    concludeTurn: () => {
      conclusions += 1
    },
  }
  const result = {
    text,
    source: { kind: 'model', provider: 'easycompute', model: 'GLM-5.4' },
    entry: { childId: 'child-1' },
  }
  const delivery = new ExecutorDelivery(ctx)
  return {
    listeners,
    events,
    session,
    agent,
    followups,
    exec,
    controller,
    result,
    delivery,
    conclusions: () => conclusions,
  }
}

function acceptTool(h) {
  for (const listener of h.listeners.toolResult) {
    listener(h.exec, { isError: false, concludesTurn: true })
  }
}

test('turn-stopping appends the exact formal assistant answer once after the tool result', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  assert.equal(h.conclusions(), 1)
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)

  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  const answers = h.events.filter((event) => event.type === 'assistant/message')
  assert.equal(answers.length, 1)
  assert.ok(answers[0].seq > h.events.find((event) => event.type === 'tool/result').seq)
  assert.equal(answers[0].data.turn, 3)
  assert.equal(answers[0].data.step, 3)
  assert.equal(h.events.at(-1).type, 'step/end')
  assert.deepEqual(h.events.at(-1).data, { turn: 3, step: 3 })
  assert.equal(h.events.at(-3).type, 'step/start')
  assert.deepEqual(answers[0].data.stream, [])
  assert.deepEqual(answers[0].data.message.source, h.result.source)
  assert.equal(answers[0].data.message.content[0].text, h.result.text)
  assert.equal(answers[0].surfaceOp, 'append')
})

test('continuation-notice pre-step closes with empty messages and no model call', async (t) => {
  const h = fixture('continued **Markdown**')
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  let nextCalls = 0
  const decision = await h.listeners.preStep[0].listener(
    { agent: h.agent, turn: 3, signal: h.exec.signal },
    async () => {
      nextCalls += 1
      return { kind: 'enter', messages: [] }
    },
  )
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(nextCalls, 1)
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 1)
})

test('delivery empties context appended by an inner pre-step listener', async (t) => {
  const h = fixture('answer without another model call')
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  const notice = {
    role: 'user',
    source: { kind: 'subagent-settled', senderSessionId: 'child-1' },
    content: [],
  }
  const time = {
    role: 'user',
    source: { kind: 'time-context' },
    content: [{ type: 'text', text: 'clock' }],
  }
  const payload = {
    agent: h.agent,
    messages: [notice],
    turn: 3,
    step: 3,
    signal: h.exec.signal,
  }
  const timeListener = async (_payload, next) => {
    const decision = await next()
    return { ...decision, messages: [...decision.messages, time] }
  }
  const decision = await h.listeners.preStep[0].listener(payload, () =>
    timeListener(payload, async () => ({ kind: 'enter', messages: [notice] })),
  )
  assert.deepEqual(decision.messages, [])
  assert.deepEqual(h.followups, [])
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 1)
})

test('real steering is deferred to the next learner turn without another lead step', async (t) => {
  const h = fixture('executor answer')
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  const steering = {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'new question' }],
  }
  const runtime = {
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [],
  }
  const decision = await h.listeners.preStep[0].listener(
    { agent: h.agent, turn: 3, messages: [steering], signal: h.exec.signal },
    async () => ({
      kind: 'enter',
      messages: [steering, runtime],
      startsRequestSeries: true,
    }),
  )
  assert.deepEqual(decision, {
    kind: 'enter',
    messages: [],
    startsRequestSeries: true,
  })
  assert.deepEqual(h.followups, [steering])
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 1)
  assert.equal(h.events.at(-1).type, 'step/end')

  const later = {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'another question' }],
  }
  const second = await h.listeners.preStep[0].listener(
    { agent: h.agent, turn: 3, messages: [later], signal: h.exec.signal },
    async () => ({ kind: 'enter', messages: [later] }),
  )
  assert.deepEqual(second, { kind: 'enter', messages: [] })
  assert.deepEqual(h.followups, [steering, later])
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 1)
})

test('history reset cannot refill messages after delivery defers mixed notice and steering', async (t) => {
  const h = fixture('final executor text')
  t.after(() => h.delivery.dispose())
  let historyListener
  new HistoryReset(
    {
      on: (_event, listener) => {
        historyListener = listener
      },
      get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
    },
    { ownsChild: () => true },
  )
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  const notice = {
    role: 'user',
    source: { kind: 'subagent-settled', senderSessionId: 'child-1' },
    content: [],
  }
  const steering = {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'interrupting question' }],
  }
  const runtime = {
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [],
  }
  const payload = {
    agent: h.agent,
    messages: [notice, steering],
    turn: 3,
    step: 3,
    signal: h.exec.signal,
  }
  const decision = await historyListener(payload, () =>
    h.listeners.preStep[0].listener(payload, async () => ({
      kind: 'enter',
      messages: [notice, steering, runtime],
    })),
  )
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.deepEqual(h.followups, [steering])
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 1)
})

test('a blocked or cancelled tool outcome cannot later deliver the executor text', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  for (const listener of h.listeners.toolResult) listener(h.exec, { isError: true })
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)

  h.delivery.onSessionEvent(h.session, {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'aborted' } },
  })
  await h.delivery.schedule(h.exec, h.result)
  h.delivery.onSessionEvent(h.session, {
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'aborted' } },
  })
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)
})

test('a second executor answer in the same learner turn is rejected', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  await assert.rejects(
    h.delivery.schedule(h.exec, {
      ...h.result,
      text: 'second',
      entry: { childId: 'child-2' },
    }),
    (error) => error.code === 'MULTIPLE_EXECUTOR_ANSWERS',
  )
  acceptTool(h)
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  const answers = h.events.filter((event) => event.type === 'assistant/message')
  assert.equal(answers.length, 1)
  assert.equal(answers[0].data.message.content[0].text, h.result.text)
})

test('the delivered message is the completed turn final reply in real transcript adaptation', async (t) => {
  const h = fixture('历史中的最终答案')
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  h.events.push({
    seq: h.events.length,
    time: 99,
    type: 'turn/end',
    data: { turn: 3, reason: { kind: 'completed' } },
  })
  const transcript = buildSessionTranscript(h.events)
  assert.equal(transcript.turns.length, 1)
  assert.equal(transcript.turns[0].finalReply, '历史中的最终答案')
})

test('disposal clears pending delivery', async () => {
  const h = fixture()
  await h.delivery.schedule(h.exec, h.result)
  h.delivery.dispose()
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)
})

test('aborted scheduling and stopping never expose a late answer', async (t) => {
  const first = fixture()
  t.after(() => first.delivery.dispose())
  first.controller.abort()
  await assert.rejects(
    first.delivery.schedule(first.exec, first.result),
    (error) => error.name === 'AbortError',
  )
  assert.equal(first.conclusions(), 0)

  const second = fixture()
  t.after(() => second.delivery.dispose())
  await second.delivery.schedule(second.exec, second.result)
  acceptTool(second)
  second.controller.abort()
  await second.listeners.stopping[0]({
    agent: second.agent,
    turn: 3,
    signal: second.exec.signal,
  })
  assert.equal(second.events.filter((event) => event.type === 'assistant/message').length, 0)
})

test('a successful tool result without conclusion cannot deliver later', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  for (const listener of h.listeners.toolResult) listener(h.exec, { isError: false })
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)
})

test('scheduling without a calling lead agent is rejected as MISSING_LEAD', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await assert.rejects(
    h.delivery.schedule({ ...h.exec, agent: undefined }, h.result),
    (error) => error.code === 'MISSING_LEAD',
  )
  assert.equal(h.conclusions(), 0)
})

test('a call id without a matching tool call is rejected before any conclusion', async (t) => {
  const h = fixture()
  t.after(() => h.delivery.dispose())
  await assert.rejects(
    h.delivery.schedule({ ...h.exec, callId: 'call-unknown' }, h.result),
    (error) => error.code === 'EXECUTOR_CALL_NOT_FOUND',
  )
  assert.equal(h.conclusions(), 0)
})

test('a failed finalize rolls the record back so a later attempt still delivers once', async (t) => {
  const h = fixture('rollback answer')
  t.after(() => h.delivery.dispose())
  await h.delivery.schedule(h.exec, h.result)
  acceptTool(h)
  const append = h.session.append
  const failure = new Error('session append refused')
  let failNext = true
  h.session.append = function (...args) {
    if (failNext) {
      failNext = false
      throw failure
    }
    return append.apply(this, args)
  }
  await assert.rejects(
    h.listeners.stopping[0]({
      agent: h.agent,
      turn: 3,
      signal: h.exec.signal,
    }),
    (error) => error === failure,
  )
  assert.equal(h.events.filter((event) => event.type === 'assistant/message').length, 0)
  await h.listeners.stopping[0]({
    agent: h.agent,
    turn: 3,
    signal: h.exec.signal,
  })
  const answers = h.events.filter((event) => event.type === 'assistant/message')
  assert.equal(answers.length, 1)
  assert.equal(answers[0].data.message.content[0].text, 'rollback answer')
  h.session.append = append
})

test('a missing or non-model answer source is rejected as EXECUTOR_SOURCE_MISSING', async (t) => {
  for (const source of [undefined, { kind: 'tool' }]) {
    const h = fixture()
    t.after(() => h.delivery.dispose())
    await assert.rejects(
      h.delivery.schedule(h.exec, { ...h.result, source }),
      (error) => error.code === 'EXECUTOR_SOURCE_MISSING',
    )
    assert.equal(h.conclusions(), 0)
  }
})
