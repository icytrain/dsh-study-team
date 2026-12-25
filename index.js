/**
 * Package root for the study-team bundle.
 *
 * The bundle contributes agent presets through its `cordis.patch.yml`; the
 * plugin surface lives in `./lead`, which those preset rows mount. This root
 * export exists so the package can be imported without side effects.
 *
 * @module @local/dsh-study-team
 */

export const name = 'study-team-bundle'

/** Bundle root: contributes nothing by itself. */
export function apply() {}
