import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { EmailSettingsBackend, SETTINGS_API_ROUTE } from '../lib/web.js'
import { EmailSettingsSchema, toSettingsBase, toEmailConfig, validateSettingsValue } from '../lib/settings.js'
import { Config } from '../lib/host-config.js'
import { publicSettingsValue, openSettingsValue, sealSettingsText, openSettingsText } from '../lib/settings-secrets.js'
import { parseAccountsYaml, resolveEmailSettings } from '../lib/config.js'
import { createEmailRuntime } from '../lib/runtime.js'
import { evaluateAgentSendPolicy } from '../lib/recipient-policy.js'

const network = { mode: 'proxy', proxyUrl: 'http://fixture:synthetic-nested-secret@127.0.0.1:7897' }
const policy = { mode: 'exact-address', addresses: ['friend@example.test'] }
const roots = [join(tmpdir(), 'synthetic-mail-root')]
function request(body) {
  return new Request('http://127.0.0.1:3080' + SETTINGS_API_ROUTE, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'x-dsh-email-settings': '1', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
function fixture(t, initial = {}, options = {}) {
  let value = { ...EmailSettingsSchema({}), ...initial }, revision = options.revision ?? 0
  const writes = [], entries = []
  const append = options.audit ?? (async row => { entries.push(structuredClone(row)) })
  const commit = async (_ns, next, expected) => {
    if (expected !== revision) throw Object.assign(new Error('settings revision conflict'), { code: 'SETTINGS_CONFLICT' })
    if (options.commit) await options.commit(next)
    if (options.native) for (const key of Object.keys(next)) assert.equal(Config.dict[key]?.meta.volatile, true, key + ' must be editable')
    value = options.native ? { ...value, ...structuredClone(next) } : structuredClone(next)
    writes.push(value); revision++
    return options.receipt
  }
  const ctx = { settings: { writable: true, describe: () => [{ ns: options.native ? 'tool-email' : 'dsh-email', revision, user: value }], ...(options.native ? { update: commit } : { replace: commit }) } }
  const scope = { get: () => value, ...(options.native ? { config: value, namespace: 'tool-email' } : {}) }
  const open = () => new EmailSettingsBackend(ctx, scope, {}, undefined, append)
  return { backend: open(), open, value: () => value, writes, entries, revision: () => revision }
}

// These failures target actual projections, authenticated wire values and publication ordering.
test('new fields survive real schema and row/user projection without inventing defaults', () => {
  const fields = { network, agentSendPolicy: policy, mailMode: 'receive-only', allowedDirectories: roots }
  const base = toSettingsBase(fields)
  assert.deepEqual(base.network, network)
  const draft = EmailSettingsSchema(base)
  assert.deepEqual(toEmailConfig(draft, fields).agentSendPolicy, policy)
  assert.deepEqual(toEmailConfig(draft, null).allowedDirectories, roots)
  assert.equal(toEmailConfig(draft, {}).network, undefined)
  const absent = EmailSettingsSchema({})
  for (const key of Object.keys(fields)) assert.equal(Object.hasOwn(absent, key), false)
})

test('nested proxy URL is sealed on wire, restored on omission and explicitly cleared', () => {
  const wire = publicSettingsValue({ network })
  assert.equal(JSON.stringify(wire).includes('synthetic-nested-secret'), false)
  assert.equal(openSettingsValue(wire).network.proxyUrl, network.proxyUrl)
  assert.deepEqual(openSettingsValue({ network: { mode: 'direct' } }, { network }).network, { ...network, mode: 'direct' })
  assert.deepEqual(openSettingsValue({}, { network }).network, network)
  assert.deepEqual(openSettingsValue({ network: { mode: 'proxy', proxyUrl: '' } }, { network }).network, { mode: 'proxy', proxyUrl: '' })
})

test('first durable audit failure prevents either CAS publication', async t => {
  for (const native of [false, true]) {
    const f = fixture(t, {}, { native, audit: async () => { throw new Error('synthetic audit unavailable') } })
    await assert.rejects(f.backend.save({ ...f.value(), network }, 0), /audit|审计/i)
    assert.equal(f.writes.length, 0)
    await assert.rejects(f.backend.saveRecipientRules('', 0), /audit|审计/i)
    assert.equal(f.writes.length, 0)
  }
})

test('nested references reject wrong-field and previous-process tokens before storage', async t => {
  const foreign = spawnSync(process.execPath, ['--input-type=module', '-e', "import { sealSettingsText } from './lib/settings-secrets.js'; console.log(sealSettingsText('network.proxyUrl', 'http://foreign:secret@127.0.0.1:1'))"], { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env } })
  assert.equal(foreign.status, 0, foreign.stderr)
  for (const proxyUrl of [sealSettingsText('password', network.proxyUrl), foreign.stdout.trim()]) {
    const f = fixture(t)
    await assert.rejects(f.backend.save({ ...f.value(), network: { mode: 'proxy', proxyUrl } }, 0), { code: 'SETTINGS_RELOAD_REQUIRED' })
    assert.equal(f.writes.length, 0)
  }
})

test('saved directories and malformed policy/network inputs fail before audit and publication', async t => {
  for (const patch of [{ allowedDirectories: ['relative/path'] }, { allowedDirectories: ['C:relative'] }, { allowedDirectories: [''] }, { allowedDirectories: [roots[0] + '\nsecret'] }, { network: { mode: 'bogus' } }, { network: { proxyUrl: 7 } }, { agentSendPolicy: { mode: 'all' } }, { mailMode: 'both' }]) {
    const f = fixture(t)
    await assert.rejects(f.backend.save({ ...f.value(), ...patch }, 0))
    assert.equal(f.writes.length, 0); assert.equal(f.entries.length, 0)
  }
  for (const field of ['network: {mode: bogus}', 'agentSendPolicy: {mode: all}', 'mailMode: both']) {
    const f = fixture(t)
    await assert.rejects(f.backend.save({ ...f.value(), accountsYaml: 'work: {provider: qq, user: x@example.test, ' + field + '}\n' }, 0))
    assert.equal(f.writes.length, 0); assert.equal(f.entries.length, 0)
  }
  assert.doesNotThrow(() => validateSettingsValue({ network: { mode: 'direct', proxyUrl: 'unused invalid URL' }, allowedDirectories: roots }))
})

test('legacy and native saves retain omitted new fields and clear only explicit arrays', async t => {
  for (const native of [false, true]) {
    const f = fixture(t, { network, agentSendPolicy: policy, allowedDirectories: roots, mailMode: 'receive-only', proxy: '' }, { native })
    const snapshot = await f.backend.snapshot()
    assert.equal(JSON.stringify(snapshot).includes('synthetic-nested-secret'), false)
    await f.backend.save({ newMailPopup: false }, 0)
    assert.deepEqual(f.value().network, network)
    assert.deepEqual(f.value().agentSendPolicy, policy)
    assert.deepEqual(f.value().allowedDirectories, roots)
    assert.equal(f.value().mailMode, 'receive-only'); assert.equal(f.value().proxy, '')
    await f.backend.save({ allowedDirectories: [] }, 1)
    assert.deepEqual(f.value().allowedDirectories, [])
  }
})

test('normal and fallback account writers retain new fields and explicit legacy empty shielding', async t => {
  const f = fixture(t)
  const card = { name: 'work', provider: 'qq', user: 'work@example.test', network, agentSendPolicy: policy, mailMode: 'receive-only' }
  for (const source of ['# keep this comment\nwork: {provider: qq, user: work@example.test, proxy: ""}\n', 'work: [broken']) {
    const response = await f.backend.fetch(request({ action: 'serializeAccounts', accountsYaml: source, accounts: [card] }))
    assert.equal(response.status, 200)
    const body = (await response.json()).value
    const yaml = openSettingsText('accountsYaml', body.accountsYaml)
    const stored = parseAccountsYaml(yaml).map.work
    assert.deepEqual(stored.network, network); assert.deepEqual(stored.agentSendPolicy, policy)
    assert.equal(stored.mailMode, 'receive-only'); assert.equal(stored.proxy, source.startsWith('#') ? '' : undefined)
    if (source.startsWith('#')) assert.match(yaml, /# keep this comment/)
    const parsed = await (await f.backend.fetch(request({ action: 'parseAccounts', value: { accountsYaml: body.accountsYaml } }))).json()
    const projected = parsed.value.list[0]
    assert.equal(projected.network.mode, 'proxy'); assert.deepEqual(projected.agentSendPolicy, policy)
    assert.equal(projected.mailMode, 'receive-only')
    assert.equal(JSON.stringify(parsed).includes('synthetic-nested-secret'), false)
    const kept = await (await f.backend.fetch(request({ action: 'serializeAccounts', accountsYaml: body.accountsYaml, accounts: [{ name: 'work', provider: 'qq', user: 'work@example.test', network: { mode: 'direct' } }] }))).json()
    const after = parseAccountsYaml(openSettingsText('accountsYaml', kept.value.accountsYaml)).map.work
    assert.deepEqual(after.network, { ...network, mode: 'direct' }); assert.deepEqual(after.agentSendPolicy, policy)
    assert.equal(after.mailMode, 'receive-only'); assert.equal(after.proxy, source.startsWith('#') ? '' : undefined)
  }
})


test('saved directory roots use Windows and POSIX platform semantics', async t => {
  const platforms = [
    [
      "win32",
      {
        "accepted": [
          "C:\\mail-export",
          "D:/mail-export",
          "\\\\server\\share\\mail-export",
          "//server/share/mail-export",
          "C:\\",
          "\\\\server\\share",
          "\\\\server.example\\share\\mail-export",
          "//server/share",
          "\\\\?\\UNC\\server\\share",
          "\\\\?\\UNC\\server\\share\\mail-export",
          "\\\\?\\C:\\mail-export"
        ],
        "rejected": [
          "/mail-export",
          "\\mail-export",
          "//mail-export",
          "\\\\mail-export",
          "C:mail-export",
          "\\\\?\\UNC\\server",
          "\\\\?\\UNC\\server\\",
          "\\\\?\\UNC\\\\share",
          "\\\\.\\pipe\\mail",
          "\\\\.\\C:\\mail-export",
          "\\\\?\\GLOBALROOT\\Device\\mail",
          "\\\\server\\..\\mail-export",
          "\\\\..\\share\\mail-export"
        ]
      }
    ],
    [
      "linux",
      {
        "accepted": [
          "/mail-export",
          "/",
          "//mail-export",
          "C:\\mail-export",
          "\\\\server\\share\\mail-export",
          "C:\\",
          "\\\\server\\share",
          "\\\\server.example\\share\\mail-export",
          "//server/share",
          "\\\\?\\UNC\\server\\share",
          "\\\\?\\UNC\\server\\share\\mail-export",
          "\\\\?\\C:\\mail-export",
          "//./pipe/mail"
        ],
        "rejected": [
          "\\mail-export",
          "C:mail-export",
          "relative/path",
          "\\\\?\\UNC\\server",
          "\\\\?\\UNC\\server\\",
          "\\\\?\\UNC\\\\share",
          "\\\\.\\pipe\\mail",
          "\\\\.\\C:\\mail-export",
          "\\\\?\\GLOBALROOT\\Device\\mail",
          "\\\\server\\..\\mail-export",
          "\\\\..\\share\\mail-export"
        ]
      }
    ]
  ]
  for (const [platform, cases] of platforms) await t.test(platform, () => {
    // A child isolates the simulated runtime platform from backend/fs fixtures.
    const script =
      "import assert from 'node:assert/strict';" +
      "import { validateSettingsValue } from './lib/settings.js';" +
      'Object.defineProperty(process, "platform", { value: ' + JSON.stringify(platform) + ' });' +
      'const cases = ' + JSON.stringify(cases) + ';' +
      'for (const path of cases.accepted) assert.doesNotThrow(() => validateSettingsValue({ allowedDirectories: [path] }), path);' +
      'for (const path of cases.rejected) assert.throws(() => validateSettingsValue({ allowedDirectories: [path] }), /absolute paths/, path);'
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), encoding: 'utf8', env: { ...process.env } })
    assert.equal(child.status, 0, child.stderr || child.stdout)
  })
})

