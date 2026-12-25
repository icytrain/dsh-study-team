/** Test-only preset selection for the headless runner, which creates no preset itself. */
export const name = 'study-headless-preset-selector'
export const inject = ['agentPresets']

export function apply(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    if (ctx.agentPresets.presetForSession(agent.session) === null) {
      await ctx.agentPresets.select(agent, 'study-lead')
    }
  })
}
