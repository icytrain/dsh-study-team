import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import * as state from '../../src/memory/state.js'

const FILE = path.join('.study-team', 'memory-state.json')

async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'study-team-memory-state-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const abort = (workspace, leadSessionId, turnId, text, messageId = 'm1') =>
  state.addAborted({ leadSessionId, workspace, turnId, messageId, text, at: 1 })

test('an aborted message is persisted as pending under its lead session and workspace', async (t) => {
  const ws = await workspace(t)
  const result = await abort(ws, 'lead-1', 'turn-1', '什么是特征值？')

  assert.equal(result.added, true)
  assert.equal(result.id, 'turn-1#m1')
  assert.equal(result.pending.length, 1)

  const saved = JSON.parse(await readFile(path.join(ws, FILE), 'utf8'))
  assert.equal(saved.version, 2)
  const lead = Object.values(saved.leads).find((candidate) => candidate.leadSessionId === 'lead-1')
  assert.ok(lead, 'state is keyed by lead session and workspace')
  assert.equal(lead.workspace, await realpath(ws))
  assert.ok(Object.hasOwn(saved.leads, JSON.stringify(['lead-1', await realpath(ws)])))
  assert.equal(lead.leadSessionId, 'lead-1')
  assert.deepEqual(lead.pending, [
    {
      id: 'turn-1#m1',
      turnId: 'turn-1',
      messageId: 'm1',
      text: '什么是特征值？',
      status: 'pending',
      at: 1,
    },
  ])
})

test('a redelivered abort event is idempotent and does not rewrite the file', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '第一次')
  const before = await readFile(path.join(ws, FILE), 'utf8')

  const again = await abort(ws, 'lead-1', 'turn-1', '第一次')
  assert.equal(again.added, false)
  assert.equal(again.textMismatch, false)
  assert.equal(again.pending.length, 1)
  assert.equal(await readFile(path.join(ws, FILE), 'utf8'), before)

  // Same turn and message id but different text keeps the first record.
  const mismatch = await abort(ws, 'lead-1', 'turn-1', '另一个文本')
  assert.equal(mismatch.added, false)
  assert.equal(mismatch.textMismatch, true)
  assert.equal(await readFile(path.join(ws, FILE), 'utf8'), before)
})

test('consecutive aborts accumulate in order, including several messages in one turn', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '问题一')
  await abort(ws, 'lead-1', 'turn-2', '问题二a', 'm1')
  await abort(ws, 'lead-1', 'turn-2', '问题二b', 'm2')
  await abort(ws, 'lead-1', 'turn-3', '问题三')

  const pending = await state.listPending({
    leadSessionId: 'lead-1',
    workspace: ws,
  })
  assert.deepEqual(
    pending.map((entry) => entry.text),
    ['问题一', '问题二a', '问题二b', '问题三'],
  )
  // No status assertion here: listPending only returns entries that passed
  // validateEntry, which rejects any status other than 'pending'.
})

test('pending messages are isolated by lead session', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-A', 'turn-1', 'A 的问题')
  // Same turn and message ids under another lead are different events.
  await abort(ws, 'lead-B', 'turn-1', 'B 的问题')

  assert.deepEqual(
    (await state.listPending({ leadSessionId: 'lead-A', workspace: ws })).map((e) => e.text),
    ['A 的问题'],
  )
  assert.deepEqual(
    (await state.listPending({ leadSessionId: 'lead-B', workspace: ws })).map((e) => e.text),
    ['B 的问题'],
  )
  assert.deepEqual(await state.listPending({ leadSessionId: 'lead-C', workspace: ws }), [])

  // Lead B cannot settle lead A's messages, even with identical ids.
  const settled = await state.settle({
    leadSessionId: 'lead-B',
    workspace: ws,
    ids: ['turn-1#m1'],
  })
  assert.deepEqual(settled.settled, ['turn-1#m1'])
  assert.deepEqual(settled.pending, [])
  assert.equal((await state.listPending({ leadSessionId: 'lead-A', workspace: ws })).length, 1)
})