test('saved directories reject incomplete extended UNC and device namespace roots before audit and publication', async t => {
  for (const path of ["\\\\?\\UNC\\server","\\\\.\\pipe\\mail"]) await t.test(path, async t => {
    const f = fixture(t)
    await assert.rejects(f.backend.save({ ...f.value(), allowedDirectories: [path] }, 0), /absolute paths/)
    assert.equal(f.writes.length, 0)
    assert.equal(f.entries.length, 0)
  })
})

test('snapshot cards round-trip long sealed proxy URLs through both account writers', async t => {
  for (const size of [3100, 4096]) {
    const prefix = 'http://fixture:', suffix = '@127.0.0.1:7897'
    const proxyUrl = prefix + 's'.repeat(size - prefix.length - suffix.length) + suffix
    const accountsYaml = 'work: ' + JSON.stringify({ provider: 'qq', user: 'work@example.test', network: { mode: 'proxy', proxyUrl } }) + '\n'
    const f = fixture(t, { accountsYaml })
    const snapshot = await f.backend.snapshot()
    assert.equal(snapshot.accountsDetail.error, undefined)
    const card = snapshot.accountsDetail.list[0]
    assert.equal(openSettingsText('network.proxyUrl', card.network.proxyUrl), proxyUrl)
    assert.ok(card.network.proxyUrl.length > 4096)
    assert.equal(JSON.stringify(snapshot).includes(proxyUrl), false)
    const sealed = sealSettingsText('network.proxyUrl', proxyUrl)
    for (const [writer, source] of [['normal', snapshot.settings.value.accountsYaml], ['fallback', 'work: [broken']]) {
      await t.test(writer + ' ' + size + ' bytes', async () => {
        // Exercise both the untouched snapshot reference and the real module's seal API.
        for (const wireUrl of [card.network.proxyUrl, sealed, proxyUrl]) {
          const response = await f.backend.fetch(request({ action: 'serializeAccounts', accountsYaml: source, accounts: [{ ...card, network: { ...card.network, proxyUrl: wireUrl } }] }))
          const body = await response.json()
          assert.equal(response.status, 200, JSON.stringify(body))
          assert.equal(body.ok, true)
          assert.equal(body.value.commentsDropped, writer === 'fallback' ? true : undefined)
          const yaml = openSettingsText('accountsYaml', body.value.accountsYaml)
          assert.equal(parseAccountsYaml(yaml).map.work.network.proxyUrl, proxyUrl)
          assert.equal(JSON.stringify(body).includes(proxyUrl), false)
          if (writer === 'normal') {
            for (const [network, expected] of [[{ mode: 'direct' }, proxyUrl], [{ mode: 'proxy', proxyUrl: '' }, '']]) {
              const kept = await f.backend.fetch(request({ action: 'serializeAccounts', accountsYaml: body.value.accountsYaml, accounts: [{ ...card, network }] }))
              const keptBody = await kept.json()
              assert.equal(kept.status, 200, JSON.stringify(keptBody))
              assert.deepEqual(parseAccountsYaml(openSettingsText('accountsYaml', keptBody.value.accountsYaml)).map.work.network, { mode: network.mode, proxyUrl: expected })
            }
          }
        }
      })
    }
  }
})

