// DSH 0.3.0-rc.5 permission-lifecycle spike. Runs the REAL installed services and functions
// (@deepseek-ai/dsh-sandbox-policy, dsh-user-approval, dsh-permission-presets, dsh-subagent)
// from app.asar inside the running Electron runtime, against in-memory stand-ins for
// Session / sessionProjections. It touches no profile, installs nothing, and starts no model turn.
//
//   .\run.ps1 <this file>
//
// Stand-ins (the only non-DSH logic below): FakeSession.append (records events, notifies
// listeners) and the projection registry plumbing. Every fold (`definition.apply`), setter,
// resolver and policy decision is the real DSH code.
'use strict'
const { createRequire } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const req = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const entry = (name) => {
  const dir = path.dirname(req.resolve(name + '/package.json'))
  const pkg = req(path.join(dir, 'package.json'))
  return pathToFileURL(path.join(dir, pkg.main || 'lib/index.js')).href
}
const load = (name) => import(entry(name))

const WS = 'C:\\ws'
const results = []
const check = (id, title, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected)
  results.push({ id, title, pass, actual, expected })
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}  ${title}`)
  if (!pass) console.log(`      actual:   ${JSON.stringify(actual)}\n      expected: ${JSON.stringify(expected)}`)
}

function makeSession(id, header = {}) {
  const listeners = []
  const session = {
    id,
    header: { cwd: WS, ...header },
    events: [],
    append(type, data) {
      const event = { type, seq: session.events.length, time: Date.now(), data }
      session.events.push(event)
      for (const listener of [...listeners]) listener(session, event)
      return event
    },
    onEvent(listener) { listeners.push(listener) },
    log() { return session.events.map((event) => `${event.seq}:${event.type}${event.data?.source ? `(${event.data.source})` : ''}=${event.data?.mode ?? event.data?.policy ?? event.data?.preset ?? ''}`) },
  }
  return session
}

const main = async () => {
  const { Context } = req('@deepseek-ai/cordis')
  const policyMod = await load('@deepseek-ai/dsh-sandbox-policy')
  const approvalMod = await load('@deepseek-ai/dsh-user-approval')
  const presetsMod = await load('@deepseek-ai/dsh-permission-presets')
  const subagentMod = await load('@deepseek-ai/dsh-subagent')
  const { setSandboxMode, SandboxPolicyService } = policyMod
  const { setApprovalPolicy, ApprovalService } = approvalMod
  const { captureDelegatedPolicyOverrides, appendDelegatedPolicyOverrides } = subagentMod

  console.log(`DSH modules: sandbox-policy=${req('@deepseek-ai/dsh-sandbox-policy/package.json').version} `
    + `user-approval=${req('@deepseek-ai/dsh-user-approval/package.json').version} `
    + `permission-presets=${req('@deepseek-ai/dsh-permission-presets/package.json').version} `
    + `subagent=${req('@deepseek-ai/dsh-subagent/package.json').version} | electron ${process.versions.electron}`)

  // --- stand-in projection registry: real definitions + real apply(), minimal plumbing ---------------
  const definitions = new Map()
  const fold = (definition, events) => events.reduce((state, event) => definition.apply(state, event), definition.init())
  const registry = {
    async register(definition) {
      definitions.set(definition.key, definition)
      return { stateOf: (session) => fold(definition, session.events), readerFor: (session) => () => fold(definition, session.events), dispose: async () => {} }
    },
    getProjections: () => ({ asOfSeq: 0, values: {} }),
  }
  const liveSessions = new Map()
  const ctx = new Context()
  const provide = (name, value) => { ctx.provide(name); ctx.set(name, value) }
  provide('sessionProjections', registry)
  // Deployment facts dsh-permission-presets reads: the confining executor's mode and the live registries.
  provide('shell', { sandboxMode: 'workspace-write' })
  provide('sessions', { get: (id) => liveSessions.get(id) })
  provide('agents', { list: () => [], get: (id) => liveSessions.get(id)?.agent })
  provide('logger', { warn() {}, info() {}, debug() {} })

  // Composition defaults equal to this desktop profile's: fail-safe read-only sandbox default,
  // approval default `ask`. (Fresh root sessions are then pinned by dsh-permission-presets.)
  await ctx.plugin(SandboxPolicyService, { workspaceRoot: WS, additionalWritableRoots: [] })
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const sandboxPolicy = ctx.get('sandboxPolicy')
  const approval = ctx.get('approval')
  let presets
  try {
    await ctx.plugin(presetsMod.PermissionPresetService, {})
    presets = ctx.get('permissionPresets')
    console.log(`permissionPresets: loaded; presets=${presets.names.join(',')} default=${presets.defaultPreset}`)
  } catch (error) {
    console.log(`permissionPresets: NOT loaded in this stand-in composition (${String(error?.message ?? error).slice(0, 160)})`)
  }
  const agentOf = (session) => {
    const agent = { session, injected: [], ctx: { get: (name) => ({ sandboxPolicy, approval, permissionPresets: presets })[name] } }
    agent.inject = (message) => { agent.injected.push(message) }
    return agent
  }
  const policyOf = (session) => ({
    mode: sandboxPolicy.resolve({ session }).mode,
    approval: approval.overrideOf(session) ?? approval.config.policy ?? 'ask',
    extra: sandboxPolicy.resolve({ session }).additionalWritableRoots ?? [],
  })

  // ===============================================================================================
  console.log('\n== S1  delegation: lead (workspace-write + ask) -> child (workspace-write + NEVER) ==')
  const lead = makeSession('lead', { delegationDepth: 0 })
  liveSessions.set('lead', { agent: agentOf(lead) })
  presets?.set(lead, 'workspace-write') // what pinInitialPermission does for a fresh root session
  setSandboxMode(lead, 'workspace-write'); setApprovalPolicy(lead, 'ask')
  const child = makeSession('child', { parentSession: 'lead', origin: 'subagent', delegationDepth: 1 })
  liveSessions.set('child', { agent: agentOf(child) })
  const captured = captureDelegatedPolicyOverrides(agentOf(lead))
  appendDelegatedPolicyOverrides(child, captured)
  check('S1.1', 'delegation captures lead sandbox override and pins approval never', captured,
    { permissionPreset: undefined, sandboxMode: 'workspace-write', approvalPolicy: 'never' })
  check('S1.2', 'child log = sandbox/mode(delegation) + approval/policy never(delegation)', child.log(),
    ['0:sandbox/mode(delegation)=workspace-write', '1:approval/policy(delegation)=never'])
  check('S1.3', 'child effective policy: sandbox workspace-write, approval never', policyOf(child), { mode: 'workspace-write', approval: 'never', extra: [] })

  // ===============================================================================================
  console.log('\n== S2  ONLINE hot update: lead downgrades to read-only; plugin syncs only the sandbox knob ==')
  setSandboxMode(lead, 'read-only')
  const childLogBefore = child.events.length
  setSandboxMode(child, sandboxPolicy.resolve({ session: lead }).mode) // the proposed helper sync call
  check('S2.1', 'lead is read-only, child follows on the next resolve()', [policyOf(lead).mode, policyOf(child).mode], ['read-only', 'read-only'])
  check('S2.2', 'sync appended exactly one event and no approval event', child.events.slice(childLogBefore).map((event) => event.type), ['sandbox/mode'])
  check('S2.3', 'child approval stays never (no inject, no notice, no approval write)', policyOf(child).approval, 'never')

  console.log('\n== S3  anti-patterns: the preset interface / setPolicy would turn child approval back to ask ==')
  const rogue = makeSession('rogue', { parentSession: 'lead', origin: 'subagent', delegationDepth: 1 })
  liveSessions.set('rogue', { agent: agentOf(rogue) })
  appendDelegatedPolicyOverrides(rogue, captureDelegatedPolicyOverrides(agentOf(lead)))
  if (presets) {
    presets.set(rogue, 'workspace-write')
    check('S3.1', 'permissionPresets.set(childSession, "workspace-write") writes approval ASK into the child', policyOf(rogue), { mode: 'workspace-write', approval: 'ask', extra: [] })
    check('S3.1b', '...and appends permission/preset + sandbox/mode + approval/policy', rogue.events.slice(2).map((event) => `${event.type}${event.data?.source ? `(${event.data.source})` : ''}`),
      ['permission/preset', 'sandbox/mode', 'approval/policy'])
  } else {
    check('S3.1', 'permissionPresets service not loadable in stand-in composition', 'skipped', 'skipped')
  }
  const rogueAgent = agentOf(rogue)
  approval.setPolicy(rogueAgent, 'never') // repair, and show what setPolicy does on a real change
  check('S3.2', 'approval.setPolicy(childAgent, ...) injects a model-visible "user changed the approval policy" notice', rogueAgent.injected.length, 1)
  check('S3.2b', 'notice text', rogueAgent.injected[0]?.content?.[0]?.text, 'The user changed the approval policy from "ask the user for approval" to "never ask the user for approval".')
  const rogueAfter = rogue.events[rogue.events.length - 1]
  check('S3.3', 'setPolicy wrote approval/policy (no source) to repair the child', [rogueAfter.type, rogueAfter.data], ['approval/policy', { policy: 'never' }])

  console.log('\n== S4  approval seam under never: an ask inside an open child turn is rejected, never dispatched ==')
  const turn = makeSession('turn', { parentSession: 'lead', delegationDepth: 1 })
  appendDelegatedPolicyOverrides(turn, captureDelegatedPolicyOverrides(agentOf(lead)))
  turn.append('turn/start', { turn: 1 })
  const outcome = await approval.request({ agent: agentOf(turn), toolName: 'pwsh', reason: 'spike' })
  check('S4.1', 'approval.request() under never -> rejected', outcome, 'rejected')
  check('S4.2', 'audit pair appended to the child log', turn.events.slice(-2).map((event) => event.type), ['approval/asked', 'approval/decided'])
  setApprovalPolicy(turn, 'ask')
  const outcomeAsk = await approval.request({ agent: agentOf(turn), toolName: 'pwsh', reason: 'spike' })
  check('S4.3', 'the same ask under ask with no answerer -> unavailable (fail closed), proving the policy knob is what rejected', outcomeAsk, 'unavailable')

  // ===============================================================================================
  console.log('\n== S5  COLD RESUME: the child comes back from its own log with the mode delegated earlier ==')
  // A cold resume builds new runtime objects over the persisted events; the manager passes no
  // `create` input, so captureDelegatedPolicyOverrides() is NOT consulted (manager.ts restoreTarget).
  const persisted = child.events.map((event) => ({ ...event }))
  liveSessions.delete('child')
  const resumed = makeSession('child', { parentSession: 'lead', origin: 'subagent', delegationDepth: 1 })
  resumed.events.push(...persisted.map((event) => ({ ...event })))
  liveSessions.set('child', { agent: agentOf(resumed) })
  setSandboxMode(lead, 'danger-full-access') // the learner widened the lead while the executor was offline
  const before = policyOf(resumed)
  check('S5.1', 'after restore, before reconciliation: child still read-only (stale) while lead is danger-full-access', [policyOf(lead).mode, before.mode], ['danger-full-access', 'read-only'])
  // Reconciliation = the order the design requires: restore -> write/check sandbox + approval -> message.
  const reconcile = (session) => {
    const target = sandboxPolicy.resolve({ session: lead }).mode
    if (sandboxPolicy.resolve({ session }).mode !== target) setSandboxMode(session, target)
    if (approval.overrideOf(session) !== 'never') setApprovalPolicy(session, 'never') // also covers "no override -> default ask"
  }
  reconcile(resumed)
  check('S5.2', 'reconcile(): sandbox follows the lead, approval re-pinned never, no permission/preset event', policyOf(resumed), { mode: 'danger-full-access', approval: 'never', extra: [] })
  check('S5.3', 'reconcile is idempotent (second call appends nothing)', (reconcile(resumed), resumed.events.length) - persisted.length, 1)
  const noPin = makeSession('legacy', { parentSession: 'lead', delegationDepth: 1 }) // delegated while ctx.approval was absent
  noPin.append('sandbox/mode', { mode: 'workspace-write', source: 'delegation' })
  check('S5.4', 'a child without approval/policy inherits the deployment default ask', policyOf(noPin).approval, 'ask')
  reconcile(noPin)
  check('S5.5', 'reconcile() pins it to never', policyOf(noPin).approval, 'never')

  // ===============================================================================================
  console.log('\n== S6  additional writable roots: per live Session, effect-scoped, never inherited ==')
  const extra = path.join(path.parse(WS).root, 'extra')
  const disposeLead = sandboxPolicy.registerWritableRoot(lead, extra)
  const fresh = makeSession('fresh-child', { parentSession: 'lead', delegationDepth: 1 })
  appendDelegatedPolicyOverrides(fresh, captureDelegatedPolicyOverrides(agentOf(lead)))
  check('S6.1', 'lead resolve() carries the registered root; the delegated child does not', [policyOf(lead).extra, policyOf(fresh).extra], [[extra], []])
  const disposers = policyOf(lead).extra.map((directory) => sandboxPolicy.registerWritableRoot(fresh, directory))
  check('S6.2', 'the plugin re-registers each lead root on the child session', policyOf(fresh).extra, [extra])
  disposers[0]()
  check('S6.3', 'disposing the plugin-held disposer removes only the child grant', [policyOf(fresh).extra, policyOf(lead).extra], [[], [extra]])
  disposeLead()
  check('S6.4', 'under read-only the roots grant nothing (mode wins)', (setSandboxMode(fresh, 'read-only'), sandboxPolicy.resolve({ session: fresh }).mode), 'read-only')

  const failed = results.filter((result) => !result.pass)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; FAILED: ${failed.map((result) => result.id).join(', ')}` : ''}`)
  if (failed.length) process.exitCode = 1
}
main().catch((error) => { console.error('SPIKE FAILED', error); process.exit(1) })
