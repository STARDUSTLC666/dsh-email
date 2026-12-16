import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as approval from '../lib/approval.js'
import { DraftStore } from '../lib/draft-store.js'
let core
try { core = await import('../lib/outgoing-coordinator.js') } catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error }

async function fixture(t, input = {}, options = {}) {
  assert.equal(typeof core?.OutgoingCoordinator, 'function', 'opaque outgoing coordinator is required')
  const home = await mkdtemp(join(tmpdir(), 'email-outgoing-core-')); t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = join(home, 'workspace'); await mkdir(workspace)
  const raw = Object.freeze({ to: 'Alice@example.test', subject: 'fixture', text: 'body', ...input })
  const config = { user: 'Owner@example.test', agentSendPolicy: { mode: 'approval' }, mailMode: 'send-receive', ...options.config }
  const settings = { accounts: new Map([['default', config], ['self', { user: 'Self@example.test' }]]), defaultAccount: 'default', recipientPolicies: new Map(), allowedDirectories: [], maxAttachmentBytes: 8 * 1024 * 1024, sendApproval: true, ...options.settings }
  const capability = { identityRevision: 'identity-1', receive: { state: 'unknown' }, send: { state: 'unknown', source: 'config' }, bcc: 'supported', ...options.capability }
  let revision = 'policy-1', asks = 0
  const sent = [], events = []
  const store = new DraftStore(home)
  const coordinator = new core.OutgoingCoordinator({ store, settings: () => settings, identity: () => ({ accountIdentity: 'stable-default', identityRevision: 'identity-1' }), policyRevision: () => revision,
    capability: () => { events.push('capability'); return capability },
    dispatch: core.createOutgoingTransport(async (message, signal) => { sent.push(message); events.push('transport'); if (options.transport) return options.transport(message, signal); return { state: 'submitted', accepted: message.envelope.map(row => row.address), rejected: [], receipt: { messageId: 'fixture_1' } } }), ...options.dependencies })
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => { asks++; return options.approval ?? 'allowed-once' } }) }, () => coordinator.plan(raw, workspace))
  return { home, workspace, raw, settings, config, capability, coordinator, broker, store, sent, events, get asks() { return asks }, changePolicy() { revision = 'policy-2' },
    async invoke(next = async () => ({ kind: 'allow' })) { const decision = await broker.run({ name: 'email_send', arguments: raw }, next); return decision.kind === 'allow' ? broker.take(raw) : decision },
    async prepared() { const context = await this.invoke(); const mail = await coordinator.prepare(raw, context); return { context, mail, permit: await coordinator.authorize(mail, context) } } }
}

test('missing UUID is bound independently while host continuation keeps the exact frozen arguments', async t => {
  const raw = Object.freeze({ to: 'Alice@example.test', text: 'body' }), id = randomUUID()
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, () => ({ intent: raw, requestId: id, account: 'default', identityRevision: 'i', policyRevision: 'p', paths: [], allowedDirectories: [] }))
  const exec = { name: 'email_send', arguments: raw }
  assert.equal((await broker.run(exec, async () => { assert.equal(exec.arguments, raw); return { kind: 'allow' } })).kind, 'allow')
  assert.equal((await approval.inspectMailInvocation(broker.take(raw))).requestId, id)
  assert.equal(Object.hasOwn(raw, 'requestId'), false)
})

test('a host-fused live signal keeps the approved invocation usable, while either aborted signal rejects it', async t => {
  // DSH 0.3's tool pipeline replaces exec.signal with a new fused signal after tools/pre-execute and before the tool body runs.
  const f = await fixture(t), approved = new AbortController()
  const exec = { name: 'email_send', arguments: f.raw, signal: approved.signal, agent: { session: { header: { cwd: f.workspace } } } }
  assert.equal((await f.broker.run(exec, async () => ({ kind: 'allow' }))).kind, 'allow')
  exec.signal = new AbortController().signal
  const context = f.broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context, exec.signal)
  const permit = await f.coordinator.authorize(mail, context), result = await f.coordinator.submit(mail, permit, exec.signal)
  assert.equal(result.state, 'submitted'); assert.equal(f.sent.length, 1)

  for (const aborted of ['approved', 'dispatch']) {
    const other = await fixture(t), original = new AbortController(), current = new AbortController()
    const pending = { name: 'email_send', arguments: other.raw, signal: original.signal }
    await other.broker.run(pending, async () => ({ kind: 'allow' }))
    if (aborted === 'approved') original.abort(); else current.abort()
    pending.signal = current.signal
    assert.throws(() => other.broker.take(other.raw), { code: 'AUTHORIZATION_REQUIRED' })
    assert.equal(other.sent.length, 0)
  }
})