test('both account writers authenticate nested references before plaintext validation', async t => {
  const proxyUrl = 'http://fixture:' + 's'.repeat(3070) + '@127.0.0.1:7897'
  const sealed = sealSettingsText('network.proxyUrl', proxyUrl)
  const damaged = sealed.slice(0, -8) + (sealed.at(-8) === 'A' ? 'B' : 'A') + sealed.slice(-7)
  const invalid = [
    [sealSettingsText('password', proxyUrl), 409, 'settings-reload-required'],
    [damaged, 409, 'settings-reload-required'],
    [7, 400, 'rejected'],
    ['x'.repeat(4097), 400, 'rejected'],
    [sealSettingsText('network.proxyUrl', 'x'.repeat(4097)), 400, 'rejected'],
    ['http://fixture\nsecret@127.0.0.1:7897', 400, 'rejected'],
    [sealSettingsText('network.proxyUrl', 'http://fixture\nsecret@127.0.0.1:7897'), 400, 'rejected'],
  ]
  for (const [writer, source] of [['normal', 'work: {provider: qq, user: work@example.test}\n'], ['fallback', 'work: [broken']]) {
    await t.test(writer, async () => {
      const f = fixture(t)
      for (const [wireUrl, status, code] of invalid) {
        const response = await f.backend.fetch(request({ action: 'serializeAccounts', accountsYaml: source, accounts: [{ name: 'work', provider: 'qq', user: 'work@example.test', network: { mode: 'proxy', proxyUrl: wireUrl } }] }))
        const body = await response.json()
        assert.equal(response.status, status, JSON.stringify(body))
        assert.equal(body.error.code, code)
        assert.equal(body.value, undefined)
      }
      assert.equal(f.writes.length, 0)
      assert.equal(f.entries.length, 0)
    })
  }
})

