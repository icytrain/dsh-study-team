/**
 * A throwaway git repository for testing scripts that commit, tag or push.
 *
 * The sandbox is a clone with its own bare `origin`, both under the system
 * temp directory, so whatever a script pushes never leaves the machine's temp
 * directory and never touches this repository or its real remote.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../..', import.meta.url))

/**
 * Create the sandbox and make one commit on `main`, pushed to `origin`.
 *
 * @param {import('node:test').TestContext} t The test; the sandbox is removed
 *   when it ends.
 * @param {string[]} files Repository-relative files copied into the commit.
 * @param {(work: string) => void} [beforeCommit] Runs after the copies, to
 *   adjust them before they are committed.
 * @returns {Promise<{origin: string, work: string}>} The bare repository and
 *   the clone.
 */
export async function gitSandbox(t, files, beforeCommit) {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-study-team-sandbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = path.join(dir, 'origin.git')
  const work = path.join(dir, 'work')
  git(dir, 'init', '-q', '--bare', '--initial-branch=main', origin)
  git(dir, 'init', '-q', '--initial-branch=main', work)
  for (const [key, value] of [
    ['user.name', 'sandbox'],
    ['user.email', 'sandbox@example.com'],
    // Keep the copied files byte-identical, whatever the machine's setting is.
    ['core.autocrlf', 'false'],
  ])
    git(work, 'config', key, value)
  for (const file of files) {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true })
    cpSync(path.join(root, file), path.join(work, file))
  }
  beforeCommit?.(work)
  git(work, 'add', '-A')
  git(work, 'commit', '-q', '-m', 'chore: sandbox')
  git(work, 'remote', 'add', 'origin', origin)
  git(work, 'push', '-q', '-u', 'origin', 'main')
  return { origin, work }
}

/** Run `git` in `cwd`; a non-zero exit fails the test with its stderr. */
export function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(`git ${args.join(' ')} failed in ${cwd}:\n${result.stderr}`)
  return result.stdout.trim()
}

/** Run a node script of the sandbox with the given arguments. */
export function runNode(cwd, script, ...args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}
