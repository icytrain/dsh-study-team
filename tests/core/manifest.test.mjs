/**
 * Manifest checks: the bundle's patch file must stay consistent with the
 * package that ships it. A renamed or moved entry breaks the plugin at load
 * time inside DSH, where the failure is easy to miss.
 *
 * @module
 */
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const root = fileURLToPath(new URL('../..', import.meta.url))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8').replace(/\r\n?/g, '\n')

const PRESETS = ['lead', 'summarizer', 'explorer', 'executor', 'memory']

/** Map `/lead` to the `exports` key `./lead`; `/` is the package root. */
function resolveExport(subpath) {
  return pkg.exports?.[subpath === '/' ? '.' : `.${subpath}`]
}

/** All `name: '<this package>/...'` references in the patch, with their subpath. */
function ownEntries(text) {
  const pattern = new RegExp(`name:\\s*['"]${pkg.name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(/[^'"]*)?['"]`, 'g')
  return [...text.matchAll(pattern)].map(match => match[1] ?? '/')
}

test('cordis.patch.yml is a patch list containing the five presets', () => {
  const firstEntry = patch.split('\n').find(line => line.trim() !== '' && !line.startsWith('#'))
  assert.equal(firstEntry, '- insert:', 'patch must be a top-level list')
  for (const preset of PRESETS) {
    assert.match(patch, new RegExp(`- id: preset-study-${preset}\\b`), `missing preset-study-${preset}`)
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
  const ignored = readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map(line => line.trim())
  assert.ok(ignored.includes('.env'), '.env must be listed in .gitignore')
  assert.ok(existsSync(path.join(root, '.env.example')), '.env.example documents the required variables')
})

test('npm scripts only reference local files that ship in the package', () => {
  const covered = file => pkg.files.some(entry => {
    if (file === entry || file.startsWith(`${entry}/`)) return true
    const pattern = entry.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
    return new RegExp(`^${pattern}$`).test(file)
  })
  for (const [name, command] of Object.entries(pkg.scripts)) {
    for (const match of command.matchAll(/(?:^|\s)(scripts\/[A-Za-z0-9._/-]+)/g)) {
      const file = match[1]
      assert.ok(existsSync(path.join(root, file)), `script "${name}" references missing ${file}`)
      // Developer-only test scripts stay out of the tarball; user-facing scripts must ship.
      if (name.startsWith('test')) continue
      assert.ok(covered(file), `script "${name}" references ${file}, which is not in package.json "files"`)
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