test('new fields survive native volatile runtime save and reload', async t => {
  const raw = {}, entries = []
  let revision = 0
  const ctx = { fiber: { entry: { options: { id: 'tool-email' } } }, settings: { writable: true, describe: () => [{ ns: 'tool-email', revision }], async update(_ns, section, expected) {
    assert.equal(expected, revision)
    for (const key of Object.keys(section)) assert.equal(Config.dict[key]?.meta.volatile, true, key)
    Object.assign(raw, structuredClone(section)); revision++
  } }, effect() {} }
  const open = () => {
    const runtime = createEmailRuntime(ctx, raw, () => ({ startIdleSweep() {}, dispose() {} }))
    t.after(() => runtime.dispose())
    return new EmailSettingsBackend(ctx, runtime.settingsScope, raw, undefined, async row => { entries.push(row) })
  }
  const first = open(), snap = await first.snapshot()
  await first.save({ ...snap.settings.value, network, agentSendPolicy: policy, allowedDirectories: roots, accountsYaml: 'work: {provider: qq, user: fixture@example.test, network: {mode: direct}, agentSendPolicy: {mode: self-only}, mailMode: receive-only, proxy: ""}\n' }, 0)
  const reloaded = await open().snapshot()
  assert.deepEqual(reloaded.settings.value.allowedDirectories, roots)
  assert.equal(reloaded.accountsDetail.list[0].network.mode, 'direct')
  assert.equal(reloaded.accountsDetail.list[0].agentSendPolicy.mode, 'self-only')
  assert.equal(Config.dict.network.dict.proxyUrl.meta.role, 'secret')
})

