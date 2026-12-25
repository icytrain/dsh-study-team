import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ProtocolError,
  createContextState,
  parseEnvelope,
  tryParseEnvelope,
  validateEnvelope,
  applyExecutorResult,
  buildSupplement,
  recordSupplement,
  correctionMessage,
} from '../../src/executors/protocol.js';

const answer = (text = '答案是 42') => JSON.stringify({ version: 1, kind: 'answer', answer: text });
const request = (requests) => JSON.stringify({ version: 1, kind: 'context_request', requests });
const REQ = { id: 'req-1', source: 'course_material', need: '分部积分公式', reason: 'brief 只有公式' };

const codes = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return undefined;
};

test('answer: accepts a valid envelope', () => {
  const env = parseEnvelope(answer());
  assert.deepEqual(env, { version: 1, kind: 'answer', answer: '答案是 42' });
});

test('answer: rejects empty / whitespace answer', () => {
  assert.equal(codes(() => parseEnvelope(answer('   '))), 'invalid_field');
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ version: 1, kind: 'answer', answer: 5 }))), 'invalid_field');
});

test('strict JSON: fences, prefix, trailing text, arrays, empty output', () => {
  const fenced = '```json\n' + answer() + '\n```';
  assert.equal(codes(() => parseEnvelope(fenced)), 'invalid_json');
  assert.equal(codes(() => parseEnvelope('好的：' + answer())), 'invalid_json');
  assert.equal(codes(() => parseEnvelope(answer() + '\n完毕')), 'invalid_json');
  assert.equal(codes(() => parseEnvelope('[]')), 'not_object');
  assert.equal(codes(() => parseEnvelope('')), 'empty_output');
  assert.equal(codes(() => parseEnvelope(undefined)), 'empty_output');
  assert.equal(tryParseEnvelope('nope').ok, false);
  assert.equal(tryParseEnvelope(answer()).ok, true);
});

test('version / kind rules', () => {
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ version: 2, kind: 'answer', answer: 'x' }))), 'bad_version');
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ version: '1', kind: 'answer', answer: 'x' }))), 'bad_version');
  assert.equal(codes(() => parseEnvelope('{"kind":"answer","answer":"x"}')), 'missing_field');
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ version: 1, kind: 'thinking', text: 'x' }))), 'unknown_kind');
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ answer: 'x' }))), 'missing_field');
});

test('extra fields are protocol errors on every level', () => {
  assert.equal(codes(() => parseEnvelope(JSON.stringify({ version: 1, kind: 'answer', answer: 'x', note: 'y' }))), 'extra_field');
  assert.equal(codes(() => parseEnvelope(request([{ ...REQ, extra: 1 }]))), 'extra_field');
  const sup = { version: 1, kind: 'context_supplement', round: 1, final: false, supplements: [{ request_id: 'req-1', status: 'ok', content: 'c', x: 1 }] };
  assert.equal(codes(() => parseEnvelope(JSON.stringify(sup))), 'extra_field');
});

test('context_request: schema and source enum', () => {
  const env = parseEnvelope(request([{ ...REQ, suggested_paths: ['knowledge_base/'], expected: '原文' }]));
  assert.equal(env.requests.length, 1);
  for (const missing of ['id', 'source', 'need', 'reason']) {
    const r = { ...REQ };
    delete r[missing];
    assert.equal(codes(() => parseEnvelope(request([r]))), 'missing_field', missing);
  }
  assert.equal(codes(() => parseEnvelope(request([]))), 'invalid_field');
  assert.equal(codes(() => parseEnvelope(request([{ ...REQ, source: 'web' }]))), 'invalid_field');
  assert.equal(codes(() => parseEnvelope(request([{ ...REQ, suggested_paths: [] }]))), 'invalid_field');
  assert.equal(codes(() => parseEnvelope(request([{ ...REQ, expected: '' }]))), 'invalid_field');
  for (const source of ['course_material', 'study_memory', 'earlier_conversation']) {
    assert.equal(parseEnvelope(request([{ ...REQ, source }])).requests[0].source, source);
  }
});

test('context_request: duplicate ids and a bare CONTEXT_REQUEST marker are errors', () => {
  assert.equal(codes(() => parseEnvelope(request([REQ, { ...REQ }]))), 'duplicate_request_id');
  assert.equal(codes(() => parseEnvelope('CONTEXT_REQUEST')), 'invalid_json');
});

