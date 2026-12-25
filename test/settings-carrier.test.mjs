import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EmailSettingsBackend, installEmailSettingsWeb, SETTINGS_API_ROUTE, WHALE_API_ROUTE } from '../lib/web.js'
import { EmailSettingsSchema } from '../lib/settings.js'
import { createEmailRuntime } from '../lib/runtime.js'
import { openSettingsText } from '../lib/settings-secrets.js'

const host = '10.0.0.10:3080'
function fixture() {
  let value = EmailSettingsSchema({}), revision = 0, writes = 0
  const ctx = { settings: { writable: true, describe: () => [{ ns: 'dsh-email', revision, user: value }], async replace(_ns, next, expected) {
    assert.equal(expected, revision)
    value = structuredClone(next); revision++; writes++
  } } }
  return { backend: new EmailSettingsBackend(ctx, { get: () => value }, {}), value: () => value, writes: () => writes }
}
function request(method = 'GET', extra = {}, body) {
  return new Request('http://internal' + SETTINGS_API_ROUTE, { method,
    headers: { host, origin: 'http://' + host, 'x-dsh-email-settings': '1', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

test('notification state sees live changes without describing the host or exposing the editor (#81)', async () => {
  let descriptions = 0
  const ctx = { settings: { describe() { descriptions++; return [{ ns: 'dsh-email', revision: 17 }] } } }
  const config = { newMailPopup: false, accounts: {} }
  const scope = { config, get() { throw new Error('notification polling must skip the editor') } }
  const backend = new EmailSettingsBackend(ctx, scope, {}, undefined, async () => {})
  const state = async () => {
    const res = await backend.fetch(request('POST', {}, { action: 'notificationState' }))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const { value } = await res.json()
    assert.deepEqual(Object.keys(value).sort(), ['hasAccounts', 'newMailPopup', 'whale'])
    assert.deepEqual(Object.keys(value.whale).sort(), ['credit', 'skin', 'url'])
    assert.doesNotMatch(JSON.stringify(value), /private-account|secret-password|example\.test/)
    return [value.newMailPopup, value.hasAccounts]
  }
  assert.deepEqual(await state(), [false, false])
  config.accounts['private-account'] = { provider: 'qq', user: 'me@example.test', password: 'secret-password' }
  delete config.newMailPopup
  assert.deepEqual(await state(), [true, true])
  config.accountsYaml = 'bad: ['
  assert.deepEqual(await state(), [true, false])
  config.accountsYaml = 'private-account: {provider: qq, user: me@example.test, password: secret-password}'
  config.newMailPopup = false
  assert.deepEqual(await state(), [false, true])
  assert.equal(descriptions, 0)
  assert.equal((await backend.fetch(request('POST', { origin: 'https://other.test' }, { action: 'notificationState' }))).status, 403)
  scope.get = () => EmailSettingsSchema({ newMailPopup: false, accountsYaml: config.accountsYaml })
  const editor = await (await backend.fetch(request())).json()
  assert.equal(editor.value.settings.revision, 17)
  assert.equal(descriptions, 1)
})

test('native polling with watch uses live references and never describes the host (#81)', async t => {
  let describes = 0, watches = 0
  const value = { provider: 'qq', user: 'me@example.test', password: 'pw', newMailPopup: true }
  const refs = Object.fromEntries(Object.keys(value).map(key => [key, { get: () => value[key] }]))
  const ctx = { settings: { describe() { describes++; return [] } }, effect: fn => fn() }
  const runtime = createEmailRuntime(ctx, refs, () => ({
    startIdleSweep() {}, dispose() {},
    watchApi() { watches++; return { newCount: 0, messages: [] } },
  }))
  t.after(() => runtime.dispose())
  const backend = new EmailSettingsBackend(ctx, runtime.settingsScope, refs)
  backend.watchImpl = runtime.watch
  const post = async action => {
    const response = await backend.fetch(request('POST', {}, { action }))
    assert.equal(response.status, 200)
    return (await response.json()).value
  }
  for (const enabled of [true, true, false, true]) {
    value.newMailPopup = enabled
    const state = await post('notificationState')
    assert.equal(state.newMailPopup, enabled)
    assert.equal(state.hasAccounts, true)
    if (state.newMailPopup) await post('watch')
  }
  assert.equal(watches, 3)
  assert.equal(describes, 0)
})

test('legacy notification state checks scoped accounts and row defaults without a global description', async () => {
  const ctx = { settings: { describe: () => assert.fail('unexpected global settings read') } }
  const saved = { newMailPopup: false }
  const row = { accounts: { default: { provider: 'qq', user: 'me@example.test', password: 'pw' } } }
  const backend = new EmailSettingsBackend(ctx, { get: () => saved }, row)
  const state = async () => (await (await backend.fetch(request('POST', {}, { action: 'notificationState' }))).json()).value
  assert.equal((await state()).newMailPopup, false)
  assert.equal((await state()).hasAccounts, true)
  saved.accountsYaml = 'bad: ['
  assert.equal((await state()).hasAccounts, false)
  saved.accountsYaml = ''
  row.accounts = {}
  assert.equal((await state()).hasAccounts, false)
  saved.user = 'me@example.test'
  assert.equal((await state()).hasAccounts, true)
})

test('authenticated carrier accepts LAN hosts despite internal URL reconstruction and persists a full form', async () => {
  const f = fixture(), value = { ...f.value(), newMailPopup: false, accountsYaml: 'work: {provider: qq, user: ui@example.test, password: fixture-only}\n' }
  const result = await f.backend.fetch(request('POST', {}, { action: 'save', value, expectedRevision: 0 }))
  assert.equal(result.status, 200);assert.equal(result.headers.get('cache-control'), 'no-store')
  const snapshot = (await result.json()).value
  assert.equal(snapshot.accountsDetail.list[0].name, 'work');assert.equal(snapshot.settings.value.newMailPopup, false);assert.equal(f.writes(), 1)
  const loaded = await (await f.backend.fetch(request())).json()
  assert.equal(loaded.value.accountsDetail.list[0].hasPassword, true)
  if (loaded.value.whale.url) assert.equal(loaded.value.whale.url, WHALE_API_ROUTE)
})

for (const headers of [{ origin: 'http://attacker.example' }, { origin: 'null' }, { origin: 'dsh-app://app.evil' }, { 'sec-fetch-site': 'cross-site' }, { 'x-dsh-email-settings': '0' }]) {
  test('carrier rejects a foreign or unmarked request: ' + JSON.stringify(headers), async () => {
    const f = fixture(), result = await f.backend.fetch(request('POST', headers, { action: 'save', value: f.value(), expectedRevision: 0 }))
    assert.equal(result.status, 403);assert.equal(f.writes(), 0)
  })
}
test('carrier supports HTTPS, native desktop and absent Origin with its explicit marker', async () => {
  const f = fixture()
  for (const origin of ['https://' + host, 'dsh-app://app']) assert.equal((await f.backend.fetch(request('GET', { origin }))).status, 200)
  assert.equal((await f.backend.fetch(request('POST', { origin: 'dsh-app://app', 'sec-fetch-site': 'cross-site' }, { action: 'save', value: f.value(), expectedRevision: 0 }))).status, 200)
  assert.equal((await f.backend.fetch(request('POST', { origin: 'dsh-app://app.evil', 'sec-fetch-site': 'cross-site' }, { action: 'save', value: f.value(), expectedRevision: 1 }))).status, 403)
  const req = request();req.headers.delete('origin');assert.equal((await f.backend.fetch(req)).status, 200)
})
test('carrier rejects simple forms, missing markers, invalid methods and oversized saves', async () => {
  const f = fixture(), unmarked = request();unmarked.headers.delete('x-dsh-email-settings')
  assert.equal((await f.backend.fetch(unmarked)).status, 403)
  assert.equal((await f.backend.fetch(request('POST', { 'content-type': 'text/plain' }, {}))).status, 415)
  assert.equal((await f.backend.fetch(request('PUT', {}, {}))).status, 405)
  assert.equal((await f.backend.fetch(request('POST', {}, { action: 'save', value: { accountsYaml: 'x'.repeat(256 * 1024) }, expectedRevision: 0 }))).status, 400)
  assert.equal(f.writes(), 0)
})
test('raw adapters reject loopback and LAN requests before reading settings, bodies or assets', async () => {
  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.168.36.12']) {
    for (const method of ['GET', 'POST']) {
      for (const adapter of ['handle', 'handleAsset']) {
        const f = fixture(), req = Readable.from((async function* () { assert.fail('raw request body must not be read') })())
        f.backend.snapshot = () => assert.fail('raw requests must not read settings')
        req.method = method;req.socket = { remoteAddress };req.url = '/?mood=idle'
        req.headers = { host: 'localhost:3080', 'x-dsh-email-settings': '1', 'x-dsh-authenticated': '1' }
        let status, body
        await f.backend[adapter](req, { setHeader() {}, writeHead(v) { status = v }, end(v) { body = JSON.parse(v) } }, Symbol('DSH authenticated connection'))
        assert.equal(status, 401);assert.equal(body.ok, false);assert.equal(f.writes(), 0)
      }
    }
  }
})
test('aborted carrier requests do not modify settings', async () => {
  const f = fixture(), controller = new AbortController();controller.abort()
  const original = request('POST', {}, { action: 'save', value: f.value(), expectedRevision: 0 }), req = new Request(original, { signal: controller.signal })
  await assert.rejects(f.backend.fetch(req), { name: 'AbortError' });assert.equal(f.writes(), 0)
})
test('settings and static courier routes register only through the authenticated connection service', () => {
  const { backend } = fixture(), carrier = [], raw = []
  const ctx = { inject(deps, cb) { if (deps[0] === 'connection') cb({ connection: { fetch: { register(row) { carrier.push(row) } } } });else cb({ effect(cb) { cb() }, webServer: { register(row) { raw.push(row);return () => {} } } }) } }
  installEmailSettingsWeb(ctx, backend)
  assert.deepEqual(carrier.map(v => [v.path, v.methods]), [[SETTINGS_API_ROUTE, ['GET', 'POST']], [WHALE_API_ROUTE, ['GET']]])
  assert.equal(carrier[0].requestBody, 'buffered');assert.equal(carrier[1].requestBody, 'buffered');assert.equal(raw.length, 0)
})

function mapBackedFixture(overrides = {}) {
  const value = EmailSettingsSchema({})
  const writes = []
  const ctx = { settings: { writable: true, describe: () => [{ ns: 'dsh-email', revision: 0, user: value }], async update(_ns, next, expected) {
    assert.equal(expected, 0); writes.push(structuredClone(next))
  }, async replace(_ns, next) { writes.push(structuredClone(next)) } } }
  const config = { defaultAccount: 'qq', accounts: { qq: { provider: 'qq', user: 'a@example.test', password: 'p1' } }, sendApproval: true, ...overrides }
  return { backend: new EmailSettingsBackend(ctx, { get: () => value, config }, undefined), writes }
}

test('an empty account form never erases mailboxes stored as an accounts map', async () => {
  const f = mapBackedFixture(), value = { ...EmailSettingsSchema({}), accountsYaml: '', saveSent: false, sentFolder: '', newMailPopup: false }
  await f.backend.save(value, 0)
  const section = f.writes[0]
  assert.equal(Object.hasOwn(section, 'accounts'), false)
  assert.equal(Object.hasOwn(section, 'password'), false)
  assert.equal(Object.hasOwn(section, 'accountsYaml'), false)
  assert.equal(Object.hasOwn(section, 'provider'), false)
  assert.equal(Object.hasOwn(section, 'pop3'), false)
  assert.equal(Object.hasOwn(section, 'saveSent'), false)
  assert.equal(Object.hasOwn(section, 'sentFolder'), false)
  assert.equal(section.newMailPopup, false)
})

test('adding a card cannot silently replace configuration-owned accounts', async () => {
  const f = mapBackedFixture(), value = { ...EmailSettingsSchema({}), accountsYaml: 'work: {provider: qq, user: w@example.test, password: p2}\n' }
  await assert.rejects(f.backend.save(value, 0), /accounts map/)
  assert.equal(f.writes.length, 0)
})

test('snapshot explicitly identifies configuration-owned accounts without copying their secrets', async () => {
  const snapshot = await mapBackedFixture().backend.snapshot()
  assert.deepEqual(snapshot.configurationManagedAccounts, ['qq'])
  assert.deepEqual(snapshot.accounts, ['qq'])
  assert.equal(JSON.stringify(snapshot).includes('p1'), false)
})

test('removing the last YAML-owned card still clears a hidden legacy map', async () => {
  const f = mapBackedFixture({ accountsYaml: 'work: {provider: qq, user: w@example.test, password: p2}\n' })
  await f.backend.save({ ...EmailSettingsSchema({}), accountsYaml: '' }, 0)
  assert.deepEqual(f.writes[0].accounts, {})
  assert.equal(f.writes[0].user, '')
})

test('native projected cards remain editable without losing mapped accounts', async () => {
  const value = { ...EmailSettingsSchema({}), accountsYaml: 'qq: {provider: qq, user: a@example.test, password: synthetic-only}\n' }
  const writes = [], config = { accounts: { qq: { provider: 'qq', user: 'a@example.test', password: 'synthetic-only' } }, defaultAccount: 'qq' }
  const backend = new EmailSettingsBackend({ settings: { describe: () => [], update: async (_ns, section) => writes.push(section) } }, { config, get: () => value }, config)
  const snapshot = await backend.snapshot()
  assert.deepEqual(snapshot.configurationManagedAccounts, [])
  assert.equal(openSettingsText('accountsYaml', snapshot.settings.value.accountsYaml), value.accountsYaml)
  await backend.save({ ...snapshot.settings.value, replyLocale: 'en', uiLocale: 'zh' }, 0)
  assert.equal(writes[0].replyLocale, 'en')
  assert.equal(writes[0].uiLocale, 'zh')
  assert.deepEqual(writes[0].accounts, {})
  assert.equal(writes[0].accountsYaml, value.accountsYaml)
})

test('a complete explicit list can migrate an unprojected map but a partial list cannot', async () => {
  const f = mapBackedFixture(), full = 'qq: {provider: qq, user: a@example.test, password: synthetic-only}\nwork: {provider: qq, user: w@example.test, password: synthetic-only}\n'
  await f.backend.save({ ...EmailSettingsSchema({}), accountsYaml: full }, 0)
  assert.deepEqual(f.writes[0].accounts, {})
  assert.equal(f.writes[0].accountsYaml, full)
})
