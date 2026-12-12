import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { DraftStore } from '../lib/draft-store.js'

const HASH = 'a'.repeat(64), OTHER_HASH = 'b'.repeat(64)
const DAY = 24 * 60 * 60 * 1000
const fields = { account: 'default', to: 'a@example.invalid', cc: '', subject: 'synthetic', text: 'draft body' }
const key = (requestId = randomUUID(), accountIdentity = 'account:synthetic:one') => ({ accountIdentity, requestId })
const receipt = () => ({ state: 'submitted', accepted: ['a@example.invalid'], rejected: ['b@example.invalid'], receipt: { messageId: '<synthetic@example.invalid>', sentCopy: { status: 'failed', error: 'private detail' } } })
const defer = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-outgoing-ledger-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const store = new DraftStore(home), file = join(store.root, 'drafts-v1.json')
  return { home, store, file, other: new DraftStore(home) }
}
async function document(file) { return JSON.parse(await readFile(file, 'utf8')) }
async function seed(x, outgoing, drafts = []) { await mkdir(x.store.root, { recursive: true }); await writeFile(x.file, JSON.stringify({ version: 1, drafts, outgoing })) }
function record(k, state, at = new Date().toISOString()) {
  return { ...k, intentHash: HASH, state, createdAt: at, updatedAt: at, accepted: state === 'submitted' ? ['a@example.invalid'] : [], rejected: [], ...(state === 'submitted' ? { receipt: { messageId: '<seed@example.invalid>' } } : {}), ...(['blocked', 'failed', 'submitted'].includes(state) ? { terminalAt: at } : {}) }
}
function child(code, args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    proc.stdout.on('data', data => { stdout += data }); proc.stderr.on('data', data => { stderr += data })
    proc.once('error', reject); proc.once('exit', (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr }))
  })
}

test('submitting is durable before callback and a same-hash retry returns the saved partial receipt', async t => {
  const x = await setup(t), k = key(), draft = await x.store.create(fields)
  let calls = 0
  const first = await x.store.withOutgoingReservation(k, HASH, async () => {
    const doc = await document(x.file)
    assert.equal(doc.outgoing[0].state, 'submitting'); assert.equal(doc.outgoing[0].intentHash, HASH)
    calls++; return receipt()
  })
  assert.equal(first.state, 'submitted'); assert.deepEqual(first.accepted, ['a@example.invalid']); assert.deepEqual(first.rejected, ['b@example.invalid'])
  assert.equal(first.receipt.sentCopy.status, 'failed')
  const repeated = await x.other.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })
  assert.deepEqual(repeated, first); assert.equal(calls, 1)
  const doc = await document(x.file)
  assert.equal(doc.version, 1); assert.deepEqual(doc.drafts, [draft]); assert.equal(doc.outgoing.length, 1)
  assert.deepEqual(await x.other.get(draft.id), draft)
})

test('separate stores return live submitting without duplicate callbacks or blocking unrelated draft writes', { timeout: 10000 }, async t => {
  const x = await setup(t), k = key(), entered = defer(), release = defer()
  let calls = 0
  const first = x.store.withOutgoingReservation(k, HASH, async () => { calls++; entered.resolve(); await release.promise; return receipt() })
  await entered.promise
  try {
    assert.equal((await x.other.getOutgoing(k)).state, 'submitting')
    assert.equal((await x.other.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })).state, 'submitting')
    await assert.rejects(x.other.withOutgoingReservation(k, OTHER_HASH, async () => receipt()), { code: 'IDEMPOTENCY_CONFLICT' })
    assert.equal((await x.other.create(fields)).state, 'draft'); assert.equal(calls, 1)
  } finally { release.resolve() }
  assert.equal((await first).state, 'submitted')
})

test('the active request lock excludes a separate process using the same JSON store', { timeout: 10000 }, async t => {
  const x = await setup(t), k = key(), entered = defer(), release = defer()
  const first = x.store.withOutgoingReservation(k, HASH, async () => { entered.resolve(); await release.promise; return receipt() })
  await entered.promise
  try {
    const code = 'const { DraftStore } = await import(process.argv[1]); const s = new DraftStore(process.argv[2]); const r = await s.withOutgoingReservation(JSON.parse(process.argv[3]), process.argv[4], async () => { throw Error("duplicate callback") }); console.log(r.state)'
    const result = await child(code, [new URL('../lib/draft-store.js', import.meta.url).href, x.home, JSON.stringify(k), HASH])
    assert.equal(result.exitCode, 0, result.stderr); assert.equal(result.stdout.trim(), 'submitting')
  } finally { release.resolve() }
  assert.equal((await first).state, 'submitted')
})

