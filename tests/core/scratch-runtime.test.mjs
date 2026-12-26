import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const execute = promisify(execFile)

test('uv run executes an inline-dependency Python script with scratch-local cache and output', async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'study-scratch-runtime-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const scratch = path.join(workspace, '.study-scratch', 'integrals-generation-1')
  const cache = path.join(workspace, '.study-scratch', 'uv-cache')
  const course = path.join(workspace, 'knowledge_base')
  await mkdir(scratch, { recursive: true })
  await mkdir(course, { recursive: true })
  const protectedNote = path.join(course, 'note.md')
  await writeFile(protectedNote, 'unchanged', 'utf8')
  const script = path.join(scratch, 'calculate.py')
  await writeFile(
    script,
    [
      '# /// script',
      '# requires-python = ">=3.10"',
      '# dependencies = ["pyparsing>=3"]',
      '# ///',
      'from pathlib import Path',
      'import pyparsing',
      'result = pyparsing.Word(pyparsing.nums).parseString("42", parseAll=True)[0]',
      'Path(__file__).with_name("result.txt").write_text(f"uv-scratch-ok:{result}", encoding="utf-8")',
      'print(f"uv-scratch-ok:{result}")',
    ].join('\n'),
    'utf8',
  )

  const { stdout } = await execute(
    process.platform === 'win32' ? 'uv.exe' : 'uv',
    ['run', '--no-project', script],
    {
      cwd: scratch,
      env: { ...process.env, UV_CACHE_DIR: cache },
      timeout: 120_000,
      windowsHide: true,
    },
  )
  assert.match(stdout, /uv-scratch-ok:42/)
  assert.equal(await readFile(path.join(scratch, 'result.txt'), 'utf8'), 'uv-scratch-ok:42')
  assert.equal((await stat(cache)).isDirectory(), true)
  assert.equal(await readFile(protectedNote, 'utf8'), 'unchanged')
})
