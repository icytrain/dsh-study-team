import { isAbsolute, relative, resolve, sep } from 'node:path'

/** Trimmed text of the text blocks in one message content array. */
export function textOf(blocks) {
  return rawTextOf(blocks).trim()
}

/** Whether a session event added to the surface, as opposed to replacing a part of it. */
export function isAppended(event) {
  return event.surfaceOp === undefined || event.surfaceOp === 'append'
}

/** Untrimmed text of the text blocks, joined with a line break each. */
export function rawTextOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Message of any thrown value, for logs and diagnostics. */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** The string `code` of a thrown value, when it carries one. */
export function errorCode(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string'
    ? error.code
    : undefined
}

/** An `AbortError` with code `ABORTED`: the plugin's shape for cancellation. */
export function abortError(message = 'The operation was aborted') {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

/** Throw `abortError()` when the signal is already aborted. */
export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError()
}

/** A unique id with a readable prefix, for internal events and records. */
export function makeId(prefix) {
  const random =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `${prefix}-${random}`
}

/** Thread name folded to lower case, dashes and at most 40 characters. */
export function threadNameOf(value) {
  if (value === undefined || value === null) return undefined
  const cleaned = String(value)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return cleaned.length === 0 ? undefined : cleaned.slice(0, 40)
}

/** The agent's working directory, from the host service and then the session header. */
export function workingDirectoryOf(ctx, agent) {
  try {
    const resolved = ctx.get('workingDirectory')?.get(agent.session)
    if (typeof resolved === 'string' && resolved.length > 0) return resolved
  } catch {
    // Fall back to the durable session header.
  }
  const recorded = agent.session?.header?.cwd
  return typeof recorded === 'string' && recorded.length > 0 ? recorded : process.cwd()
}

function isInside(root, candidate) {
  const step = relative(root, candidate)
  return step === '' || (step !== '..' && !step.startsWith(`..${sep}`) && !isAbsolute(step))
}

/**
 * Resolve explorer roots without confusing missing directories, outside roots,
 * and filesystem failures. Realpath containment is a correctness check against
 * accidental cross-workspace traversal, not a prompt-injection security claim.
 */
export async function resolveSearchRoots(ctx, agent, requested, signal) {
  const base = workingDirectoryOf(ctx, agent)
  const fs = ctx.get('fs')
  const result = {
    base,
    existing: [],
    missing: [],
    outside: [],
    errors: [],
    checked: fs !== undefined,
  }
  const unique = new Set()
  let baseTarget
  if (fs !== undefined) {
    baseTarget = await fs.resolve(base, { signal })
    result.base = fs.processPath(baseTarget)
  }

  for (const item of requested) {
    const text = String(item).trim()
    if (text.length === 0) continue
    const absolute = isAbsolute(text) ? text : resolve(base, text)
    if (unique.has(absolute)) continue
    unique.add(absolute)
    if (fs === undefined) {
      if (isInside(base, absolute)) result.existing.push(absolute)
      else result.outside.push(text)
      continue
    }
    try {
      const target = await fs.resolve(absolute, { signal })
      if (!fs.contains(baseTarget, target)) {
        result.outside.push(text)
        continue
      }
      const info = await fs.stat(target, signal)
      if (info === undefined) result.missing.push(absolute)
      else if (info.type !== 'directory') {
        result.errors.push({
          path: absolute,
          code: 'NOT_DIRECTORY',
          message: 'Not a directory',
        })
      } else {
        result.existing.push(fs.processPath(target))
      }
    } catch (error) {
      if (signal?.aborted) throw error
      result.errors.push({
        path: absolute,
        code: errorCode(error),
        message: errorText(error),
      })
    }
  }
  result.existing = [...new Set(result.existing)]
  return result
}

/** Report lines for missing, outside and unreadable roots; empty when all are readable. */
export function formatRootFailures(resolved) {
  const lines = []
  if (resolved.missing.length > 0) lines.push(`Missing directories: ${resolved.missing.join(', ')}`)
  if (resolved.outside.length > 0)
    lines.push(`Outside the workspace: ${resolved.outside.join(', ')}`)
  if (resolved.errors.length > 0) {
    lines.push('Unreadable or invalid directories:')
    for (const item of resolved.errors) {
      lines.push(`- ${item.path}: ${item.code ?? 'FS_ERROR'}: ${item.message}`)
    }
  }
  return lines
}
