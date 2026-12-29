/**
 * canonicalPath: one identity for spellings that differ, and a resolved
 * fallback for a directory that does not exist yet.
 * renameWithRetry: a rename that waits out a Windows file lock, retries a
 * retryable failure, and raises everything else at once.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import { canonicalPath, renameWithRetry } from '../../src/runtime/fs.js'

// Windows denies a rename while any handle keeps the target open, so the two
// lock cases below only mean something there; POSIX replaces the target
// regardless of who else has it open.
const windowsLock = { skip: process.platform !== 'win32', timeout: 30_000 }

// The retry loop waits 10 * (attempt + 1) ms after a retryable failure and
// gives up after 20 extra attempts, so a target locked for the whole call
// spends about 2.1 s before it throws. The assertions below only use generous
// bounds, never the nominal budget itself.
const LOCK_HOLD_MS = 120
const RETRY_BUDGET_MIN_MS = 500
const IMMEDIATE_MAX_MS = 500

const RETRYABLE = ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']

// Windows compares paths case-insensitively, so identities are folded there.
const identityKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)

async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'study-runtime-fs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** The target a rename replaces and the temporary file that replaces it. */
async function renamePair(dir, targetText = 'old', tempText = 'new') {
  const targetPath = path.join(dir, 'target.txt')
  const tempPath = path.join(dir, 'temp.txt')
  await writeFile(targetPath, targetText, 'utf8')
  await writeFile(tempPath, tempText, 'utf8')
  return { targetPath, tempPath }
}

test('canonicalPath gives one identity for spellings that differ', async (t) => {
  const dir = await workspace(t)
  await mkdir(path.join(dir, 'sub'))
  const identity = await canonicalPath(dir)

  const spellings = [
    path.join(dir, 'sub', '..'),
    `${dir}${path.sep}sub${path.sep}..${path.sep}`,
    `${dir}${path.sep}${path.sep}sub${path.sep}${path.sep}..`,
  ]
  if (process.platform === 'win32') {
    // A different separator spelling and a different case both name the very
    // same directory on Windows.
    spellings.push(dir.replaceAll(path.sep, '/'), dir.toUpperCase())
  }

  for (const spelling of spellings) {
    assert.equal(
      identityKey(await canonicalPath(spelling)),
      identityKey(identity),
      `${spelling} names the same directory as ${dir}`,
    )
  }
})

test('canonicalPath falls back to the resolved path when the directory is missing', async (t) => {
  const dir = await workspace(t)
  await mkdir(path.join(dir, 'sub'))
  const missing = path.join(dir, 'missing')

  // A store that is not created yet still gets a stable key instead of a throw.
  assert.equal(await canonicalPath(missing), path.resolve(missing))
  assert.equal(
    identityKey(await canonicalPath(path.join(missing, '..'))),
    identityKey(await canonicalPath(dir)),
  )
  assert.equal(
    identityKey(await canonicalPath(path.join(missing, '..', 'sub'))),
    identityKey(await canonicalPath(path.join(dir, 'sub'))),
  )
})

test('renameWithRetry replaces the target with the temporary file', async (t) => {
  const dir = await workspace(t)
  const { targetPath, tempPath } = await renamePair(dir, 'before', 'after')

  await renameWithRetry(tempPath, targetPath)

  assert.equal(await readFile(targetPath, 'utf8'), 'after')
  await assert.rejects(stat(tempPath), (error) => error.code === 'ENOENT')
})

test(
  'renameWithRetry retries while the target is locked and succeeds once it is released',
  windowsLock,
  async (t) => {
    const dir = await workspace(t)
    const { targetPath, tempPath } = await renamePair(dir)
    // The lock lives in this process, so the test owns the release: no timer in
    // another process can close it behind the test's back.
    const lock = await open(targetPath, 'r')
    t.after(() => lock.close().catch(() => {}))

    let settled = false
    const started = performance.now()
    const pending = renameWithRetry(tempPath, targetPath)
    pending.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )

    // The target stays locked for a whole deterministic interval. A rename that
    // failed on the first attempt, or moved on without waiting, cannot still be
    // pending at the end of it.
    await delay(LOCK_HOLD_MS)
    assert.equal(settled, false, 'a locked target keeps the rename pending')
    await lock.close()
    await pending
    const elapsed = Math.round(performance.now() - started)

    assert.ok(elapsed >= LOCK_HOLD_MS, `the rename waited ${elapsed} ms before it succeeded`)
    assert.equal(await readFile(targetPath, 'utf8'), 'new')
    await assert.rejects(stat(tempPath), (error) => error.code === 'ENOENT')
  },
)

test(
  'renameWithRetry rethrows the original error after the retry budget when the target stays locked',
  windowsLock,
  async (t) => {
    const dir = await workspace(t)
    const { targetPath, tempPath } = await renamePair(dir)
    // The lock is never released, so every attempt fails.
    const lock = await open(targetPath, 'r')
    t.after(() => lock.close().catch(() => {}))

    const started = performance.now()
    await assert.rejects(renameWithRetry(tempPath, targetPath), (error) =>
      RETRYABLE.includes(error.code),
    )
    const elapsed = Math.round(performance.now() - started)

    // The whole retry budget was spent before the original error surfaced.
    assert.ok(
      elapsed >= RETRY_BUDGET_MIN_MS,
      `the rename gave up after only ${elapsed} ms, before the retry budget was spent`,
    )
    // Nothing was replaced: both files still hold what they held before.
    assert.equal(await readFile(targetPath, 'utf8'), 'old')
    assert.equal(await readFile(tempPath, 'utf8'), 'new')
  },
)

test('a non-retryable failure is raised at once without spending the retry budget', async (t) => {
  const dir = await workspace(t)
  const { targetPath } = await renamePair(dir)
  const absent = path.join(dir, 'does-not-exist.txt')

  const started = performance.now()
  await assert.rejects(renameWithRetry(absent, targetPath), (error) => error.code === 'ENOENT')
  const elapsed = Math.round(performance.now() - started)

  // ENOENT is not retryable, so the call must not sleep out the retry budget.
  assert.ok(elapsed < IMMEDIATE_MAX_MS, `a non-retryable error took ${elapsed} ms`)
  assert.equal(await readFile(targetPath, 'utf8'), 'old')
})
