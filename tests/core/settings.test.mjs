import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_SETTINGS, resolveSettings } from '../../src/config.js'
import { apply, settings } from '../../src/settings.js'

test('settings default to an empty lead persona', () => {
  assert.deepEqual(resolveSettings(), DEFAULT_SETTINGS)
  assert.equal(settings.leadPersona, '')
})

test('settings accept any learner-authored persona text', () => {
  const persona = '  你是耐心的助教。\n回答保持简短。  '
  assert.equal(resolveSettings({ leadPersona: persona }).leadPersona, persona)
})

test('settings reject non-object input, unknown fields and non-string personas', () => {
  for (const value of [null, [], 'text']) {
    assert.throws(() => resolveSettings(value), TypeError)
  }
  assert.throws(() => resolveSettings({ executorPoolSize: 4 }), /unknown field: executorPoolSize/)
  for (const value of [123, null, undefined, {}]) {
    assert.throws(() => resolveSettings({ leadPersona: value }), /leadPersona must be a string/)
  }
})

test('the settings entry republishes the shared value on each apply', () => {
  try {
    apply(undefined, { leadPersona: '第一版' })
    assert.equal(settings.leadPersona, '第一版')
    apply(undefined, {})
    assert.equal(settings.leadPersona, '')
  } finally {
    settings.leadPersona = ''
  }
})
