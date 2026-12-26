/**
 * Package root for the study-team bundle.
 *
 * The bundle contributes presets through cordis.patch.yml. The lead preset
 * mounts ./src/lead.js; importing the package root itself has no side effects.
 *
 * @module @icytrain/dsh-study-team
 */

export const name = 'study-team-bundle'

/** Bundle root: contributes nothing by itself. */
export function apply() {}
