import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildTranscript,
  findCarriedTurns,
  formatTranscript,
  renderTranscript,
} from '../../src/context/transcript.js'

const S = (id, at) => ({ type: 'turn/start', turnId: id, at })
const U = (id, text, extra = {}) => ({
  type: 'user/message',
  turnId: id,
  text,
  ...extra,
})
const A = (id, text, extra = {}) => ({
  type: 'assistant/message',
  turnId: id,
  text,
  ...extra,
})
const E = (id, status) => ({ type: 'turn/end', turnId: id, status })

test('keeps real user messages and only the final assistant text of completed turns', () => {
  const events = [
    S('t1', 1),
    U('t1', '什么是分部积分？'),
    A('t1', '让我想想', { part: 'thinking' }),
    A('t1', '中间步骤'),
    { type: 'tool/call', turnId: 't1', name: 'ask_executor' },
    { type: 'tool/result', turnId: 't1', text: '{"answer":"x"}' },
    A('t1', '分部积分是……', { at: 2 }),
    E('t1', 'completed'),
  ]
  const t = buildTranscript(events, { currentTurnId: 't2' })
  assert.deepEqual(t.turns, [
    {
      id: 't1',
      status: 'completed',
      userMessages: ['什么是分部积分？'],
      finalReply: '分部积分是……',
      at: 1,
    },
  ])
})

test('multiple user messages in one turn are kept in order', () => {
  const events = [S('t1'), U('t1', 'a'), U('t1', 'b'), A('t1', 'r'), E('t1', 'completed')]
  assert.deepEqual(buildTranscript(events).turns[0].userMessages, ['a', 'b'])
})

test('excludes the current turn', () => {
  const events = [
    S('t1'),
    U('t1', 'old'),
    A('t1', 'reply'),
    E('t1', 'completed'),
    S('t2'),
    U('t2', 'now'),
    A('t2', 'partial'),
  ]
  const explicit = buildTranscript(events, { currentTurnId: 't2' })
  assert.equal(explicit.turns.length, 1)
  assert.equal(explicit.turns[0].userMessages[0], 'old')
  // Without currentTurnId the trailing unfinished turn is treated as current.
  assert.deepEqual(buildTranscript(events), explicit)
  // An explicit null keeps the trailing turn as an incomplete turn.
  assert.equal(buildTranscript(events, { currentTurnId: null }).turns.length, 2)
})

test('a current turn id matches whether the stream spells it as a number or as a string', () => {
  const events = [
    S(1),
    U(1, 'earlier question'),
    A(1, 'earlier answer'),
    E(1, 'completed'),
    S(2),
    U(2, 'the question being asked right now'),
  ]
  const asString = buildTranscript(events, { currentTurnId: '2' })
  assert.deepEqual(asString, buildTranscript(events, { currentTurnId: 2 }))
  assert.deepEqual(asString.turns, [
    {
      id: 1,
      status: 'completed',
      userMessages: ['earlier question'],
      finalReply: 'earlier answer',
    },
  ])
})

test('a current turn id missing from the log never leaks the still-open turn', () => {
  const events = [
    S('t1'),
    U('t1', 'earlier unanswered question'),
    E('t1', 'aborted'),
    S('t2'),
    U('t2', 'the question being asked right now'),
  ]
  const unknown = { currentTurnId: 'not-in-the-log' }
  assert.deepEqual(buildTranscript(events, unknown).turns, [])
  assert.equal(formatTranscript(buildTranscript(events, unknown)), '(no earlier turns)')
  // The unanswered turn before it stays on the lead's surface instead.
  assert.deepEqual(
    findCarriedTurns(events, unknown).map((turn) => turn.id),
    ['t1'],
  )
  assert.deepEqual(
    findCarriedTurns(events, { currentTurnId: 't2' }).map((turn) => turn.id),
    ['t1'],
  )
})

test('aborted turn: user message only, no partial reply, no character limit', () => {
  const long = '问'.repeat(50000)
  const events = [S('t1'), U('t1', long), A('t1', '部分的未交付回复'), E('t1', 'aborted')]
  const t = buildTranscript(events)
  assert.equal(t.turns[0].status, 'aborted')
  assert.equal(t.turns[0].finalReply, null)
  assert.equal(t.turns[0].userMessages[0].length, 50000)
  assert.ok(!formatTranscript(t).includes('部分的未交付回复'))
})

test('other non-completed statuses never expose partial output as final reply', () => {
  for (const status of ['error', 'max-tokens', 'refusal', 'cancelled']) {
    const t = buildTranscript([S('t1'), U('t1', 'q'), A('t1', 'partial'), E('t1', status)])
    assert.equal(t.turns[0].status, status)
    assert.equal(t.turns[0].finalReply, null, status)
  }
})

test('excludes injections, reminders, replacements, compaction summaries and tool traffic', () => {
  const events = [
    S('t1'),
    { type: 'system/reminder', turnId: 't1', text: 'skill catalog' },
    { type: 'skill/catalog', turnId: 't1', text: 'skills' },
    U('t1', 'injected as user', { synthetic: true }),
    U('t1', 'reminder as user', { source: 'system' }),
    U('t1', 'real'),
    { type: 'surface/replacement', turnId: 't1', text: 'hidden' },
    { type: 'compaction/replacement', turnId: 't1' },
    {
      type: 'compaction/summary',
      turnId: 't1',
      text: 'summary pretending to be history',
    },
    { type: 'history/reset', turnId: 't1' },
    A('t1', 'tool note', { source: 'tool' }),
    A('t1', 'final'),
    E('t1', 'completed'),
  ]
  const t = buildTranscript(events)
  assert.deepEqual(t.turns[0].userMessages, ['real'])
  assert.equal(t.turns[0].finalReply, 'final')
})

