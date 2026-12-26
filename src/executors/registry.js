/**
 * Executor registry (V2_DESIGN.md §7).
 *
 * Persistent, per-workspace registry of executor threads. The file is the
 * source of truth; nothing is cached in memory, so every call reads the file
 * under a per-workspace queue, applies its change and atomically replaces the
 * file (temp file in the same directory + rename).
 *
 * File: `<workspace>/.study-team/executors.json`
 *   { version: 2, workspace, updatedAt, executors: [entry...] }
 *
 * Entry:
 *   id, leadSessionId, workspace, thread, childId, generation, status,
 *   scratchDir, createdAt, lastUsedAt, retiredAt, closeReason
 *
 * Thread key = leadSessionId + canonical workspace + thread name.
 * A retired/unavailable generation is never revived: the next explicit
 * `register` for the same key creates generation + 1 and reports the reason.
 *
 * Corrupted or unsupported files are never overwritten: every call fails with
 * RegistryError (code REGISTRY_CORRUPTED / REGISTRY_UNSUPPORTED_VERSION).
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

export const REGISTRY_VERSION = 2
export const DEFAULT_MAX_ACTIVE_PER_LEAD = 8
export const REGISTRY_RELATIVE_PATH = '.study-team/executors.json'
export const EXECUTOR_STATUSES = Object.freeze(['active', 'retired', 'unavailable'])

export class RegistryError extends Error {
  constructor(code, message, { file = null, cause = null } = {}) {
    super(message, cause === null ? undefined : { cause })
    this.name = 'RegistryError'
    this.code = code
    this.file = file
  }
}

const invalid = (message) => new RegistryError('REGISTRY_INVALID_ARGUMENT', message)
const tails = new Map()

/** Run `task` strictly one at a time per key (process-wide, across instances). */
function serialize(key, task) {
  const previous = tails.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.catch(() => {})
  tails.set(key, tail)
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key)
  })
  return run
}

function workspaceKey(workspace) {
  return process.platform === 'win32' ? workspace.toLowerCase() : workspace
}

async function canonicalWorkspace(dir) {
  const resolved = path.resolve(dir)
  try {
    return path.resolve(await fs.realpath(resolved))
  } catch {
    return resolved
  }
}

function parseRegistry(text, file, workspace) {
  const fail = (message, cause = null) =>
    new RegistryError('REGISTRY_CORRUPTED', message, { file, cause })
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw fail(`Executor registry is not valid JSON: ${file}`, error)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw fail(`Executor registry must be a JSON object: ${file}`)
  }
  if (data.version !== REGISTRY_VERSION) {
    throw new RegistryError(
      'REGISTRY_UNSUPPORTED_VERSION',
      `Executor registry version ${JSON.stringify(data.version ?? null)} is not supported (expected ${REGISTRY_VERSION}): ${file}`,
      { file },
    )
  }
  if (!Array.isArray(data.executors)) {
    throw fail(`Executor registry "executors" must be an array: ${file}`)
  }
  if (
    typeof data.workspace === 'string' &&
    data.workspace &&
    workspaceKey(data.workspace) !== workspaceKey(workspace)
  ) {
    throw fail(`Executor registry belongs to another workspace (${data.workspace}): ${file}`)
  }
  const ids = new Set()
  const activeKeys = new Set()
  const generations = new Set()
  const executors = data.executors.map((raw, index) => {
    const where = `executors[${index}]`
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw fail(`${where} must be an object`)
    for (const field of ['id', 'leadSessionId', 'thread', 'childId', 'scratchDir']) {
      if (typeof raw[field] !== 'string') throw fail(`${where}.${field} must be a string`)
    }
    if (
      typeof raw.workspace !== 'string' ||
      workspaceKey(raw.workspace) !== workspaceKey(workspace)
    ) {
      throw fail(`${where}.workspace does not match this workspace`)
    }
    if (!EXECUTOR_STATUSES.includes(raw.status))
      throw fail(`${where}.status must be one of ${EXECUTOR_STATUSES.join(', ')}`)
    if (!Number.isInteger(raw.generation) || raw.generation < 1)
      throw fail(`${where}.generation must be a positive integer`)
    for (const field of ['createdAt', 'lastUsedAt']) {
      if (typeof raw[field] !== 'number' || !Number.isFinite(raw[field]))
        throw fail(`${where}.${field} must be a finite number`)
    }
    if (ids.has(raw.id)) throw fail(`${where}: duplicate executor id ${raw.id}`)
    ids.add(raw.id)
    const key = `${raw.leadSessionId}\u0000${raw.thread}`
    if (activeKeys.has(key) && raw.status === 'active')
      throw fail(`${where}: more than one active generation for thread "${raw.thread}"`)
    if (raw.status === 'active') activeKeys.add(key)
    const generationKey = `${key}\u0000${raw.generation}`
    if (generations.has(generationKey))
      throw fail(`${where}: duplicate generation ${raw.generation} for thread "${raw.thread}"`)
    generations.add(generationKey)
    return { ...raw }
  })
  return {
    version: REGISTRY_VERSION,
    workspace,
    updatedAt: data.updatedAt,
    executors,
  }
}

