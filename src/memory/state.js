// Persistent store for aborted lead messages that are still waiting to be
// settled by a later successful memory update (design section 11.4).
//
// The state lives in `<workspace>/.study-team/memory-state.json` so it survives
// a plugin or host restart. Every operation is a read-modify-write that runs
// inside a per-workspace queue, and the file is replaced atomically. A file
// that cannot be understood is never overwritten: every operation fails with
// MEMORY_STATE_CORRUPT instead.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const STATE_VERSION = 2
export const STATE_DIR = '.study-team'
export const STATE_FILE = 'memory-state.json'

export class MemoryStateError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'MemoryStateError'
    this.code = code
  }
}

export function stateFilePath(workspace) {
  return path.join(path.resolve(workspace), STATE_DIR, STATE_FILE)
}

// Realpath gives one identity per directory for path spellings that differ in
// case, separators or `..` segments. If the directory is missing or cannot be
// resolved, the resolved path is used instead.
async function workspaceIdentity(workspace) {
  const resolved = path.resolve(workspace)
  try {
    return await realpath(resolved)
  } catch {
    return resolved
  }
}

function leadKey(leadSessionId, workspace) {
  return JSON.stringify([leadSessionId, workspace])
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`)
  }
  return value
}

function entryId(turnId, messageId) {
  return messageId == null ? turnId : `${turnId}#${messageId}`
}

function sameEvent(a, b) {
  return a.turnId === b.turnId && (a.messageId ?? null) === (b.messageId ?? null)
}

function emptyState() {
  return { version: STATE_VERSION, leads: {} }
}

function corrupt(file, reason, cause) {
  return new MemoryStateError(
    'MEMORY_STATE_CORRUPT',
    `memory state file ${file} is unusable (${reason}); it was left untouched`,
    { cause },
  )
}

function validateEntry(entry, where) {
  const ok =
    isPlainObject(entry) &&
    typeof entry.id === 'string' &&
    entry.id.length > 0 &&
    typeof entry.turnId === 'string' &&
    entry.turnId.length > 0 &&
    (entry.messageId === null || typeof entry.messageId === 'string') &&
    typeof entry.text === 'string' &&
    entry.status === 'pending' &&
    (entry.at === null || typeof entry.at === 'number')
  if (!ok) throw new Error(`invalid aborted-message entry at ${where}`)
}

function validateState(state, file) {
  try {
    if (!isPlainObject(state)) throw new Error('root is not an object')
    if (state.version !== STATE_VERSION)
      throw new Error(`unsupported version ${JSON.stringify(state.version)}`)
    if (!isPlainObject(state.leads)) throw new Error('leads is not an object')
    for (const [key, lead] of Object.entries(state.leads)) {
      if (!isPlainObject(lead)) throw new Error(`lead ${key} is not an object`)
      if (key !== leadKey(lead.leadSessionId, lead.workspace))
        throw new Error(`lead ${key} does not match its session and workspace`)
      if (!Array.isArray(lead.pending)) throw new Error(`lead ${key} has no pending array`)
      const seen = new Set()
      lead.pending.forEach((entry, index) => {
        validateEntry(entry, `${key}[${index}]`)
        if (entry.id !== entryId(entry.turnId, entry.messageId))
          throw new Error(`entry ${entry.id} has an inconsistent id`)
        if (seen.has(entry.id)) throw new Error(`duplicate entry ${entry.id}`)
        seen.add(entry.id)
      })
    }
    return state
  } catch (error) {
    throw corrupt(file, error.message, error)
  }
}

async function readState(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState()
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw corrupt(file, 'not valid JSON', error)
  }
  return validateState(parsed, file)
}

async function replaceFile(temp, target) {
  // Windows can answer EPERM/EBUSY while another process (indexer, AV) holds the target open.
  const retryable = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'])
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temp, target)
      return
    } catch (error) {
      if (!retryable.has(error?.code) || attempt >= 20) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}

async function writeState(file, state) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await replaceFile(temp, file)
  } catch (error) {
    try {
      await unlink(temp)
    } catch {
      // The temp file was never created or is already gone.
    }
    throw error
  }
}

