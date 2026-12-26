/**
 * createQueue: tasks under one key run one at a time in order, whatever the
 * previous outcome; tasks under different keys do not wait for each other.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createQueue } from '../../src/runtime/queue.js'
import { deferred } from './helpers/deferred.mjs'

test('tasks under one key run one at a time, in submission order', async () => {
  const { run } = createQueue()
  const order = []
  const gate = deferred()
  const first = run('a', async () => {
    order.push('first start')
    await gate.promise
    order.push('first end')
    return 'first'
  })
  const second = run('a', async () => {
    order.push('second start')
    return 'second'
  })
  await Promise.resolve()
  assert.deepEqual(order, ['first start'], 'the second task waits for the first')
  gate.resolve()
  assert.equal(await first, 'first')
  assert.equal(await second, 'second')
  assert.deepEqual(order, ['first start', 'first end', 'second start'])
})

test('tasks under different keys do not wait for each other', async () => {
  const { run } = createQueue()
  const gate = deferred()
  const order = []
  const blocked = run('a', async () => {
    await gate.promise
    order.push('a')
  })
  const other = run('b', async () => {
    order.push('b')
  })
  await other
  assert.deepEqual(order, ['b'])
  gate.resolve()
  await blocked
  assert.deepEqual(order, ['b', 'a'])
})

test('a failing task reaches its caller and does not hold up the next one', async () => {
  const { run } = createQueue()
  const failure = new Error('boom')
  const failed = run('a', async () => {
    throw failure
  })
  const next = run('a', async () => 'after failure')
  await assert.rejects(failed, (error) => error === failure)
  assert.equal(await next, 'after failure')
})

test('tails track pending work per key and settle without rejecting', async () => {
  const { run, settled, tails } = createQueue()
  assert.equal(tails.size, 0, 'nothing is pending at first')
  await settled('a')

  const gate = deferred()
  const failed = run('a', async () => {
    await gate.promise
    throw new Error('boom')
  })
  let finished = false
  const done = settled('a').then(() => {
    finished = true
  })
  const quiet = run('b', async () => 'b')
  await quiet
  await settled('b')
  assert.equal(tails.has('b'), false, "a finished key's tail is removed")
  assert.equal(tails.has('a'), true, "a running key's tail is kept")
  assert.equal(finished, false, 'settled waits for the task enqueued before it')
  gate.resolve()
  await assert.rejects(failed, /boom/)
  await done
  assert.equal(finished, true, 'settled resolves even though the task failed')
  assert.equal(tails.size, 0)
})