test('autonomous exact and self modes skip only plugin approval and obey host deny or ask', async t => {
  for (const [to, policy] of [['Alice@example.test', { mode: 'exact-address', addresses: ['Alice@example.test'] }], ['Self@example.test', { mode: 'self-only' }]]) {
    const f = await fixture(t, { to }, { config: { agentSendPolicy: policy }, approval: 'rejected' })
    for (const kind of ['deny', 'ask']) { assert.equal((await f.invoke(async () => ({ kind }))).kind, kind); assert.throws(() => f.broker.take(f.raw), { code: 'AUTHORIZATION_REQUIRED' }) }
    const ready = await f.prepared(), result = await f.coordinator.submit(ready.mail, ready.permit)
    assert.equal(result.state, 'submitted'); assert.equal(f.asks, 0); assert.equal(f.sent.length, 1)
  }
})

test('an observed SMTP authentication failure does not permanently block a newly approved send',async t=>{
 const f=await fixture(t,{}, {capability:{send:{state:'unavailable',source:'observed',reason:'SMTP_AUTH_REJECTED'}}})
 const ready=await f.prepared()
 assert.equal((await f.coordinator.submit(ready.mail,ready.permit)).state,'submitted')
 assert.equal(f.asks,1);assert.equal(f.sent.length,1)
})
test('ordinary authorized unknown-send succeeds, receive-only and unknown API Bcc stop before transport', async t => {
  const normal = await fixture(t), ready = await normal.prepared()
  assert.equal((await normal.coordinator.submit(ready.mail, ready.permit)).state, 'submitted')
  for (const options of [{ config: { mailMode: 'receive-only' } }, { capability: { send: { state: 'receive-only', source: 'observed' } } }, { config: { transport: 'agentmail' }, capability: { bcc: 'unknown' } }]) {
    const f = await fixture(t, { bcc: 'Hidden@example.test' }, options)
    await assert.rejects(f.invoke(), { code: options.config?.transport ? 'BCC_UNSUPPORTED' : 'ACCOUNT_CANNOT_SEND' }); assert.equal(f.sent.length, 0)
  }
})

test('deny in To/Cc/Bcc precedes capability and byte access even for autonomous grants', async t => {
  for (const field of ['to', 'cc', 'bcc']) {
    const f = await fixture(t, { [field]: 'Blocked@example.test', attachments: Object.freeze(['missing']) }, { config: { agentSendPolicy: { mode: 'exact-address', addresses: ['Blocked@example.test', 'Alice@example.test'] } } })
    f.settings.recipientPolicies.set('default', { skipApproval: true, addresses: [], domains: [], denyAddresses: ['Blocked@example.test'] })
    await assert.rejects(f.invoke(), { code: 'recipient-denied' }); assert.deepEqual(f.events, [])
  }
})

test('opaque prepared mail and final sink bind one permit, immutable bytes and original request UUID', async t => {
  const f = await fixture(t, { attachments: Object.freeze(['a.txt']) }); await writeFile(join(f.workspace, 'a.txt'), 'original')
  const ready = await f.prepared()
  for (const forged of [{}, { ...ready.mail }, JSON.parse(JSON.stringify(ready.mail))]) await assert.rejects(f.coordinator.authorize(forged, ready.context), { code: 'AUTHORIZATION_REQUIRED' })
  await assert.rejects(approval.takeOutgoingSendPermit(ready.permit, {}), { code: 'AUTHORIZATION_REQUIRED' })
  // A forged dispatch cannot invalidate another real permit by guessing its identity.
  const permit = await f.coordinator.authorize(ready.mail, ready.context)
  await writeFile(join(f.workspace, 'a.txt'), 'replacement')
  const result = await f.coordinator.submit(ready.mail, permit)
  assert.equal(result.state, 'submitted'); assert.equal(f.sent[0].attachments[0].content.toString(), 'original')
  assert.equal(result.requestId, f.sent[0].requestId); assert.equal(Object.hasOwn(f.raw, 'requestId'), false)
  await assert.rejects(f.coordinator.submit(ready.mail, permit), { code: 'AUTHORIZATION_REQUIRED' }); assert.equal(f.sent.length, 1)
})

