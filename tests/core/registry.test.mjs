import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  createExecutorRegistry,
  DEFAULT_MAX_ACTIVE_PER_LEAD,
  ExecutorRegistry,
  RegistryError,
} from '../../src/executors/registry.js'

// Real temporary directories, an injected clock and no sleeps.

const roots = []
after(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function makeWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'study-team-registry-'))
  roots.push(root)
  return root
}

function makeClock(start = 1_000) {
  let now = start
  return { now: () => now, tick: (ms = 1) => (now += ms) }
}

const LEAD = 'lead-session-A'
const fileOf = (workspace) => path.join(workspace, '.study-team', 'executors.json')
const readRaw = async (workspace) => JSON.parse(await fs.readFile(fileOf(workspace), 'utf8'))

async function registerThread(registry, thread, clock, extra = {}) {
  clock.tick()
  return registry.register({
    leadSessionId: LEAD,
    thread,
    childId: `child-${thread}`,
    scratchDir: `.study-scratch/${thread}`,
    ...extra,
  })
}

test('a missing registry reads as empty and is only created by the first write, with version 2', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })

  assert.equal(await registry.getActive({ leadSessionId: LEAD, thread: 'math' }), null)
  assert.deepEqual(await registry.listActive({ leadSessionId: LEAD }), [])
  await assert.rejects(fs.stat(fileOf(workspace)), { code: 'ENOENT' })

  const result = await registerThread(registry, 'math', clock)
  const raw = await readRaw(workspace)
  assert.equal(raw.version, 2)
  assert.equal(raw.workspace, registry.workspace)
  assert.equal(raw.executors.length, 1)
  assert.equal(result.reason, 'new')
  assert.equal(result.created, true)
  assert.equal(result.newGeneration, false)
  assert.equal(result.generation, 1)
})

test('a fresh instance (restart) reads the same active thread from disk', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  await registerThread(new ExecutorRegistry({ workspace, now: clock.now }), 'math', clock)

  const restarted = new ExecutorRegistry({ workspace })
  const entry = await restarted.getActive({
    leadSessionId: LEAD,
    thread: 'math',
  })
  assert.equal(entry.status, 'active')
  assert.equal(entry.childId, 'child-math')
  assert.equal(entry.generation, 1)
  assert.equal(entry.leadSessionId, LEAD)
  assert.equal(entry.workspace, restarted.workspace)
  assert.equal(entry.scratchDir, path.join(restarted.workspace, '.study-scratch', 'math'))
  assert.equal(entry.createdAt, 1001)
  assert.equal(entry.lastUsedAt, 1001)
  assert.equal(entry.retiredAt, null)
  assert.equal(entry.closeReason, null)
  assert.ok(Object.isFrozen(entry))

  assert.equal(await restarted.getActive({ leadSessionId: LEAD, thread: 'physics' }), null)
  assert.equal(
    await restarted.getActive({
      leadSessionId: 'lead-session-B',
      thread: 'math',
    }),
    null,
  )
})

test('LRU retires the least recently used thread at the default limit of 8 and reports the evictions', async () => {
  assert.equal(DEFAULT_MAX_ACTIVE_PER_LEAD, 8)
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  for (let index = 1; index <= 8; index += 1) await registerThread(registry, `t${index}`, clock)

  const ninth = await registerThread(registry, 't9', clock)
  assert.equal(ninth.evicted.length, 1)
  assert.equal(ninth.evicted[0].thread, 't1')
  assert.equal(ninth.evicted[0].childId, 'child-t1')
  assert.equal(ninth.evicted[0].closeReason, 'lru')

  const active = await registry.listActive({ leadSessionId: LEAD })
  assert.equal(active.length, 8)
  assert.deepEqual(
    active.map((entry) => entry.thread),
    ['t9', 't8', 't7', 't6', 't5', 't4', 't3', 't2'],
  )

  const raw = await readRaw(workspace)
  assert.equal(raw.executors.length, 9, 'the retired Session record stays on disk')
  const retired = raw.executors.find((entry) => entry.thread === 't1')
  assert.equal(retired.status, 'retired')
  assert.equal(retired.childId, 'child-t1')
})

