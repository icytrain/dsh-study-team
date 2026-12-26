import { errorText } from './utils.js'

/** Keep every delegated child's sandbox aligned with its exact live lead. */
export class PermissionReconciler {
  constructor(ctx) {
    this.ctx = ctx
    this.byLead = new Map()
    this.knownByLead = new Map()
    this.rootDisposers = new Map()
    this.rootKeys = new Map()
    this.closed = false
    ctx.on(
      'agent/created',
      async ({ agent }) => {
        const parent = this.parentOf(agent.id)
        if (parent !== undefined) await this.reconcileChild(parent, agent.id, agent)
      },
      { prepend: true, global: true },
    )
    ctx.on(
      'agent/disposed',
      ({ agent }) => {
        void this.untrackChild({ childId: agent.id })
      },
      { global: true },
    )
  }

  parentOf(childId) {
    for (const children of this.byLead.values()) {
      const parent = children.get(childId)
      if (parent !== undefined) return parent
    }
    return undefined
  }

  ownsChild(leadSessionId, childId) {
    return this.knownByLead.get(leadSessionId)?.has(childId) === true
  }

  async trackChild({ parent, childId }) {
    if (this.closed) return
    let known = this.knownByLead.get(parent.id)
    if (known === undefined) {
      known = new Map()
      this.knownByLead.set(parent.id, known)
    }
    known.set(childId, parent)
    let children = this.byLead.get(parent.id)
    if (children === undefined) {
      children = new Map()
      this.byLead.set(parent.id, children)
    }
    children.set(childId, parent)
    await this.reconcileChild(parent, childId)
  }

  async untrackChild({ childId }) {
    for (const [leadId, children] of this.byLead) {
      if (children.delete(childId) && children.size === 0) this.byLead.delete(leadId)
    }
    this.disposeRoots(childId)
  }

  disposeRoots(childId) {
    for (const dispose of this.rootDisposers.get(childId) ?? []) {
      try {
        dispose()
      } catch {
        /* Best-effort runtime grant cleanup. */
      }
    }
    this.rootDisposers.delete(childId)
    this.rootKeys.delete(childId)
  }

  async reconcileChild(parent, childId, suppliedChild) {
    const child = suppliedChild ?? this.ctx.agents.get(childId)
    if (child === undefined) return
    const policy = this.ctx.sandboxPolicy.resolve({ session: parent.session })
    if (this.ctx.sandboxPolicy.overrideOf(child.session) !== policy.mode) {
      child.session.append('sandbox/mode', { mode: policy.mode })
    }
    if (this.ctx.approval.overrideOf(child.session) !== 'never') {
      child.session.append('approval/policy', { policy: 'never' })
    }

    const roots = [...new Set(policy.additionalWritableRoots ?? [])].sort()
    const key = JSON.stringify(roots)
    if (this.rootKeys.get(childId) === key) return
    const nextDisposers = []
    try {
      for (const root of roots)
        nextDisposers.push(this.ctx.sandboxPolicy.registerWritableRoot(child.session, root))
    } catch (error) {
      for (const dispose of nextDisposers) {
        try {
          dispose()
        } catch {
          /* Do not leak partial registrations. */
        }
      }
      throw error
    }
    this.disposeRoots(childId)
    this.rootDisposers.set(childId, nextDisposers)
    this.rootKeys.set(childId, key)
  }

  async reconcileLead(session) {
    const children = this.byLead.get(session.id)
    const parent = this.ctx.agents.get(session.id)
    if (children === undefined || parent === undefined) return
    for (const childId of children.keys()) {
      if (this.ctx.agents.get(childId) === undefined) continue
      try {
        await this.reconcileChild(parent, childId)
      } catch (error) {
        this.ctx.logger?.warn?.(
          `study-team: could not propagate permissions to ${childId} (${errorText(error)})`,
        )
      }
    }
  }

  onSessionEvent(session, event) {
    if (!['sandbox/mode', 'approval/policy', 'permission/preset'].includes(event.type)) return
    if (!this.byLead.has(session.id)) return
    void this.reconcileLead(session).catch((error) => {
      this.ctx.logger?.warn?.(`study-team: permission reconciliation failed (${errorText(error)})`)
    })
  }

  async dispose() {
    this.closed = true
    for (const childId of this.rootDisposers.keys()) this.disposeRoots(childId)
    this.byLead.clear()
    this.knownByLead.clear()
  }
}
