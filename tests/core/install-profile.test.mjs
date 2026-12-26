/**
 * install-profile.mjs against a fake `dsh` on PATH: the script runs from
 * start to end, and the test checks which directory it treated as the DSH
 * home. The real `~/.dsh` is never touched: every run gets a throwaway home.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const SKILL = 'course-knowledge-base'

/** Run the installer with a fake `dsh` that records its arguments and
 * succeeds, a fresh profile directory for `os.homedir()`, and `env` on top. */
async function install(t, env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-study-team-install-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeBin = path.join(dir, 'bin')
  const fakeHome = path.join(dir, 'user')
  const calls = path.join(dir, 'calls.txt')
  mkdirSync(fakeBin)
  mkdirSync(fakeHome)
  // The script reaches `dsh` through cmd.exe on Windows and probes it with
  // `where`, so the fake has to be a real executable named `dsh.cmd` there.
  const shim = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const body =
    process.platform === 'win32'
      ? '@echo off\r\necho %*>>"%DSH_TEST_CALLS%"\r\nexit /b 0\r\n'
      : '#!/bin/sh\nprintf "%s\\n" "$*" >> "$DSH_TEST_CALLS"\n'
  writeFileSync(path.join(fakeBin, shim), body, { mode: 0o755 })
  const separator = process.platform === 'win32' ? ';' : ':'
  const run = spawnSync(process.execPath, [path.join(root, 'scripts/install-profile.mjs')], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${fakeBin}${separator}${process.env.PATH}`,
      USERPROFILE: fakeHome,
      HOME: fakeHome,
      DSH_TEST_CALLS: calls,
      DSH_HOME: '',
      ...env,
    },
  })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  const argv = existsSync(calls)
    ? readFileSync(calls, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.trimEnd())
    : []
  return { fakeHome, argv, stdout: run.stdout }
}

test('with DSH_HOME set, the skill and the plugin entry live under it', async (t) => {
  const { home } = await temporary(t)
  const run = await install(t, { DSH_HOME: home })
  assert.equal(
    readFileSync(path.join(home, 'skills', SKILL, 'SKILL.md'), 'utf8'),
    readFileSync(path.join(root, 'skills', SKILL, 'SKILL.md'), 'utf8'),
  )
  assert.ok(!existsSync(path.join(run.fakeHome, '.dsh')), 'the default home is left alone')
  assert.deepEqual(
    run.argv.map((line) => line.split(' ').slice(0, 4).join(' ')),
    ['plugin --profile desktop remove', 'plugin --profile desktop add'],
  )
})

test('without DSH_HOME, the skill goes to ~/.dsh/skills', async (t) => {
  const run = await install(t)
  assert.ok(existsSync(path.join(run.fakeHome, '.dsh', 'skills', SKILL, 'SKILL.md')))
  assert.ok(!existsSync(path.join(run.fakeHome, '.dsh', 'skill-backups')))
})

test('an existing different skill copy is backed up next to the DSH home', async (t) => {
  const { home } = await temporary(t)
  const previous = path.join(home, 'skills', SKILL)
  mkdirSync(previous, { recursive: true })
  writeFileSync(path.join(previous, 'SKILL.md'), 'an older copy')
  const run = await install(t, { DSH_HOME: home })
  const bundled = readFileSync(path.join(root, 'skills', SKILL, 'SKILL.md'), 'utf8')
  assert.equal(readFileSync(path.join(previous, 'SKILL.md'), 'utf8'), bundled)
  const backups = run.stdout.match(/backed up the previous skill to (.+)/)?.[1]?.trim()
  assert.ok(backups?.startsWith(path.join(home, 'skill-backups')), `backup at ${backups}`)
  assert.equal(readFileSync(path.join(backups, 'SKILL.md'), 'utf8'), 'an older copy')
})

/** A fresh directory, removed when the test ends. */
async function temporary(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-study-team-home-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, home: path.join(dir, 'dsh-home') }
}
