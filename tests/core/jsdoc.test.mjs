/**
 * Meta contract: every exported symbol under `src/` and in the package root
 * must carry a JSDoc block describing its purpose (AGENTS.md §2).
 *
 * @module
 */

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))

/** An export declaration Biome cannot document away. */
const EXPORT = /^export (?:async function|function|class|const|let)/

/** True when a JSDoc block sits above `lines[index]`, blank lines allowed. */
function hasJsdocAbove(lines, index) {
  let above = index - 1
  while (above >= 0 && lines[above].trim() === '') above -= 1
  if (above < 0 || !lines[above].trim().endsWith('*/')) return false
  let open = above
  while (open >= 0 && !lines[open].trim().startsWith('/*')) open -= 1
  return open >= 0 && lines[open].trim().startsWith('/**')
}

/**
 * Undocumented exports in `text`, as `label:line declaration` strings.
 * A line comment or a plain block comment does not count: the rule asks for JSDoc.
 */
function undocumentedExports(text, label = 'sample.js') {
  const lines = text.split(/\r?\n/)
  const found = []
  for (let i = 0; i < lines.length; i += 1) {
    if (!EXPORT.test(lines[i])) continue
    if (!hasJsdocAbove(lines, i)) found.push(`${label}:${i + 1} ${lines[i].trim()}`)
  }
  return found
}

/** Every shipped source file: `index.js` plus every `.js` under `src/`. */
function sourceFiles() {
  const found = [path.join(root, 'index.js')]
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const full = path.join(directory, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.js')) found.push(full)
    }
  }
  walk(path.join(root, 'src'))
  return found
}

test('every exported symbol under src/ and in index.js carries a JSDoc block', () => {
  const gaps = sourceFiles().flatMap((file) =>
    undocumentedExports(readFileSync(file, 'utf8'), path.relative(root, file)),
  )
  assert.deepEqual(gaps, [], `undocumented exports:\n${gaps.join('\n')}`)
})

test('the check reports a missing JSDoc and accepts both comment shapes', () => {
  const missing = [
    '/** Module header. */',
    '// Not a JSDoc block.',
    'export const a = 1',
    '',
    'export const b = 2',
    '',
    '/* A plain block comment is not JSDoc either. */',
    'export const c = 3',
    '',
    '',
    'export const d = 4',
  ].join('\n')
  assert.deepEqual(undocumentedExports(missing, 'missing.js'), [
    'missing.js:3 export const a = 1',
    'missing.js:5 export const b = 2',
    'missing.js:8 export const c = 3',
    'missing.js:11 export const d = 4',
  ])
  const documented = [
    '/** Module header. */',
    '/** What `a` holds. */',
    'export const a = 1',
    '',
    '/**',
    ' * What `b` holds, across several lines.',
    ' */',
    'export const b = 2',
  ].join('\n')
  assert.deepEqual(undocumentedExports(documented, 'documented.js'), [])
})
