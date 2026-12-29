import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HistoryReset } from '../../src/context/history-reset.js'

/** A lead session with one surfaced node of each kind, wired to a HistoryReset
 * that owns children according to `ownsChild`. `preset` is what the mocked
 * preset registry reports for the session; `registrations` records every
 * `ctx.on` call as `{ event, listener, options }`. */
function fixture(ownsChild = () => false, sessionEvents = [], preset = 'study-lead') {
  let listener
  const registrations = []
  const ctx = {
    on: (event, callback, options) => {
      registrations.push({ event, listener: callback, options })
      listener = callback
    },
    get: (key) => (key === 'agentPresets' ? { presetForSession: () => preset } : undefined),
  }
  const types = new Map([
    [0, 'system/message'],
    [5, 'user/message'],
    [8, 'assistant/message'],
    [10, 'tool/result'],
  ])
  const appended = []
  const session = {
    id: 'lead-1',
    surface: { nodes: [0, 5, 8, 10] },
    eventAt: (seq) => ({ type: types.get(seq) }),
    readEvents: async () => sessionEvents,
    append: (type, data, options) => {
      const event = { seq: 19, type, data, ...options }
      appended.push(event)
      return event
    },
  }
  const agent = { id: 'lead-1', session }
  new HistoryReset(ctx, { ownsChild })
  return {
    listener: (...args) => listener(...args),
    agent,
    appended,
    types,
    registrations,
  }
}

// Raw lead Session log. Each entry is [seq, type, data], appended unless marked.
const start = (turn) => (seq) => ({ seq, type: 'turn/start', data: { turn } })
const system = () => (seq) => ({ seq, type: 'system/message', data: {} })
const end = (turn, kind) => (seq) => ({
  seq,
  type: 'turn/end',
  data: { turn, reason: { kind } },
})
const learner = (text) => (seq) => ({
  seq,
  type: 'user/message',
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const reply = (turn, text) => (seq) => ({
  seq,
  type: 'assistant/message',
  data: {
    turn,
    message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } },
  },
})
const toolResult = () => (seq) => ({ seq, type: 'tool/result', data: {} })
const marker = () => (seq) => ({
  seq,
  type: 'user/message',
  surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
  data: { role: 'user', source: { kind: 'study-team-history-reset' } },
})

/** Lay out a scripted log: a list of [surfaceType, eventFactory] per seq. */
function layout(script) {
  const events = []
  const nodes = []
  const types = new Map()
  script.forEach(([surfaceType, factory], index) => {
    const seq = index
    const event = factory(seq)
    events.push(event)
    if (surfaceType) {
      nodes.push(seq)
      types.set(seq, surfaceType)
    }
  })
  return { events, nodes, types }
}

// Turn 1 answered; turn 2 aborted by the learner; turn 3 a transparent notice
// turn; turn 4 the current learner turn. The marker of turn 2 already hides
// turn 1, so the live surface starts at that marker.
const STOPPED_THEN_CURRENT = [
  ['system/message', system()],
  [null, start(1)],
  ['user/message', learner('question 1')],
  ['assistant/message', reply(1, 'answer 1')],
  [null, end(1, 'completed')],
  [null, start(2)],
  ['user/message', marker()],
  ['user/message', learner('question 2')],
  ['assistant/message', reply(2, 'working on 2')],
  ['tool/result', toolResult()],
  [null, end(2, 'aborted')],
  [null, start(3)],
  [null, end(3, 'completed')],
  [null, start(4)],
]

// Turn 1 answered, turns 2 and 3 both aborted, turn 4 current.
const TWO_STOPPED = [
  ...STOPPED_THEN_CURRENT.slice(0, 10),
  [null, end(2, 'aborted')],
  [null, start(3)],
  ['user/message', marker()],
  ['user/message', learner('question 3')],
  ['assistant/message', reply(3, 'working on 3')],
  [null, end(3, 'aborted')],
  [null, start(4)],
]