test('explicit v2 policies retain legacy denies and migration ordering', async t => {
  const yaml = 'work: {provider: qq, user: me@example.test, password: fixture-only, agentSendPolicy: {mode: exact-address, addresses: [blocked@example.test]}}\n'
  const rules = 'work: {addresses: [old@example.test], domains: [example.test], denyAddresses: [blocked@example.test], denyDomains: [], skipApproval: true}\n'
  const f = fixture(t, { accountsYaml: yaml, trustedRecipientsYaml: rules, sendApproval: false, allowTrustedReply: true })
  await f.backend.save({ ...f.value(), newMailPopup: false, trustedRecipientsYaml: '' }, 0)
  assert.equal(f.value().trustedRecipientsYaml, rules)
  const resolved = resolveEmailSettings(toEmailConfig(f.value(), null)).accounts.get('work')
  assert.equal(resolved.agentSendPolicy.mode, 'exact-address')
  assert.throws(() => evaluateAgentSendPolicy([{ address: 'blocked@example.test', name: '', role: 'to' }], { explicit: resolved.agentSendPolicy, legacySendApproval: false, legacyPolicy: { addresses: [], domains: [], denyAddresses: ['blocked@example.test'], denyDomains: [], skipApproval: true } }))
})

test('one serialized save path orders both entry points and never logs rule or proxy content', async t => {
  const events = [], rows = []
  const f = fixture(t, {}, { audit: async row => { events.push(row.result); rows.push(structuredClone(row)); await Promise.resolve() }, commit: async () => { events.push('publish') } })
  const one = f.backend.save({ ...f.value(), network, allowedDirectories: roots }, 0)
  const two = f.backend.saveRecipientRules('work: {addresses: [friend@example.test]}\n', 1)
  await Promise.all([one, two])
  assert.deepEqual(events, ['pending', 'publish', 'applied', 'pending', 'publish', 'applied'])
  assert.equal(rows.every(row => row.toRevision === null), true)
  for (const forbidden of ['synthetic-nested-secret', 'friend@example.test', roots[0], network.proxyUrl]) assert.equal(JSON.stringify(rows).includes(forbidden), false)
  assert.deepEqual(Object.keys(rows[0]).sort(), ['time', 'actorKind', 'accountId', 'fromRevision', 'toRevision', 'changedFieldNames', 'ruleCounts', 'result'].sort())
  await assert.rejects(f.backend.save({ network: { mode: 'direct' } }, 0), { code: 'SETTINGS_CONFLICT' })
  assert.equal(rows.at(-1).result, 'failed'); assert.equal(f.writes.length, 2)
})

