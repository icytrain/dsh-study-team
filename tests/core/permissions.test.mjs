import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PermissionReconciler } from '../../src/runtime/permissions.js'

function session(id) {
  const events = []
  return {
    id,
    events,
    append(type, data) {
      const event = { type, data }
      events.push(event)
      return event
    },
  }
}

function fixture() {
  const listeners = new Map()
  const registrations = []
  const policy = {
    mode: 'workspace-write',
    additionalWritableRoots: ['C:\\extra'],
  }
  const grants = new Map()
  const ctx = {
    on: (event, callback, options) => {
      listeners.set(event, callback)
      registrations.push({ event, callback, options })
    },
    agents: { get: () => undefined },
    sandboxPolicy: {
      resolve: () => ({ ...policy }),
      overrideOf: (target) =>
        [...target.events].reverse().find((event) => event.type === 'sandbox/mode')?.data.mode,
      registerWritableRoot: (target, root) => {
        const key = `${target.id}:${root}`
        grants.set(key, true)
        return () => grants.delete(key)
      },
    },
    approval: {
      overrideOf: (target) =>
        [...target.events].reverse().find((event) => event.type === 'approval/policy')?.data.policy,
    },
    logger: { warn: () => {} },
  }
  return { ctx, listeners, registrations, policy, grants }
}

test('agent lifecycle listeners cross independent agent scopes', () => {
  const h = fixture()
  // Constructing it registers the listeners this test inspects.
  new PermissionReconciler(h.ctx)
  assert.deepEqual(h.registrations.find((entry) => entry.event === 'agent/created')?.options, {
    prepend: true,
    global: true,
  })
  assert.deepEqual(h.registrations.find((entry) => entry.event === 'agent/disposed')?.options, {
    global: true,
  })
})

test('track and hot downgrade update sandbox, preserve never, and reconcile extra roots', async () => {
  const h = fixture()
  const reconciler = new PermissionReconciler(h.ctx)
  const parent = { id: 'lead', session: session('lead') }
  const child = { id: 'child', session: session('child') }
  h.ctx.agents.get = (id) => (id === 'child' ? child : parent)
  await reconciler.trackChild({ parent, childId: child.id })
  assert.equal(h.ctx.sandboxPolicy.overrideOf(child.session), 'workspace-write')
  assert.equal(h.ctx.approval.overrideOf(child.session), 'never')
  assert.equal(h.grants.get('child:C:\\extra'), true)

  h.policy.mode = 'read-only'
  reconciler.onSessionEvent(parent.session, {
    type: 'sandbox/mode',
    data: { mode: 'read-only' },
  })
  // The child reconciliation has no awaits of its own, so the override is
  // already in place; the event only starts the fire-and-forget lead pass.
  assert.equal(h.ctx.sandboxPolicy.overrideOf(child.session), 'read-only')
  assert.equal(child.session.events.filter((event) => event.type === 'approval/policy').length, 1)
  await reconciler.dispose()
  assert.equal(h.grants.has('child:C:\\extra'), false)
})

test('agent-created reconciles a stale cold-resumed child before new input', async () => {
  const h = fixture()
  const reconciler = new PermissionReconciler(h.ctx)
  const parent = { id: 'lead', session: session('lead') }
  const child = { id: 'child', session: session('child') }
  h.ctx.agents.get = () => parent
  await reconciler.trackChild({ parent, childId: child.id })
  child.session.append('sandbox/mode', { mode: 'read-only' })
  child.session.append('approval/policy', { policy: 'ask' })
  h.policy.mode = 'danger-full-access'

  await h.listeners.get('agent/created')({ agent: child })
  assert.equal(h.ctx.sandboxPolicy.overrideOf(child.session), 'danger-full-access')
  assert.equal(h.ctx.approval.overrideOf(child.session), 'never')
  assert.equal(
    child.session.events.some((event) => event.type === 'permission/preset'),
    false,
  )
  await reconciler.dispose()
})

test('agent disposal releases runtime roots but retains notice ownership until unload', async () => {
  const h = fixture()
  const reconciler = new PermissionReconciler(h.ctx)
  const parent = { id: 'lead', session: session('lead') }
  const child = { id: 'child', session: session('child') }
  h.ctx.agents.get = () => child
  await reconciler.trackChild({ parent, childId: child.id })
  assert.equal(reconciler.ownsChild(parent.id, child.id), true)
  await h.listeners.get('agent/disposed')({ agent: child })
  assert.equal(reconciler.parentOf(child.id), undefined)
  assert.equal(reconciler.ownsChild(parent.id, child.id), true)
  assert.equal(h.grants.has('child:C:\\extra'), false)
  await reconciler.dispose()
})

test('offline tracking waits for agent-created and reconciles before new turn work', async () => {
  const h = fixture()
  const reconciler = new PermissionReconciler(h.ctx)
  const parent = { id: 'lead', session: session('lead') }
  h.ctx.agents.get = () => undefined
  await reconciler.trackChild({ parent, childId: 'child', persistent: true })
  const child = { id: 'child', session: session('child') }
  child.session.append('sandbox/mode', { mode: 'read-only' })
  h.policy.mode = 'workspace-write'
  await h.listeners.get('agent/created')({ agent: child })
  assert.equal(h.ctx.sandboxPolicy.overrideOf(child.session), 'workspace-write')
  assert.equal(h.ctx.approval.overrideOf(child.session), 'never')
  await reconciler.dispose()
})