// Turn 2 aborted, turn 3 answered, turn 4 current.
const STOPPED_THEN_ANSWERED = [
  ...STOPPED_THEN_CURRENT.slice(0, 11),
  [null, start(3)],
  ['user/message', marker()],
  ['user/message', learner('question 3')],
  ['assistant/message', reply(3, 'answer 3')],
  [null, end(3, 'completed')],
  [null, start(4)],
]

// Turn 2 a transparent notice turn, turn 3 aborted, turn 4 current.
const NOTICE_THEN_STOPPED = [
  ...STOPPED_THEN_CURRENT.slice(0, 5),
  [null, start(2)],
  [null, end(2, 'completed')],
  [null, start(3)],
  ['user/message', marker()],
  ['user/message', learner('question 3')],
  ['assistant/message', reply(3, 'working on 3')],
  ['tool/result', toolResult()],
  [null, end(3, 'aborted')],
  [null, start(4)],
]

// The host appends the system prompt inside the first turn, after its
// turn/start. When that first turn is the aborted one, the head's seq is
// above the turn start and must not be picked as the range start.
const FIRST_TURN_STOP = [
  [null, start(1)],
  ['system/message', system()],
  ['user/message', learner('question 1')],
  ['tool/result', toolResult()],
  [null, end(1, 'aborted')],
  [null, start(2)],
]

async function resetAtCurrentTurn(script, turn) {
  const { events, nodes, types } = layout(script)
  const h = fixture(undefined, events)
  h.agent.session.surface.nodes = nodes
  for (const [seq, type] of types) h.types.set(seq, type)
  const current = user('current')
  await h.listener({ agent: h.agent, messages: [current], turn, step: 1 }, async () => ({
    kind: 'enter',
    messages: [current],
  }))
  return h.appended[0]
}

const user = (text, source = { kind: 'user' }) => ({
  role: 'user',
  content: [{ type: 'text', text }],
  source,
})

test('step one appends a replay-safe user replacement for all earlier non-head nodes', async () => {
  const h = fixture()
  const current = user('current')
  const decision = await h.listener(
    { agent: h.agent, messages: [current], turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [current] }),
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(h.appended.length, 1)
  assert.equal(h.appended[0].type, 'user/message')
  assert.equal(h.appended[0].data.role, 'user')
  assert.equal(h.appended[0].data.source.kind, 'study-team-history-reset')
  assert.match(h.appended[0].data.content[0].text, /Earlier turns are hidden/)
  assert.deepEqual(h.appended[0].surfaceOp, {
    op: 'replace',
    startSeq: 5,
    endSeq: 10,
  })
  assert.deepEqual(h.appended[0].sourceEventSeqs, [5, 8, 10])
})

test('an owned settled notice alone completes quietly without waking the model or resetting history', async () => {
  const h = fixture(() => true)
  let called = false
  const decision = await h.listener(
    {
      agent: h.agent,
      messages: [
        user('settled', {
          kind: 'subagent-settled',
          senderSessionId: 'child-1',
        }),
      ],
      turn: 2,
      step: 1,
    },
    async () => {
      called = true
      return { kind: 'enter', messages: [] }
    },
  )
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(called, false)
  assert.equal(h.appended.length, 0)
})

test('a mixed batch keeps real learner messages and filters only owned notices', async () => {
  const h = fixture((_lead, child) => child === 'child-1')
  const real = user('real question')
  const owned = user('owned notice', {
    kind: 'subagent-settled',
    senderSessionId: 'child-1',
  })
  const other = user('other notice', {
    kind: 'subagent-settled',
    senderSessionId: 'other-child',
  })
  const decision = await h.listener(
    { agent: h.agent, messages: [real, owned, other], turn: 2, step: 1 },
    async () => ({
      kind: 'enter',
      messages: [real, owned, other],
      startsRequestSeries: true,
    }),
  )
  assert.deepEqual(decision.messages, [real, other])
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(h.appended.length, 1)
})