test('pending messages are isolated by workspace', async (t) => {
  const wsA = await workspace(t)
  const wsB = await workspace(t)
  await abort(wsA, 'lead-1', 'turn-1', '工作区 A')
  await abort(wsB, 'lead-1', 'turn-2', '工作区 B')

  assert.deepEqual(
    (await state.listPending({ leadSessionId: 'lead-1', workspace: wsA })).map((e) => e.text),
    ['工作区 A'],
  )
  assert.deepEqual(
    (await state.listPending({ leadSessionId: 'lead-1', workspace: wsB })).map((e) => e.text),
    ['工作区 B'],
  )

  const settled = await state.settle({
    leadSessionId: 'lead-1',
    workspace: wsB,
    ids: ['turn-1#m1'],
  })
  assert.deepEqual(settled.unknown, ['turn-1#m1'])
  assert.equal((await state.listPending({ leadSessionId: 'lead-1', workspace: wsA })).length, 1)
})

test('pending messages survive a restart', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '重启前的问题一')
  await abort(ws, 'lead-1', 'turn-2', '重启前的问题二')

  // A fresh module instance has no in-memory copy of the state.
  const restarted = await import(`../../src/memory/state.js?restart=${Math.random()}`)
  const pending = await restarted.listPending({
    leadSessionId: 'lead-1',
    workspace: ws,
  })
  assert.deepEqual(
    pending.map((entry) => entry.text),
    ['重启前的问题一', '重启前的问题二'],
  )

  // The restarted instance continues the same queue and settles from disk.
  const settled = await restarted.settle({
    leadSessionId: 'lead-1',
    workspace: ws,
    ids: [pending[0].id],
  })
  assert.deepEqual(settled.settled, ['turn-1#m1'])
  assert.deepEqual(
    (await state.listPending({ leadSessionId: 'lead-1', workspace: ws })).map((e) => e.text),
    ['重启前的问题二'],
  )
})

test('only the ids given after a successful update are settled', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '一')
  await abort(ws, 'lead-1', 'turn-2', '二')
  await abort(ws, 'lead-1', 'turn-3', '三')

  const settled = await state.settle({
    leadSessionId: 'lead-1',
    workspace: ws,
    ids: ['turn-1#m1', 'turn-3#m1', 'missing#m1'],
  })
  assert.deepEqual(settled.settled, ['turn-1#m1', 'turn-3#m1'])
  assert.deepEqual(settled.unknown, ['missing#m1'])
  assert.deepEqual(
    settled.pending.map((e) => e.text),
    ['二'],
  )

  const saved = JSON.parse(await readFile(path.join(ws, FILE), 'utf8'))
  const lead = Object.values(saved.leads)[0]
  assert.deepEqual(
    lead.pending.map((e) => e.text),
    ['二'],
  )

  // Settling an already settled id is a harmless no-op.
  const again = await state.settle({
    leadSessionId: 'lead-1',
    workspace: ws,
    ids: ['turn-1#m1'],
  })
  assert.deepEqual(again.settled, [])
  assert.equal(again.pending.length, 1)
})

test('an empty or failed update settles nothing and leaves the file untouched', async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '一')
  const before = await readFile(path.join(ws, FILE), 'utf8')

  const settled = await state.settle({
    leadSessionId: 'lead-1',
    workspace: ws,
    ids: [],
  })
  assert.deepEqual(settled.settled, [])
  assert.equal(settled.pending.length, 1)
  assert.equal(await readFile(path.join(ws, FILE), 'utf8'), before)
})

test('a corrupt state file is reported and never overwritten', async (t) => {
  const ws = await workspace(t)
  await mkdir(path.join(ws, '.study-team'))
  const file = path.join(ws, FILE)
  const broken = '{"version": 2, "leads": {'
  await writeFile(file, broken, 'utf8')

  const corrupt = (error) => {
    assert.equal(error.code, 'MEMORY_STATE_CORRUPT')
    return true
  }
  await assert.rejects(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: ws,
      turnId: 't1',
      messageId: 'm1',
      text: 'x',
    }),
    corrupt,
  )
  await assert.rejects(state.listPending({ leadSessionId: 'lead-1', workspace: ws }), corrupt)
  await assert.rejects(
    state.settle({ leadSessionId: 'lead-1', workspace: ws, ids: ['t1#m1'] }),
    corrupt,
  )

  assert.equal(await readFile(file, 'utf8'), broken)
  assert.deepEqual((await readdir(path.join(ws, '.study-team'))).sort(), ['memory-state.json'])
})

