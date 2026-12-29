import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { resolveConfig } from '../../src/config.js'
import { MemoryRuntime } from '../../src/memory/runtime.js'
import { addAborted, listPending } from '../../src/memory/state.js'
import { deferred } from './helpers/deferred.mjs'

async function fixture(t, run) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'study-memory-runtime-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const calls = []
  const parents = new Map()
  const ctx = {
    get: (key) => {
      if (key === 'agentPresets')
        return {
          presetForSession: (session) => (session.id.startsWith('lead') ? 'study-lead' : 'other'),
        }
      if (key === 'workingDirectory') return { get: () => workspace }
      return undefined
    },
    agents: { get: (id) => parents.get(id) },
    logger: { warn: () => {} },
  }
  const children = {
    run: async (spec) => {
      calls.push(spec)
      return run(spec, calls.length)
    },
  }
  const memory = new MemoryRuntime({ ctx, children, config: resolveConfig() })
  t.after(() => memory.dispose())
  const parent = {
    id: 'lead-1',
    session: { id: 'lead-1', header: { cwd: workspace } },
  }
  parents.set(parent.id, parent)
  return { memory, parent, workspace, calls, parents }
}

function emit(memory, session, turn, kind, texts = {}) {
  memory.onSessionEvent(session, {
    type: 'turn/start',
    time: turn * 100,
    data: { turn },
  })
  for (const [index, text] of (texts.users ?? []).entries()) {
    memory.onSessionEvent(session, {
      type: 'user/message',
      time: turn * 100 + index + 1,
      surfaceOp: 'append',
      data: {
        id: `u-${turn}-${index}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      },
    })
  }
  if (texts.reply !== undefined) {
    memory.onSessionEvent(session, {
      type: 'assistant/message',
      time: turn * 100 + 50,
      surfaceOp: 'append',
      data: {
        turn,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: texts.reply }],
          source: { kind: 'model' },
        },
      },
    })
  }
  memory.onSessionEvent(session, {
    type: 'turn/end',
    time: turn * 100 + 90,
    data: { turn, reason: { kind } },
  })
}

test('completed turn carries earlier aborted messages and settles only after success', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  emit(h.memory, h.parent.session, 1, 'aborted', {
    users: ['中止的问题'],
    reply: '部分回答',
  })
  emit(h.memory, h.parent.session, 2, 'completed', {
    users: ['新的问题'],
    reply: '完整回答',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].label, 'Study Memory')
  assert.match(h.calls[0].prompt, /中止的问题/)
  assert.match(h.calls[0].prompt, /新的问题/)
  assert.match(h.calls[0].prompt, /完整回答/)
  assert.doesNotMatch(h.calls[0].prompt, /部分回答/)
  assert.deepEqual(await listPending({ leadSessionId: h.parent.id, workspace: h.workspace }), [])
})

test('timeout keeps aborted messages pending but does not retry the completed increment', async (t) => {
  let call = 0
  const h = await fixture(t, async () => {
    call += 1
    if (call === 1) {
      const error = new Error('timed out')
      error.kind = 'timeout'
      throw error
    }
    return { text: 'updated later' }
  })
  emit(h.memory, h.parent.session, 1, 'aborted', { users: ['未结算问题'] })
  emit(h.memory, h.parent.session, 2, 'completed', {
    users: ['失败回合'],
    reply: '失败回复',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(
    (await listPending({ leadSessionId: h.parent.id, workspace: h.workspace })).length,
    1,
  )

  emit(h.memory, h.parent.session, 3, 'completed', {
    users: ['后续回合'],
    reply: '后续回复',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 2)
  assert.match(h.calls[1].prompt, /未结算问题/)
  assert.match(h.calls[1].prompt, /后续回合/)
  assert.doesNotMatch(h.calls[1].prompt, /失败回合/)
  assert.deepEqual(await listPending({ leadSessionId: h.parent.id, workspace: h.workspace }), [])
})

test('MEMORY_UPDATE_FAILED does not settle pending messages', async (t) => {
  const h = await fixture(t, async () => ({
    text: 'MEMORY_UPDATE_FAILED: read-only',
  }))
  emit(h.memory, h.parent.session, 1, 'aborted', { users: ['仍然 pending'] })
  emit(h.memory, h.parent.session, 2, 'completed', {
    users: ['正常'],
    reply: '回答',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(
    (await listPending({ leadSessionId: h.parent.id, workspace: h.workspace })).length,
    1,
  )
})

test('interrupted turns persist learner messages even when event timestamps are absent', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  h.memory.onSessionEvent(h.parent.session, {
    type: 'turn/start',
    data: { turn: 1 },
  })
  h.memory.onSessionEvent(h.parent.session, {
    type: 'user/message',
    surfaceOp: 'append',
    data: {
      id: 'u-without-time',
      role: 'user',
      content: [{ type: 'text', text: '中断的问题' }],
      source: { kind: 'user' },
    },
  })
  h.memory.onSessionEvent(h.parent.session, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'interrupted' } },
  })
  await Promise.all([...h.memory.leadOperations.tails.values()])
  const pending = await listPending({
    leadSessionId: h.parent.id,
    workspace: h.workspace,
  })
  assert.equal(pending.length, 1)
  assert.equal(pending[0].text, '中断的问题')
  assert.equal(pending[0].at, null)
})

test('workspace writers are serial across different lead sessions', async (t) => {
  const gate = deferred()
  const started = deferred()
  let active = 0
  let maximum = 0
  const h = await fixture(t, async (_spec, callNumber) => {
    active += 1
    maximum = Math.max(maximum, active)
    if (callNumber === 1) started.resolve()
    await gate.promise
    active -= 1
    return { text: 'done' }
  })
  const second = {
    id: 'lead-2',
    session: { id: 'lead-2', header: { cwd: h.workspace } },
  }
  h.parents.set(second.id, second)
  emit(h.memory, h.parent.session, 1, 'completed', {
    users: ['a'],
    reply: 'a reply',
  })
  emit(h.memory, second.session, 1, 'completed', {
    users: ['b'],
    reply: 'b reply',
  })
  await started.promise
  assert.equal(h.calls.length, 1)
  gate.resolve()
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 2)
  assert.equal(maximum, 1)
})

test('memory read waiting is abortable without cancelling the independent writer', async (t) => {
  const gate = deferred()
  const h = await fixture(t, async () => {
    await gate.promise
    return { text: 'done' }
  })
  emit(h.memory, h.parent.session, 1, 'completed', {
    users: ['a'],
    reply: 'reply',
  })
  const controller = new AbortController()
  const waiting = h.memory.waitForReads(h.workspace, controller.signal)
  controller.abort()
  await assert.rejects(waiting, (error) => error.name === 'AbortError')
  gate.resolve()
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 1)
})

test('completed events accept an equivalent session projection from the global listener', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  const projected = { id: h.parent.id, header: h.parent.session.header }
  emit(h.memory, projected, 1, 'completed', {
    users: ['记住我的偏好'],
    reply: '好的',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].prompt, /记住我的偏好/)
})

test('events from a session with another preset are ignored', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  const other = {
    id: 'other-1',
    session: { id: 'other-1', header: { cwd: h.workspace } },
  }
  h.parents.set(other.id, other)
  emit(h.memory, other.session, 1, 'aborted', { users: ['非 lead 的中止问题'] })
  emit(h.memory, other.session, 2, 'completed', {
    users: ['非 lead 的问题'],
    reply: '非 lead 的回答',
  })
  await h.memory.waitForReads(h.workspace)
  await Promise.all([...h.memory.leadOperations.tails.values()])
  assert.equal(h.calls.length, 0)
  assert.deepEqual(await listPending({ leadSessionId: other.id, workspace: h.workspace }), [])
})

test('a completed turn with a reply but no learner message schedules nothing', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  emit(h.memory, h.parent.session, 1, 'completed', { reply: '没有问题的回答' })
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 0)
  assert.deepEqual(await listPending({ leadSessionId: h.parent.id, workspace: h.workspace }), [])
})

test('an update carries only pending entries from turns earlier than the current one', async (t) => {
  const h = await fixture(t, async () => ({ text: 'updated' }))
  emit(h.memory, h.parent.session, 1, 'aborted', { users: ['第一回合的中止问题'] })
  await Promise.all([...h.memory.leadOperations.tails.values()])
  await addAborted({
    leadSessionId: h.parent.id,
    workspace: h.workspace,
    turnId: '5',
    text: '第五回合的问题',
  })
  emit(h.memory, h.parent.session, 3, 'completed', {
    users: ['第三回合的问题'],
    reply: '第三回合的回答',
  })
  await h.memory.waitForReads(h.workspace)
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].prompt, /第一回合的中止问题/)
  assert.match(h.calls[0].prompt, /第三回合的问题/)
  assert.doesNotMatch(h.calls[0].prompt, /第五回合的问题/)
  const pending = await listPending({ leadSessionId: h.parent.id, workspace: h.workspace })
  assert.deepEqual(
    pending.map((entry) => entry.id),
    ['5'],
  )
  assert.equal(pending[0].turnId, '5')
  assert.equal(pending[0].text, '第五回合的问题')
})
