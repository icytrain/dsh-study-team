import assert from 'node:assert/strict'
import { test } from 'node:test'

import { HistoryReset } from '../../src/context/history-reset.js'

function fixture() {
  let listener
  const ctx = {
    on: (event, callback, options) => {
      assert.equal(event, 'agent/pre-step')
      assert.equal(options.prepend, true)
      listener = callback
    },
    get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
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
    append: (type, data, options) => {
      const event = { seq: 19, type, data, ...options }
      appended.push(event)
      return event
    },
  }
  const agent = { id: 'lead-1', session }
  const reset = new HistoryReset(ctx)
  assert.ok(reset)
  return { listener: (...args) => listener(...args), agent, appended }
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
  const h = fixture()
  const reset = new HistoryReset(
    {
      on: (_event, callback) => {
        h.listener = callback
      },
      get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
    },
    { ownsChild: () => true },
  )
  assert.ok(reset)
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
  const h = fixture()
  const reset = new HistoryReset(
    {
      on: (_event, callback) => {
        h.listener = callback
      },
      get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
    },
    { ownsChild: (_lead, child) => child === 'child-1' },
  )
  assert.ok(reset)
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
  const h = fixture()
  const reset = new HistoryReset(
    {
      on: (_event, callback) => {
        h.listener = callback
      },
      get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
    },
    { ownsChild: () => true },
  )
  assert.ok(reset)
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
  const h = fixture()
  const reset = new HistoryReset(
    {
      on: (_event, callback) => {
        h.listener = callback
      },
      get: (key) => (key === 'agentPresets' ? { presetForSession: () => 'study-lead' } : undefined),
    },
    { ownsChild: () => true },
  )
  assert.ok(reset)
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