test('the limit is configurable and LRU follows last use rather than creation order', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({
    workspace,
    maxActivePerLead: 2,
    now: clock.now,
  })
  await registerThread(registry, 'oldest', clock)
  const middle = await registerThread(registry, 'middle', clock)

  clock.tick(10)
  assert.equal(
    (
      await registry.touch({
        id: (await registry.getActive({ leadSessionId: LEAD, thread: 'oldest' })).id,
      })
    ).lastUsedAt,
    1012,
  )
  const third = await registerThread(registry, 'newest', clock)

  assert.deepEqual(
    third.evicted.map((entry) => entry.thread),
    ['middle'],
  )
  assert.deepEqual(
    (await registry.listActive({ leadSessionId: LEAD })).map((entry) => entry.thread),
    ['newest', 'oldest'],
  )
  assert.equal(middle.entry.status, 'active', 'results are snapshots, not live references')

  const perCall = await registerThread(registry, 'another', clock, {
    maxActive: 1,
  })
  assert.equal(perCall.evicted.length, 2)
  assert.deepEqual(
    (await registry.listActive({ leadSessionId: LEAD })).map((entry) => entry.thread),
    ['another'],
  )
})

test('limits are per lead Session', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({
    workspace,
    maxActivePerLead: 1,
    now: clock.now,
  })
  await registerThread(registry, 'math', clock)
  const other = await registry.register({
    leadSessionId: 'lead-session-B',
    thread: 'math',
    childId: 'child-B',
    scratchDir: 'b',
  })

  assert.deepEqual(other.evicted, [])
  assert.equal((await registry.listActive({ leadSessionId: LEAD })).length, 1)
  assert.equal((await registry.listActive({ leadSessionId: 'lead-session-B' })).length, 1)
  assert.equal((await registry.listActive()).length, 2)
})

test('explicit close is logical: retired, hidden from listActive, and the next register is a new generation with reason retired', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  const first = await registerThread(registry, 'math', clock)

  const closed = await registry.close({ leadSessionId: LEAD, thread: 'math' })
  assert.equal(closed.closed, true)
  assert.equal(closed.entry.status, 'retired')
  assert.equal(closed.entry.closeReason, 'explicit')
  assert.equal(closed.entry.retiredAt, clock.now())
  assert.equal(await registry.getActive({ leadSessionId: LEAD, thread: 'math' }), null)
  assert.deepEqual(await registry.listActive({ leadSessionId: LEAD }), [])
  assert.equal(
    (await registry.close({ leadSessionId: LEAD, thread: 'math' })).closed,
    false,
    'closing twice is a no-op',
  )
  assert.deepEqual(await registry.close({ leadSessionId: LEAD, thread: 'missing' }), {
    closed: false,
    entry: null,
  })

  const second = await registerThread(registry, 'math', clock)
  assert.equal(second.created, true)
  assert.equal(second.newGeneration, true)
  assert.equal(second.reason, 'retired')
  assert.equal(second.generation, 2)
  assert.notEqual(second.entry.id, first.entry.id)
  assert.equal((await registry.getActive({ leadSessionId: LEAD, thread: 'math' })).generation, 2)

  const raw = await readRaw(workspace)
  assert.equal(raw.executors.length, 2)
  assert.equal(raw.executors[0].childId, 'child-math', 'the retired Session is kept, never deleted')
  assert.equal(await registry.touch({ id: first.entry.id }), null)
})