test('an owned notice during an active turn does not block the next model step', async () => {
  const h = fixture(() => true)
  const notice = user('settled', {
    kind: 'subagent-settled',
    senderSessionId: 'child-1',
  })
  let called = false
  const decision = await h.listener(
    { agent: h.agent, messages: [notice], turn: 2, step: 3 },
    async () => {
      called = true
      return { kind: 'enter', messages: [notice] }
    },
  )
  assert.equal(called, true)
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(h.appended.length, 0)
})

test('an owned memory agent message completes quietly without waking a learner turn', async () => {
  const h = fixture(() => true)
  const notice = user('memory updated', {
    kind: 'agent-message',
    senderSessionId: 'memory-child',
  })
  let called = false
  const decision = await h.listener(
    { agent: h.agent, messages: [notice], turn: 2, step: 1 },
    async () => {
      called = true
      return { kind: 'enter', messages: [notice] }
    },
  )
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(called, false)
  assert.equal(h.appended.length, 0)
})

test('an aborted turn right before the current turn stays on the surface, transparent turns skipped', async () => {
  const markerEvent = await resetAtCurrentTurn(STOPPED_THEN_CURRENT, 4)
  // Only turn 1's nodes (2, 3) are hidden; the aborted turn 2 stays visible.
  assert.deepEqual(markerEvent.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 3 })
  assert.deepEqual(markerEvent.sourceEventSeqs, [2, 3])
})

test('two consecutive aborted turns are carried as one big turn', async () => {
  const markerEvent = await resetAtCurrentTurn(TWO_STOPPED, 4)
  assert.deepEqual(markerEvent.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 3 })
})

test('an answered turn after an aborted one clears the context again', async () => {
  const markerEvent = await resetAtCurrentTurn(STOPPED_THEN_ANSWERED, 4)
  assert.deepEqual(markerEvent.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 14 })
})

test('a transparent turn before the aborted one does not start the run', async () => {
  const markerEvent = await resetAtCurrentTurn(NOTICE_THEN_STOPPED, 4)
  assert.deepEqual(markerEvent.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 3 })
})

test('unreadable history falls back to hiding everything before the current turn', async () => {
  const h = fixture()
  h.agent.session.readEvents = async () => {
    throw new Error('log unavailable')
  }
  const current = user('current')
  await h.listener({ agent: h.agent, messages: [current], turn: 2, step: 1 }, async () => ({
    kind: 'enter',
    messages: [current],
  }))
  assert.deepEqual(h.appended[0].surfaceOp, { op: 'replace', startSeq: 5, endSeq: 10 })
})

test('an aborted first turn has nothing before it, so no marker is appended', async () => {
  const { events, nodes, types } = layout(FIRST_TURN_STOP)
  const h = fixture(undefined, events)
  h.agent.session.surface.nodes = nodes
  for (const [seq, type] of types) h.types.set(seq, type)
  const current = user('current')
  const decision = await h.listener(
    { agent: h.agent, messages: [current], turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [current] }),
  )
  assert.deepEqual(decision.messages, [current])
  assert.deepEqual(h.appended, [])
})

test('registers exactly one prepended agent/pre-step listener', () => {
  const h = fixture()
  assert.equal(h.registrations.length, 1)
  assert.equal(h.registrations[0].event, 'agent/pre-step')
  assert.equal(h.registrations[0].options.prepend, true)
  assert.equal(typeof h.registrations[0].listener, 'function')
})

test('a non-lead preset leaves the step untouched and appends no marker', async () => {
  const h = fixture(undefined, [], 'other')
  const current = user('current')
  const decision = { kind: 'enter', messages: [current] }
  let called = false
  const result = await h.listener(
    { agent: h.agent, messages: [current], turn: 2, step: 1 },
    async () => {
      called = true
      return decision
    },
  )
  assert.equal(called, true)
  // The very same object comes back: this listener adds no fields of its own.
  assert.equal(result, decision)
  assert.equal(h.appended.length, 0)
})
