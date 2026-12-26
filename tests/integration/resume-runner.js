import { randomUUID } from 'node:crypto'
import path from 'node:path'

function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

function textOf(content) {
  return (content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

export const name = 'study-headless-resume-runner'
export const inject = [
  'agents',
  'sessions',
  'agentDefaultModel',
  'agentPresets',
  'permissionPresets',
]

/** Minimal preset-aware resume driver used only by integration tests. */
export function apply(ctx, config) {
  const exit = ctx.get('appExit')
  if (exit === undefined) throw new Error('resume runner requires appExit')
  void (async () => {
    process.stderr.write('study resume runner: waiting for loader\n')
    await ctx.get('loader')?.await()
    process.stderr.write('study resume runner: resuming session\n')
    const { agent } = await ctx.agents.resume({
      resumeSessionId: config.sessionId,
      agentOptions: ctx.agentDefaultModel.currentSelection(),
    })
    const sessionCwd = agent.session.header?.cwd
    if (
      typeof sessionCwd !== 'string' ||
      path.resolve(sessionCwd) !== path.resolve(process.cwd())
    ) {
      throw new Error(`resume cwd mismatch: session=${String(sessionCwd)} process=${process.cwd()}`)
    }
    await ctx.agentPresets.recompose(agent.ctx, 'study-lead')
    if (config.permissionMode !== undefined)
      ctx.permissionPresets.set(agent.session, config.permissionMode)
    process.stderr.write(
      'study resume runner: session resumed and study-lead composed; sending task\n',
    )
    const firstSeq = agent.session.seq
    const subagents = ctx.get('subagents')
    agent.followup(userMessage(config.task))
    for (;;) {
      await agent.whenIdle()
      process.stderr.write('study resume runner: agent idle; checking subagents\n')
      const idleSeq = agent.session.seq
      if (
        !(await subagents?.waitForTreeWork(agent)) &&
        agent.status === 'idle' &&
        agent.session.seq === idleSeq
      )
        break
    }
    process.stderr.write('study resume runner: work settled\n')
    // Memory maintenance is queued at lead turn/end and may still be reading its
    // pending-state file when the subagent tree first becomes idle. Give that
    // registration a short quiet window, then wait for any resulting child.
    await new Promise((resolve) => setTimeout(resolve, 250))
    for (;;) {
      await agent.whenIdle()
      if (!(await subagents?.waitForTreeWork(agent)) && agent.status === 'idle') break
    }
    await ctx.sessions.flush(agent.session)
    let text = ''
    let reason
    let finalAssistant
    for (const event of await agent.session.readEvents(firstSeq)) {
      if (event.type === 'assistant/message') {
        const value = textOf(event.data.message.content)
        if (value !== '') {
          text = value
          finalAssistant = event
        }
      }
      if (event.type === 'turn/end') reason = event.data.reason
    }
    if (config.json === true)
      process.stdout.write(`${JSON.stringify({ type: 'session', sessionId: agent.id })}\n`)
    if (config.json === true) {
      process.stdout.write(
        `${JSON.stringify({
          type: 'final',
          sessionId: agent.id,
          reason,
          text,
          finalEventSeq: finalAssistant?.seq,
          finalStreamRecords: finalAssistant?.data.stream?.length,
          finalSource: finalAssistant?.data.message?.source,
        })}\n`,
      )
    } else process.stdout.write(`${text}\n`)
    exit(reason?.kind === 'completed' ? 0 : 1)
  })().catch((error) => {
    process.stderr.write(`study resume runner: ${error?.stack ?? error}\n`)
    exit(1)
  })
}
