import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DraftStore } from '../lib/draft-store.js'
import { EmailDraftBackend } from '../lib/draft-web.js'
import { resolveEmailSettings } from '../lib/config.js'
import { takeOutgoingSendPermit } from '../lib/approval.js'
import { attachDraftOutgoing, authenticatedDraftClient } from './draft-auth-fixture.mjs'

const fields = { account: 'default', to: 'target@example.test', cc: '', subject: '确认发送', text: '测试正文' }
const key = () => ({ accountIdentity: 'synthetic:test', requestId: randomUUID() })
const hash = 'a'.repeat(64)
const receipt = { state: 'submitted', accepted: [fields.to], rejected: [], receipt: { messageId: '<sent@example.test>' } }

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-outgoing-reliability-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { store: new DraftStore(home), other: new DraftStore(home) }
}

test('a backward clock adjustment during dispatch preserves the receipt and other drafts on restart', async t => {
  const { store, other } = await setup(t), draft = await store.create(fields), k = key()
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  let calls = 0
  const submit = async () => {
    calls++
    t.mock.timers.setTime(now - 60000)
    return receipt
  }
  const result = await store.withOutgoingReservation(k, hash, submit)
  assert.equal(result.state, 'submitted')
  assert.deepEqual(await other.get(draft.id), draft)
  assert.deepEqual(await other.withOutgoingReservation(k, hash, submit), result)
  assert.equal(calls, 1)
  assert.ok(result.terminalAt >= result.createdAt)
})

test('a clock adjustment after a crash preserves unresolved requests without replay', async t => {
  const { store, other } = await setup(t), draft = await store.create(fields), k = key()
  const path = join(store.root, 'drafts-v1.json'), document = JSON.parse(await readFile(path, 'utf8'))
  const at = new Date(Date.now() + 60000).toISOString()
  document.outgoing = [{ ...k, state: 'submitting', intentHash: hash, createdAt: at, updatedAt: at, accepted: [], rejected: [] }]
  await writeFile(path, JSON.stringify(document))
  const recovered = await store.getOutgoing(k)
  assert.equal(recovered.state, 'uncertain')
  assert.deepEqual(await other.get(draft.id), draft)
  let calls = 0
  assert.deepEqual(await other.withOutgoingReservation(k, hash, async () => { calls++; return receipt }), recovered)
  assert.equal(calls, 0)
  assert.ok(recovered.updatedAt >= at)
})

async function fixture(t, first = receipt, beforePermit = () => {}) {
  const { store, other } = await setup(t), attempts = []
  let now = Date.now()
  const settings = resolveEmailSettings({
    user: 'sender@example.test', password: 'synthetic-fixture',
    imap: { host: '127.0.0.1' }, smtp: { host: '127.0.0.1' },
  })
  const runtime = {
    getEffectiveSettings: () => settings, getSettingsValue: () => ({ trustedRecipientsYaml: '' }),
    getPool: () => ({
      async dispatchOutgoing(_account, dispatch, permit, signal) {
        beforePermit()
        const message = await takeOutgoingSendPermit(permit, dispatch, signal)
        attempts.push(message.requestId)
        return attempts.length === 1 ? first : receipt
      },
    }),
  }
  attachDraftOutgoing(runtime, store)
  function client(local) {
    const backend = new EmailDraftBackend(runtime, {}, { store: local, now: () => now })
    return authenticatedDraftClient(backend).client
  }
  const backend = client(store), remote = client(other)
  t.after(() => backend.stopScheduler())
  async function preview(draft, from = backend) {
    return from.action({ action: 'preview', id: draft.id, revision: draft.revision })
  }
  async function queue(draft, from = backend) {
    const plan = await preview(draft, from)
    return (await from.action({ action: 'schedule', id: draft.id, preview: plan.id, confirmed: true,
      sendAt: new Date(now + 60000).toISOString() })).draft
  }
  return { store, backend, remote, attempts, preview, queue, tick: ms => { now += ms } }
}

for (const state of ['blocked', 'failed']) {
  test('a confirmed retry after ' + state + ' uses a fresh ID only after another preview', async t => {
    const f = await fixture(t, { state, precommit: true, reason: 'SMTP_AUTH_REJECTED' })
    const draft = await f.store.create(fields), plan = await f.preview(draft)
    const send = preview => f.backend.action({ action: 'send', id: draft.id, preview: preview.id, confirmed: true })
    const failed = (await send(plan)).draft
    assert.equal(failed.state, 'draft')
    assert.equal(failed.error, 'SMTP_AUTH_REJECTED')
    await assert.rejects(send(plan))
    const retry = await f.preview(failed)
    assert.notEqual(retry.requestId, plan.requestId)
    assert.equal((await f.preview(failed, f.remote)).requestId, retry.requestId)
    assert.equal(f.attempts.length, 1)
    const sent = (await send(retry)).draft
    assert.equal(sent.state, 'sent')
    assert.deepEqual(f.attempts, [plan.requestId, retry.requestId])
    await assert.rejects(f.preview(sent), { code: 'draft-submitted' })
  })
}

test('a lost receipt keeps the original request ID and cannot be retried as a draft', async t => {
  const f = await fixture(t, { state: 'uncertain' })
  const draft = await f.store.create(fields), plan = await f.preview(draft)
  const { draft: result } = await f.backend.action({ action: 'send', id: draft.id, preview: plan.id, confirmed: true })
  assert.equal(result.state, 'uncertain')
  assert.equal(result.requestId, plan.requestId)
  await assert.rejects(f.preview(result, f.remote), { code: 'draft-submitted' })
  assert.deepEqual(f.attempts, [plan.requestId])
})

