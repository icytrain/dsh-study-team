/**
 * Release script checks: the version arithmetic, the commit and tag it makes,
 * the order and target of its pushes, and every condition that must stop it
 * before anything is changed. Each test gets its own throwaway repository.
 *
 * @module
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { git, gitSandbox, runNode } from './helpers/git-sandbox.mjs'

const FILES = ['scripts/release.mjs', 'package.json', 'package-lock.json']

// Written into every sandbox. The real CHANGELOG.md cannot be copied: right
// after a release its "未发布" section is empty and every release would fail.
const CHANGELOG = `# 更新日志

## [未发布]

### 修复

- 沙盒里的一条修复说明。

## [1.2.3] - 2026-01-01

### 修复

- 上一版的说明。
`

/** A sandbox whose package is at `version`, with a filled "未发布" section. */
const sandboxAt = (t, version) =>
  gitSandbox(t, FILES, (work) => {
    writeFileSync(path.join(work, 'CHANGELOG.md'), CHANGELOG)
    for (const file of ['package.json', 'package-lock.json']) {
      const target = path.join(work, file)
      const data = JSON.parse(readFileSync(target, 'utf8'))
      data.version = version
      if (data.packages !== undefined) data.packages[''].version = version
      writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`)
    }
  })

const release = (work, ...args) => runNode(work, 'scripts/release.mjs', ...args)

test('each bump raises its own part and resets the lower ones', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  const expected = { patch: '1.2.4', minor: '1.3.0', major: '2.0.0' }
  for (const [bump, version] of Object.entries(expected)) {
    const run = release(work, bump, '--dry-run')
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, new RegExp(`release 1\\.2\\.3 -> ${version.replace(/\./g, '\\.')} `))
  }
  assert.equal(git(work, 'status', '--porcelain'), '', 'a dry run changes nothing')
  assert.equal(git(work, 'tag', '--list'), '', 'a dry run tags nothing')
})

test('a release commits, tags, pushes main before the tag, and leaves a clean tree', async (t) => {
  const { origin, work } = await sandboxAt(t, '1.2.3')
  const run = release(work, 'patch')
  assert.equal(run.status, 0, run.stderr)

  assert.equal(git(work, 'status', '--porcelain'), '', 'the tree is clean afterwards')
  assert.equal(git(work, 'log', '-1', '--format=%s'), 'chore: release v1.2.4')
  assert.equal(git(work, 'cat-file', '-t', 'v1.2.4'), 'tag', 'the tag is annotated')
  assert.equal(git(origin, 'log', '-1', '--format=%s', 'main'), 'chore: release v1.2.4')
  assert.equal(git(origin, 'cat-file', '-t', 'v1.2.4'), 'tag', 'the tag reached origin')
  assert.equal(git(origin, 'rev-parse', 'v1.2.4^{commit}'), git(work, 'rev-parse', 'HEAD'))

  const pkg = JSON.parse(readFileSync(path.join(work, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(path.join(work, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.version, '1.2.4')
  assert.equal(lock.version, '1.2.4')
  assert.equal(lock.packages[''].version, '1.2.4')

  const changelog = readFileSync(path.join(work, 'CHANGELOG.md'), 'utf8')
  assert.match(changelog, /^## \[未发布\]\n\n## \[1\.2\.4\] - \d{4}-\d{2}-\d{2}\n/m)
  assert.ok(!changelog.startsWith('## [1.2.4]'), 'a fresh unreleased section stays on top')
})

test('--notes prints the section of a released version', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  release(work, 'patch')
  const run = release(work, '--notes', '1.2.4')
  assert.equal(run.status, 0, run.stderr)
  // Only the released section: the groups under it, without its heading and
  // date, and without the older version that follows.
  assert.equal(run.stdout, '### 修复\n\n- 沙盒里的一条修复说明。\n')
  assert.ok(!run.stdout.includes('1.2.3'), 'the notes of one version exclude the next')
})

test('the unreleased section must have content', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  assert.equal(release(work, 'patch').status, 0)
  const again = release(work, 'patch')
  assert.equal(again.status, 1)
  assert.match(again.stderr, /"未发布" section of CHANGELOG\.md is empty/)
  assert.equal(
    git(work, 'log', '-1', '--format=%s'),
    'chore: release v1.2.4',
    'nothing new was committed',
  )
})

test('--notes fails for a missing or empty version section', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  const missing = release(work, '--notes', '9.9.9')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /no "## \[9\.9\.9\]" section/)

  writeFileSync(
    path.join(work, 'CHANGELOG.md'),
    '# 更新日志\n\n## [9.9.9] - 2026-01-01\n\n### 修复\n',
  )
  const empty = release(work, '--notes', '9.9.9')
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /"## \[9\.9\.9\]" section of CHANGELOG\.md is empty/)

  const malformed = release(work, '--notes', 'abc')
  assert.equal(malformed.status, 1)
  assert.match(malformed.stderr, /is not an X\.Y\.Z version/)
})

test('a dirty tree, another branch, or being out of sync stops the release', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  writeFileSync(path.join(work, 'notes.txt'), 'scratch')
  const dirty = release(work, 'patch')
  assert.equal(dirty.status, 1)
  assert.match(dirty.stderr, /working tree has changes/)

  git(work, 'add', 'notes.txt')
  git(work, 'commit', '-q', '-m', 'docs: notes')
  const ahead = release(work, 'patch')
  assert.equal(ahead.status, 1)
  assert.match(ahead.stderr, /not in sync with origin\/main/)

  git(work, 'push', '-q', 'origin', 'main')
  git(work, 'checkout', '-q', '-b', 'side')
  const branch = release(work, 'patch')
  assert.equal(branch.status, 1)
  assert.match(branch.stderr, /releases are cut from "main", not "side"/)
  assert.equal(git(work, 'tag', '--list'), '', 'none of these attempts tagged anything')
})

test('an unknown bump or argument is rejected', async (t) => {
  const { work } = await sandboxAt(t, '1.2.3')
  for (const args of [['whatever'], ['--bogus'], ['patch', 'minor']]) {
    const run = release(work, ...args)
    assert.equal(run.status, 1, args.join(' '))
  }
  assert.match(release(work, 'whatever').stderr, /usage: npm run release -- <patch\|minor\|major>/)
})
