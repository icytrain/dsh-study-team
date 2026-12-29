/**
 * History transcript for summarizer / memory (DESIGN.md §4).
 *
 * Pure module. Rebuilds previous lead turns from the original Session events.
 *
 * Normalised event input (the lead runtime adapts real DSH session records to
 * this shape in context/session-events.js):
 *   { type: 'turn/start', turnId, at, seq? }
 *   { type: 'turn/end',   turnId, status, at }       status: completed | aborted | error | ...
 *   { type: 'user/message',      turnId, content, synthetic, at }
 *   { type: 'assistant/message', turnId, content, synthetic, at }
 *   { type: <original>,          synthetic: true, at } any other record type
 *
 * `content` (also accepted as the `text` alias) may be a string or an array of
 * blocks [{ type: 'text', text }, { type: 'thinking' }, ...].
 * Events are skipped when they are any of:
 *   - a type in EXCLUDED_TYPES (injections, reminders, replacement, compaction summary, tools);
 *   - marked `synthetic: true`, the adapter's marker for injected or non-model
 *     output, or carrying a `source` outside the real ones
 *     (e.g. 'injection' | 'system' | 'skill' | 'tool' | 'compaction' | 'replacement');
 *   - thinking blocks / parts, tool_call / tool_result blocks.
 *
 * A direct caller of this pure module can express the same distinction with
 * `part` and `source` instead of `synthetic`.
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
 * @param {{ currentTurnId?: string|number|null }} [options]
 *   When `currentTurnId` is omitted, a trailing turn without `turn/end` is treated as the current turn.
 * @returns {{ turns: Array<{ id: string|number|null, status: string, userMessages: string[], finalReply: string|null, at?: unknown }> }}
 */
export function buildTranscript(events, { currentTurnId = undefined } = {}) {
  const { kept } = splitCarriedTurns(collectTurns(events), currentTurnId)
  return {
    turns: kept.map((t) => {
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

/**
 * Collect the raw turn records of a normalised event stream, in order.
 * Each has `{ id, status, startSeq?, at?, userMessages, lastAssistantText }`,
 * and `id` keeps whatever spelling the stream used (`string`, `number` or null).
 */
function collectTurns(events) {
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
      turn.startSeq = event.seq
      continue
    }
    if (type === 'turn/end') {
      const turn = ensure(turnId)
      turn.status = typeof event.status === 'string' && event.status ? event.status : 'incomplete'
      continue
    }
    if (type !== 'user/message' && type !== 'assistant/message') continue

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

  return turns
}

/** Whether a turn ended with a real delivered final reply (DESIGN §3.1). */
const isAnswered = (turn) => turn.status === 'completed' && turn.lastAssistantText !== null

/** An internal notice that woke the lead and closed quietly: no content to keep. */
const isTransparent = (turn) =>
  turn.status === 'completed' && turn.lastAssistantText === null && turn.userMessages.length === 0

/**
 * Split turns into the current turn, the carried run and the turns the
 * summarizer keeps (DESIGN §3.1, §4.1).
 *
 * The carried run is every consecutive unanswered turn right before the
 * current turn, transparent turns skipped. It stops at the first answered
 * turn: unanswered turns before that one go back to the summarizer.
 *
 * @param {Array<object>} turns Raw turn records, see `collectTurns`.
 * @param {string|number|null} [currentTurnId]
 *   `undefined` treats a trailing turn without `turn/end` as the current one;
 *   `null` states that there is no current turn, so every recorded turn is
 *   history; any other value selects that turn by id and falls back to the
 *   trailing open turn when the stream does not name it.
 * @returns {{ current: object|null, carried: object[], kept: object[] }}
 *   `carried` is chronological; `kept` excludes the current turn and the run.
 */
export function splitCarriedTurns(turns, currentTurnId = undefined) {
  const list = Array.isArray(turns) ? turns : []
  const openTrailing = list.length > 0 && list.at(-1).status === 'incomplete' ? list.length - 1 : -1
  let index = -1
  if (currentTurnId === undefined) {
    index = openTrailing
  } else if (currentTurnId !== null) {
    // The stream may spell the id as a number while a caller passes a string, or
    // the log may not name the current turn yet. Either way a still-open turn
    // must never be reported as earlier history, so fall back to the trailing one.
    index = list.findIndex((turn) => turn.id !== null && String(turn.id) === String(currentTurnId))
    if (index < 0) index = openTrailing
  }
  if (index < 0) {
    return { current: null, carried: [], kept: list.filter((turn) => !isTransparent(turn)) }
  }

  const carried = []
  for (let i = index - 1; i >= 0; i--) {
    const turn = list[i]
    if (isTransparent(turn)) continue
    if (isAnswered(turn)) break
    carried.unshift(turn)
  }
  // Transparent turns may sit between the carried ones, so drop by identity.
  // They carry no content, so they never reach the summarizer either.
  return {
    current: list[index],
    carried,
    kept: list.filter((turn, i) => i !== index && !carried.includes(turn) && !isTransparent(turn)),
  }
}

/**
 * The unanswered turns whose work stays on the lead's model surface in the
 * current turn (chronological), for `history-reset.js`.
 *
 * @param {Array<object>} events Normalised events, see the module header.
 * @param {{ currentTurnId?: string|number|null }} [options]
 * @returns {Array<{ id: string|number|null, status: string, startSeq?: number }>}
 */
export function findCarriedTurns(events, options = {}) {
  return splitCarriedTurns(collectTurns(events), options.currentTurnId).carried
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

/** Render an already normalised event stream as the Markdown summarizer transcript. */
export function renderTranscript(events, options) {
  return formatTranscript(buildTranscript(events, options))
}
