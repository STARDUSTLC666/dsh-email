import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, readFile, rename, symlink, rm, open } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as approval from '../lib/approval.js'
let readerModule
try { readerModule = await import('../lib/file-access.js') } catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error }

async function fixture(t, paths, extra = {}, intentExtra = {}) {
  assert.equal(typeof approval.createMailInvocationBroker, 'function', 'host-backed invocation broker is required')
  const home = await mkdtemp(join(tmpdir(), 'email-core-files-')); t.after(() => rm(home, { recursive: true, force: true }))
  const workspace = join(home, 'workspace'); await mkdir(workspace)
  const intent = Object.freeze({ requestId: randomUUID(), to: 'a@example.test', subject: 'fixture', text: 'body', ...intentExtra })
  const plan = { intent, account: 'default', identityRevision: 'identity-1', policyRevision: 'policy-1', paths: paths.map(p => join(workspace, p)), workspace, allowedDirectories: [], autonomous: false, ...extra }
  let asks = 0
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => { asks++; return 'allowed-once' } }) }, async () => plan)
  const exec = { name: 'email_send', arguments: intent }
  await broker.run(exec, async () => ({ kind: 'allow' }))
  return { home, workspace, context: broker.take(intent), broker, intent, plan, asks, exec }
}

test('host denial never mints an invocation and JSON/source flags do not grant file access', async t => {
  const f = await fixture(t, ['a.txt'])
  assert.equal(typeof readerModule?.createScopedFileReader, 'function')
  const reader = readerModule.createScopedFileReader()
  await writeFile(join(f.workspace, 'a.txt'), 'fixture')
  const policy = { workspace: f.workspace, allowedDirectories: [], maxBytes: 20, maxFiles: 10 }
  for (const forged of [{ confirmed: true, source: 'tool' }, JSON.parse(JSON.stringify(f.context))]) await assert.rejects(reader.snapshot(['a.txt'], policy, forged), { code: 'AUTHORIZATION_REQUIRED' })
  const denied = { kind: 'deny', reason: 'host denied' }
  assert.equal(await f.broker.run({ name: 'email_send', arguments: f.intent }, async () => denied), denied)
  assert.throws(() => f.broker.take(f.intent), { code: 'AUTHORIZATION_REQUIRED' })
})

test('scoped snapshots use workspace or explicit roots, preserve bytes/hash and reject root lookalikes', async t => {
  const f = await fixture(t, ['..foo.txt', 'a.txt'])
  assert.equal(typeof readerModule?.createScopedFileReader, 'function')
  await writeFile(join(f.workspace, '..foo.txt'), 'fixture bytes'); await writeFile(join(f.workspace, 'a.txt'), '1234')
  const reader = readerModule.createScopedFileReader(), policy = { workspace: f.workspace, allowedDirectories: [], maxBytes: 17, maxFiles: 10 }
  const files = await reader.snapshot(['..foo.txt', 'a.txt'], policy, f.context)
  assert.equal(files[0].content.toString(), 'fixture bytes'); assert.equal(files[0].sha256, createHash('sha256').update('fixture bytes').digest('hex'))
  await assert.rejects(reader.snapshot(['../outside'], policy, f.context), { code: 'FILE_ACCESS_DENIED' })
  await assert.rejects(reader.snapshot(['a.txt'], { ...policy, allowedDirectories: [f.home] }, f.context), { code: 'AUTHORIZATION_REQUIRED' })
  await assert.rejects(reader.snapshot(['a.txt'], { ...policy, maxBytes: 3 }, f.context), { code: 'FILE_TOO_LARGE' })
  await assert.rejects(reader.snapshot(Array(11).fill('a.txt'), policy, f.context), { code: 'FILE_COUNT_LIMIT' })
})

