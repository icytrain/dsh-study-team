/**
 * Install (or reinstall) this plugin into a DSH profile and sync its
 * course-knowledge-base skill into the personal DSH skills directory.
 *
 *   node scripts/install-profile.mjs [--profile <name>] [--tgz <file>]
 *   npm run install:profile -- --profile desktop
 *
 * DSH records a local plugin as `link:<absolute path>`, so the install breaks
 * whenever the repository or tarball moves. Run this again from the new
 * location; it is idempotent. Requires the `dsh` CLI on PATH (on Windows:
 * `dsh.cmd`, added by the DSH desktop app).
 *
 * @module
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_NAME = 'course-knowledge-base'
const packageRoot = resolveExisting(fileURLToPath(new URL('..', import.meta.url)), 'repository')
const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const args = parseArgs(process.argv.slice(2))
const profile = args.profile ?? 'desktop'

const target = args.tgz ? resolveExisting(path.resolve(args.tgz), 'tgz') : packageRoot

// On Windows `cmd.exe` itself always spawns, so a missing `dsh` shows up as a
// non-zero exit from `add` instead of ENOENT. Probe PATH first for a clear error.
if (process.platform === 'win32' && spawnSync('where', ['dsh'], { stdio: 'ignore' }).status !== 0) {
  fail('`dsh` is not on PATH. Install the DSH CLI from the desktop app (it adds dsh to the user PATH), then reopen the terminal.')
}

// Remove first so a stale link to an old location is replaced, and so `add`
// performs a fresh install that also registers the bundle. Failure is expected
// when the plugin was never installed.
spawnSync(...dshCommand('plugin', '--profile', profile, 'remove', pkg.name), { stdio: 'ignore' })
const added = dsh('plugin', '--profile', profile, 'add', target)
if (added.status !== 0) {
  // DSH checks every bundle already listed in the profile before installing.
  // An entry under a previous package name whose directory has moved blocks
  // that check, and no `add` can succeed until it is removed.
  fail(`dsh plugin --profile ${profile} add failed with exit code ${added.status}. ` +
    'If the plugin is still listed under an old name or path, clear it first: ' +
    `dsh plugin --profile ${profile} remove <old package name>`)
}
console.log(`installed ${pkg.name} into profile "${profile}" from ${target}`)

const skillSource = path.join(packageRoot, 'skills', SKILL_NAME)
if (!existsSync(skillSource)) fail(`bundled skill not found: ${skillSource}`)
const skillDest = path.join(os.homedir(), '.dsh', 'skills', SKILL_NAME)
if (existsSync(skillDest)) {
  const backup = uniqueBackupPath(skillDest)
  renameSync(skillDest, backup)
  console.log(`backed up existing skill to ${backup}`)
}
mkdirSync(path.dirname(skillDest), { recursive: true })
cpSync(skillSource, skillDest, { recursive: true })
console.log(`installed skill ${SKILL_NAME} to ${skillDest}`)

if (profile === 'desktop') console.log('Restart DSH for the desktop profile to load the changes.')

function uniqueBackupPath(dest) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = `${dest}.bak-${stamp}`
  let candidate = base
  for (let i = 1; existsSync(candidate); i++) candidate = `${base}-${i}`
  return candidate
}

function resolveExisting(value, label) {
  if (!existsSync(value)) fail(`${label} not found: ${value}`)
  return realpathSync(value)
}

function parseArgs(list) {
  const out = {}
  for (let i = 0; i < list.length; i++) {
    if (list[i] === '--profile' || list[i] === '--tgz') out[list[i].slice(2)] = list[++i]
    else fail(`unknown argument: ${list[i]}`)
  }
  return out
}

/** `dsh` is a .cmd shim on Windows, so it is reached through cmd.exe instead of
 * `shell: true` (which passes arguments unescaped). Returns the spawn command. */
function dshCommand(...argv) {
  return process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'dsh', ...argv]] : ['dsh', argv]
}

/** Run the `dsh` CLI, inheriting stdio so its own diagnostics reach the user. */
function dsh(...argv) {
  const [command, args] = dshCommand(...argv)
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error?.code === 'ENOENT') {
    fail('`dsh` is not on PATH. Install the DSH CLI from the desktop app (it adds dsh to the user PATH), then reopen the terminal.')
  }
  return result
}

function fail(message) {
  console.error(`install-profile: ${message}`)
  process.exit(1)
}