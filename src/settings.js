import { resolveSettings } from './config.js'

/** Cordis entry id of the settings plugin: profile patches override it by id. */
export const name = 'study-team-settings'

/**
 * Settings shared with the preset plugins. The lead reads `leadPersona` when
 * its system prompt is assembled, so a profile config update applies from the
 * next model step onward.
 */
export const settings = {
  leadPersona: '',
}

/** Record the learner-authored lead persona from the top-level settings entry. */
export function apply(_ctx, rawConfig = {}) {
  Object.assign(settings, resolveSettings(rawConfig))
}
