import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TOOL_ALLOWLIST } from '../../src/config.js'
import { ToolPolicy } from '../../src/runtime/tool-policy.js'

/** A plugin context whose `agentPresets` reports the preset of each session. */
function fixture(presets, { restrictFails = false } = {}) {
  const listeners = new Map()
  const restrictions = []
  const ctx = {
    on: (event, callback, options) => {
      assert.deepEqual(options, { prepend: true, global: true })
      listeners.set(event, [...(listeners.get(event) ?? []), callback])
    },
    get: (key) =>
      key === 'agentPresets'
        ? { presetForSession: (session) => presets.get(session.id) ?? null }
        : undefined,
  }
  const agent = (id) => ({
    id,
    session: { id },
    ctx: {
      tools: {
        restrict: (filter) => {
          if (restrictFails)
            throw new Error('tools.restrict() names unknown inherited tool "old_read"')
          restrictions.push({ id, filter })
        },
      },
    },
  })
  new ToolPolicy(ctx)
  const emit = (event, payload) => {
    for (const listener of listeners.get(event) ?? []) listener(payload)
  }
  return {
    agent,
    restrictions,
    created: (a) => emit('agent/created', { agent: a }),
    status: (a, status) => emit('agent/status', { agent: a, status }),
  }
}

test('the allowlist covers the five study-team presets and nothing else', () => {
  assert.deepEqual(Object.keys(TOOL_ALLOWLIST).sort(), [
    'study-executor',
    'study-explorer',
    'study-lead',
    'study-memory',
    'study-summarizer',
  ])
  for (const tools of Object.values(TOOL_ALLOWLIST)) assert.ok(Object.isFrozen(tools))
  assert.deepEqual(TOOL_ALLOWLIST['study-lead'], [
    'ask_summarizer',
    'ask_explorer',
    'ask_executor',
    'list_executors',
    'close_executor',
  ])
  // Only the executor runs a shell.
  assert.equal(TOOL_ALLOWLIST['study-executor'].includes('pwsh'), true)
  for (const [preset, tools] of Object.entries(TOOL_ALLOWLIST))
    if (preset !== 'study-executor') assert.equal(tools.includes('pwsh'), false, preset)
})

test('a helper is restricted at creation, before it can run', () => {
  const h = fixture(new Map([['explorer-1', 'study-explorer']]))
  const explorer = h.agent('explorer-1')
  h.created(explorer)
  h.status(explorer, 'running')
  h.status(explorer, 'running')
  assert.deepEqual(h.restrictions, [
    { id: 'explorer-1', filter: { allow: ['read', 'glob', 'grep'] } },
  ])
})

test('a fresh lead waits for running; a resumed lead is not touched at creation', () => {
  const recorded = new Map([
    ['lead-1', null],
    ['lead-2', 'study-lead'],
  ])
  const h = fixture(recorded)
  const fresh = h.agent('lead-1')
  h.created(fresh)
  assert.deepEqual(h.restrictions, [])
  // The host records the selection before the agent enters `running`.
  recorded.set('lead-1', 'study-lead')
  h.status(fresh, 'running')
  const resumed = h.agent('lead-2')
  h.created(resumed)
  h.status(resumed, 'idle')
  h.status(resumed, 'running')
  const lead = { id: 'lead-1', filter: { allow: TOOL_ALLOWLIST['study-lead'] } }
  assert.deepEqual(h.restrictions, [lead, { ...lead, id: 'lead-2' }])
})

test('other presets and unrecorded sessions are left alone', () => {
  const h = fixture(new Map([['chat-1', 'chat']]))
  for (const id of ['chat-1', 'unknown-1']) {
    const agent = h.agent(id)
    h.created(agent)
    h.status(agent, 'running')
  }
  assert.deepEqual(h.restrictions, [])
})

test('a rejected allowlist throws instead of leaving the agent unrestricted', () => {
  const h = fixture(new Map([['explorer-1', 'study-explorer']]), { restrictFails: true })
  assert.throws(
    () => h.created(h.agent('explorer-1')),
    (error) => {
      assert.equal(error.name, 'StudyTeamError')
      assert.equal(error.code, 'TOOL_RESTRICT_FAILED')
      assert.match(
        error.message,
        /could not restrict the tools of study-explorer: tools\.restrict\(\) names unknown inherited tool "old_read"/,
      )
      assert.match(error.cause.message, /unknown inherited tool/)
      return true
    },
  )
})

test('the agentPresets service being unavailable is tolerated', () => {
  const ctx = {
    on: () => {},
    get: () => {
      throw new Error('agentPresets is not ready')
    },
  }
  new ToolPolicy(ctx)
})
