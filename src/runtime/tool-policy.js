import { PRESETS, TOOL_ALLOWLIST } from '../config.js'
import { StudyTeamError } from './errors.js'

/**
 * Restrict every study-team preset to the inherited tools it is allowlisted
 * for (DESIGN §9.5).
 *
 * DSH presets add to the host's global tools rather than replacing them, so
 * without this every study-team agent also sees the global shell,
 * code-execution, web and subagent tools. The restriction has to be in place
 * before an agent's first step, because the loop captures a step's tool list
 * before `agent/pre-step` runs.
 *
 * Two host facts decide the hooks:
 *
 * - A thrown error aborts a child only from `agent/created`; the same error
 *   in `agent/status` is swallowed and the child would run unrestricted.
 *   Helpers are therefore restricted at creation, where their preset is known.
 * - The lead is the other way round: at creation a fresh lead has no recorded
 *   preset, and its `ask_*` tools are not inherited yet. It is restricted
 *   when it first enters `running`, which still precedes its first step.
 */
export class ToolPolicy {
  constructor(ctx) {
    this.ctx = ctx
    this.restricted = new WeakSet()
    ctx.on(
      'agent/created',
      ({ agent }) => {
        const preset = this.presetOf(agent)
        // A lead whose preset is already recorded (a resumed session) must
        // wait for `running`; see the class comment.
        if (preset !== undefined && preset !== PRESETS.lead) this.restrictOnce(agent)
      },
      { prepend: true, global: true },
    )
    ctx.on(
      'agent/status',
      ({ agent, status }) => {
        if (status === 'running') this.restrictOnce(agent)
      },
      { prepend: true, global: true },
    )
  }

  /** The study-team preset an agent runs under, or undefined for any other. */
  presetOf(agent) {
    try {
      const preset = this.ctx.get('agentPresets')?.presetForSession(agent.session)
      return preset !== null && preset !== undefined && Object.hasOwn(TOOL_ALLOWLIST, preset)
        ? preset
        : undefined
    } catch {
      return undefined
    }
  }

  /** Apply the allowlist the first time an agent is seen. */
  restrictOnce(agent) {
    if (this.restricted.has(agent)) return
    const preset = this.presetOf(agent)
    if (preset === undefined) return
    this.restrict(agent, preset)
    this.restricted.add(agent)
  }

  /**
   * Hide every inherited tool except the preset's allowlist.
   * @throws {StudyTeamError} `TOOL_RESTRICT_FAILED` when the host rejects the
   *   allowlist (for example after a DSH upgrade renamed a tool). A helper
   *   then fails at creation and its lead tool returns the error; the lead
   *   fails to start its turn. Neither runs with the full tool set.
   */
  restrict(agent, preset) {
    try {
      agent.ctx.tools.restrict({ allow: [...TOOL_ALLOWLIST[preset]] })
    } catch (error) {
      throw new StudyTeamError(`study-team could not restrict the tools of ${preset}`, {
        code: 'TOOL_RESTRICT_FAILED',
        cause: error,
      })
    }
  }
}