test('reservation callback rechecks current capability and policy before any transport bytes', async t => {
  const f = await fixture(t), ready = await f.prepared(), reserve = f.store.withOutgoingReservation.bind(f.store)
  f.store.withOutgoingReservation = (key, hash, action, signal) => reserve(key, hash, async current => { f.capability.send.state = 'receive-only'; return action(current) }, signal)
  const result = await f.coordinator.submit(ready.mail, ready.permit)
  assert.equal(result.state, 'blocked'); assert.equal(result.reason, 'ACCOUNT_CANNOT_SEND'); assert.equal(f.sent.length, 0)
})

test('same UUID and snapshot deduplicate across store instances, changed contents conflict and uncertain never replays', async t => {
  const id = randomUUID(), f = await fixture(t, { requestId: id }), ready = await f.prepared()
  const [a, b] = await Promise.all([f.coordinator.submit(ready.mail, ready.permit), (async () => { const permit = await f.coordinator.authorize(ready.mail, ready.context); return f.coordinator.submit(ready.mail, permit) })()])
  assert.equal(f.sent.length, 1); assert.ok([a.state, b.state].includes('submitted'))
  assert.equal((await f.coordinator.status(id, ready.context)).state, 'submitted')
  const other = new DraftStore(f.home); assert.equal((await other.getOutgoing({ accountIdentity: 'stable-default', requestId: id })).state, 'submitted')
  const unknown = await fixture(t, {}, { transport: async () => { throw new Error('possible commit then disconnect') } }), u = await unknown.prepared()
  assert.equal((await unknown.coordinator.submit(u.mail, u.permit)).state, 'uncertain')
  assert.equal((await unknown.coordinator.submit(u.mail, await unknown.coordinator.authorize(u.mail, u.context))).state, 'uncertain'); assert.equal(unknown.sent.length, 1)
})

test('ten attachment uses and independent body files retain original reader quotas through dispatch', async t => {
  const paths = Array.from({ length: 10 }, (_, i) => 'a' + i)
  const f = await fixture(t, { text: '', textFile: 'body.txt', htmlFile: 'body.html', attachments: Object.freeze(paths) })
  for (const path of paths) await writeFile(join(f.workspace, path), 'a')
  await writeFile(join(f.workspace, 'body.txt'), 'body'); await writeFile(join(f.workspace, 'body.html'), '<p>html</p>')
  f.settings.maxAttachmentBytes = 10
  const ready = await f.prepared(); assert.equal((await f.coordinator.submit(ready.mail, ready.permit)).state, 'submitted')
  assert.equal(f.sent[0].attachments.length, 10); assert.equal(f.sent[0].text, 'body'); assert.equal(f.sent[0].html, '<p>html</p>')
})

test('web preview requires confirmed review bound to carrier, session, nonce, snapshot and a ten-minute lifetime', async t => {
  const f = await fixture(t, {}, { config: { agentSendPolicy: { mode: 'exact-address', addresses: ['Alice@example.test'] } } })
  let carrier = { carrier: {}, session: {} }
  const broker = approval.createWebMailInvocationBroker(() => f.coordinator.plan(f.raw, f.workspace), () => carrier)
  assert.equal((await broker.run({ name: 'email_send', arguments: f.raw }, async () => ({ kind: 'allow' }))).kind, 'allow')
  const context = broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context)
  for (const fake of [undefined, {}, { confirmed: true, source: 'web', nonce: randomUUID() }]) await assert.rejects(f.coordinator.authorize(mail, context, fake), { code: 'AUTHORIZATION_REQUIRED' })
  const preview = await broker.preview(mail, context)
  await assert.rejects(f.coordinator.authorize(mail, context, preview.review), { code: 'AUTHORIZATION_REQUIRED' })
  await assert.rejects(broker.confirm(preview.review, context, 'wrong'), { code: 'AUTHORIZATION_REQUIRED' })
  const original = carrier; carrier = { carrier: {}, session: {} }
  await assert.rejects(broker.confirm(preview.review, context, preview.nonce), { code: 'AUTHORIZATION_REQUIRED' })
  carrier = original
  const confirmed = await broker.confirm(preview.review, context, preview.nonce), permit = await f.coordinator.authorize(mail, context, confirmed)
  await assert.rejects(f.coordinator.authorize(mail, context, confirmed), { code: 'AUTHORIZATION_REQUIRED' })
  assert.equal((await f.coordinator.submit(mail, permit)).state, 'submitted')
  const expire = await broker.preview(mail, context), now = Date.now
  try { Date.now = () => now() + 600_001; await assert.rejects(broker.confirm(expire.review, context, expire.nonce), { code: 'AUTHORIZATION_REQUIRED' }) } finally { Date.now = now }
  assert.equal(f.sent.length, 1)
})

