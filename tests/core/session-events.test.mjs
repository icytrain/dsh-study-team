import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildSessionTranscript,
  normalizeSessionEvents,
  renderSessionTranscript,
} from '../../src/context/session-events.js'
import { findCarriedTurns } from '../../src/context/transcript.js'

function turnStart(turn, time = turn * 100) {
  return { type: 'turn/start', time, data: { turn } }
}
function turnEnd(turn, kind = 'completed') {
  return {
    type: 'turn/end',
    time: turn * 100 + 90,
    data: { turn, reason: { kind } },
  }
}
function user(turn, text, kind = 'user') {
  return {
    type: 'user/message',
    time: turn * 100 + 1,
    surfaceOp: 'append',
    data: { role: 'user', content: [{ type: 'text', text }], source: { kind } },
  }
}
function assistant(turn, step, text, extra = {}) {
  return {
    type: 'assistant/message',
    time: turn * 100 + step + 1,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { kind: 'model' },
      },
      stream: [],
      ...extra,
    },
  }
}

test('real DSH events preserve user/final turns and exclude the open turn', () => {
  const events = [
    turnStart(1),
    user(1, '真实问题'),
    assistant(1, 1, '中间文本'),
    { type: 'tool/result', time: 103, data: { turn: 1, step: 1, message: {} } },
    assistant(1, 2, '最终回复'),
    turnEnd(1),
    turnStart(2),
    user(2, '当前问题'),
    assistant(2, 1, '当前部分回复'),
  ]
  const transcript = buildSessionTranscript(events, { currentTurn: 2 })
  assert.deepEqual(transcript.turns, [
    {
      id: 1,
      status: 'completed',
      userMessages: ['真实问题'],
      finalReply: '最终回复',
      at: 100,
    },
  ])
})

test('real aborted turns keep only the learner message', () => {
  const text = renderSessionTranscript([
    turnStart(1),
    user(1, '不要继续'),
    assistant(1, 1, '未交付部分'),
    turnEnd(1, 'aborted'),
  ])
  assert.match(text, /不要继续/)
  assert.doesNotMatch(text, /未交付部分/)
  assert.match(text, /aborted by learner/)
})

test('synthetic sources and replacement events are excluded while originals survive', () => {
  const replacement = assistant(1, 3, 'compaction summary')
  replacement.surfaceOp = { op: 'replace', startSeq: 1, endSeq: 5 }
  const events = [
    turnStart(1),
    user(1, '原始问题'),
    user(1, '系统注入', 'system-reminder'),
    assistant(1, 1, '原始最终回复'),
    turnEnd(1),
    replacement,
    { type: 'compaction/summary', time: 110, data: { summary: '摘要' } },
  ]
  const transcript = buildSessionTranscript(events)
  assert.deepEqual(transcript.turns[0].userMessages, ['原始问题'])
  assert.equal(transcript.turns[0].finalReply, '原始最终回复')
})

test('long real history is not truncated', () => {
  const long = '历'.repeat(60_000)
  const transcript = buildSessionTranscript([turnStart(1), user(1, long), turnEnd(1, 'aborted')])
  assert.equal(transcript.turns[0].userMessages[0].length, 60_000)
})

test('unanswered turns right before the current turn stay out of the summarizer transcript', () => {
  const events = [
    turnStart(1),
    user(1, '问题 1'),
    assistant(1, 1, '回答 1'),
    turnEnd(1),
    turnStart(2),
    user(2, '问题 2'),
    assistant(2, 1, '未完成'),
    turnEnd(2, 'aborted'),
    turnStart(3),
    turnEnd(3),
    turnStart(4),
    user(4, '问题 4'),
  ]
  for (const [index, event] of events.entries()) event.seq = index
  const transcript = buildSessionTranscript(events, { currentTurn: 4 })
  assert.deepEqual(transcript.turns, [
    { id: 1, status: 'completed', userMessages: ['问题 1'], finalReply: '回答 1', at: 100 },
  ])
  const carried = findCarriedTurns(normalizeSessionEvents(events), { currentTurnId: 4 })
  assert.deepEqual(
    carried.map((turn) => [turn.id, turn.status, turn.startSeq]),
    [[2, 'aborted', 4]],
  )
})
