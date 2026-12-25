/**
 * Executor context protocol (V2_DESIGN.md §5).
 *
 * Pure module: no I/O, no timers, no mutable shared state.
 *
 * Envelope kinds (strict JSON text, exactly one object, nothing else):
 *   answer             { version, kind, answer }
 *   context_request    { version, kind, requests: [{ id, source, need, reason, suggested_paths?, expected? }] }
 *   context_supplement { version, kind, round, final, supplements: [{ request_id, status, content }] }
 *
 * Any deviation raises a ProtocolError with a stable `code`.
 */

export const PROTOCOL_VERSION = 1;
export const MAX_CONTEXT_ROUNDS = 2;
export const MAX_PROTOCOL_CORRECTIONS = 1;

export const REQUEST_SOURCES = Object.freeze(['course_material', 'study_memory', 'earlier_conversation']);
export const SUPPLEMENT_STATUSES = Object.freeze(['ok', 'not_found', 'error', 'timeout']);
export const ENVELOPE_KINDS = Object.freeze(['answer', 'context_request', 'context_supplement']);

const BASE_KEYS = ['version', 'kind'];

const SCHEMAS = Object.freeze({
  answer: { required: [...BASE_KEYS, 'answer'], optional: [] },
  context_request: { required: [...BASE_KEYS, 'requests'], optional: [] },
  context_supplement: { required: [...BASE_KEYS, 'round', 'final', 'supplements'], optional: [] },
});

const REQUEST_REQUIRED = ['id', 'source', 'need', 'reason'];
const REQUEST_OPTIONAL = ['suggested_paths', 'expected'];
const SUPPLEMENT_REQUIRED = ['request_id', 'status', 'content'];

export class ProtocolError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    this.details = details;
  }
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

function checkKeys(value, allowed, required, label) {
  const keys = Object.keys(value);
  const extra = keys.filter((k) => !allowed.includes(k));
  if (extra.length) {
    throw new ProtocolError('extra_field', `${label} has unexpected field(s): ${extra.join(', ')}`, { fields: extra });
  }
  const missing = required.filter((k) => !Object.hasOwn(value, k));
  if (missing.length) {
    throw new ProtocolError('missing_field', `${label} is missing field(s): ${missing.join(', ')}`, { fields: missing });
  }
}

function checkString(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string') throw new ProtocolError('invalid_field', `${label} must be a string`);
  if (!allowEmpty && value.trim().length === 0) throw new ProtocolError('invalid_field', `${label} must not be empty`);
}

/** Validate an already-parsed value as an envelope. Throws ProtocolError. Returns the value. */
export function validateEnvelope(value, expectedKind = undefined, { maxRounds = MAX_CONTEXT_ROUNDS } = {}) {
  if (!isPlainObject(value)) throw new ProtocolError('not_object', 'envelope must be a JSON object');
  if (!Object.hasOwn(value, 'kind')) throw new ProtocolError('missing_field', 'envelope is missing field: kind');
  const { kind } = value;
  if (!ENVELOPE_KINDS.includes(kind)) throw new ProtocolError('unknown_kind', `unknown envelope kind: ${String(kind)}`);
  if (expectedKind && kind !== expectedKind) {
    throw new ProtocolError('wrong_kind', `expected "${expectedKind}" envelope, got "${kind}"`);
  }
  if (!Object.hasOwn(value, 'version')) throw new ProtocolError('missing_field', 'envelope is missing field: version');
  if (value.version !== PROTOCOL_VERSION) {
    throw new ProtocolError('bad_version', `unsupported envelope version: ${String(value.version)}`);
  }
  const schema = SCHEMAS[kind];
  checkKeys(value, [...schema.required, ...schema.optional], schema.required, `${kind} envelope`);

  if (kind === 'answer') {
    checkString(value.answer, 'answer');
  } else if (kind === 'context_request') {
    validateRequests(value.requests);
  } else {
    validateSupplement(value, maxRounds);
  }
  return value;
}