for (const operation of ['runScheduled', 'startScheduler']) {
  test(operation + ' leaves a newer schedule untouched after reading an obsolete due time', async t => {
    const f = await fixture(t), old = await f.queue(await f.store.create(fields))
    f.tick(60001)
    // Another process cancels and re-confirms a later delivery between list() and sendLock().
    const lock = f.store.sendLock.bind(f.store)
    let replacement
    f.store.sendLock = async (...args) => {
      f.store.sendLock = lock
      const edited = await f.remote.action({ action: 'cancelSchedule', id: old.id, revision: old.revision })
      replacement = await f.queue(edited, f.remote)
      return lock(...args)
    }
    await f.backend[operation]()
    await f.backend.stopScheduler()
    assert.equal(f.attempts.length, 0)
    const current = await f.store.get(old.id)
    assert.equal(current.state, 'scheduled')
    assert.equal(current.revision, replacement.revision)
    assert.equal(current.sendAt, replacement.sendAt)
    f.tick(60000)
    await f.backend.runScheduled()
    assert.deepEqual(f.attempts, [replacement.requestId])
    assert.equal((await f.store.get(old.id)).state, 'sent')
  })
}

test('a delayed send lock cannot push a draft past the five-minute grace period', async t => {
  const f = await fixture(t), queued = await f.queue(await f.store.create(fields))
  f.tick(60000 + 299900)
  const lock = f.store.sendLock.bind(f.store)
  f.store.sendLock = async (...args) => { f.tick(200); return lock(...args) }
  await f.backend.runScheduled()
  assert.equal(f.attempts.length, 0)
  const draft = await f.store.get(queued.id)
  assert.equal(draft.state, 'draft')
  assert.match(draft.error, /Missed schedule/)
})

test('clock rollback while a job waits for its lock does not cancel a future delivery', async t => {
  const f = await fixture(t), queued = await f.queue(await f.store.create(fields))
  f.tick(60000)
  const lock = f.store.sendLock.bind(f.store)
  f.store.sendLock = async (...args) => { f.store.sendLock = lock; f.tick(-1000); return lock(...args) }
  await f.backend.runScheduled()
  assert.equal(f.attempts.length, 0)
  assert.equal((await f.store.get(queued.id)).state, 'scheduled')
  f.tick(1000)
  await f.backend.runScheduled()
  assert.deepEqual(f.attempts, [queued.requestId])
})

test('a busy lock at startup cannot turn a missed delivery into a later automatic submission', async t => {
  const f = await fixture(t), queued = await f.queue(await f.store.create(fields))
  f.tick(60001)
  await f.remote.store.sendLock(queued.id, () => f.backend.startScheduler())
  await f.backend.runScheduled()
  assert.equal(f.attempts.length, 0)
  const result = await f.store.get(queued.id)
  assert.equal(result.state, 'draft')
  assert.match(result.error, /错过/)
})

test('the scheduler retries a transient storage error, retaining the startup cutoff', async t => {
  const f = await fixture(t)
  const missed = await f.queue(await f.store.create(fields))
  f.tick(60001)
  const pending = await f.queue(await f.store.create(fields))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const list = f.store.list.bind(f.store)
  f.store.list = async () => { f.store.list = list; throw new Error('temporary read failure') }
  await f.backend.startScheduler()
  assert.match(f.backend.scheduleError, /temporary read failure/)
  f.tick(60000)
  t.mock.timers.tick(60000)
  await f.backend.scheduleWork
  assert.equal(f.backend.scheduleError, '')
  assert.equal((await f.store.get(missed.id)).state, 'draft')
  assert.deepEqual(f.attempts, [pending.requestId])
  await f.backend.stopScheduler()
  t.mock.timers.tick(120000)
  assert.deepEqual(f.attempts, [pending.requestId])
})

test('a new confirmed schedule after a clock rollback is not mistaken for a missed job', async t => {
  const f = await fixture(t)
  await f.backend.startScheduler()
  f.tick(-3600000)
  const queued = await f.queue(await f.store.create(fields))
  f.tick(60000)
  await f.backend.runScheduled()
  assert.deepEqual(f.attempts, [queued.requestId])
})

test('losing the store while computing the next wake-up does not disable the scheduler', async t => {
  const f = await fixture(t), queued = await f.queue(await f.store.create(fields))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.backend.startScheduler()
  const list = f.store.list.bind(f.store)
  f.store.list = async () => { f.store.list = list; throw new Error('wake-up read failed') }
  await f.backend.armSchedule()
  assert.match(f.backend.scheduleError, /wake-up read failed/)
  f.tick(60000)
  t.mock.timers.tick(60000)
  await f.backend.scheduleWork
  assert.deepEqual(f.attempts, [queued.requestId])
  assert.equal(f.backend.scheduleError, '')
})

test('a schedule that expires while preparing the transport cannot consume its permit', async t => {
  const f = await fixture(t, receipt, () => f.tick(200))
  const queued = await f.queue(await f.store.create(fields))
  f.tick(60000 + 299900)
  await f.backend.runScheduled()
  assert.equal(f.attempts.length, 0)
  assert.equal((await f.store.get(queued.id)).state, 'draft')
})

test('re-arming during a running pass cannot overlap workers or lose the shutdown signal', async t => {
  const f = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await f.backend.startScheduler()
  const hold = Promise.withResolvers()
  let starts = 0, stopped = false
  f.backend.runScheduled = async signal => { starts++; await hold.promise; stopped = signal.aborted }
  try {
    t.mock.timers.tick(60000)
    assert.equal(starts, 1)
    await f.backend.armSchedule()
    t.mock.timers.tick(60000)
    assert.equal(starts, 1)
  } finally {
    const stop = f.backend.stopScheduler()
    hold.resolve()
    await stop
  }
  assert.equal(stopped, true)
  t.mock.timers.tick(60000)
  assert.equal(starts, 1)
})
