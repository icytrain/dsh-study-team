export const PRESETS = Object.freeze({
  lead: 'study-lead',
  summarizer: 'study-summarizer',
  explorer: 'study-explorer',
  executor: 'study-executor',
  memory: 'study-memory',
})

/**
 * The only inherited tools each study-team preset may use (DESIGN §9.5).
 * The lead keeps just this plugin's own tools: no host tool at all, since it
 * dispatches rather than doing the work itself. A host upgrade that renames
 * or removes a listed tool makes every agent of that preset fail at creation
 * until this list follows.
 */
export const TOOL_ALLOWLIST = Object.freeze({
  [PRESETS.lead]: Object.freeze([
    'ask_summarizer',
    'ask_explorer',
    'ask_executor',
    'list_executors',
    'close_executor',
  ]),
  [PRESETS.summarizer]: Object.freeze([]),
  [PRESETS.explorer]: Object.freeze(['read', 'glob', 'grep']),
  [PRESETS.memory]: Object.freeze(['read', 'glob', 'grep', 'apply_patch', 'edit']),
  [PRESETS.executor]: Object.freeze([
    'read',
    'glob',
    'grep',
    'write',
    'edit',
    'apply_patch',
    'pwsh',
  ]),
})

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

export const LABELS = Object.freeze({
  summarizer: 'study summary v2',
  explorer: 'study lookup v2',
  memory: 'study memory v2',
  executorPrefix: 'study answer v2',
})

export const DEFAULT_SEARCH_ROOTS = Object.freeze(['knowledge_base', 'memory'])
