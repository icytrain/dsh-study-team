/**
 * Cut a release from the changelog, or extract the notes of one.
 *
 *   npm run release -- patch|minor|major [--dry-run]
 *   node scripts/release.mjs --notes <version> [--out <file>]
 *
 * `release` turns the "未发布" section of CHANGELOG.md into a dated version
 * section, bumps package.json and package-lock.json, then creates the
 * `chore: release vX.Y.Z` commit and an annotated tag and pushes `main` first
 * and the tag second. It refuses to start unless the working tree is clean,
 * `main` is checked out, it matches `origin/main` after a fetch, and the
 * "未发布" section has content; nothing is changed when a check fails.
 *
 * It deliberately does not run `npm test` or the commit-format check:
 * matching `origin/main` means the CI of that push already ran, and the
 * Release workflow runs both again for the tag.
 *
 * `--notes` prints the changelog section of a released version and fails when
 * that section is missing or empty. The Release workflow uses it both to
 * check the changelog and to write the GitHub Release notes.
 *
 * @module
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const UNRELEASED = '## [未发布]'
/** Accepted `bump` arguments, in the order the usage line lists them. */
const BUMPS = ['patch', 'minor', 'major']
/** The same kinds by significance, most significant first. */
const LEVELS = ['major', 'minor', 'patch']
const args = parseArgs(process.argv.slice(2))

if (args.notes !== undefined) printNotes(args.notes, args.out)
else release(args.bump, args['dry-run'] === true)

// ---------------------------------------------------------------------------
// Extract notes
// ---------------------------------------------------------------------------

/** Write the changelog section of `version` to `out` or stdout. */
function printNotes(version, out) {
  const heading = `## [${requireVersion(version)}]`
  // A released heading carries its date: `## [1.2.3] - 2026-01-01`.
  const body = changelogSection(
    heading,
    (line) => line === heading || line.startsWith(`${heading} - `),
  )
  const notes = `${body.join('\n').trim()}\n`
  if (out === undefined) process.stdout.write(notes)
  else writeFileSync(out, notes)
}

// ---------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------

/** Run every precondition, then commit, tag and push. */
function release(bump, dryRun) {
  if (BUMPS.includes(bump) === false) {
    fail(`usage: npm run release -- <${BUMPS.join('|')}> [--dry-run]`)
  }

  // Preconditions. Each one runs before anything is written.
  const branch = git('symbolic-ref', '--short', 'HEAD')
  if (branch !== 'main') fail(`releases are cut from "main", not "${branch}"`)
  const dirty = git('status', '--porcelain')
  if (dirty !== '') fail(`the working tree has changes:\n${dirty}`)
  git('fetch', 'origin')
  const head = git('rev-parse', 'HEAD')
  const upstream = git('rev-parse', 'origin/main')
  if (head !== upstream) {
    fail(
      `main is not in sync with origin/main (${head.slice(0, 7)} vs ${upstream.slice(0, 7)}). Push or pull first.`,
    )
  }

  const pkg = readJson('package.json')
  const lock = readJson('package-lock.json')
  const version = bumped(pkg.version, bump)
  const tag = `v${version}`
  const date = localDate()
  if (git('tag', '--list', tag) !== '') fail(`tag ${tag} already exists`)
  if (git('ls-remote', '--tags', 'origin', `refs/tags/${tag}`) !== '')
    fail(`tag ${tag} already exists on origin`)

  const changelogPath = path.join(root, 'CHANGELOG.md')
  const changelog = readFileSync(changelogPath, 'utf8')
  const { lines, start, end } = locateSection(changelog, (line) => line === UNRELEASED)
  if (start === -1) fail(`CHANGELOG.md has no "${UNRELEASED}" heading`)
  const body = lines.slice(start + 1, end)
  if (hasContent(body) === false) {
    fail(`the "未发布" section of CHANGELOG.md is empty; nothing to release`)
  }

  console.log(`release ${pkg.version} -> ${version} (${bump}), dated ${date}`)
  console.log(`  CHANGELOG.md: "${UNRELEASED}" becomes "## [${version}] - ${date}"`)
  console.log(`  package.json, package-lock.json: version ${version}`)
  console.log(`  commit: chore: release ${tag}`)
  console.log(`  annotated tag: ${tag}`)
  console.log(`  push: origin main, then origin ${tag}`)
  if (dryRun) {
    console.log('dry run: nothing was changed')
    return
  }

  // Everything below changes the repository, only after all checks passed.
  writeFileSync(
    changelogPath,
    [
      ...lines.slice(0, start + 1),
      '',
      `## [${version}] - ${date}`,
      ...body,
      ...lines.slice(end),
    ].join('\n'),
  )
  if (lock.version !== pkg.version || lock.packages?.['']?.version !== pkg.version) {
    fail('package-lock.json does not carry the version of package.json at its root')
  }
  lock.version = version
  lock.packages[''].version = version
  pkg.version = version
  writeJson('package-lock.json', lock)
  writeJson('package.json', pkg)

  git('add', 'CHANGELOG.md', 'package.json', 'package-lock.json')
  git('commit', '-m', `chore: release ${tag}`)
  git('tag', '-a', tag, '-m', tag)

  const pushed = spawnSync('git', ['push', 'origin', 'main'], { cwd: root, stdio: 'inherit' })
  if (pushed.status !== 0) {
    fail(
      `pushing main failed. The commit and the tag ${tag} exist locally and nothing was pushed. ` +
        'After fixing the cause, run: git push origin main && git push origin ' +
        tag,
    )
  }
  const tagged = spawnSync('git', ['push', 'origin', tag], { cwd: root, stdio: 'inherit' })
  if (tagged.status !== 0) {
    fail(`main was pushed but tag ${tag} was not. Run: git push origin ${tag}`)
  }
  console.log(`release: ${tag} pushed; the Release workflow now packs and publishes it`)
}