test('unknown publication throw stays pending and post-commit audit failure states possible saved config', async t => {
  const unknown = fixture(t, {}, { commit: async () => { throw new Error('publication outcome unknown') } })
  await assert.rejects(unknown.backend.save({ network }, 0), /unknown/)
  assert.deepEqual(unknown.entries.map(row => row.result), ['pending'])
  const rows = [], f = fixture(t, {}, { audit: async row => { if (row.result === 'applied') throw new Error('terminal fsync failure'); rows.push(row) } })
  await assert.rejects(f.backend.save({ network }, 0), error => error.code === 'SETTINGS_AUDIT_UNRESOLVED' && /saved|已保存/i.test(error.message))
  assert.equal(f.writes.length, 1); assert.deepEqual(rows.map(row => row.result), ['pending'])
})

test('unverified returned or observed revision never becomes an attributable toRevision', async t => {
  const f = fixture(t, {}, { receipt: { revision: 314 } })
  await f.backend.save({ network: { mode: 'direct' } }, 0)
  assert.equal(f.entries.at(-1).result, 'applied'); assert.equal(f.entries.at(-1).toRevision, null)
})

test('persistent writer fixes namespace root and retains unknown pending after restart for all revisions', async t => {
  const home = mkdtempSync(join(tmpdir(), 'email-audit-restart-')), prior = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (prior === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prior; rmSync(home, { recursive: true, force: true }) })
  const root = join(home, 'data', 'dsh-email'); mkdirSync(root, { recursive: true })
  const entry = { time: '2026-12-09T00:00:00.000Z', actorKind: 'web', accountId: null, fromRevision: 5, toRevision: null, changedFieldNames: ['network'], ruleCounts: {}, result: 'pending' }
  const file = join(root, 'policy-audit-dsh-email.jsonl'); writeFileSync(file, JSON.stringify(entry) + '\n')
  for (const revision of [0, 5, 6, 99]) {
    const value = EmailSettingsSchema({ network: { mode: 'direct' } })
    const backend = new EmailSettingsBackend({ settings: { describe: () => [{ ns: 'dsh-email', revision }] } }, { get: () => value }, {})
    await backend.snapshot()
    assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse), [entry])
  }
  let value = EmailSettingsSchema({}), revision = 0
  const ctx = { settings: { describe: () => [{ ns: 'dsh-email', revision }], async replace(_ns, next, expected) { assert.equal(expected, revision); value = next; revision++ } } }
  const a = new EmailSettingsBackend(ctx, { get: () => value }, {}), b = new EmailSettingsBackend(ctx, { get: () => value }, {})
  await Promise.all([a.save({ network: { mode: 'direct' } }, 0), b.saveRecipientRules('', 1)])
  const records = readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(records.map(row => row.result), ['pending', 'pending', 'applied', 'pending', 'applied'])
  assert.equal(readdirSync(root).filter(name => name.endsWith('.lock')).length, 0)
})