// One queue per workspace directory, shared by every lead that uses it.
const queues = new Map()

function enqueue(key, task) {
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(task)
  // The queue slot must not carry a rejection: callers already receive it via
  // `run`, and the next task must start regardless of the previous outcome.
  const tracked = run
    .catch(() => {})
    .finally(() => {
      if (queues.get(key) === tracked) queues.delete(key)
    })
  queues.set(key, tracked)
  return run
}

function findLead(state, key) {
  return state.leads[key] ?? null
}

function normalize({ leadSessionId, workspace }) {
  requireString('leadSessionId', leadSessionId)
  requireString('workspace', workspace)
  return { leadSessionId, workspace }
}

// Returns the pending entries of one lead session in one workspace, in the
// order they were added. Other leads and other workspaces are never included.
export async function listPending({ leadSessionId, workspace }) {
  normalize({ leadSessionId, workspace })
  const file = stateFilePath(workspace)
  const state = await readState(file)
  const identity = await workspaceIdentity(workspace)
  const lead = findLead(state, leadKey(leadSessionId, identity))
  return (lead ? lead.pending : []).map((entry) => ({ ...entry }))
}

// Records the real learner message of an aborted turn. Calling this again for
// the same lead, turn and message is a no-op, so a redelivered event cannot
// create a duplicate. Consecutive aborts accumulate.
export async function addAborted({
  leadSessionId,
  workspace,
  turnId,
  messageId = null,
  text,
  at = null,
}) {
  normalize({ leadSessionId, workspace })
  requireString('turnId', turnId)
  if (messageId !== null) requireString('messageId', messageId)
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  if (at !== null && typeof at !== 'number') throw new TypeError('at must be a number or null')

  const identity = await workspaceIdentity(workspace)
  const file = path.join(identity, STATE_DIR, STATE_FILE)
  const key = leadKey(leadSessionId, identity)
  const event = { turnId, messageId, text }

  return enqueue(identity, async () => {
    await mkdir(path.dirname(file), { recursive: true })
    const state = await readState(file)
    let lead = findLead(state, key)
    if (!lead) {
      lead = { leadSessionId, workspace: identity, pending: [] }
      state.leads[key] = lead
    }
    const existing = lead.pending.find((entry) => sameEvent(entry, event))
    if (existing) {
      return {
        added: false,
        id: existing.id,
        textMismatch: existing.text !== text,
        pending: lead.pending.map((entry) => ({ ...entry })),
      }
    }
    const entry = {
      id: entryId(turnId, messageId),
      turnId,
      messageId,
      text,
      status: 'pending',
      at,
    }
    lead.pending.push(entry)
    await writeState(file, state)
    return {
      added: true,
      id: entry.id,
      textMismatch: false,
      pending: lead.pending.map((copy) => ({ ...copy })),
    }
  })
}

// Settles entries by id. Call this only after the memory update that carried
// those messages succeeded. Ids that are unknown, already settled, or belong to
// another lead are reported and left alone.
export async function settle({ leadSessionId, workspace, ids }) {
  normalize({ leadSessionId, workspace })
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new TypeError('ids must be an array of non-empty strings')
  }

  const identity = await workspaceIdentity(workspace)
  const file = path.join(identity, STATE_DIR, STATE_FILE)
  const key = leadKey(leadSessionId, identity)

  return enqueue(identity, async () => {
    const state = await readState(file)
    const lead = findLead(state, key)
    const current = new Set(lead ? lead.pending.map((entry) => entry.id) : [])
    const settled = []
    const unknown = []
    for (const id of ids) {
      if (current.has(id)) {
        settled.push(id)
        current.delete(id)
      } else {
        unknown.push(id)
      }
    }
    if (settled.length > 0) {
      lead.pending = lead.pending.filter((entry) => !settled.includes(entry.id))
      await writeState(file, state)
    }
    return {
      settled,
      unknown,
      pending: (lead ? lead.pending : []).map((entry) => ({ ...entry })),
    }
  })
}
