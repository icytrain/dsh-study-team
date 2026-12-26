/**
 * Check commit subjects against the repository's Conventional Commits subset
 * (AGENTS.md §3): `type: subject`, written in English, without a scope, and
 * with `type` one of feat, fix, docs, test, ci, chore, refactor, perf.
 *
 *   node scripts/check-commits.mjs HEAD              # one or more revisions
 *   node scripts/check-commits.mjs --range origin/main..HEAD
 *   node scripts/check-commits.mjs --title "feat: …"  # a pull request title
 *   node scripts/check-commits.mjs --expect-release 1.2.3
 *
 * Only the subject line is checked. Merge commits are skipped, because their
 * subject is written by the merge and not by us. `--expect-release` requires
 * HEAD to be the `chore: release v<version>` commit.
 *
 * Exits 1 and lists every offending subject, so one run shows all problems.
 *
 * @module
 */
import { spawnSync } from 'node:child_process'

const TYPES = ['feat', 'fix', 'docs', 'test', 'ci', 'chore', 'refactor', 'perf']
const SUBJECT = /^([A-Za-z]+)(\([^)]*\))?(!)?: (.*)$/
const USAGE = `usage: check-commits.mjs [<rev>...] [--range <a>..<b>] [--title <text>] [--expect-release <version>]`

const options = parseArgs(process.argv.slice(2))
if (
  options.revs.length === 0 &&
  options.range === null &&
  options.title === null &&
  options.expectRelease === null
) {
  console.error(USAGE)
  process.exit(2)
}

const failures = []

if (options.title !== null) checkLine('pull request title', options.title)

for (const [hash, subject] of subjectsOf(options.revs, options.range)) {
  checkLine(hash, subject)
}

if (options.expectRelease !== null) {
  const [head] = subjectsOf(['HEAD'], null)
  const expected = `chore: release v${options.expectRelease}`
  if (head === undefined || head[1] !== expected) {
    failures.push(`HEAD must be "${expected}"${head === undefined ? '' : `, got "${head[1]}"`}`)
  }
}

if (failures.length > 0) {
  console.error(`check-commits: ${failures.length} problem(s)`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}

/** Describe why `subject` breaks the format, or null when it does not. */
function problem(subject) {
  const match = SUBJECT.exec(subject)
  if (match === null) return 'must have the form "type: subject" with exactly one space'
  const [, type, scope, bang, rest] = match
  if (!TYPES.includes(type)) return `type must be one of ${TYPES.join(', ')}`
  if (scope !== undefined) return 'must not carry a scope'
  if (bang !== undefined) return 'must not carry "!"'
  if (!/^[a-z0-9]/.test(rest)) return 'subject must start with a lowercase letter or digit'
  if (/[^\x20-\x7E]/.test(rest)) return 'subject must be plain English'
  if (rest !== rest.trimEnd()) return 'subject must not end with whitespace'
  return null
}

function checkLine(label, subject) {
  const reason = problem(subject)
  if (reason !== null) failures.push(`${label}: ${reason}\n    ${subject}`)
}

/** `[hash, subject]` for every non-merge commit named by the arguments. */
function subjectsOf(revs, range) {
  const revisions = [...revs, ...(range === null ? [] : [range])]
  if (revisions.length === 0) return []
  const listed = git(['rev-list', '--no-merges', ...revisions])
  return listed
    .split('\n')
    .filter(Boolean)
    .map((hash) => [hash.slice(0, 7), git(['log', '-1', '--format=%s', hash]).trimEnd()])
}

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' })
  if (result.status !== 0) {
    console.error(`check-commits: git ${args.join(' ')} failed\n${result.stderr}`)
    process.exit(2)
  }
  return result.stdout
}

function parseArgs(argv) {
  const parsed = { revs: [], range: null, title: null, expectRelease: null }
  const valued = { '--range': 'range', '--title': 'title', '--expect-release': 'expectRelease' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (valued[arg] !== undefined) {
      if (argv[i + 1] === undefined) {
        console.error(`check-commits: ${arg} needs a value\n${USAGE}`)
        process.exit(2)
      }
      parsed[valued[arg]] = argv[++i]
    } else if (arg.startsWith('-')) {
      console.error(`check-commits: unknown argument ${arg}\n${USAGE}`)
      process.exit(2)
    } else parsed.revs.push(arg)
  }
  return parsed
}