async function replaceFile(temp, target) {
  // Windows can answer EPERM/EBUSY while another process (indexer, AV) holds the target open.
  const retryable = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(temp, target)
      return
    } catch (error) {
      if (!retryable.has(error?.code) || attempt >= 20) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}

async function writeAtomic(file, text) {
  const directory = path.dirname(file)
  await fs.mkdir(directory, { recursive: true })
  const temp = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await fs.open(temp, 'wx')
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await replaceFile(temp, file)
  } catch (error) {
    throw new RegistryError(
      'REGISTRY_WRITE_FAILED',
      `Could not write executor registry ${file}: ${error?.message ?? error}`,
      {
        file,
        cause: error,
      },
    )
  } finally {
    if (handle) await handle.close().catch(() => {})
    await fs.rm(temp, { force: true }).catch(() => {})
  }
}

const byLeastRecent = (a, b) =>
  a.lastUsedAt - b.lastUsedAt || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)

function latestOf(executors, leadSessionId, thread) {
  let latest = null
  for (const entry of executors) {
    if (
      entry.leadSessionId === leadSessionId &&
      entry.thread === thread &&
      (latest === null || entry.generation > latest.generation)
    ) {
      latest = entry
    }
  }
  return latest
}

function activeOf(executors, leadSessionId) {
  return executors.filter(
    (entry) => entry.status === 'active' && entry.leadSessionId === leadSessionId,
  )
}

/** Retire least-recently-used threads of one lead until it holds at most `limit`. */
function enforceLimit(executors, leadSessionId, limit, now, protectId) {
  const evicted = []
  for (;;) {
    const active = activeOf(executors, leadSessionId)
    if (active.length <= limit) break
    const victim = [...active].sort(byLeastRecent).find((entry) => entry.id !== protectId)
    if (victim === undefined) break
    victim.status = 'retired'
    victim.closeReason = 'lru'
    victim.retiredAt = now
    evicted.push(victim)
  }
  return evicted.map((entry) => Object.freeze({ ...entry }))
}

function requireLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1)
    throw invalid(`maxActivePerLead must be a positive integer, got ${String(limit)}`)
  return limit
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '')
    throw invalid(`${name} must be a non-empty string`)
  return value
}

export class ExecutorRegistry {
  #workspace
  #file
  #maxActivePerLead
  #now
  #ready