test('context_supplement: schema, status enum, ids', () => {
  const base = { version: 1, kind: 'context_supplement', round: 1, final: false, supplements: [{ request_id: 'req-1', status: 'ok', content: 'c' }] };
  assert.equal(validateEnvelope(base).kind, 'context_supplement');
  assert.equal(codes(() => validateEnvelope({ ...base, supplements: [{ ...base.supplements[0], status: 'maybe' }] })), 'invalid_field');
  assert.equal(codes(() => validateEnvelope({ ...base, supplements: [base.supplements[0], base.supplements[0]] })), 'duplicate_request_id');
  assert.equal(codes(() => validateEnvelope({ ...base, supplements: [{ request_id: 'req-1', status: 'ok', content: '' }] })), 'invalid_field');
  // Failed / timeout supplements may carry empty content but must still be present.
  assert.ok(validateEnvelope({ ...base, supplements: [{ request_id: 'req-1', status: 'timeout', content: '' }] }));
});

test('context_supplement: round and final coupling', () => {
  const mk = (round, final) => ({ version: 1, kind: 'context_supplement', round, final, supplements: [{ request_id: 'req-1', status: 'ok', content: 'c' }] });
  assert.ok(validateEnvelope(mk(1, false)));
  assert.ok(validateEnvelope(mk(2, true)));
  assert.equal(codes(() => validateEnvelope(mk(0, false))), 'invalid_field');
  assert.equal(codes(() => validateEnvelope(mk(1.5, false))), 'invalid_field');
  assert.equal(codes(() => validateEnvelope(mk(2, false))), 'invalid_field');
  assert.equal(codes(() => validateEnvelope(mk(1, true))), 'invalid_field');
  assert.equal(codes(() => validateEnvelope(mk(3, true))), 'invalid_field');
});

test('happy path: request → supplement 1 → request → supplement 2 (final) → answer', () => {
  let state = createContextState();
  assert.equal(state.status, 'expecting_answer');

  let res = applyExecutorResult(state, { stopReason: 'completed', text: request([REQ]) });
  assert.equal(res.action, 'context_request');
  assert.equal(res.round, 1);
  state = res.state;
  assert.equal(state.status, 'awaiting_context');

  const sup1 = buildSupplement(state, [{ request_id: 'req-1', status: 'ok', content: '原文' }]);
  assert.deepEqual(sup1, { version: 1, kind: 'context_supplement', round: 1, final: false, supplements: [{ request_id: 'req-1', status: 'ok', content: '原文' }] });
  state = recordSupplement(state, sup1);
  assert.equal(state.roundsDone, 1);
  assert.equal(state.status, 'expecting_answer');

  res = applyExecutorResult(state, { stopReason: 'completed', text: request([{ ...REQ, id: 'req-2' }]) });
  state = res.state;
  const sup2 = buildSupplement(state, [{ request_id: 'req-2', status: 'not_found', content: '' }]);
  assert.equal(sup2.round, 2);
  assert.equal(sup2.final, true);
  state = recordSupplement(state, sup2);
  assert.equal(state.roundsDone, 2);

  res = applyExecutorResult(state, { stopReason: 'completed', text: answer() });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'answer');
  assert.equal(res.answerText, '答案是 42');
  assert.equal(res.state.status, 'answered');
});

test('buildSupplement: exactly one supplement per request id', () => {
  let state = applyExecutorResult(createContextState(), { stopReason: 'completed', text: request([{ ...REQ }, { ...REQ, id: 'req-2' }]) }).state;
  assert.throws(() => buildSupplement(state, [{ request_id: 'req-1', status: 'ok', content: 'c' }]), (e) => e.code === 'missing_supplement');
  assert.throws(() => buildSupplement(state, [{ request_id: 'req-9', status: 'ok', content: 'c' }]), (e) => e.code === 'unknown_request_id');
  const sup = buildSupplement(state, [
    { request_id: 'req-2', status: 'error', content: '' },
    { request_id: 'req-1', status: 'ok', content: 'c' },
  ]);
  assert.deepEqual(sup.supplements.map((s) => s.request_id), ['req-2', 'req-1']);
});