test('type names are matched tolerantly and content blocks filtered', () => {
  const events = [
    { type: 'turn.start', turnId: 't1' },
    {
      type: 'USER_MESSAGE',
      turnId: 't1',
      content: [{ type: 'text', text: 'hello' }, { type: 'image' }],
    },
    {
      type: 'assistant-message',
      turnId: 't1',
      content: [
        { type: 'thinking', text: 'secret' },
        { type: 'text', text: 'visible' },
      ],
    },
    { type: 'turn-end', turnId: 't1', status: 'completed' },
  ]
  const t = buildTranscript(events)
  assert.deepEqual(t.turns[0].userMessages, ['hello'])
  assert.equal(t.turns[0].finalReply, 'visible')
})

test('compaction hiding does not matter: original events are still read', () => {
  const events = [
    S('t1'),
    U('t1', '原始问题'),
    A('t1', '原始回复'),
    E('t1', 'completed'),
    { type: 'compaction/summary', text: '摘要' },
    { type: 'surface/replacement', text: 'hide t1' },
    S('t2'),
    U('t2', 'current'),
  ]
  const t = buildTranscript(events, { currentTurnId: 't2' })
  assert.deepEqual(t.turns[0], {
    id: 't1',
    status: 'completed',
    userMessages: ['原始问题'],
    finalReply: '原始回复',
  })
})

test('turns keep chronological order and status labels', () => {
  const events = [
    S('t1'),
    U('t1', 'q1'),
    E('t1', 'aborted'),
    S('t2'),
    U('t2', 'q2'),
    A('t2', 'a2'),
    E('t2', 'completed'),
  ]
  const text = renderTranscript(events)
  assert.match(text, /## Turn 1 \[aborted by learner — not answered\]\nLearner: q1/)
  assert.match(text, /## Turn 2 \[answered\]\nLearner: q2\nLead final reply: a2/)
  assert.equal(renderTranscript([]), '(no earlier turns)')
})

test('tolerates malformed input', () => {
  assert.deepEqual(buildTranscript(undefined).turns, [])
  assert.deepEqual(buildTranscript([null, 5, { type: 'x' }]).turns, [])
  assert.deepEqual(buildTranscript([U('t1', '')]).turns, [])
})

test('the unanswered turns right before the current turn are excluded, transparent turns skipped', () => {
  const events = [
    S('t1'),
    U('t1', 'question 1'),
    A('t1', 'answer 1'),
    E('t1', 'completed'),
    S('t2'),
    U('t2', 'question 2'),
    A('t2', 'partial 2'),
    E('t2', 'aborted'),
    S('t3'),
    E('t3', 'completed'),
    S('t4'),
    U('t4', 'question 4'),
  ]
  const t = buildTranscript(events, { currentTurnId: 't4' })
  assert.deepEqual(t.turns, [
    { id: 't1', status: 'completed', userMessages: ['question 1'], finalReply: 'answer 1' },
  ])
  // Without an explicit id the trailing unfinished turn is the current one.
  assert.deepEqual(buildTranscript(events).turns, t.turns)
  // An explicit null means there is no current turn, so nothing is carried;
  // the transparent turn has no content and is left out either way.
  assert.deepEqual(
    buildTranscript(events, { currentTurnId: null }).turns.map((turn) => turn.id),
    ['t1', 't2', 't4'],
  )
})

test('an answered turn ends the run: earlier unanswered turns stay for the summarizer', () => {
  const events = [
    S('t1'),
    U('t1', 'question 1'),
    E('t1', 'aborted'),
    S('t2'),
    U('t2', 'question 2'),
    A('t2', 'answer 2'),
    E('t2', 'completed'),
    S('t3'),
    U('t3', 'question 3'),
    E('t3', 'error'),
    S('t4'),
  ]
  const t = buildTranscript(events, { currentTurnId: 't4' })
  assert.deepEqual(
    t.turns.map((turn) => [turn.id, turn.status]),
    [
      ['t1', 'aborted'],
      ['t2', 'completed'],
    ],
  )
})

test('a completed turn without a final reply is unanswered and starts the run', () => {
  const events = [S('t1'), U('t1', 'question 1'), E('t1', 'completed'), S('t2')]
  assert.equal(buildTranscript(events, { currentTurnId: 't2' }).turns.length, 0)
})

test('findCarriedTurns returns the run in order with the seq of each turn start', () => {
  const events = [
    S('t1'),
    A('t1', 'answer 1'),
    E('t1', 'completed'),
    { type: 'turn/start', turnId: 't2', seq: 5 },
    U('t2', 'question 2'),
    E('t2', 'aborted'),
    { type: 'turn/start', turnId: 't3', seq: 9 },
    E('t3', 'completed'),
    { type: 'turn/start', turnId: 't4', seq: 12 },
  ]
  assert.deepEqual(
    findCarriedTurns(events, { currentTurnId: 't4' }).map((turn) => [turn.id, turn.startSeq]),
    [['t2', 5]],
  )
  assert.deepEqual(findCarriedTurns(events, { currentTurnId: 't2' }), [])
  assert.deepEqual(findCarriedTurns(undefined, { currentTurnId: 't4' }), [])
})