  /**
   * @param {object} options
   * @param {string} options.workspace Workspace directory (canonicalized; real path when it exists).
   * @param {number} [options.maxActivePerLead=8] Active-thread limit per lead Session.
   * @param {() => number} [options.now] Millisecond clock, injectable for tests.
   */
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') throw invalid('options must be an object')
    const dir = requireString(options.workspace, 'options.workspace')
    this.#maxActivePerLead = requireLimit(options.maxActivePerLead ?? DEFAULT_MAX_ACTIVE_PER_LEAD)
    if (options.now !== undefined && typeof options.now !== 'function')
      throw invalid('options.now must be a function')
    this.#now = options.now ?? Date.now
    const resolved = path.resolve(dir)
    this.#workspace = resolved
    this.#file = path.join(resolved, ...REGISTRY_RELATIVE_PATH.split('/'))
    this.#ready = canonicalWorkspace(dir).then((canonical) => {
      this.#workspace = canonical
      this.#file = path.join(canonical, ...REGISTRY_RELATIVE_PATH.split('/'))
    })
  }

  get workspace() {
    return this.#workspace
  }

  get filePath() {
    return this.#file
  }

  /** Every operation first waits for canonicalization, then joins the workspace queue. */
  #transact(mutate) {
    return this.#ready.then(() =>
      serialize(workspaceKey(this.#workspace), async () => {
        const file = this.#file
        let text = null
        try {
          text = await fs.readFile(file, 'utf8')
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new RegistryError(
              'REGISTRY_CORRUPTED',
              `Could not read executor registry ${file}: ${error?.message ?? error}`,
              {
                file,
                cause: error,
              },
            )
          }
        }
        const state =
          text === null
            ? {
                version: REGISTRY_VERSION,
                workspace: this.#workspace,
                updatedAt: null,
                executors: [],
              }
            : parseRegistry(text, file, this.#workspace)
        const outcome = mutate(state.executors, {
          now: this.#now(),
          workspace: this.#workspace,
        })
        if (outcome.changed) {
          state.updatedAt = this.#now()
          await writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`)
        }
        return outcome.value
      }),
    )
  }

  /** Active generation of one thread, or null when the thread has no active generation. */
  getActive({ leadSessionId, thread } = {}) {
    requireString(leadSessionId, 'leadSessionId')
    requireString(thread, 'thread')
    return this.#transact((executors) => {
      const latest = latestOf(executors, leadSessionId, thread)
      return {
        changed: false,
        value: latest !== null && latest.status === 'active' ? Object.freeze({ ...latest }) : null,
      }
    })
  }

  /**
   * Active threads only, most recently used first.
   * @param {{ leadSessionId?: string }} [filter] Omit leadSessionId for all leads in this workspace.
   */
  listActive({ leadSessionId } = {}) {
    if (leadSessionId !== undefined) requireString(leadSessionId, 'leadSessionId')
    return this.#transact((executors) => ({
      changed: false,
      value: executors
        .filter(
          (entry) =>
            entry.status === 'active' &&
            (leadSessionId === undefined || entry.leadSessionId === leadSessionId),
        )
        .sort(
          (a, b) =>
            b.lastUsedAt - a.lastUsedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1),
        )
        .map((entry) => Object.freeze({ ...entry })),
    }))
  }

  /**
   * Register a freshly created child Session for a thread. This is the single
   * atomic decision point: if another call already registered an active
   * generation for the key, that one is returned with `created: false` and the
   * caller must dispose the child it just created.
   *
   * @returns {Promise<{entry: object, created: boolean, newGeneration: boolean,
   *   reason: 'active'|'new'|'retired'|'unavailable', generation: number, evicted: object[]}>}
   *   `evicted` lists threads retired by the LRU limit; dispose their online instances.
   */
  register({ leadSessionId, thread, childId, scratchDir, maxActive } = {}) {
    requireString(leadSessionId, 'leadSessionId')
    requireString(thread, 'thread')
    requireString(childId, 'childId')
    if (typeof scratchDir !== 'string') throw invalid('scratchDir must be a string')
    const limit = maxActive === undefined ? this.#maxActivePerLead : requireLimit(maxActive)
    return this.#transact((executors, { now, workspace }) => {
      const previous = latestOf(executors, leadSessionId, thread)
      if (previous !== null && previous.status === 'active') {
        return {
          changed: false,
          value: {
            entry: Object.freeze({ ...previous }),
            created: false,
            newGeneration: false,
            reason: 'active',
            generation: previous.generation,
            evicted: [],
          },
        }
      }
      const reason = previous === null ? 'new' : previous.status
      const entry = {
        id: randomUUID(),
        leadSessionId,
        workspace,
        thread,
        childId,
        generation: previous === null ? 1 : previous.generation + 1,
        status: 'active',
        scratchDir: path.resolve(workspace, scratchDir),
        createdAt: now,
        lastUsedAt: now,
        retiredAt: null,
        closeReason: null,
      }
      executors.push(entry)
      return {
        changed: true,
        value: {
          entry: Object.freeze({ ...entry }),
          created: true,
          newGeneration: reason !== 'new',
          reason,
          generation: entry.generation,
          evicted: enforceLimit(executors, leadSessionId, limit, now, entry.id),
        },
      }
    })
  }

  /** Record a use of an active generation. Returns the updated entry, or null when it is not active. */
  touch({ id, at } = {}) {
    requireString(id, 'id')
    if (at !== undefined && (!Number.isFinite(at) || typeof at !== 'number'))
      throw invalid('at must be a finite number')
    return this.#transact((executors, { now }) => {
      const entry = executors.find(
        (candidate) => candidate.id === id && candidate.status === 'active',
      )
      if (entry === undefined) return { changed: false, value: null }
      entry.lastUsedAt = at ?? now
      return { changed: true, value: Object.freeze({ ...entry }) }
    })
  }

  /**
   * Logical close (V2_DESIGN.md §7.3): the entry becomes `retired`, the
   * persistent Session stays on disk. Resolves the latest generation by
   * `leadSessionId + thread` and/or `id`.
   * @returns {Promise<{closed: boolean, entry: object|null}>}
   */
  close({ id, leadSessionId, thread } = {}) {
    if (id !== undefined) requireString(id, 'id')
    if (leadSessionId !== undefined || thread !== undefined) {
      requireString(leadSessionId, 'leadSessionId')
      requireString(thread, 'thread')
    }
    if (id === undefined && leadSessionId === undefined)
      throw invalid('close requires id or leadSessionId + thread')
    return this.#transact((executors, { now }) => {
      let entry = null
      if (id !== undefined) entry = executors.find((candidate) => candidate.id === id) ?? null
      else entry = latestOf(executors, leadSessionId, thread)
      if (
        entry !== null &&
        leadSessionId !== undefined &&
        (entry.leadSessionId !== leadSessionId || entry.thread !== thread)
      )
        entry = null
      if (entry === null) return { changed: false, value: { closed: false, entry: null } }
      if (entry.status !== 'active')
        return {
          changed: false,
          value: { closed: false, entry: Object.freeze({ ...entry }) },
        }
      entry.status = 'retired'
      entry.closeReason = 'explicit'
      entry.retiredAt = now
      return {
        changed: true,
        value: { closed: true, entry: Object.freeze({ ...entry }) },
      }
    })
  }

  /**
   * Cold resume of a registered generation failed (V2_DESIGN.md §7.4). Marks it
   * `unavailable`; the Session stays on disk and the next explicit register
   * creates a new generation with reason `unavailable`.
   * @returns {Promise<{changed: boolean, entry: object|null}>}
   */
  markUnavailable({ id, reason } = {}) {
    requireString(id, 'id')
    if (reason !== undefined) requireString(reason, 'reason')
    return this.#transact((executors, { now }) => {
      const entry = executors.find((candidate) => candidate.id === id)
      if (entry === undefined) return { changed: false, value: { changed: false, entry: null } }
      if (entry.status !== 'active')
        return {
          changed: false,
          value: { changed: false, entry: Object.freeze({ ...entry }) },
        }
      entry.status = 'unavailable'
      entry.closeReason = reason ?? 'cold-resume-failed'
      entry.retiredAt = now
      return {
        changed: true,
        value: { changed: true, entry: Object.freeze({ ...entry }) },
      }
    })
  }

  /**
   * Apply the active limit (default: the configured one) to a lead now, e.g.
   * after lowering it. @returns {Promise<object[]>} retired entries.
   */
  enforceLimit({ leadSessionId, maxActive } = {}) {
    requireString(leadSessionId, 'leadSessionId')
    const limit = maxActive === undefined ? this.#maxActivePerLead : requireLimit(maxActive)
    return this.#transact((executors, { now }) => {
      const evicted = enforceLimit(executors, leadSessionId, limit, now, undefined)
      return { changed: evicted.length > 0, value: evicted }
    })
  }
}

export function createExecutorRegistry(options) {
  return new ExecutorRegistry(options)
}
