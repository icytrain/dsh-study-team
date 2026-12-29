/** Agent preset ids this bundle mounts, keyed by role. */
export const PRESETS = Object.freeze({
  lead: 'study-lead',
  summarizer: 'study-summarizer',
  explorer: 'study-explorer',
  executor: 'study-executor',
  memory: 'study-memory',
})

/** Default plugin configuration; a profile patch may override any field. */
export const DEFAULT_CONFIG = Object.freeze({
  executorPoolSize: 8,
  retrievalTimeoutMs: 300_000,
  memoryTimeoutMs: 120_000,
})

const POSITIVE_INTEGER_FIELDS = ['executorPoolSize', 'retrievalTimeoutMs', 'memoryTimeoutMs']

/** Validate the small, dependency-free plugin configuration surface. */
export function resolveConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('study-team config must be an object')
  }
  const resolved = { ...DEFAULT_CONFIG }
  for (const [key, value] of Object.entries(config)) {
    if (!POSITIVE_INTEGER_FIELDS.includes(key)) {
      throw new TypeError(`study-team config has unknown field: ${key}`)
    }
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`study-team config ${key} must be a positive safe integer`)
    }
    resolved[key] = value
  }
  return Object.freeze(resolved)
}

/** Default top-level settings, written to the `study-team-settings` entry. */
export const DEFAULT_SETTINGS = Object.freeze({
  leadPersona: '',
})

/** Validate the top-level settings entry that profile patches override by id. */
export function resolveSettings(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('study-team settings must be an object')
  }
  const resolved = { ...DEFAULT_SETTINGS }
  for (const [key, value] of Object.entries(config)) {
    if (key !== 'leadPersona') {
      throw new TypeError(`study-team settings has unknown field: ${key}`)
    }
    if (typeof value !== 'string') {
      throw new TypeError('study-team settings leadPersona must be a string')
    }
    resolved[key] = value
  }
  return Object.freeze(resolved)
}

/** Display labels for the helper subagents and the executor thread prefix. */
export const LABELS = Object.freeze({
  summarizer: 'Study Summarizer',
  explorer: 'Study Explorer',
  memory: 'Study Memory',
  executorPrefix: 'Study Executor',
})

/** Directories the explorer searches when the lead names none. */
export const DEFAULT_SEARCH_ROOTS = Object.freeze(['knowledge_base', 'memory'])