/** The section of CHANGELOG.md that starts at the heading named `heading`. */
function changelogSection(heading, isHeading = (line) => line === heading) {
  const { lines, start, end } = locateSection(
    readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'),
    isHeading,
  )
  if (start === -1) fail(`CHANGELOG.md has no "${heading}" section`)
  const body = lines.slice(start + 1, end)
  if (hasContent(body) === false) fail(`the "${heading}" section of CHANGELOG.md is empty`)
  return body
}

/** Index of the first line `isHeading` accepts, of the next `## ` heading after
 * it, or of the end of the file when there is none. `start` is -1 when no line
 * is accepted. */
function locateSection(text, isHeading) {
  const lines = text.split('\n')
  const start = lines.findIndex(isHeading)
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  return { lines, start, end: end === -1 ? lines.length : end }
}

/** Whether a section says anything: a non-blank line that is not a heading. */
function hasContent(body) {
  return body.some((line) => line.trim() !== '' && !line.startsWith('#'))
}

/** `X.Y.Z` with the `bump` part raised and every lower part reset. */
function bumped(version, bump) {
  const parts = version.split('.').map(Number)
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part) || part < 0)) {
    fail(`package.json version "${version}" is not X.Y.Z`)
  }
  const at = LEVELS.indexOf(bump)
  parts[at] += 1
  return parts.map((part, index) => (index > at ? 0 : part)).join('.')
}

function requireVersion(version) {
  if (/^\d+\.\d+\.\d+$/.test(version) === false) fail(`"${version}" is not an X.Y.Z version`)
  return version
}

/** Today in the local timezone as YYYY-MM-DD. */
function localDate() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

function readJson(file) {
  const raw = readFileSync(path.join(root, file), 'utf8')
  const data = JSON.parse(raw)
  // The files are written back with the same layout, so this must round-trip.
  if (`${JSON.stringify(data, null, 2)}\n` !== raw) {
    fail(`${file} is not in the layout this script writes; format it with npm run format`)
  }
  return data
}

function writeJson(file, data) {
  writeFileSync(path.join(root, file), `${JSON.stringify(data, null, 2)}\n`)
}

function git(...argv) {
  const result = spawnSync('git', argv, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) fail(`git ${argv.join(' ')} failed:\n${result.stderr}`.trimEnd())
  return result.stdout.trim()
}

function parseArgs(argv) {
  const parsed = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--notes' || arg === '--out') parsed[arg.slice(2)] = argv[++i]
    else if (arg === '--dry-run') parsed['dry-run'] = true
    else if (arg.startsWith('-')) fail(`unknown argument: ${arg}`)
    else if (parsed.bump === undefined) parsed.bump = arg
    else fail(`unexpected argument: ${arg}`)
  }
  return parsed
}

function fail(message) {
  console.error(`release: ${message}`)
  process.exit(1)
}