test('schedule confirmation is independent from autonomous policies and serialized source/allowedOnce flags', async t => {
  const f = await fixture(t, { source: 'schedule', allowedOnce: true }, { config: { agentSendPolicy: { mode: 'exact-address', addresses: ['Alice@example.test'] } } })
  let confirmed = false
  const broker = approval.createScheduleMailInvocationBroker(() => f.coordinator.plan(f.raw, f.workspace), () => confirmed)
  await assert.rejects(broker.run({ name: 'email_schedule_submit', arguments: f.raw }, async () => ({ kind: 'allow' })), { code: 'AUTHORIZATION_REQUIRED' })
  assert.throws(() => broker.take(f.raw), { code: 'AUTHORIZATION_REQUIRED' })
  confirmed = true
  assert.equal((await broker.run({ name: 'email_schedule_submit', arguments: f.raw }, async () => ({ kind: 'allow' }))).kind, 'allow')
  const context = broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context), permit = await f.coordinator.authorize(mail, context)
  assert.equal((await f.coordinator.submit(mail, permit)).state, 'submitted'); assert.equal(f.sent.length, 1)
})

test('explicit UUID overrides a separate plan UUID and every malformed explicit UUID fails closed', async t => {
  const requestId = randomUUID(), other = randomUUID(), raw = Object.freeze({ requestId })
  const plan = intent => ({ intent, requestId: other, account: 'a', identityRevision: 'i', policyRevision: 'p', paths: [], allowedDirectories: [] })
  const host = { get: () => ({ request: async () => 'allowed-once' }) }, broker = approval.createMailInvocationBroker(host, () => plan(raw))
  await broker.run({ name: 'email_send', arguments: raw }, async () => ({ kind: 'allow' }))
  assert.equal((await approval.inspectMailInvocation(broker.take(raw))).requestId, requestId)
  for (const requestId of ['', null, 1, 'a-b-c', 'x'.repeat(36)]) {
    const bad = Object.freeze({ requestId }), denial = approval.createMailInvocationBroker(host, () => plan(bad))
    await assert.rejects(denial.run({ name: 'email_send', arguments: bad }, async () => ({ kind: 'allow' })), { code: 'REQUEST_ID_INVALID' })
  }
})

test('permit expires at sixty seconds even within a current ten-minute web review', async t => {
  const f = await fixture(t), carrier = { carrier: {}, session: {} }, broker = approval.createWebMailInvocationBroker(() => f.coordinator.plan(f.raw, f.workspace), () => carrier)
  await broker.run({ name: 'email_send', arguments: f.raw }, async () => ({ kind: 'allow' }))
  const context = broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context), preview = await broker.preview(mail, context)
  const permit = await f.coordinator.authorize(mail, context, await broker.confirm(preview.review, context, preview.nonce)), now = Date.now
  try { Date.now = () => now() + 60_001; await assert.rejects(f.coordinator.submit(mail, permit), { code: 'AUTHORIZATION_REQUIRED' }) } finally { Date.now = now }
  assert.equal(f.sent.length, 0)
})

test('changed content with the same UUID conflicts and status is scoped to current opaque invocation', async t => {
  const id = randomUUID(), f = await fixture(t, { requestId: id }), first = await f.prepared()
  await f.coordinator.submit(first.mail, first.permit)
  const raw = Object.freeze({ ...f.raw, text: 'changed' }), broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, () => f.coordinator.plan(raw, f.workspace))
  await broker.run({ name: 'email_send', arguments: raw }, async () => ({ kind: 'allow' }))
  const context = broker.take(raw), mail = await f.coordinator.prepare(raw, context)
  await assert.rejects(f.coordinator.submit(mail, await f.coordinator.authorize(mail, context)), { code: 'IDEMPOTENCY_CONFLICT' })
  await assert.rejects(f.coordinator.status(id, {}), { code: 'AUTHORIZATION_REQUIRED' }); assert.equal(f.sent.length, 1)
})

