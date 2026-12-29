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

/** User-visible preset names and descriptions. */
const PRESET_COPY = Object.freeze({
  'study-lead': {
    name: 'Study Lead',
    description: '隔离每个学习者回合，协调上下文，并把学科推理委派给答题代理。',
  },
  'study-summarizer': {
    name: 'Study Summarizer',
    description: '按一次具体的上下文需求，从以往学习者与主代理的真实对话中总结相关历史。',
  },
  'study-explorer': {
    name: 'Study Explorer',
    description: '只读检索 knowledge_base/ 和 memory/，返回有出处的资料摘录。',
  },
  'study-executor': {
    name: 'Study Executor',
    description:
      '基于转交的上下文进行学科推理，直接用 Markdown 作答，并在限定目录内运行 Python 脚本。',
  },
  'study-memory': {
    name: 'Study Memory',
    description: '增量维护简洁、基于证据的学习状态，在同一工作区内共享。',
  },
})

/** Native root allowlists the five presets must declare in the patch. */
const EXPECTED_ALLOWLISTS = Object.freeze({
  'study-lead': [
    'ask_summarizer',
    'ask_explorer',
    'ask_executor',
    'list_executors',
    'close_executor',
  ],
  'study-summarizer': [],
  'study-explorer': ['read', 'glob', 'grep'],
  'study-memory': ['read', 'glob', 'grep', 'edit', 'apply_patch'],
  'study-executor': ['read', 'glob', 'grep', 'write', 'edit', 'apply_patch', 'pwsh'],
})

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

test('preset roster shows the unified names and Chinese descriptions', () => {
  for (const [preset, copy] of Object.entries(PRESET_COPY)) {
    const block = presetBlock(preset)
    assert.ok(block.includes(`\n        name: ${copy.name}\n`), `${preset} display name drifted`)
    assert.ok(
      block.includes(`\n        description: '${copy.description}'\n`),
      `${preset} description drifted`,
    )
  }
})

test('summarizer prompt asks for a compact summary rather than whole-turn copying', () => {
  const block = presetBlock('study-summarizer')
  assert.match(block, /历史上下文总结器/)
  assert.match(block, /紧凑、可直接转述给 lead 的摘要/)
  assert.match(block, /推导的大致思路/)
  assert.match(block, /不要展开逐步细节/)
  assert.doesNotMatch(block, /尽量忠实保留原措辞/)
  assert.doesNotMatch(block, /输出不设人为长度上限/)
})

/** The patch slice that declares one preset's plugin rows. */
function presetBlock(preset) {
  const marker = `- id: preset-${preset}`
  const start = patch.indexOf(marker)
  assert.notEqual(start, -1, `missing preset-${preset}`)
  const next = patch.slice(start + marker.length).search(/\n {4}- id: preset-study-/)
  return next === -1 ? patch.slice(start) : patch.slice(start, start + marker.length + next)
}

/** One plugin row inside a preset block, or undefined when it is not mounted. */
function pluginRow(block, name) {
  const needle = `name: '${name}'`
  const at = block.indexOf(needle)
  if (at === -1) return undefined
  const start = block.lastIndexOf('\n          - id:', at)
  if (start === -1) return undefined
  const tail = block.slice(at + needle.length)
  const end = tail.search(/\n {10}- id:/)
  return block.slice(start, end === -1 ? undefined : at + needle.length + end)
}

/** The `allow` list of a native root registry row. */
function allowList(row) {
  const lines = row.split('\n')
  const start = lines.findIndex((line) => /^ {14}allow:/.test(line))
  assert.notEqual(start, -1, 'native root registry has no allowlist')
  const inline = lines[start].replace(/^ {14}allow:\s*/, '').trim()
  if (inline === '[]') return []
  assert.equal(inline, '', 'allowlist must use block or empty-list YAML syntax')
  const items = []
  for (const line of lines.slice(start + 1)) {
    const match = line.match(/^ {16}- (.+)$/)
    if (!match) break
    items.push(match[1].trim())
  }
  return items
}

/** Host tools an allowlist can demand, and the preset row that provides each. */
const HOST_TOOL_PROVIDERS = Object.freeze({
  read: ['@deepseek-ai/dsh-tool-fs', 'read'],
  write: ['@deepseek-ai/dsh-tool-fs', 'write'],
  edit: ['@deepseek-ai/dsh-tool-fs', 'edit'],
  apply_patch: ['@deepseek-ai/dsh-tool-fs', 'applyPatch'],
  glob: ['@deepseek-ai/dsh-tool-fs-search'],
  grep: ['@deepseek-ai/dsh-tool-fs-search'],
  pwsh: ['@deepseek-ai/dsh-tool-pwsh'],
})

test('every preset has the native root allowlist for its role', () => {
  for (const [preset, expected] of Object.entries(EXPECTED_ALLOWLISTS)) {
    const block = presetBlock(preset)
    const row = pluginRow(block, '@deepseek-ai/dsh-tool-registry-native')
    assert.ok(row, `${preset} must mount a native root registry`)
    const allowed = allowList(row)
    assert.deepEqual(allowed, expected, `${preset} allowlist drifted`)
    assert.ok(!allowed.includes('cua_run_code'), `${preset} must not allow cua_run_code`)
  }
})

test('every allowed host tool is provided by a row in the same preset', () => {
  for (const [preset, tools] of Object.entries(EXPECTED_ALLOWLISTS)) {
    const block = presetBlock(preset)
    for (const tool of tools) {
      const provider = HOST_TOOL_PROVIDERS[tool]
      // The lead's allowlisted tools are registered by this plugin itself.
      if (provider === undefined) continue
      const [name, flag] = provider
      const row = pluginRow(block, name)
      assert.ok(row, `${preset} needs ${name} to provide ${tool}`)
      if (flag === undefined) continue
      assert.doesNotMatch(
        row,
        new RegExp(`\\b${flag}:\\s*false\\b`),
        `${preset} disables ${tool} in ${name}`,
      )
      if (tool === 'apply_patch')
        assert.doesNotMatch(row, /\bedit:\s*false\b/, `${preset} disables apply_patch via edit`)
    }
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