test('same ID with a different hash conflicts while separate identities and IDs remain independent', async t => {
  const x = await setup(t), k = key(); let calls = 0
  const submit = async () => { calls++; return receipt() }
  await x.store.withOutgoingReservation(k, HASH, submit)
  await assert.rejects(x.other.withOutgoingReservation(k, OTHER_HASH, submit), { code: 'IDEMPOTENCY_CONFLICT' })
  await x.other.withOutgoingReservation(key(k.requestId, 'account:synthetic:two'), OTHER_HASH, submit)
  await x.other.withOutgoingReservation(key(), HASH, submit)
  assert.equal(calls, 3); assert.equal((await document(x.file)).outgoing.length, 3)
})

test('UUIDs are normalized beyond v4 and caller key mutations cannot change a reservation', async t => {
  const x = await setup(t), original = '01890F21-7B1D-7D63-AFF1-90C3F0800AAA', k = key(original)
  const saved = await x.store.withOutgoingReservation(k, HASH, async () => { k.accountIdentity = 'account:changed'; k.requestId = randomUUID(); return receipt() })
  assert.equal(saved.requestId, original.toLowerCase()); assert.equal(saved.accountIdentity, 'account:synthetic:one')
  assert.equal((await x.other.getOutgoing(key(original.toLowerCase()))).state, 'submitted')
  for (const invalid of [key('not-uuid'), key(randomUUID(), '../private'), key(randomUUID(), 'account' + String.fromCharCode(10) + 'secret')]) {
    await assert.rejects(x.store.withOutgoingReservation(invalid, HASH, async () => receipt()), { code: 'OUTGOING_INVALID' })
  }
  await assert.rejects(x.store.withOutgoingReservation(key(), 'bad-hash', async () => receipt()), { code: 'OUTGOING_INVALID' })
})

test('a reserve writer failure calls transport zero times and leaves no reservation', async t => {
  const x = await setup(t), k = key(); await x.store.create(fields)
  const original = await readFile(x.file, 'utf8'), write = x.store.write; let calls = 0
  x.store.write = async () => { throw Error('synthetic reserve write failure') }
  await assert.rejects(x.store.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() }), /synthetic reserve write failure/)
  x.store.write = write
  assert.equal(calls, 0); assert.equal(await readFile(x.file, 'utf8'), original)
  assert.equal(await x.other.getOutgoing(k), undefined)
  assert.equal((await x.other.withOutgoingReservation(k, HASH, async () => receipt())).state, 'submitted')
})

test('a result writer failure returns uncertain and restart recovery never resends', async t => {
  const x = await setup(t), k = key(), write = x.store.write; let writes = 0, calls = 0
  x.store.write = async function(doc) { if (++writes === 2) throw Error('synthetic result write failure'); return write.call(this, doc) }
  const result = await x.store.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })
  assert.equal(result.state, 'uncertain'); assert.equal(result.reason, 'OUTGOING_RESULT_NOT_SAVED')
  assert.equal((await document(x.file)).outgoing[0].state, 'submitting')
  const restarted = new DraftStore(x.home)
  assert.equal((await restarted.getOutgoing(k)).state, 'uncertain')
  assert.equal((await restarted.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })).state, 'uncertain')
  assert.equal(calls, 1); assert.equal((await document(x.file)).outgoing[0].state, 'uncertain')
})

test('an idle submitting record is atomically recovered as uncertain without a callback', async t => {
  const x = await setup(t), k = key(); await seed(x, [record(k, 'submitting')]); let calls = 0
  const recovered = await x.other.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })
  assert.equal(recovered.state, 'uncertain'); assert.equal(calls, 0)
  assert.equal((await x.store.getOutgoing(k)).state, 'uncertain')
})

