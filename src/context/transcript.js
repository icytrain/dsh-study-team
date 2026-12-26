/**
 * History transcript for summarizer / memory (V2_DESIGN.md §4).
 *
 * Pure module. Rebuilds previous lead turns from the original Session events.
 *
 * Normalised event input (the lead runtime adapts DSH session records to this shape):
 *   { type: 'turn/start', turnId }
 *   { type: 'turn/end',   turnId, status }           status: completed | aborted | error | ...
 *   { type: 'user/message',      turnId, text, at? } real learner message
 *   { type: 'assistant/message', turnId, text, at?, part?: 'text'|'thinking' }
 *
 * `text` may be a string or an array of blocks [{ type: 'text', text }, { type: 'thinking' }, ...].
 * Events are skipped when they are any of:
 *   - a type in EXCLUDED_TYPES (injections, reminders, replacement, compaction summary, tools);
 *   - marked `synthetic: true`, or with a `source` other than a real one
 *     (e.g. 'injection' | 'system' | 'skill' | 'tool' | 'compaction' | 'replacement');
 *   - thinking blocks / parts, tool_call / tool_result blocks.
 */

export const EXCLUDED_TYPES = Object.freeze([
  'injection',
  'system/reminder',
  'skill/catalog',
  'surface/replacement',
  'compaction/replacement',
  'compaction/summary',
  'tool/call',
  'tool/result',
  'history/reset',
])

const NON_REAL_SOURCES = new Set([
  'injection',
  'system',
  'skill',
  'tool',
  'compaction',
  'replacement',
  'synthetic',
])

const normaliseType = (type) =>
  String(type ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '/')

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (b) =>
        b && typeof b === 'object' && (b.type === undefined || b.type === 'text') && !b.synthetic,
    )
    .map((b) => (typeof b.text === 'string' ? b.text : ''))
    .filter((t) => t.trim().length > 0)
    .join('\n')
}

function isReal(event) {
  const type = normaliseType(event.type)
  if (EXCLUDED_TYPES.includes(type)) return false
  if (event.synthetic === true || event.injected === true) return false
  if (event.source !== undefined && NON_REAL_SOURCES.has(String(event.source).toLowerCase()))
    return false
  if (event.part !== undefined && event.part !== 'text') return false
  return true
}

/**
 * @param {Array<object>} events
 * @param {{ currentTurnId?: string|null }} [options]
 *   When `currentTurnId` is omitted, a trailing turn without `turn/end` is treated as the current turn.
 * @returns {{ turns: Array<{ id: string|null, status: string, userMessages: string[], finalReply: string|null, at?: unknown }> }}
 */
export function buildTranscript(events, { currentTurnId = undefined } = {}) {
  const turns = []
  let current = null
  const ensure = (turnId) => {
    if (current && current.id === turnId) return current
    current = {
      id: turnId ?? null,
      status: 'incomplete',
      userMessages: [],
      finalReply: null,
      lastAssistantText: null,
      at: undefined,
    }
    turns.push(current)
    return current
  }

  for (const raw of Array.isArray(events) ? events : []) {
    const event = raw && typeof raw === 'object' ? raw : {}
    const type = normaliseType(event.type)
    const turnId = event.turnId ?? null

    if (type === 'turn/start') {
      const turn = ensure(turnId)
      turn.at = event.at
      continue
    }
    if (type === 'turn/end') {
      const turn = ensure(turnId)
      turn.status = typeof event.status === 'string' && event.status ? event.status : 'incomplete'
      continue
    }
    if (type !== 'user/message' && type !== 'assistant/message') continue

    if (
      type === 'user/message' &&
      currentTurnId !== undefined &&
      currentTurnId !== null &&
      turnId === currentTurnId
    )
      continue
    if (!isReal(event)) continue
    const text = textOf(event.text ?? event.content)
    if (!text) continue
    const turn = ensure(turnId)
    if (event.at !== undefined && turn.at === undefined) turn.at = event.at
    if (type === 'user/message') {
      turn.userMessages.push(text)
    } else {
      // Only a completed turn's last assistant text is the delivered reply (§4.2).
      turn.lastAssistantText = text
    }
  }

  let list = turns
  if (currentTurnId === undefined && list.length && list.at(-1).status === 'incomplete') {
    list = list.slice(0, -1)
  } else if (currentTurnId !== undefined && currentTurnId !== null) {
    list = list.filter((t) => t.id !== currentTurnId)
  }

  return {
    turns: list.map((t) => {
      const completed = t.status === 'completed'
      return {
        id: t.id,
        status: t.status,
        userMessages: [...t.userMessages],
        finalReply: completed ? t.lastAssistantText : null,
        ...(t.at !== undefined ? { at: t.at } : {}),
      }
    }),
  }
}

const STATUS_LABELS = {
  completed: 'answered',
  aborted: 'aborted by learner — not answered',
  error: 'ended with error — not answered',
  incomplete: 'incomplete — not answered',
}

/** Render a transcript as plain Markdown for the summarizer / memory agent. */
export function formatTranscript(transcript) {
  if (!transcript || transcript.turns.length === 0) return '(no earlier turns)'
  return transcript.turns
    .map((turn, index) => {
      const label = STATUS_LABELS[turn.status] ?? `${turn.status} — not answered`
      const lines = [`## Turn ${index + 1} [${label}]`]
      for (const m of turn.userMessages) lines.push(`Learner: ${m}`)
      if (turn.finalReply !== null) lines.push(`Lead final reply: ${turn.finalReply}`)
      return lines.join('\n')
    })
    .join('\n\n')
}

export function renderTranscript(events, options) {
  return formatTranscript(buildTranscript(events, options))
}