test('two context rounds max: a third context_request is a protocol error', () => {
  let state = createContextState();
  state = applyExecutorResult(state, { stopReason: 'completed', text: request([REQ]) }).state;
  state = recordSupplement(state, buildSupplement(state, [{ request_id: 'req-1', status: 'ok', content: 'c' }]));
  state = applyExecutorResult(state, { stopReason: 'completed', text: request([REQ]) }).state;
  state = recordSupplement(state, buildSupplement(state, [{ request_id: 'req-1', status: 'ok', content: 'c' }]));
  const res = applyExecutorResult(state, { stopReason: 'completed', text: request([REQ]) });
  assert.equal(res.action, 'correct');
  assert.equal(res.error.code, 'too_many_context_requests');
  assert.match(res.correctionMessage, /MUST now reply with an "answer"/);
  assert.equal(res.state.correctionsUsed, 1);
  // Still a correction left to produce an answer.
  const fin = applyExecutorResult(res.state, { stopReason: 'completed', text: answer() });
  assert.equal(fin.action, 'answer');
});

test('one protocol correction, then failure', () => {
  const state = createContextState();
  const first = applyExecutorResult(state, { stopReason: 'completed', text: '```json\n' + answer() + '\n```' });
  assert.equal(first.action, 'correct');
  assert.equal(first.error.code, 'invalid_json');
  assert.match(first.correctionMessage, /PROTOCOL ERROR/);
  assert.match(first.correctionMessage, /"answer"/);
  assert.equal(state.correctionsUsed, 0, 'state is immutable');

  const second = applyExecutorResult(first.state, { stopReason: 'completed', text: 'not json' });
  assert.equal(second.action, 'fail');
  assert.equal(second.reason, 'protocol_error');
  assert.equal(second.state.status, 'failed');
});

test('correction does not consume or reset context rounds', () => {
  let state = applyExecutorResult(createContextState(), { stopReason: 'completed', text: request([REQ]) }).state;
  state = recordSupplement(state, buildSupplement(state, [{ request_id: 'req-1', status: 'ok', content: 'c' }]));
  const bad = applyExecutorResult(state, { stopReason: 'completed', text: '{"version":1}' });
  assert.equal(bad.action, 'correct');
  assert.equal(bad.state.roundsDone, 1);
  const res = applyExecutorResult(bad.state, { stopReason: 'completed', text: request([REQ]) });
  assert.equal(res.action, 'context_request');
  assert.equal(res.round, 2);
});

test('non-completed stop reasons never succeed and never trigger correction', () => {
  for (const stopReason of ['aborted', 'error', 'max-tokens', 'refusal', 'cancelled', '']) {
    const res = applyExecutorResult(createContextState(), { stopReason, text: answer() });
    assert.equal(res.ok, false, stopReason);
    assert.equal(res.action, 'fail', stopReason);
    assert.equal(res.reason, 'non_completed', stopReason);
    assert.equal(res.state.correctionsUsed, 0, stopReason);
    assert.equal(res.state.status, 'failed', stopReason);
  }
});

test('executor sending context_supplement or mismatched kind is a protocol error', () => {
  const sup = JSON.stringify({ version: 1, kind: 'context_supplement', round: 1, final: false, supplements: [{ request_id: 'req-1', status: 'ok', content: 'c' }] });
  const res = applyExecutorResult(createContextState(), { stopReason: 'completed', text: sup });
  assert.equal(res.action, 'correct');
  assert.equal(res.error.code, 'wrong_kind');
});

test('state cannot be applied after it is terminal', () => {
  const done = applyExecutorResult(createContextState(), { stopReason: 'completed', text: answer() }).state;
  assert.throws(() => applyExecutorResult(done, { stopReason: 'completed', text: answer() }), ProtocolError);
  assert.throws(() => buildSupplement(createContextState(), []), (e) => e.code === 'bad_state');
});

test('limits are configurable', () => {
  const state = createContextState({ maxRounds: 0, maxCorrections: 0 });
  const res = applyExecutorResult(state, { stopReason: 'completed', text: request([REQ]) });
  assert.equal(res.action, 'fail');
  assert.equal(res.error.code, 'too_many_context_requests');
  assert.throws(() => buildSupplement(createContextState(), [{ request_id: 'x', status: 'ok', content: 'c' }]), (e) => e.code === 'bad_state');
  const one = applyExecutorResult(createContextState({ maxRounds: 1 }), { stopReason: 'completed', text: request([REQ]) }).state;
  assert.equal(buildSupplement(one, [{ request_id: 'req-1', status: 'ok', content: 'c' }]).final, true);
});

test('correctionMessage mentions code and detail', () => {
  const msg = correctionMessage(new ProtocolError('extra_field', 'boom'));
  assert.match(msg, /extra_field/);
  assert.match(msg, /boom/);
});