test('account capability snapshot uses runtime observations and explicit unlock returns to unknown', async t => {
  const f = fixture(t, { accountsYaml: 'work:\n  user: owner@example.test\n  password: synthetic\n  provider: gmail\n' })
  let resets = 0
  let send = { state: 'receive-only', source: 'observed', reason: 'SMTP_AUTH_REJECTED', checkedAt: '2026-12-10T00:00:00.000Z' }
  f.backend.runtime = { capability(name) { assert.equal(name, 'work'); return { identityRevision: 'fixture', receive: { state: 'ready' }, send, bcc: 'supported' } }, networkFacts() { return [] }, resetCapability(name) { assert.equal(name, 'work'); resets++; send = { state: 'unknown', source: 'config' } } }
  assert.equal((await f.backend.snapshot()).accountsDetail.list[0].capability.send.reason, 'SMTP_AUTH_REJECTED')
  const response = await f.backend.fetch(request({ action: 'resetCapability', account: 'work' }))
  assert.equal(response.status, 200)
  assert.equal(resets, 1)
  assert.equal((await response.json()).value.accountsDetail.list[0].capability.send.state, 'unknown')
  assert.equal((await f.backend.fetch(request({ action: 'resetCapability', account: 'missing' }))).status, 400)
  assert.equal(resets, 1)
})
test('Graph identity diagnostics reach the authenticated settings response without leaking tokens',async t=>{
 const {GraphOAuth,graphOAuth}=await import('../lib/microsoft-graph.js')
 let saved={version:1,accounts:{}}
 const auth=new GraphOAuth({read:()=>structuredClone(saved),write:value=>{saved=value},fetch:async url=>new Response(JSON.stringify(String(url).endsWith('/devicecode')?{device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}:String(url).endsWith('/token')?{access_token:'private-access-fixture',refresh_token:'private-refresh-fixture',scope:'User.Read Mail.Send',expires_in:3600}:{mail:null,userPrincipalName:'opaque@outlook.com'}))})
 t.mock.method(graphOAuth,'start',(...args)=>auth.start(...args))
 t.mock.method(graphOAuth,'poll',(...args)=>auth.poll(...args))
 const f=fixture(t,{accountsYaml:'work: {provider: outlook, user: fixture@outlook.com, clientId: fixture-app, sendTransport: graph, network: {mode: direct}}\n'})
 const start=await (await f.backend.fetch(request({action:'oauthLogin',account:'work',purpose:'graph'}))).json()
 assert.equal(start.ok,true,JSON.stringify(start));assert.equal((start.value??start).status,'pending')
 const result=await f.backend.fetch(request({action:'oauthPoll',account:'work',purpose:'graph'}))
 const body=await result.json()
 assert.equal(body.ok,false,JSON.stringify(body))
 const message=body.message??body.error?.message??body.value?.message
 for(const part of ['fixture@outlook.com','Graph mail：(空)','opaque@outlook.com'])assert.ok(message?.includes(part),JSON.stringify(body))
 assert.doesNotMatch(JSON.stringify(body),/private-access-fixture|private-refresh-fixture/)
 assert.deepEqual(saved.accounts,{})
})
test('Graph external login authorizes through authenticated settings and keeps IMAP mailbox unchanged',async t=>{
 const {GraphOAuth,graphOAuth}=await import('../lib/microsoft-graph.js')
 let saved={version:1,accounts:{}}
 const auth=new GraphOAuth({read:()=>structuredClone(saved),write:value=>{saved=value},fetch:async url=>new Response(JSON.stringify(String(url).endsWith('/devicecode')?{device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}:String(url).endsWith('/token')?{access_token:'private-access-fixture',refresh_token:'private-refresh-fixture',scope:'User.Read Mail.Send',expires_in:3600}:{mail:'login@qq.com',userPrincipalName:'login@qq.com'}))})
 t.mock.method(graphOAuth,'start',(...args)=>auth.start(...args));t.mock.method(graphOAuth,'poll',(...args)=>auth.poll(...args));t.mock.method(graphOAuth,'state',(...args)=>auth.state(...args))
 const f=fixture(t,{accountsYaml:'work: {provider: outlook, user: fixture@outlook.com, clientId: fixture-app, sendTransport: graph, graphLoginUser: login@qq.com}\n'})
 assert.equal((await (await f.backend.fetch(request({action:'oauthLogin',account:'work',purpose:'graph'}))).json()).ok,true)
 const body=await (await f.backend.fetch(request({action:'oauthPoll',account:'work',purpose:'graph'}))).json()
 assert.equal(body.ok,true,JSON.stringify(body));assert.equal((body.value??body).user,'fixture@outlook.com')
 const snap=await (await f.backend.fetch(request())).json(), card=snap.value.accountsDetail.list[0]
 assert.equal(card.graphState,'logged-in');assert.equal(card.user,'fixture@outlook.com');assert.doesNotMatch(JSON.stringify(snap),/private-access-fixture|private-refresh-fixture/)
})
test('Graph login email inherited from row config is visible and explicit clearing restores mailbox identity',async t=>{
 const f=fixture(t,{provider:'outlook',user:'fixture@outlook.com',graphLoginUser:'shared@qq.com',accountsYaml:'work: {provider: outlook, user: fixture@outlook.com}\n'})
 const snap=await (await f.backend.fetch(request())).json()
 assert.equal(snap.value.accountsDetail.list[0].graphLoginUser,'shared@qq.com')
 const serialized=await (await f.backend.fetch(request({action:'serializeAccounts',accountsYaml:f.value().accountsYaml,accounts:[{name:'work',provider:'outlook',user:'fixture@outlook.com',graphLoginUser:''}],defaultAccount:'work'}))).json()
 assert.equal(serialized.ok,true,JSON.stringify(serialized))
 const text=openSettingsText('accountsYaml',serialized.value.accountsYaml)
 const resolved=resolveEmailSettings({provider:'outlook',graphLoginUser:'shared@qq.com',accountsYaml:text}).accounts.get('work')
 assert.equal(resolved.graphLoginUser,undefined)
})
test('Graph login email roundtrips both card writers and remains independent from mailbox',async t=>{
 for(const text of ['work: {provider: outlook, user: fixture@outlook.com, clientId: fixture-app, sendTransport: graph}\n','work: [broken]\n']) {
  const f=fixture(t,{accountsYaml:text})
  const result=await f.backend.fetch(request({action:'serializeAccounts',accountsYaml:text,accounts:[{name:'work',originalName:'work',provider:'outlook',user:'fixture@outlook.com',clientId:'fixture-app',sendTransport:'graph',graphLoginUser:' login@qq.com '}],defaultAccount:'work'}))
  const body=await result.json();assert.equal(body.ok,true,JSON.stringify(body))
  const parsed=parseAccountsYaml(openSettingsText('accountsYaml',body.value.accountsYaml)).map.work
  assert.equal(parsed.graphLoginUser,'login@qq.com');assert.equal(parsed.user,'fixture@outlook.com')
 }
 const base={provider:'outlook',user:'fixture@outlook.com',graphLoginUser:'login@qq.com'}
 assert.equal(toEmailConfig(EmailSettingsSchema(toSettingsBase(base)),base).graphLoginUser,'login@qq.com')
 const f=fixture(t,{accountsYaml:'work: {provider: outlook, user: fixture@outlook.com, graphLoginUser: login@qq.com}\n'})
 const snap=await (await f.backend.fetch(request())).json()
 assert.equal(snap.value.accountsDetail.list[0].graphLoginUser,'login@qq.com')
 await assert.rejects(f.backend.save({...f.value(),accountsYaml:'work: {provider: outlook, user: fixture@outlook.com, graphLoginUser: invalid}\n'},0),/graphLoginUser|登录邮箱/)
})
test('Graph channel survives both card writers and rejects invalid YAML values',async t=>{
 for(const text of ['work: {provider: outlook, user: fixture@outlook.com, clientId: fixture-app, sendTransport: graph}\n','work: [broken]\n']){
  const f=fixture(t,{accountsYaml:text})
  const result=await f.backend.fetch(request({action:'serializeAccounts',accountsYaml:text,accounts:[{name:'work',originalName:'work',provider:'outlook',user:'fixture@outlook.com',clientId:'fixture-app',sendTransport:'graph'}],defaultAccount:'work'}))
  const body=await result.json();assert.equal(body.ok,true,JSON.stringify(body))
  assert.equal(parseAccountsYaml(openSettingsText('accountsYaml',body.value.accountsYaml)).map.work.sendTransport,'graph')
 }
 const f=fixture(t)
 await assert.rejects(f.backend.save({...f.value(),accountsYaml:'work: {provider: outlook, user: fixture@outlook.com, sendTransport: bogus}\n'},0),/sendTransport/)
})

test('local draft capacity validates integer bounds and survives unrelated saves on both hosts', async t => {
  for (const native of [false, true]) {
    const f = fixture(t, {}, { native })
    for (const maxDrafts of [null, '', '120', 0, 1.5, 301]) {
      await assert.rejects(f.backend.save({ maxDrafts }, 0), /草稿数量上限/)
    }
    assert.equal(f.writes.length, 0)
    await f.backend.save({ maxDrafts: 300 }, 0)
    await f.backend.save({ newMailPopup: false }, 1)
    assert.equal(f.value().maxDrafts, 300)
    await f.backend.save({ maxDrafts: 1 }, 2)
    assert.equal(f.value().maxDrafts, 1)
  }
})