test('scoped reader detects a swap after stat, reads one handle and closes on error', async t => {
  const f = await fixture(t, ['a.txt']); assert.equal(typeof readerModule?.createScopedFileReader, 'function')
  const path = join(f.workspace, 'a.txt'); await writeFile(path, 'first'); let closes = 0
  const reader = readerModule.createScopedFileReader({ open: async (...args) => { await rename(path, path + '.old'); await writeFile(path, 'other'); const h = await open(...args); return { stat: (...x) => h.stat(...x), read: (...x) => h.read(...x), close: async () => { closes++; await h.close() } } } })
  await assert.rejects(reader.snapshot(['a.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, f.context), { code: 'FILE_CHANGED' })
  assert.equal(closes, 1)
})

test('scoped reader rejects device/ADS, directories and symlink escape and permits no-cwd only explicit absolute roots', async t => {
  const f = await fixture(t, ['a.txt', 'escape/outside.txt', 'directory', 'a.txt:stream', 'CON.txt'])
  assert.equal(typeof readerModule?.createScopedFileReader, 'function')
  await mkdir(join(f.home, 'outside')); await writeFile(join(f.home, 'outside', 'outside.txt'), 'outside'); await mkdir(join(f.workspace, 'directory'))
  await symlink(join(f.home, 'outside'), join(f.workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const reader = readerModule.createScopedFileReader(), policy = { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }
  for (const path of ['escape/outside.txt', 'directory', 'a.txt:stream', 'CON.txt', '\\\\.\\NUL']) await assert.rejects(reader.snapshot([path], policy, f.context))
  const absolute = join(f.workspace, 'a.txt'); await writeFile(absolute, 'explicit')
  const args = Object.freeze({ requestId: randomUUID(), to: 'a@example.test', subject: 'fixture', text: 'body' })
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, async () => ({ ...f.plan, intent: args, workspace: undefined, paths: [absolute], allowedDirectories: [f.workspace] }))
  await broker.run({ name: 'email_send', arguments: args }, async () => ({ kind: 'allow' }))
  const ctx = broker.take(args), noCwd = { allowedDirectories: [f.workspace], maxBytes: 100, maxFiles: 10 }
  assert.equal((await reader.snapshot([absolute], noCwd, ctx))[0].content.toString(), 'explicit')
  await assert.rejects(reader.snapshot(['a.txt'], noCwd, ctx), { code: 'FILE_ACCESS_DENIED' })
})

// Synthetic host fixtures; this is not a DSH runtime approval claim.
test('broker preserves host failures and downstream denial without leaving grants', async t => {
  const f = await fixture(t, ['a.txt'])
  for (const outcome of ['rejected', 'cancelled', 'unavailable']) {
    let called = false
    const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => outcome }) }, async () => f.plan)
    assert.equal((await broker.run(f.exec, async () => { called = true; return { kind: 'allow' } })).kind, 'deny')
    assert.equal(called, false)
    assert.throws(() => broker.take(f.intent), { code: 'AUTHORIZATION_REQUIRED' })
  }
  const failure = new Error('host unavailable')
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => { throw failure } }) }, async () => f.plan)
  await assert.rejects(broker.run(f.exec, async () => ({ kind: 'allow' })), error => error === failure)
  assert.throws(() => broker.take(f.intent), { code: 'AUTHORIZATION_REQUIRED' })
  await f.broker.run(f.exec, async () => ({ kind: 'ask', reason: 'another host gate' }))
  await assert.rejects(approval.inspectMailInvocation(f.context), { code: 'AUTHORIZATION_REQUIRED' })
})

test('invocations expire and bind args, session, account and current policy', async t => {
  for (const change of [f => { f.plan.account = 'other' }, f => { f.plan.policyRevision = 'new-policy' }, f => { f.plan.identityRevision = 'new-identity' }, f => { f.exec.agent = { session: {} } }]) {
    const f = await fixture(t, [])
    change(f)
    await assert.rejects(approval.inspectMailInvocation(f.context), { code: 'AUTHORIZATION_REQUIRED' })
  }
  const f = await fixture(t, [])
  assert.throws(() => f.broker.take(JSON.parse(JSON.stringify(f.intent))), { code: 'AUTHORIZATION_REQUIRED' })
  const now = Date.now(); t.mock.method(Date, 'now', () => now + 60001)
  await assert.rejects(approval.inspectMailInvocation(f.context), { code: 'AUTHORIZATION_REQUIRED' })
})