test('an unavailable generation is removed from the active list and is rebuilt only by a later explicit register', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  const first = await registerThread(registry, 'math', clock)

  const marked = await registry.markUnavailable({
    id: first.entry.id,
    reason: 'child session missing',
  })
  assert.equal(marked.changed, true)
  assert.equal(marked.entry.status, 'unavailable')
  assert.equal(marked.entry.closeReason, 'child session missing')
  assert.equal((await registry.markUnavailable({ id: first.entry.id })).changed, false)
  assert.deepEqual(await registry.markUnavailable({ id: 'no-such-id' }), {
    changed: false,
    entry: null,
  })

  assert.equal(
    await registry.getActive({ leadSessionId: LEAD, thread: 'math' }),
    null,
    'no implicit re-creation',
  )
  assert.deepEqual(await registry.listActive({ leadSessionId: LEAD }), [])

  const second = await registerThread(registry, 'math', clock)
  assert.equal(second.newGeneration, true)
  assert.equal(second.reason, 'unavailable')
  assert.equal(second.generation, 2)
  assert.equal((await readRaw(workspace)).executors[0].status, 'unavailable')
})

test('a corrupted registry fails every operation explicitly and is never overwritten', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  await registerThread(registry, 'math', clock)
  // The registry canonicalizes its workspace (realpath), which can differ from the raw temp path.
  const file = fileOf(await fs.realpath(workspace))

  for (const [name, text, code] of [
    ['invalid JSON', '{ not json', 'REGISTRY_CORRUPTED'],
    ['empty file', '', 'REGISTRY_CORRUPTED'],
    ['wrong shape', '{"version":2,"executors":{}}', 'REGISTRY_CORRUPTED'],
    ['bad entry', '{"version":2,"executors":[{"id":1}]}', 'REGISTRY_CORRUPTED'],
    [
      'two active generations',
      JSON.stringify({
        version: 2,
        executors: [1, 2].map((n) => ({
          id: `e${n}`,
          leadSessionId: LEAD,
          workspace: registry.workspace,
          thread: 'math',
          childId: `c${n}`,
          scratchDir: 's',
          generation: n,
          status: 'active',
          createdAt: 1,
          lastUsedAt: 1,
        })),
      }),
      'REGISTRY_CORRUPTED',
    ],
    ['older version', '{"version":1,"executors":[]}', 'REGISTRY_UNSUPPORTED_VERSION'],
    ['newer version', '{"version":3,"executors":[]}', 'REGISTRY_UNSUPPORTED_VERSION'],
  ]) {
    await fs.writeFile(file, text)
    const operations = [
      () => registry.getActive({ leadSessionId: LEAD, thread: 'math' }),
      () => registry.listActive(),
      () => registerThread(registry, 'math', clock),
      () => registry.close({ leadSessionId: LEAD, thread: 'math' }),
      () => registry.markUnavailable({ id: 'e1' }),
      () => registry.enforceLimit({ leadSessionId: LEAD }),
    ]
    for (const operation of operations) {
      await assert.rejects(
        operation,
        (error) => error instanceof RegistryError && error.code === code && error.file === file,
        `${name}: ${code}`,
      )
    }
    assert.equal(await fs.readFile(file, 'utf8'), text, `${name}: file left untouched`)
  }
})

test('concurrent registrations on one workspace do not lose updates', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const a = new ExecutorRegistry({ workspace, now: clock.now })
  const b = new ExecutorRegistry({ workspace, now: clock.now })
  const results = await Promise.all(
    Array.from({ length: 24 }, (_, index) => {
      clock.tick()
      const registry = index % 2 === 0 ? a : b
      return registry.register({
        leadSessionId: LEAD,
        thread: `t${index}`,
        childId: `c${index}`,
        scratchDir: 's',
        maxActive: 64,
      })
    }),
  )
  assert.equal(results.filter((result) => result.created).length, 24)
  const raw = await readRaw(workspace)
  assert.equal(raw.executors.length, 24)
  assert.equal(new Set(raw.executors.map((entry) => childId(entry))).size, 24)
  assert.equal((await a.listActive({ leadSessionId: LEAD })).length, 24)

  function childId(entry) {
    return entry.childId
  }
})

