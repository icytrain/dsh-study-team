import { buildTranscript, formatTranscript } from './transcript.js'

function appended(event) {
  return event.surfaceOp === undefined || event.surfaceOp === 'append'
}

/** Adapt real DSH SessionEvent records to the transcript module's pure input. */
export function normalizeSessionEvents(events) {
  const normalized = []
  let currentTurn = null
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start':
        currentTurn = data.turn
        normalized.push({
          type: 'turn/start',
          turnId: data.turn,
          at: event.time,
        })
        continue
      case 'turn/end':
        normalized.push({
          type: 'turn/end',
          turnId: data.turn,
          status: data.reason?.kind ?? 'error',
          at: event.time,
        })
        if (currentTurn === data.turn) currentTurn = null
        continue
      case 'user/message':
        normalized.push({
          type: 'user/message',
          turnId: currentTurn,
          content: data.content,
          synthetic: !appended(event) || data.source?.kind !== 'user',
          at: event.time,
        })
        continue
      case 'assistant/message':
        normalized.push({
          type: 'assistant/message',
          turnId: data.turn,
          content: data.message?.content,
          synthetic: !appended(event) || data.message?.source?.kind !== 'model',
          at: event.time,
        })
        continue
      case 'compaction/summary':
      case 'compaction/start':
      case 'compaction/end':
        normalized.push({
          type: 'compaction/summary',
          synthetic: true,
          at: event.time,
        })
        continue
      default:
        normalized.push({ type: event.type, synthetic: true, at: event.time })
    }
  }
  return normalized
}

export function buildSessionTranscript(events, { currentTurn = undefined } = {}) {
  return buildTranscript(normalizeSessionEvents(events), {
    currentTurnId: currentTurn,
  })
}

export function renderSessionTranscript(events, options = {}) {
  return formatTranscript(buildSessionTranscript(events, options))
}