function validateRequests(requests) {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new ProtocolError('invalid_field', 'context_request.requests must be a non-empty array');
  }
  const seen = new Set();
  requests.forEach((req, index) => {
    const label = `requests[${index}]`;
    if (!isPlainObject(req)) throw new ProtocolError('invalid_field', `${label} must be an object`);
    checkKeys(req, [...REQUEST_REQUIRED, ...REQUEST_OPTIONAL], REQUEST_REQUIRED, label);
    for (const key of REQUEST_REQUIRED) checkString(req[key], `${label}.${key}`);
    if (!REQUEST_SOURCES.includes(req.source)) {
      throw new ProtocolError('invalid_field', `${label}.source must be one of ${REQUEST_SOURCES.join(', ')}`);
    }
    if (Object.hasOwn(req, 'suggested_paths')) {
      if (!Array.isArray(req.suggested_paths) || req.suggested_paths.length === 0) {
        throw new ProtocolError('invalid_field', `${label}.suggested_paths must be a non-empty array of strings`);
      }
      req.suggested_paths.forEach((p, i) => checkString(p, `${label}.suggested_paths[${i}]`));
    }
    if (Object.hasOwn(req, 'expected')) checkString(req.expected, `${label}.expected`);
    if (seen.has(req.id)) {
      throw new ProtocolError('duplicate_request_id', `duplicate request id: ${req.id}`, { id: req.id });
    }
    seen.add(req.id);
  });
}

function validateSupplement(value, maxRounds) {
  const { round, final, supplements } = value;
  if (!Number.isInteger(round) || round < 1) throw new ProtocolError('invalid_field', 'context_supplement.round must be an integer >= 1');
  if (round > maxRounds) throw new ProtocolError('invalid_field', `context_supplement.round must not exceed ${maxRounds}`);
  if (typeof final !== 'boolean') throw new ProtocolError('invalid_field', 'context_supplement.final must be a boolean');
  if (final !== round >= maxRounds) {
    throw new ProtocolError('invalid_field', `context_supplement.final must be ${round >= maxRounds} when round is ${round}`);
  }
  if (!Array.isArray(supplements) || supplements.length === 0) {
    throw new ProtocolError('invalid_field', 'context_supplement.supplements must be a non-empty array');
  }
  const seen = new Set();
  supplements.forEach((sup, index) => {
    const label = `supplements[${index}]`;
    if (!isPlainObject(sup)) throw new ProtocolError('invalid_field', `${label} must be an object`);
    checkKeys(sup, SUPPLEMENT_REQUIRED, SUPPLEMENT_REQUIRED, label);
    checkString(sup.request_id, `${label}.request_id`);
    if (!SUPPLEMENT_STATUSES.includes(sup.status)) {
      throw new ProtocolError('invalid_field', `${label}.status must be one of ${SUPPLEMENT_STATUSES.join(', ')}`);
    }
    checkString(sup.content, `${label}.content`, { allowEmpty: sup.status !== 'ok' });
    if (seen.has(sup.request_id)) {
      throw new ProtocolError('duplicate_request_id', `duplicate supplement request_id: ${sup.request_id}`, { id: sup.request_id });
    }
    seen.add(sup.request_id);
  });
}

/** Parse strict JSON text into a validated envelope. Throws ProtocolError. */
export function parseEnvelope(text, options = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new ProtocolError('empty_output', 'executor produced no text');
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new ProtocolError('invalid_json', `executor output is not a single JSON object: ${err.message}`);
  }
  return validateEnvelope(value, undefined, options);
}

/** Non-throwing variant of parseEnvelope. */
export function tryParseEnvelope(text, options = {}) {
  try {
    return { ok: true, envelope: parseEnvelope(text, options) };
  } catch (err) {
    if (err instanceof ProtocolError) return { ok: false, error: err };
    throw err;
  }
}

/** Build the supplement envelope for a pending request. Throws if ids do not match the pending request. */
export function buildSupplement(state, supplements) {
  if (!state || state.status !== 'awaiting_context') throw new ProtocolError('bad_state', 'no pending context request');
  if (!Array.isArray(supplements)) throw new ProtocolError('invalid_field', 'supplements must be an array');
  const pending = new Set(state.pendingRequestIds);
  const got = new Set();
  for (const sup of supplements) {
    if (!isPlainObject(sup)) throw new ProtocolError('invalid_field', 'supplement must be an object');
    if (!pending.has(sup.request_id)) {
      throw new ProtocolError('unknown_request_id', `supplement for unknown request id: ${String(sup.request_id)}`);
    }
    got.add(sup.request_id);
  }
  const missing = [...pending].filter((id) => !got.has(id));
  if (missing.length) {
    throw new ProtocolError('missing_supplement', `missing supplement for request id(s): ${missing.join(', ')}`);
  }
  const round = state.roundsDone + 1;
  return validateEnvelope(
    { version: PROTOCOL_VERSION, kind: 'context_supplement', round, final: round >= state.maxRounds, supplements },
    'context_supplement',
    { maxRounds: state.maxRounds },
  );
}