test('final sink guard observes changes after reservation guard and private attachment buffers cannot be overwritten', async t => {
  const f = await fixture(t, { attachments: Object.freeze(['a']) }); await writeFile(join(f.workspace, 'a'), 'private')
  const data = await f.prepared()
  // One private read cannot mutate the bytes returned by another snapshot getter.
  const inspected = await approval.inspectPreparedMail(data.mail); inspected.snapshot.attachments[0].content.fill(0)
  const result = await f.coordinator.submit(data.mail, data.permit)
  assert.equal(result.state, 'submitted'); assert.equal(f.sent[0].attachments[0].content.toString(), 'private')
  const late = await fixture(t, {}, { dependencies: { dispatch: async (dispatch, permit, signal) => { late.capability.send.state = 'receive-only'; await approval.takeOutgoingSendPermit(permit, dispatch, signal); throw new Error('network must not run') } } })
  const pending = await late.prepared(), stopped = await late.coordinator.submit(pending.mail, pending.permit)
  assert.equal(stopped.state, 'blocked'); assert.equal(stopped.reason, 'ACCOUNT_CANNOT_SEND'); assert.equal(late.sent.length, 0)
})

test('cancellation after a possible commit is uncertain and duplicate request never invokes transport again', async t => {
  const controller = new AbortController(), f = await fixture(t, {}, { transport: async () => { controller.abort(); throw new Error('disconnect after commit') } }), ready = await f.prepared()
  assert.equal((await f.coordinator.submit(ready.mail, ready.permit, controller.signal)).state, 'uncertain')
  assert.equal((await f.coordinator.submit(ready.mail, await f.coordinator.authorize(ready.mail, ready.context))).state, 'uncertain'); assert.equal(f.sent.length, 1)
})

test('a capability change before submit persists blocked in the reservation instead of escaping without a ledger result', async t => {
  const f = await fixture(t), ready = await f.prepared()
  f.capability.send.state = 'receive-only'
  const result = await f.coordinator.submit(ready.mail, ready.permit)
  assert.equal(result.state, 'blocked'); assert.equal(result.reason, 'ACCOUNT_CANNOT_SEND'); assert.equal(f.sent.length, 0)
  assert.equal((await f.store.getOutgoing({ accountIdentity: 'stable-default', requestId: result.requestId })).state, 'blocked')
})

test('permit expiry during the final precommit guard persists blocked rather than guessing a transport outcome', async t => {
  let advance = false
  const now = Date.now
  const f = await fixture(t, {}, { dependencies: { identity: () => { if (advance) Date.now = () => now() + 60_001; return { accountIdentity: 'stable-default', identityRevision: 'identity-1' } } } })
  const carrier = { carrier: {}, session: {} }, broker = approval.createWebMailInvocationBroker(() => f.coordinator.plan(f.raw, f.workspace), () => carrier)
  await broker.run({ name: 'email_send', arguments: f.raw }, async () => ({ kind: 'allow' }))
  const context = broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context), preview = await broker.preview(mail, context)
  const permit = await f.coordinator.authorize(mail, context, await broker.confirm(preview.review, context, preview.nonce))
  try { advance = true; const result = await f.coordinator.submit(mail, permit); assert.equal(result.state, 'blocked'); assert.equal(result.reason, 'AUTHORIZATION_REQUIRED') } finally { Date.now = now }
  assert.equal(f.sent.length, 0)
})

test('core preserves combined recipient, repeated attachment, API aggregate and active body-file bounds', async t => {
  const tooMany = await fixture(t, { to: Array.from({ length: 99 }, (_, i) => 'a' + i + '@example.test').join(','), cc: 'C@example.test', bcc: 'B@example.test' })
  await assert.rejects(tooMany.invoke(), /100/); assert.equal(tooMany.sent.length, 0)
  const repeated = await fixture(t, { attachments: Object.freeze(Array(11).fill('a')) })
  await assert.rejects(repeated.invoke(), { code: 'FILE_COUNT_LIMIT' }); assert.equal(repeated.sent.length, 0)
  const api = await fixture(t, { attachments: Object.freeze(['a', 'b']) }, { config: { transport: 'agentmail' } })
  await writeFile(join(api.workspace, 'a'), Buffer.alloc(2 * 1024 * 1024)); await writeFile(join(api.workspace, 'b'), Buffer.alloc(2 * 1024 * 1024 + 1))
  await assert.rejects(api.prepared(), { code: 'FILE_TOO_LARGE' }); assert.equal(api.sent.length, 0)
  const body = await fixture(t, { text: '', textFile: 'body' }); await writeFile(join(body.workspace, 'body'), Buffer.alloc(256 * 1024 + 1))
  await assert.rejects(body.prepared(), { code: 'FILE_TOO_LARGE' }); assert.equal(body.sent.length, 0)
  const inline = await fixture(t, { textFile: 'missing-text', htmlFile: 'missing-html', html: '<p>inline</p>' })
  const ready = await inline.prepared(); assert.equal((await inline.coordinator.submit(ready.mail, ready.permit)).state, 'submitted')
})

