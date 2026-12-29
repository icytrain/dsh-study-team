import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { apply, inject, name } from '../../src/lead.js'

// The order DSH assigns to its own 'deployment:persona-prefix' section.
const PERSONA_PREFIX_ORDER = 0

function fakeContext(workspace) {
  const tools = new Map()
  const events = []
  const effects = []
  const sections = []
  const ctx = {
    tools: { register: (definition) => tools.set(definition.name, definition) },
    systemPrompt: {
      getSectionOrder: () => PERSONA_PREFIX_ORDER,
      section: (section) => sections.push(section),
    },
    agents: {
      get: () => undefined,
      resume: async () => {
        throw new Error('not needed')
      },
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    subagents: {},
    logger: { warn: () => {} },
    on: (event, listener, options) => events.push({ event, listener, options }),
    effect: (factory, label) => effects.push({ disposer: factory(), label }),
    get: (key) => {
      if (key === 'workingDirectory') return { get: () => workspace }
      if (key === 'agentPresets') return { presetForSession: () => 'study-lead' }
      if (key === 'fs') return {}
      if (key === 'sandboxPolicy') return {}
      if (key === 'approval') return {}
      return undefined
    },
  }
  return { ctx, tools, events, effects, sections }
}

test('lead registers five tools, delivery/history-reset prepend pre-steps, and closing listeners', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'study-lead-registration-'))
  try {
    const { ctx, tools, events, effects, sections } = fakeContext(workspace)
    const runtime = apply(ctx)
    assert.equal(name, 'study-team-lead-v2')
    assert.ok(inject.includes('subagents'))
    assert.ok(inject.includes('sessionQuery'))
    assert.ok(inject.includes('systemPrompt'))
    // The learner persona is one literal section ordered just before the preset's persona prefix.
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'study-team:lead-persona')
    assert.ok(sections[0].order < PERSONA_PREFIX_ORDER)
    assert.equal(sections[0].interpolate, false)
    assert.equal(typeof sections[0].text, 'function')
    assert.equal(sections[0].text(), '')
    assert.deepEqual(
      [...tools.keys()],
      ['ask_summarizer', 'ask_explorer', 'ask_executor', 'list_executors', 'close_executor'],
    )
    for (const definition of tools.values()) {
      assert.equal(definition.host, 'independent')
      assert.equal(definition.parameters.type, 'object')
      assert.equal(typeof definition.output.render, 'function')
    }
    const preSteps = events.filter(
      (entry) => entry.event === 'agent/pre-step' && entry.options?.prepend === true,
    )
    assert.ok(
      preSteps.length >= 2,
      'history reset and executor delivery each register a prepend pre-step',
    )
    assert.ok(preSteps.every((entry) => typeof entry.listener === 'function'))
    assert.ok(
      events.some((entry) => entry.event === 'session/event' && entry.options?.global === true),
    )
    assert.equal(events.filter((entry) => entry.event === 'agent/turn-stopping').length, 1)
    assert.equal(events.filter((entry) => entry.event === 'tools/result').length, 1)
    assert.equal(events.filter((entry) => entry.event === 'session/event').length, 1)
    assert.ok(runtime.historyReset)
    assert.ok(runtime.delivery)
    assert.equal(runtime.delivery.closed, false)

    const agent = {
      id: 'lead-1',
      session: {
        id: 'lead-1',
        header: { cwd: workspace },
        readEvents: async () => [],
      },
    }
    const exec = { agent, signal: new AbortController().signal }
    assert.match(
      await tools.get('ask_summarizer').execute({ request: 'anything' }, exec),
      /没有更早的对话/,
    )
    assert.match(await tools.get('list_executors').execute({}, exec), /没有活跃的答题线程/)
    assert.match(
      await tools.get('close_executor').execute({ executor: 'missing' }, exec),
      /没有名为/,
    )

    const askExecutor = tools.get('ask_executor')
    assert.match(askExecutor.description, /delivered verbatim as the final assistant reply/)
    assert.doesNotMatch(askExecutor.description, /JSON|protocol/i)
    const askSummarizer = tools.get('ask_summarizer')
    assert.match(askSummarizer.description, /Summarize relevant earlier/)
    assert.doesNotMatch(askSummarizer.description, /filtered by a one-shot summarizer/)

    await Promise.all(effects.map((effect) => effect.disposer()))
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('retrieval tools join native parallel batches while execution remains exclusive', async () => {
  const { ctx, tools, effects } = fakeContext(process.cwd())
  apply(ctx)

  for (const name of ['ask_summarizer', 'ask_explorer', 'list_executors']) {
    const tool = tools.get(name)
    assert.equal(typeof tool.isConcurrencySafe, 'function')
    assert.equal(tool.isConcurrencySafe({}), true)
  }
  assert.equal(tools.get('ask_executor').isConcurrencySafe, undefined)
  assert.equal(tools.get('close_executor').isConcurrencySafe, undefined)

  await Promise.all(effects.map((effect) => effect.disposer()))
})

test('delivery pre-step registration waits for the loader to finish', async () => {
  const { ctx, events, effects } = fakeContext(process.cwd())
  const get = ctx.get
  let finishLoader
  const loaded = new Promise((resolve) => {
    finishLoader = resolve
  })
  ctx.get = (key) => (key === 'loader' ? { await: () => loaded } : get(key))
  const runtime = apply(ctx)
  const preSteps = () =>
    events.filter((entry) => entry.event === 'agent/pre-step' && entry.options?.prepend === true)

  assert.equal(preSteps().length, 1)
  assert.equal(runtime.delivery.preStepRegistered, false)
  finishLoader()
  await loaded
  await Promise.resolve()
  assert.equal(preSteps().length, 2)
  assert.equal(runtime.delivery.preStepRegistered, true)

  await Promise.all(effects.map((effect) => effect.disposer()))
})

test('lead rejects unknown configuration', () => {
  const { ctx } = fakeContext(process.cwd())
  assert.throws(() => apply(ctx, { unknown: true }), /unknown field/)
})