export function createContextState({ maxRounds = MAX_CONTEXT_ROUNDS, maxCorrections = MAX_PROTOCOL_CORRECTIONS } = {}) {
  if (!Number.isInteger(maxRounds) || maxRounds < 0) throw new RangeError('maxRounds must be a non-negative integer');
  if (!Number.isInteger(maxCorrections) || maxCorrections < 0) throw new RangeError('maxCorrections must be a non-negative integer');
  return {
    status: 'expecting_answer',
    roundsDone: 0,
    correctionsUsed: 0,
    pendingRequestIds: [],
    maxRounds,
    maxCorrections,
  };
}

const fail = (state, reason, extra = {}) => ({ ok: false, action: 'fail', reason, ...extra, state: { ...state, status: 'failed' } });

/**
 * Apply a finished executor turn to the protocol state.
 *
 * result: { stopReason: string, text: string }. Only stopReason === 'completed' is parsed.
 * Returns { ok, action, state, ... } where action is one of:
 *   'answer'          – valid answer, done (result.answer, result.answerText)
 *   'context_request' – valid request, lead should retrieve (result.envelope, result.round)
 *   'correct'         – protocol error, send result.correctionMessage once
 *   'fail'            – non-completed stop, or second invalid result (result.reason, result.error)
 */
export function applyExecutorResult(state, result) {
  if (!state || !['expecting_answer', 'awaiting_context', 'correcting'].includes(state.status)) {
    throw new ProtocolError('bad_state', `cannot apply executor result in state ${state && state.status}`);
  }
  const stopReason = typeof result.stopReason === 'string' ? result.stopReason : '';
  if (stopReason !== 'completed') {
    return fail(state, 'non_completed', { stopReason });
  }
  let envelope;
  try {
    envelope = parseEnvelope(result.text, { maxRounds: state.maxRounds });
    if (envelope.kind === 'context_request' && state.roundsDone >= state.maxRounds) {
      throw new ProtocolError('too_many_context_requests', `context_request after ${state.maxRounds} context supplement round(s)`);
    }
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err;
    return protocolError(state, err);
  }

  if (envelope.kind === 'answer') {
    return {
      ok: true,
      action: 'answer',
      answerText: envelope.answer,
      state: { ...state, status: 'answered', pendingRequestIds: [] },
    };
  }
  if (envelope.kind === 'context_supplement') {
    return protocolError(state, new ProtocolError('wrong_kind', 'executor must not send context_supplement'));
  }
  return {
    ok: true,
    action: 'context_request',
    envelope,
    round: state.roundsDone + 1,
    state: {
      ...state,
      status: 'awaiting_context',
      pendingRequestIds: envelope.requests.map((r) => r.id),
    },
  };
}

function protocolError(state, err) {
  if (state.correctionsUsed < state.maxCorrections) {
    const next = { ...state, status: 'correcting', correctionsUsed: state.correctionsUsed + 1 };
    return { ok: false, action: 'correct', error: err, correctionMessage: correctionMessage(err), state: next };
  }
  return fail(state, 'protocol_error', { error: err });
}

/** Record that a valid supplement was delivered to the executor. Throws if ids mismatch. */
export function recordSupplement(state, envelope) {
  validateEnvelope(envelope, 'context_supplement', { maxRounds: state.maxRounds });
  const next = buildSupplement(state, envelope.supplements);
  return { ...state, status: 'expecting_answer', pendingRequestIds: [], roundsDone: next.round };
}

/** Human-readable correction message sent to the executor (protocol error + required format only). */
export function correctionMessage(err) {
  const examples = {
    answer: JSON.stringify(EXAMPLE_ENVELOPES.answer),
    context_request: JSON.stringify(EXAMPLE_ENVELOPES.context_request),
  };
  return [
    'PROTOCOL ERROR: your last reply was not a valid protocol envelope and cannot be used.',
    `Error code: ${err.code}`,
    `Detail: ${err.message}`,
    '',
    'Reply again with exactly ONE JSON object and nothing else: no Markdown fence, no prefix, no trailing text.',
    allowedShapes(err, examples),
    'Fields: all listed fields are required unless marked optional; unknown fields are rejected.',
  ].join('\n');
}

function allowedShapes(err, examples) {
  if (err.code === 'too_many_context_requests') {
    return 'The context supplement limit is reached. You MUST now reply with an "answer" envelope:\n' + examples.answer;
  }
  return 'Allowed shapes:\n"answer": ' + examples.answer + '\n"context_request": ' + examples.context_request;
}

export const EXAMPLE_ENVELOPES = Object.freeze({
  answer: { version: 1, kind: 'answer', answer: '学习者可见的 Markdown 回答' },
  context_request: {
    version: 1,
    kind: 'context_request',
    requests: [
      { id: 'req-1', source: 'course_material', need: '...', reason: '...', suggested_paths: ['knowledge_base/'], expected: '...' },
    ],
  },
});