test('a state file with another version or a broken entry is not overwritten', async (t) => {
  const ws = await workspace(t)
  const file = path.join(ws, FILE)
  await mkdir(path.join(ws, '.study-team'))
  const key = JSON.stringify(['lead-1', await realpath(ws)])
  const cases = [
    { version: 1, leads: {} },
    { version: 3, leads: {} },
    { version: 2, leads: [] },
    {
      version: 2,
      leads: {
        [key]: {
          leadSessionId: 'lead-1',
          workspace: await realpath(ws),
          pending: [
            {
              id: 't1#m1',
              turnId: 't1',
              messageId: 'm1',
              text: 'x',
              status: 'settled',
              at: null,
            },
          ],
        },
      },
    },
    {
      version: 2,
      leads: {
        [key]: {
          leadSessionId: 'lead-1',
          workspace: await realpath(ws),
          pending: [
            {
              id: 'other',
              turnId: 't1',
              messageId: 'm1',
              text: 'x',
              status: 'pending',
              at: null,
            },
          ],
        },
      },
    },
    {
      version: 2,
      leads: {
        '["someone-else","/elsewhere"]': {
          leadSessionId: 'lead-1',
          workspace: await realpath(ws),
          pending: [],
        },
      },
    },
  ]
  for (const content of cases) {
    const text = JSON.stringify(content)
    await writeFile(file, text, 'utf8')
    await assert.rejects(
      state.addAborted({
        leadSessionId: 'lead-1',
        workspace: ws,
        turnId: 't2',
        messageId: 'm1',
        text: 'y',
      }),
      (error) => error.code === 'MEMORY_STATE_CORRUPT',
    )
    assert.equal(await readFile(file, 'utf8'), text)
  }
})

test('concurrent aborts from several leads on one workspace are serialized without lost updates', async (t) => {
  const ws = await workspace(t)
  const leads = ['lead-A', 'lead-B', 'lead-C']
  const results = await Promise.all(
    leads.flatMap((lead, leadIndex) =>
      [1, 2, 3, 4, 5].map((turn) =>
        state.addAborted({
          leadSessionId: lead,
          workspace: ws,
          turnId: `t${turn}`,
          messageId: `m${leadIndex}`,
          text: `${lead} ${turn}`,
        }),
      ),
    ),
  )
  assert.equal(results.filter((result) => result.added).length, 15)

  const saved = JSON.parse(await readFile(path.join(ws, FILE), 'utf8'))
  assert.equal(
    Object.values(saved.leads).reduce((sum, lead) => sum + lead.pending.length, 0),
    15,
  )
  for (const lead of leads) {
    assert.equal((await state.listPending({ leadSessionId: lead, workspace: ws })).length, 5)
  }
  // Atomic replacement leaves no temporary files behind.
  assert.deepEqual(await readdir(path.join(ws, '.study-team')), ['memory-state.json'])
})

test('two spellings of the same workspace share one state and one queue', async (t) => {
  const ws = await workspace(t)
  const alias = path.join(ws, 'sub', '..')
  await mkdir(path.join(ws, 'sub'))
  await abort(ws, 'lead-1', 'turn-1', '一')

  const aliasResult = await abort(alias, 'lead-1', 'turn-1', '一')
  assert.equal(aliasResult.added, false)

  await Promise.all(
    [2, 3, 4, 5].map((turn) =>
      abort(turn % 2 ? ws : alias, 'lead-1', `t${turn}`, String(turn), 'm9'),
    ),
  )
  assert.equal((await state.listPending({ leadSessionId: 'lead-1', workspace: alias })).length, 5)
  assert.deepEqual(await readdir(path.join(ws, '.study-team')), ['memory-state.json'])
})

