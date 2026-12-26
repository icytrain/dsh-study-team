/**
 * Install (or reinstall) this plugin into a DSH profile and sync its
 * course-knowledge-base skill into the personal DSH skills directory.
 *
 *   node scripts/install-profile.mjs [--profile <name>] [--tgz <file>]
 *   npm run install:profile [-- --profile <name>]
 *
 * The profile defaults to `desktop`.
 *
 * DSH records a local plugin as `link:<absolute path>`, so the install breaks
 * whenever the repository or tarball moves. Run this again from the new
 * location; it is idempotent. Requires the `dsh` CLI on PATH (on Windows:
 * `dsh.cmd`, added by the DSH desktop app).
 *
 * The DSH home is `$DSH_HOME` when it is set, otherwise `~/.dsh`, which is
 * the same rule DSH itself follows. The plugin goes to
 * `<home>/profiles/<name>` through the CLI, and the skill to `<home>/skills`,
 * where DSH scans one level deep for `<name>/SKILL.md`; an existing copy is
 * backed up outside that directory, and only when its content differs.
 *
 * @module
 */
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILL_NAME = 'course-knowledge-base'
const packageRoot = resolveExisting(fileURLToPath(new URL('..', import.meta.url)), 'repository')
const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'))
const args = parseArgs(process.argv.slice(2))
const profile = args.profile ?? 'desktop'

// Every check runs before the profile is touched, so a failure leaves it as it was.
const target = args.tgz ? resolveExisting(path.resolve(args.tgz), 'tgz') : packageRoot
const skillSource = resolveExisting(path.join(packageRoot, 'skills', SKILL_NAME), 'bundled skill')
// DSH resolves its home the same way: the variable first, then `~/.dsh`. An
// empty value counts as unset, and a relative one is taken from the cwd.
const configuredHome = process.env.DSH_HOME?.trim()
const dshHome = configuredHome ? path.resolve(configuredHome) : path.join(os.homedir(), '.dsh')
const skillDest = path.join(dshHome, 'skills', SKILL_NAME)

// On Windows `cmd.exe` itself always spawns, so a missing `dsh` shows up as a
// non-zero exit from `add` instead of ENOENT. Probe PATH first for a clear error.
if (process.platform === 'win32' && spawnSync('where', ['dsh'], { stdio: 'ignore' }).status !== 0) {
  fail(
    '`dsh` is not on PATH. Install the DSH CLI from the desktop app (it adds dsh to the user PATH), then reopen the terminal.',
  )
}

// Remove first so a stale link to an old location is replaced, and so `add`
// performs a fresh install that also registers the bundle. Failure is expected
// when the plugin was never installed.
spawnSync(...dshCommand('plugin', '--profile', profile, 'remove', pkg.name), {
  stdio: 'ignore',
})
// `remove` can leave the installed entry behind (seen with a link whose target
// had been deleted), and `add` then waits indefinitely trying to replace it.
const installed = path.join(dshHome, 'profiles', profile, 'node_modules', ...pkg.name.split('/'))
try {
  removeLeftover(installed)
} catch (error) {
  fail(
    `dsh plugin remove left ${installed} behind and it could not be removed: ${error.message}. ` +
      'Delete that entry yourself, then run this command again.',
  )
}
const added = dsh('plugin', '--profile', profile, 'add', target)
if (added.status !== 0) {
  // DSH checks every bundle already listed in the profile before installing.
  // An entry under a previous package name whose directory has moved blocks
  // that check, and no `add` can succeed until it is removed.
  fail(
    `dsh plugin --profile ${profile} add failed with exit code ${added.status}. ` +
      'If the plugin is still listed under an old name or path, clear it first: ' +
      `dsh plugin --profile ${profile} remove <old package name>`,
  )
}
console.log(`installed ${pkg.name} into profile "${profile}" from ${target}`)

syncSkill()

if (profile === 'desktop') console.log('Restart DSH for the desktop profile to load the changes.')

/** Delete an installed plugin entry that `dsh plugin remove` left in place. A
 * link is only unlinked, never followed into its target. */
function removeLeftover(entry) {
  let stat
  try {
    stat = lstatSync(entry)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) unlinkSync(entry)
  else rmSync(entry, { recursive: true })
  console.log(`removed the leftover plugin entry ${entry}`)
}

/** Replace the personal copy of the skill with the bundled one. */
function syncSkill() {
  if (sameTree(skillSource, skillDest)) {
    console.log(`skill ${SKILL_NAME} at ${skillDest} is already up to date`)
    return
  }
  const backup = existsSync(skillDest) ? uniqueBackupPath() : undefined
  if (backup) {
    mkdirSync(path.dirname(backup), { recursive: true })
    renameSync(skillDest, backup)
  }
  try {
    mkdirSync(path.dirname(skillDest), { recursive: true })
    cpSync(skillSource, skillDest, { recursive: true })
  } catch (error) {
    rmSync(skillDest, { recursive: true, force: true })
    if (backup) renameSync(backup, skillDest)
    fail(
      `could not copy the skill to ${skillDest}: ${error.message}` +
        (backup ? ' The previous copy was put back.' : ''),
    )
  }
  if (backup) console.log(`backed up the previous skill to ${backup}`)
  console.log(`installed skill ${SKILL_NAME} to ${skillDest}`)
}

/** Whether two directories hold the same relative file paths and bytes, so
 * both edits and files left by an older version count as different. */
function sameTree(a, b) {
  if (!existsSync(b) || !statSync(b).isDirectory()) return false
  const mine = listFiles(a).sort()
  if (mine.join('\n') !== listFiles(b).sort().join('\n')) return false
  return mine.every((file) =>
    readFileSync(path.join(a, file)).equals(readFileSync(path.join(b, file))),
  )
}

/** Every file below a directory, as paths relative to it. */
function listFiles(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    return entry.isDirectory() ? listFiles(path.join(dir, entry.name), relative) : [relative]
  })
}

/** A fresh backup path under `~/.dsh/skill-backups`, outside the scanned skills root. */
function uniqueBackupPath() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  const base = path.join(dshHome, 'skill-backups', `${SKILL_NAME}-${stamp}`)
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
  return process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/s', '/c', 'dsh', ...argv]]
    : ['dsh', argv]
}

/** Run the `dsh` CLI, inheriting stdio so its own diagnostics reach the user. */
function dsh(...argv) {
  const [command, args] = dshCommand(...argv)
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.error?.code === 'ENOENT') {
    fail(
      '`dsh` is not on PATH. Install the DSH CLI from the desktop app (it adds dsh to the user PATH), then reopen the terminal.',
    )
  }
  return result
}

function fail(message) {
  console.error(`install-profile: ${message}`)
  process.exit(1)
}