test('send permits retain snapshot bytes and hashes and consume once', async t => {
  const f = await fixture(t, ['a.txt']); await writeFile(join(f.workspace, 'a.txt'), 'abc')
  const files = await readerModule.createScopedFileReader().snapshot(['a.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, f.context)
  files[0].content.fill(0)
  await assert.rejects(approval.bindSendPermit(f.context, JSON.parse(JSON.stringify(files))), { code: 'AUTHORIZATION_REQUIRED' })
  const permit = await approval.bindSendPermit(f.context, files)
  await assert.rejects(approval.takeSendPermit(JSON.parse(JSON.stringify(permit)), f.context), { code: 'AUTHORIZATION_REQUIRED' })
  await writeFile(join(f.workspace, 'a.txt'), 'changed')
  const bound = await approval.takeSendPermit(permit, f.context)
  assert.equal(bound.files[0].content.toString(), 'abc')
  assert.equal(bound.files[0].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(bound.account, 'default'); assert.equal(bound.requestId, f.intent.requestId)
  await assert.rejects(approval.takeSendPermit(permit, f.context), { code: 'AUTHORIZATION_REQUIRED' })
})

test('body and API quotas apply and the single handle closes on abort and in-read replacement', async t => {
  const body = await fixture(t, ['body.txt'], {}, { text: '', textFile: 'body.txt' })
  await writeFile(join(body.workspace, 'body.txt'), Buffer.alloc(256 * 1024 + 1))
  const policy = { workspace: body.workspace, allowedDirectories: [], maxBytes: 8 * 1024 * 1024, maxFiles: 10 }
  await assert.rejects(readerModule.createScopedFileReader().snapshot(['body.txt'], policy, body.context), { code: 'FILE_TOO_LARGE' })
  const api = await fixture(t, ['a.txt'], { transport: 'agentmail' })
  await writeFile(join(api.workspace, 'a.txt'), Buffer.alloc(4 * 1024 * 1024 + 1))
  await assert.rejects(readerModule.createScopedFileReader().snapshot(['a.txt'], { ...policy, workspace: api.workspace }, api.context), { code: 'FILE_TOO_LARGE' })
  for (const abort of [true, false]) {
    const f = await fixture(t, ['a.txt']), path = join(f.workspace, 'a.txt'); await writeFile(path, 'first')
    const controller = new AbortController(); let closes = 0, opens = 0, changed = false
    const reader = readerModule.createScopedFileReader({ open: async (...args) => {
      opens++; const h = await open(...args)
      return { stat: (...x) => h.stat(...x), close: async () => { closes++; await h.close() }, read: async (...x) => {
        const result = await h.read(...x)
        if (abort) controller.abort(); else if (!changed) { changed = true; await rename(path, path + '.old'); await writeFile(path, 'other') }
        return result
      } }
    } })
    await assert.rejects(reader.snapshot(['a.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, f.context, controller.signal), abort ? { name: 'AbortError' } : { code: 'FILE_CHANGED' })
    assert.equal(opens, 1); assert.equal(closes, 1)
  }
})


test('broker requires frozen arguments and mints only after the host chain succeeds', async t => {
  const f = await fixture(t, [])
  const mutable = { ...f.intent, requestId: randomUUID() }
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, async exec => ({ ...f.plan, intent: exec.arguments }))
  await assert.rejects(broker.run({ name: 'email_send', arguments: mutable }, async () => ({ kind: 'allow' })), { code: 'AUTHORIZATION_REQUIRED' })
  const intent = Object.freeze({ ...mutable })
  await broker.run({ name: 'email_send', arguments: intent }, async () => {
    assert.throws(() => broker.take(intent), { code: 'AUTHORIZATION_REQUIRED' })
    return { kind: 'allow' }
  })
  assert.equal((await approval.inspectMailInvocation(broker.take(intent))).requestId, intent.requestId)
})

test('same-agent session replacement invalidates the invocation', async t => {
  const f = await fixture(t, [])
  const exec = { ...f.exec, agent: { session: { header: { cwd: f.workspace } } } }
  await f.broker.run(exec, async () => ({ kind: 'allow' }))
  const context = f.broker.take(f.intent)
  exec.agent.session = { header: { cwd: f.workspace } }
  await assert.rejects(approval.inspectMailInvocation(context), { code: 'AUTHORIZATION_REQUIRED' })
})

test('reader accepts an explicitly approved linked workspace root', async t => {
  const f = await fixture(t, ['a.txt'])
  await writeFile(join(f.workspace, 'a.txt'), 'linked root bytes')
  const alias = join(f.home, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const plan = { ...f.plan, workspace: alias, paths: [join(alias, 'a.txt')] }
  const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, async () => plan)
  await broker.run(f.exec, async () => ({ kind: 'allow' }))
  const files = await readerModule.createScopedFileReader().snapshot(['a.txt'], { workspace: alias, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, broker.take(f.intent))
  assert.equal(files[0].content.toString(), 'linked root bytes')
})

test('reader rejects an intermediate link that leaves and reenters an approved root', async t => {
  const f = await fixture(t, ['out/back/a.txt'])
  const outside = join(f.home, 'outside')
  await mkdir(outside)
  await writeFile(join(f.workspace, 'a.txt'), 'inside')
  await symlink(f.workspace, join(outside, 'back'), process.platform === 'win32' ? 'junction' : 'dir')
  await symlink(outside, join(f.workspace, 'out'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(readerModule.createScopedFileReader().snapshot(['out/back/a.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, f.context), { code: 'FILE_ACCESS_DENIED' })
})

test('permits require an authentic reader batch and cannot combine snapshots to change the approved batch', async t => {
  const f = await fixture(t, ['a.txt'])
  await writeFile(join(f.workspace, 'a.txt'), 'abc')
  const files = await readerModule.createScopedFileReader().snapshot(['a.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 100, maxFiles: 10 }, f.context)
  for (const forged of [[], [...files], [files[0], files[0]]]) await assert.rejects(approval.bindSendPermit(f.context, forged), { code: 'AUTHORIZATION_REQUIRED' })
  const permit = await approval.bindSendPermit(f.context, files)
  const outcomes = await Promise.allSettled([approval.takeSendPermit(permit, f.context), approval.takeSendPermit(permit, f.context)])
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(outcomes.find(row => row.status === 'rejected').reason.code, 'AUTHORIZATION_REQUIRED')
})

test('AgentMail quota applies to aggregate attachment bytes', async t => {
  const f = await fixture(t, ['a.txt', 'b.txt'], { transport: 'agentmail' })
  const chunk = Buffer.alloc(2 * 1024 * 1024 + 1)
  await writeFile(join(f.workspace, 'a.txt'), chunk)
  await writeFile(join(f.workspace, 'b.txt'), chunk)
  await assert.rejects(readerModule.createScopedFileReader().snapshot(['a.txt', 'b.txt'], { workspace: f.workspace, allowedDirectories: [], maxBytes: 8 * 1024 * 1024, maxFiles: 10 }, f.context), { code: 'FILE_TOO_LARGE' })
})

test('approved attachment uses have independent quotas from body files, aliases and deduplicated snapshots', async t => {
  const ten = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9']
  const cases = [
    { name: 'FILE-001 shared body is charged as an attachment', sizes: { 'body.txt': 262144, 'large.bin': 4194304 }, textFile: 'body.txt', attachments: ['body.txt', 'large.bin'], paths: ['body.txt', 'large.bin'], want: 'FILE_TOO_LARGE' },
    { name: 'relative and absolute attachment aliases retain shared usage', sizes: { 'body.txt': 262144, 'large.bin': 4194304 }, textFile: './body.txt', attachments: ['body.txt', 'large.bin'], absolute: true, paths: ['body.txt', 'large.bin'], want: 'FILE_TOO_LARGE' },
    { name: 'in-root junction attachment alias retains shared usage', sizes: { 'body.txt': 262144, 'large.bin': 4194304 }, textFile: 'body.txt', attachments: ['alias/body.txt', 'large.bin'], junction: true, paths: ['body.txt', 'large.bin'], want: 'FILE_TOO_LARGE' },
    { name: 'body alias still enforces its own 256KiB cap', sizes: { 'body.txt': 262145 }, textFile: 'alias/body.txt', attachments: ['body.txt'], junction: true, paths: ['body.txt'], want: 'FILE_TOO_LARGE' },
    { name: 'deduplicated snapshot charges each repeated attachment use', sizes: { 'body.txt': 262144, 'large.bin': 3932160 }, textFile: 'body.txt', attachments: ['body.txt', './body.txt', 'large.bin'], paths: ['body.txt', 'large.bin'], want: 'FILE_TOO_LARGE' },
    { name: 'repeated attachment uses count even with one snapshot', sizes: { 'body.txt': 1 }, textFile: 'body.txt', attachments: ['body.txt', 'body.txt'], paths: ['body.txt'], maxFiles: 1, want: 'FILE_COUNT_LIMIT' },
    { name: 'ten attachments plus two bodies use independent counts and bytes', sizes: { ...Object.fromEntries(ten.map(path => [path, 10])), 'text.txt': 262144, 'html.txt': 262144 }, textFile: 'text.txt', htmlFile: 'html.txt', attachments: ten, paths: [...ten, 'text.txt', 'html.txt'], maxBytes: 100, wantSizes: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 262144, 262144] },
    { name: 'body bytes do not reduce the four MiB attachment allowance', sizes: { 'body.txt': 262144, 'large.bin': 4194304 }, textFile: 'body.txt', attachments: ['large.bin'], paths: ['body.txt', 'large.bin'], maxBytes: 4194304, wantSizes: [262144, 4194304] },
    { name: 'shared body plus attachment boundary exactly four MiB passes', sizes: { 'body.txt': 262144, 'large.bin': 3932160 }, textFile: 'body.txt', attachments: ['body.txt', 'large.bin'], paths: ['body.txt', 'large.bin'], maxBytes: 4194304, wantSizes: [262144, 3932160] },
    { name: 'repeated snapshots do not multiply the approved use table again', sizes: { 'body.txt': 262144, 'large.bin': 3670016 }, textFile: 'body.txt', attachments: ['body.txt', './body.txt', 'large.bin'], paths: ['body.txt', './body.txt', 'large.bin'], maxBytes: 4194304, wantSizes: [262144, 262144, 3670016] },
    { name: 'configured attachment limit counts repeated shared uses', sizes: { 'body.txt': 262144 }, textFile: 'body.txt', attachments: ['body.txt', 'body.txt'], paths: ['body.txt'], maxBytes: 524287, want: 'FILE_TOO_LARGE' },
    { name: 'bodies each retain 256KiB when attachment byte allowance is zero', sizes: { 'text.txt': 262144, 'html.txt': 262144 }, textFile: 'text.txt', htmlFile: 'html.txt', attachments: [], paths: ['text.txt', 'html.txt'], maxBytes: 0, maxFiles: 1, wantSizes: [262144, 262144] },
    { name: 'inline bodies skip missing overridden body files', sizes: {}, text: 'inline', html: '<p>inline</p>', textFile: 'missing.txt', htmlFile: 'missing.html', attachments: [], paths: ['missing.txt', 'missing.html'], wantSizes: [] },
    { name: 'overridden body file remains readable as an actual attachment', sizes: { 'body.txt': 300000 }, text: 'inline', textFile: 'body.txt', attachments: ['body.txt'], paths: ['body.txt'], maxBytes: 300000, wantSizes: [300000] },
  ]
  const failures = []
  for (const row of cases) {
    const home = await mkdtemp(join(tmpdir(), 'email-quota-uses-')); t.after(() => rm(home, { recursive: true, force: true }))
    const workspace = join(home, 'workspace'); await mkdir(workspace)
    for (const [path, size] of Object.entries(row.sizes)) await writeFile(join(workspace, path), Buffer.alloc(size, 0x62))
    if (row.junction) await symlink(workspace, join(workspace, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    const attachments = Object.freeze(row.attachments.map(path => row.absolute ? join(workspace, path) : path))
    const intent = Object.freeze({ requestId: randomUUID(), to: 'a@example.test', subject: 'quota fixture', text: row.text, html: row.html, textFile: row.textFile, htmlFile: row.htmlFile, attachments })
    const paths = [...new Set([...row.paths, ...attachments, row.textFile, row.htmlFile].filter(Boolean))]
    const plan = { intent, account: 'default', identityRevision: 'identity-1', policyRevision: 'policy-1', transport: 'agentmail', workspace, allowedDirectories: [], paths: paths.map(path => join(workspace, path)) }
    if (row.absolute) plan.paths = [...new Set([...plan.paths, ...attachments])]
    const broker = approval.createMailInvocationBroker({ get: () => ({ request: async () => 'allowed-once' }) }, async () => plan)
    await broker.run({ name: 'email_send', arguments: intent }, async () => ({ kind: 'allow' }))
    let actual = 'ok', message = ''
    try {
      const context = broker.take(intent)
      const files = await readerModule.createScopedFileReader().snapshot(row.paths, { workspace, allowedDirectories: [], maxBytes: row.maxBytes ?? 8388608, maxFiles: row.maxFiles ?? 10 }, context)
      const bound = await approval.takeSendPermit(await approval.bindSendPermit(context, files), context)
      if (row.wantSizes) assert.deepEqual(bound.files.map(file => file.size), row.wantSizes)
    } catch (error) { actual = error.code ?? error.name; message = error.message }
    const want = row.want ?? 'ok'
    t.diagnostic(JSON.stringify({ case: row.name, want, actual, ...(message ? { message } : {}) }))
    if (actual !== want) failures.push({ case: row.name, want, actual, message })
  }
  assert.deepEqual(failures, [], 'approved attachment and body quota boundary failures')
})

test('a persistent approved body junction target change never mints a send permit', async t => {
  const { unlinkSync, symlinkSync } = await import('node:fs')
  const { realpath } = await import('node:fs/promises')
  const bodyPath = 'alias/body.txt', attachmentPath = 'large/body.txt'
  const f = await fixture(t, [bodyPath, attachmentPath], { transport: 'agentmail' }, { text: '', textFile: bodyPath, attachments: Object.freeze([attachmentPath]) })
  await mkdir(join(f.workspace, 'small')); await mkdir(join(f.workspace, 'large'))
  await writeFile(join(f.workspace, 'small', 'body.txt'), Buffer.alloc(1, 0x61))
  await writeFile(join(f.workspace, 'large', 'body.txt'), Buffer.alloc(300000, 0x62))
  const alias = join(f.workspace, 'alias'), linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await symlink(join(f.workspace, 'small'), alias, linkType)
  const before = await realpath(join(f.workspace, bodyPath))
  const signal = new AbortController().signal, nativeCheck = signal.throwIfAborted.bind(signal)
  let checks = 0, swaps = 0
  // Schedule one persistent filesystem change after body-use registration, before reads.
  Object.defineProperty(signal, 'throwIfAborted', { value() {
    nativeCheck()
    if (++checks === 2) {
      unlinkSync(alias); symlinkSync(join(f.workspace, 'large'), alias, linkType); swaps++
    }
  } })
  let actual = 'ok', permitMinted = false, permitAccepted = false, sizes = []
  try {
    const files = await readerModule.createScopedFileReader().snapshot([bodyPath, attachmentPath], { workspace: f.workspace, allowedDirectories: [], maxBytes: 4194304, maxFiles: 10 }, f.context, signal)
    const permit = await approval.bindSendPermit(f.context, files); permitMinted = true
    const bound = await approval.takeSendPermit(permit, f.context); permitAccepted = true
    sizes = bound.files.map(file => file.size)
  } catch (error) { actual = error.code ?? error.name }
  const after = await realpath(join(f.workspace, bodyPath))
  assert.equal(swaps, 1); assert.equal(signal.aborted, false); assert.notEqual(before, after)
  assert.equal(after, await realpath(join(f.workspace, attachmentPath)))
  t.diagnostic(JSON.stringify({ case: 'persistent body alias target change', want: 'FILE_CHANGED or FILE_TOO_LARGE', actual, sizes, bodyLimit: 262144, permitMinted, permitAccepted, swaps }))
  assert.ok(actual === 'FILE_CHANGED' || actual === 'FILE_TOO_LARGE', 'an observed body target change must retain its body quota or report FILE_CHANGED')
  assert.equal(permitMinted, false); assert.equal(permitAccepted, false)
})