test('a killed process leaves submitting and stale-lock recovery never calls transport again', { timeout: 10000 }, async t => {
  const x = await setup(t), k = key()
  const code = 'const { DraftStore } = await import(process.argv[1]); await new DraftStore(process.argv[2]).withOutgoingReservation(JSON.parse(process.argv[3]), process.argv[4], async () => { process.kill(process.pid, "SIGKILL") })'
  const result = await child(code, [new URL('../lib/draft-store.js', import.meta.url).href, x.home, JSON.stringify(k), HASH])
  assert.notEqual(result.exitCode, 0)
  assert.equal((await document(x.file)).outgoing[0].state, 'submitting')
  const locks = (await readdir(x.store.root, { withFileTypes: true })).filter(entry => entry.isDirectory() && entry.name.startsWith('outgoing-') && entry.name.endsWith('.lock'))
  assert.equal(locks.length, 1)
  const expired = new Date(Date.now() - 121000)
  await utimes(join(x.store.root, locks[0].name), expired, expired)
  let calls = 0
  const recovered = await x.other.withOutgoingReservation(k, HASH, async () => { calls++; return receipt() })
  assert.equal(recovered.state, 'uncertain'); assert.equal(calls, 0)
  assert.equal((await x.store.getOutgoing(k)).state, 'uncertain')
})

test('unknown exceptions and missing transport receipts are uncertain and never replayed', async t => {
  const x = await setup(t)
  for (const submit of [async () => { throw Error('connection lost /private/token') }, async () => undefined, async () => ({ state: 'submitted', accepted: [], rejected: [] })]) {
    const k = key(); let calls = 0
    const wrapped = async () => { calls++; return submit() }
    assert.equal((await x.store.withOutgoingReservation(k, HASH, wrapped)).state, 'uncertain')
    assert.equal((await x.other.withOutgoingReservation(k, HASH, wrapped)).state, 'uncertain'); assert.equal(calls, 1)
  }
  assert.equal((await readFile(x.file, 'utf8')).includes('/private/token'), false)
})

test('only explicit reliable precommit completions become failed or blocked', async t => {
  const x = await setup(t)
  for (const state of ['failed', 'blocked']) {
    const k = key()
    assert.equal((await x.store.withOutgoingReservation(k, HASH, async () => ({ state, precommit: true, reason: 'AUTH_REJECTED' }))).state, state)
    assert.equal((await x.other.getOutgoing(k)).reason, 'AUTH_REJECTED')
    const unproven = await x.store.withOutgoingReservation(key(), HASH, async () => ({ state, reason: 'network drop' }))
    assert.equal(unproven.state, 'uncertain')
  }
})

test('cancellation during possible submission persists uncertain using an independent settlement signal', async t => {
  const x = await setup(t), k = key(), controller = new AbortController()
  const saved = await x.store.withOutgoingReservation(k, HASH, async signal => {
    controller.abort(); assert.equal(signal.aborted, true); throw controller.signal.reason
  }, controller.signal)
  assert.equal(saved.state, 'uncertain'); assert.equal((await x.other.getOutgoing(k)).state, 'uncertain')
  const preaborted = new AbortController(); preaborted.abort(); let calls = 0
  await assert.rejects(x.store.withOutgoingReservation(key(), HASH, async () => { calls++; return receipt() }, preaborted.signal))
  assert.equal(calls, 0)
})

test('only bounded receipt metadata is persisted and mutable completion extras never escape', async t => {
  const x = await setup(t), k = key(), complete = receipt()
  Object.assign(complete, { accountIdentity: 'overwritten', requestId: randomUUID(), intentHash: OTHER_HASH, body: 'PRIVATE_BODY', path: '/PRIVATE_PATH', credentials: 'PRIVATE_SECRET' })
  complete.reason = 'https://proxy.invalid/PRIVATE_SECRET'; complete.receipt.response = 'PRIVATE_RESPONSE'
  complete.receipt.body = 'PRIVATE_BODY'; complete.receipt.sentCopy.folder = '/PRIVATE_PATH'
  const saved = await x.store.withOutgoingReservation(k, HASH, async () => complete)
  complete.accepted.push('mutated@example.invalid'); complete.receipt.messageId = '<mutated@example.invalid>'
  const persisted = await x.other.getOutgoing(k), raw = await readFile(x.file, 'utf8')
  assert.equal(saved.intentHash, HASH); assert.equal(persisted.accountIdentity, k.accountIdentity)
  assert.deepEqual(persisted.accepted, ['a@example.invalid']); assert.equal(persisted.receipt.messageId, '<synthetic@example.invalid>')
  assert.deepEqual(persisted.receipt.sentCopy, { status: 'failed' })
  for (const secret of ['PRIVATE_BODY', 'PRIVATE_PATH', 'PRIVATE_SECRET', 'PRIVATE_RESPONSE', 'private detail']) assert.equal(raw.includes(secret), false)
})