test('reading or settling a workspace without state does not create anything', async (t) => {
  const ws = await workspace(t)
  assert.deepEqual(await state.listPending({ leadSessionId: 'lead-1', workspace: ws }), [])
  const settled = await state.settle({
    leadSessionId: 'lead-1',
    workspace: ws,
    ids: ['t1#m1'],
  })
  assert.deepEqual(settled, { settled: [], unknown: ['t1#m1'], pending: [] })
  assert.deepEqual(await readdir(ws), [])
})

test('invalid arguments are rejected before any file is touched', async (t) => {
  const ws = await workspace(t)
  const bad = (args) => assert.rejects(args, TypeError)
  await bad(
    state.addAborted({
      leadSessionId: '',
      workspace: ws,
      turnId: 't1',
      text: 'x',
    }),
  )
  await bad(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: '',
      turnId: 't1',
      text: 'x',
    }),
  )
  await bad(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: ws,
      turnId: '',
      text: 'x',
    }),
  )
  await bad(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: ws,
      turnId: 't1',
      messageId: '',
      text: 'x',
    }),
  )
  await bad(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: ws,
      turnId: 't1',
      text: 42,
    }),
  )
  await bad(
    state.addAborted({
      leadSessionId: 'lead-1',
      workspace: ws,
      turnId: 't1',
      text: 'x',
      at: 'now',
    }),
  )
  await bad(state.listPending({ leadSessionId: 'lead-1', workspace: '' }))
  await bad(state.settle({ leadSessionId: 'lead-1', workspace: ws, ids: 't1#m1' }))
  await bad(state.settle({ leadSessionId: 'lead-1', workspace: ws, ids: [''] }))
  assert.deepEqual(await readdir(ws), [])
})

// How long the parent keeps the other process holding the state file open.
// Long enough that a write which never waited cannot still be pending at the
// end of it, and well past the first attempt of the rename retry loop.
const LOCK_HOLD_MS = 120

// A child process holds the state file open, as an indexer or AV scan does, so
// the rename that replaces it has to wait for the other process. The child
// releases the handle only when the parent tells it to, so no timer inside the
// child can race the assertions in the parent.
test('replacing the state file waits for another process to release it', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const ws = await workspace(t)
  await abort(ws, 'lead-1', 'turn-1', '一')
  const script = [
    'const { open } = await import("node:fs/promises");',
    'const handle = await open(process.argv[1], "r");',
    'console.log("locked");',
    'for await (const line of process.stdin) { if (line.includes("release")) break; }',
    'await handle.close();',
  ].join(' ')
  const lock = spawn(process.execPath, ['--input-type=module', '-e', script, path.join(ws, FILE)])
  // The child must not outlive the test, whatever a failing assertion does.
  t.after(() => lock.kill())
  const locked = new Promise((resolve, reject) => {
    let marker = false
    lock.stdout.on('data', (chunk) => {
      if (marker) return
      if (String(chunk).includes('locked')) {
        marker = true
        // No further output is read from the child after the marker.
        lock.stdout.unref?.()
        resolve()
      }
    })
    lock.on('error', reject)
    lock.on('exit', (code) => reject(new Error(`lock process exited early with code ${code}`)))
  })
  await locked
  const observedLockedAt = performance.now()

  // The write starts while the other process still holds the file open; it is
  // awaited only after the release, past the first attempt the rename could
  // have made, and it must still be pending when the release is signalled.
  const write = abort(ws, 'lead-1', 'turn-2', '二')
  let settled = false
  write.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  await new Promise((resolve) => setTimeout(resolve, LOCK_HOLD_MS))
  assert.equal(settled, false, 'the file is still locked, so the write has to wait')
  lock.stdin.write('release\n')
  const result = await write
  const elapsed = Math.round(performance.now() - observedLockedAt)

  assert.equal(result.added, true)
  assert.deepEqual(await readdir(path.join(ws, '.study-team')), ['memory-state.json'])
  assert.equal((await state.listPending({ leadSessionId: 'lead-1', workspace: ws })).length, 2)
  assert.ok(elapsed >= LOCK_HOLD_MS, `the write waited ${elapsed} ms for the other process`)
})
