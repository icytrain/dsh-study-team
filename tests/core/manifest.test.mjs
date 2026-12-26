/**
 * Manifest checks: the bundle's patch file must stay consistent with the
 * package that ships it. A renamed or moved entry breaks the plugin at load
 * time inside DSH, where the failure is easy to miss.
 *
 * @module
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')

const PRESETS = ['lead', 'summarizer', 'explorer', 'executor', 'memory']

/** Map `/lead` to the `exports` key `./lead`; `/` is the package root. */
function resolveExport(subpath) {
  return pkg.exports?.[subpath === '/' ? '.' : `.${subpath}`]
}

/** The repository files an `exports` target points at; a `*` target stands
 * for every file that matches it. */
function exportTargets(target) {
  const file = target.replace(/^\.\//, '')
  if (!file.includes('*')) return [file]
  const directory = path.posix.dirname(file)
  const pattern = glob(path.posix.basename(file))
  return readdirSync(path.join(root, directory))
    .filter((name) => pattern.test(name))
    .map((name) => path.posix.join(directory, name))
    .sort()
}

/** Whether one `files` entry covers `file`. Entries are a path or a glob whose
 * `*` does not cross `/`, the only forms this package uses. */
function covers(entry, file) {
  if (!entry.includes('*')) return file === entry || file.startsWith(`${entry}/`)
  return glob(entry).test(file)
}

/** `locale/*.json` as a regular expression over forward-slash paths. */
function glob(pattern) {
  return new RegExp(
    `^${pattern
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('[^/]*')}$`,
  )
}

/** All `name: '<this package>/...'` references in the patch, with their subpath. */
function ownEntries(text) {
  const pattern = new RegExp(
    `name:\\s*['"]${pkg.name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(/[^'"]*)?['"]`,
    'g',
  )
  return [...text.matchAll(pattern)].map((match) => match[1] ?? '/')
}

test('cordis.patch.yml is a patch list containing the five presets', () => {
  const firstEntry = patch.split('\n').find((line) => line.trim() !== '' && !line.startsWith('#'))
  assert.equal(firstEntry, '- insert:', 'patch must be a top-level list')
  for (const preset of PRESETS) {
    assert.match(
      patch,
      new RegExp(`- id: preset-study-${preset}\\b`),
      `missing preset-study-${preset}`,
    )
  }
})

test('every own package reference in the patch resolves through package.json exports', () => {
  const entries = ownEntries(patch)
  assert.ok(entries.length > 0, 'patch references no entry of this package')
  for (const subpath of entries) {
    const target = resolveExport(subpath)
    assert.ok(typeof target === 'string', `${subpath} is not listed in package.json "exports"`)
    assert.ok(existsSync(path.join(root, target)), `${subpath} -> ${target} does not exist`)
  }
})

test('the bundle patch declared in package.json is the file on disk', () => {
  const declared = pkg.dsh?.bundle?.patch
  assert.equal(declared, './cordis.patch.yml')
  assert.ok(existsSync(path.join(root, declared)))
})

test('local secret files cannot be committed', () => {
  const ignored = readFileSync(path.join(root, '.gitignore'), 'utf8')
    .split('\n')
    .map((line) => line.trim())
  assert.ok(ignored.includes('.env'), '.env must be listed in .gitignore')
  assert.ok(
    existsSync(path.join(root, '.env.example')),
    '.env.example documents the required variables',
  )
})

/** Scripts for developing the plugin. They never run from an installed
 * profile, so their files stay out of the tarball. */
const DEVELOPER_ONLY = (name) => name.startsWith('test') || name === 'release'

test('npm scripts only reference local files that ship in the package', () => {
  for (const [name, command] of Object.entries(pkg.scripts)) {
    for (const match of command.matchAll(/(?:^|\s)(scripts\/[A-Za-z0-9._/-]+)/g)) {
      const file = match[1]
      assert.ok(existsSync(path.join(root, file)), `script "${name}" references missing ${file}`)
      if (DEVELOPER_ONLY(name)) continue
      assert.ok(
        pkg.files.includes(file),
        `script "${name}" references ${file}, which is not listed in package.json "files"`,
      )
    }
  }
})

test('package name and integration overlays agree', () => {
  for (const file of ['headless-study.patch.yml', 'headless-resume.patch.yml']) {
    const text = readFileSync(path.join(root, 'tests/integration', file), 'utf8')
    for (const subpath of ownEntries(text)) {
      assert.ok(resolveExport(subpath), `${file} references ${subpath}, which is not exported`)
    }
  }
})

test('every export target is listed in package.json "files"', () => {
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    for (const file of exportTargets(target)) {
      assert.ok(existsSync(path.join(root, file)), `${subpath} -> ${file} does not exist`)
      assert.ok(
        pkg.files.some((entry) => covers(entry, file)),
        `${subpath} -> ${file} is exported but not listed in package.json "files", so it would be missing from the tarball`,
      )
    }
  }
})