test('thirty-day pruning removes only old terminal records and preserves uncertain and submitting', async t => {
  const x = await setup(t), old = new Date(Date.now() - 31 * DAY).toISOString(), recent = new Date(Date.now() - 29 * DAY).toISOString()
  const oldKeys = ['blocked', 'failed', 'submitted'].map(() => key()), uncertain = key(), live = key(), kept = key()
  await seed(x, [...oldKeys.map((k, i) => record(k, ['blocked', 'failed', 'submitted'][i], old)), record(uncertain, 'uncertain', old), record(live, 'submitting', old), record(kept, 'failed', recent)])
  await x.store.withOutgoingReservation(key(), HASH, async () => receipt())
  const rows = (await document(x.file)).outgoing
  assert.equal(rows.length, 4); assert.equal(rows.some(r => oldKeys.some(k => k.requestId === r.requestId)), false)
  assert.equal(rows.find(r => r.requestId === live.requestId).state, 'submitting'); assert.equal(rows.find(r => r.requestId === uncertain.requestId).state, 'uncertain')
  assert.equal(rows.find(r => r.requestId === kept.requestId).state, 'failed')
})

test('ten thousand non-prunable rows block new reservations while existing IDs still work', async t => {
  const x = await setup(t), rows = Array.from({ length: 10000 }, () => record(key(), 'uncertain', new Date(Date.now() - 40 * DAY).toISOString()))
  await seed(x, rows); let calls = 0
  await assert.rejects(x.store.withOutgoingReservation(key(), HASH, async () => { calls++; return receipt() }), { code: 'OUTGOING_LEDGER_FULL' })
  assert.equal((await x.store.withOutgoingReservation(rows[0], HASH, async () => { calls++; return receipt() })).state, 'uncertain')
  assert.equal(calls, 0); assert.equal((await document(x.file)).outgoing.length, 10000)
})

test('prunable terminal rows free ledger capacity without touching existing drafts', async t => {
  const x = await setup(t), draft = await x.store.create(fields), old = new Date(Date.now() - 31 * DAY).toISOString()
  await seed(x, Array.from({ length: 10000 }, () => record(key(), 'failed', old)), [draft])
  assert.equal((await x.store.withOutgoingReservation(key(), HASH, async () => receipt())).state, 'submitted')
  assert.equal((await document(x.file)).outgoing.length, 1); assert.deepEqual(await x.other.get(draft.id), draft)
})

test('legacy draft-only JSON remains readable and later draft writes retain outgoing rows', async t => {
  const x = await setup(t), draft = await x.store.create(fields), legacy = await document(x.file)
  assert.equal(Object.hasOwn(legacy, 'outgoing'), false)
  const k = key(); await x.store.withOutgoingReservation(k, HASH, async () => receipt())
  await x.other.change(draft.id, draft.revision, current => { current.subject = 'changed' })
  assert.equal((await x.store.getOutgoing(k)).state, 'submitted'); assert.equal((await x.store.get(draft.id)).subject, 'changed')
  await x.other.remove(draft.id, draft.revision + 1)
  assert.equal((await x.store.getOutgoing(k)).state, 'submitted'); assert.deepEqual(await x.store.list(), [])
})

test('invalid or duplicate persisted ledger rows fail closed and preserve original bytes', async t => {
  const x = await setup(t), k = key()
  for (const outgoing of [[record(k, 'submitted'), record(k, 'submitted')], [{ ...record(k, 'submitted'), intentHash: 'invalid' }], [{ ...record(k, 'submitted'), body: 'unexpected' }]]) {
    await seed(x, outgoing); const original = await readFile(x.file, 'utf8'); let calls = 0
    await assert.rejects(x.store.withOutgoingReservation(key(), HASH, async () => { calls++; return receipt() }), { code: 'draft-storage' })
    assert.equal(calls, 0); assert.equal(await readFile(x.file, 'utf8'), original)
  }
})