test('concurrent creation of the same thread name yields exactly one generation', async () => {
  const workspace = await makeWorkspace()
  const registry = createExecutorRegistry({ workspace })
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      registry.register({
        leadSessionId: LEAD,
        thread: 'math',
        childId: `c${index}`,
        scratchDir: 's',
      }),
    ),
  )
  assert.equal(results.filter((result) => result.created).length, 1)
  assert.equal(new Set(results.map((result) => result.entry.id)).size, 1)
  assert.equal(
    results.every((result) => result.reason === 'active' || result.created),
    true,
  )
  assert.equal((await readRaw(workspace)).executors.length, 1)
  const active = await registry.getActive({
    leadSessionId: LEAD,
    thread: 'math',
  })
  assert.equal(active.childId, results.find((result) => result.created).entry.childId)
})

test('concurrent close and re-register never leave two active generations', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  await registerThread(registry, 'math', clock)
  await Promise.all([
    registry.close({ leadSessionId: LEAD, thread: 'math' }),
    registerThread(registry, 'math', clock),
    registerThread(registry, 'math', clock),
  ])
  const active = (await readRaw(workspace)).executors.filter((entry) => entry.status === 'active')
  assert.equal(active.length, 1)
})

test('writes are atomic: no temporary files remain and the file is always complete', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  await registerThread(registry, 'math', clock)
  await registerThread(registry, 'physics', clock)
  await registry.touch({
    id: (await registry.getActive({ leadSessionId: LEAD, thread: 'math' })).id,
  })

  const names = (await fs.readdir(path.join(workspace, '.study-team'))).sort()
  assert.deepEqual(names, ['executors.json'])
  assert.equal((await readRaw(workspace)).executors.length, 2)
})

test('enforceLimit applies a lowered limit to the least recently used threads', async () => {
  const workspace = await makeWorkspace()
  const clock = makeClock()
  const registry = createExecutorRegistry({ workspace, now: clock.now })
  for (const thread of ['a', 'b', 'c']) await registerThread(registry, thread, clock)

  const evicted = await registry.enforceLimit({
    leadSessionId: LEAD,
    maxActive: 1,
  })
  assert.deepEqual(
    evicted.map((entry) => entry.thread),
    ['a', 'b'],
  )
  assert.deepEqual(await registry.enforceLimit({ leadSessionId: LEAD, maxActive: 1 }), [])
  assert.deepEqual(
    (await registry.listActive({ leadSessionId: LEAD })).map((entry) => entry.thread),
    ['c'],
  )
})

test('invalid arguments are rejected synchronously with REGISTRY_INVALID_ARGUMENT', async () => {
  const workspace = await makeWorkspace()
  const registry = createExecutorRegistry({ workspace })
  assert.throws(() => new ExecutorRegistry({ workspace, maxActivePerLead: 0 }), RegistryError)
  assert.throws(() => new ExecutorRegistry(), RegistryError)

  const bad = (error) =>
    error instanceof RegistryError && error.code === 'REGISTRY_INVALID_ARGUMENT'
  assert.throws(() => registry.getActive({ leadSessionId: LEAD, thread: ' ' }), bad)
  assert.throws(() => registry.register({ leadSessionId: LEAD, thread: 'math' }), bad)
  assert.throws(
    () =>
      registry.register({
        leadSessionId: LEAD,
        thread: 'math',
        childId: 'c',
        scratchDir: 's',
        maxActive: -1,
      }),
    bad,
  )
  assert.throws(() => registry.close({ thread: 'math' }), bad)
  assert.throws(() => registry.markUnavailable({}), bad)
  assert.throws(() => registry.enforceLimit({}), bad)
  await assert.rejects(fs.stat(fileOf(workspace)), { code: 'ENOENT' })
})