test('F1: armed permit expiry at final sink entry persists blocked with zero transport', async t => {
  let sinkEntered = false, sinkCalls = 0, snapshotAuthorizationWork = 0, guardCalls = 0, snapshotsReturned = 0, transportCalls = 0
  const now = Date.now
  const f = await fixture(t, {}, { dependencies: {
    resolveIntent: raw => { if (sinkEntered) snapshotAuthorizationWork++; return raw },
    dispatch: async (dispatch, permit, signal) => {
      sinkCalls++
      // The coordinator reached dispatch only after claim, durable reservation, guard and arming.
      const beforeSink = now()
      sinkEntered = true
      Date.now = () => beforeSink + 60_001
      try {
        const snapshot = await approval.takeOutgoingSendPermit(permit, dispatch, signal)
        snapshotsReturned++
        transportCalls++
        return { state: 'submitted', accepted: snapshot.envelope.map(row => row.address), rejected: [], receipt: { messageId: 'must_not_send' } }
      } finally { Date.now = now; sinkEntered = false }
    },
  } })
  // Observe only calls after arming; retain the real final guard and real DraftStore.
  const finalGuard = f.coordinator.finalGuard.bind(f.coordinator)
  f.coordinator.finalGuard = async (...args) => { if (sinkEntered) guardCalls++; return finalGuard(...args) }
  const carrier = { carrier: {}, session: {} }
  const broker = approval.createWebMailInvocationBroker(() => f.coordinator.plan(f.raw, f.workspace), () => carrier)
  await broker.run({ name: 'email_send', arguments: f.raw }, async () => ({ kind: 'allow' }))
  const context = broker.take(f.raw), mail = await f.coordinator.prepare(f.raw, context), preview = await broker.preview(mail, context)
  const permit = await f.coordinator.authorize(mail, context, await broker.confirm(preview.review, context, preview.nonce))
  const result = await f.coordinator.submit(mail, permit)
  const stored = await new DraftStore(f.home).getOutgoing({ accountIdentity: 'stable-default', requestId: result.requestId })
  const unknown = await fixture(t, {}, { transport: async () => { throw new Error('ordinary transport outcome unknown') } })
  const pending = await unknown.prepared(), uncertain = await unknown.coordinator.submit(pending.mail, pending.permit)
  const replay = await unknown.coordinator.submit(pending.mail, await unknown.coordinator.authorize(pending.mail, pending.context))
  t.diagnostic(JSON.stringify({ case: 'F1 armed permit expires at final sink entry', state: result.state, reason: result.reason, persistedState: stored?.state, persistedReason: stored?.reason,
    sinkCalls, snapshotAuthorizationWork, guardCalls, snapshotsReturned, transportCalls, ordinaryTransportState: uncertain.state, ordinaryTransportReplayState: replay.state, ordinaryTransportCalls: unknown.sent.length }))
  assert.equal(uncertain.state, 'uncertain'); assert.equal(uncertain.reason, 'OUTGOING_RESULT_UNKNOWN')
  assert.equal(replay.state, 'uncertain'); assert.equal(unknown.sent.length, 1)
  assert.deepEqual({ sinkCalls, snapshotAuthorizationWork, guardCalls, snapshotsReturned, transportCalls }, { sinkCalls: 1, snapshotAuthorizationWork: 0, guardCalls: 0, snapshotsReturned: 0, transportCalls: 0 })
  assert.deepEqual({ state: result.state, reason: result.reason, persistedState: stored?.state, persistedReason: stored?.reason },
    { state: 'blocked', reason: 'AUTHORIZATION_REQUIRED', persistedState: 'blocked', persistedReason: 'AUTHORIZATION_REQUIRED' })
})
