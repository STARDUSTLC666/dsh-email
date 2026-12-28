import test from 'node:test'
import assert from 'node:assert/strict'
import { ImapFlow } from 'imapflow'
import { EmailPool } from '../lib/mail-client.js'
import { resolveEmailSettings } from '../lib/config.js'
import { imapNetwork, createNetworkConnector } from '../lib/network.js'
import { Socket } from 'node:net'

const proxyUrl = 'http://proxy.fixture.invalid:8080/'
function fixture(t, { code = 'ECONNRESET', auth = false, alternate = true, twice = false } = {}) {
  const settings = resolveEmailSettings({ provider: 'qq', user: 'fixture@example.invalid', password: 'synthetic-password', network: { mode: 'auto', proxyUrl }, imap: { host: 'imap.fixture.invalid', port: 143, secure: false } })
  const events = [], clients = []
  t.mock.method(imapNetwork, 'selectRoute', async (_ctx, _target, _signal, selected) => { events.push('select:' + (selected?.route ?? 'direct')); return selected ?? { route: 'direct', ...(alternate ? { alternateProxyUrl: proxyUrl } : {}) } })
  t.mock.method(ImapFlow.prototype, 'connect', async function () {
    clients.push(this); const route = this.options.proxy ? 'proxy' : 'direct'; events.push('connect:' + route)
    if (clients.length === 1 || twice) { if (auth) await this.authenticate(); throw Object.assign(new Error('synthetic native connect failure'), { code }) }
    this.usable = true; return this
  })
  t.mock.method(ImapFlow.prototype, 'authenticate', async function () { events.push('authenticate'); return true })
  t.mock.method(ImapFlow.prototype, 'close', function () { events.push('close:' + (this.options.proxy ? 'proxy' : 'direct')); this.usable = false })
  t.mock.method(ImapFlow.prototype, 'logout', async function () { this.close() })
  const pool = new EmailPool(settings); t.after(() => pool.dispose())
  return { pool, settings, events, clients }
}

test('fresh IMAP pre-auth network race closes failed client then tries untried proxy once', async t => {
  const f = fixture(t); let business = 0
  assert.equal(await f.pool.withImap('default', null, async () => { business++; return 'done' }), 'done')
  assert.equal(business, 1)
  assert.deepEqual(f.events.slice(0, 5), ['select:direct', 'connect:direct', 'close:direct', 'select:proxy', 'connect:proxy'])
  assert.equal(f.clients.length, 2); assert.notEqual(f.clients[0], f.clients[1])
})

test('fresh IMAP alternate network failure never retries either route again', async t => {
  const f = fixture(t, { twice: true })
  await assert.rejects(f.pool.withImap('default', null, async () => assert.fail('business must not run')))
  assert.equal(f.clients.length, 2)
  assert.deepEqual(f.events.filter(x => x.startsWith('connect:')), ['connect:direct', 'connect:proxy'])
})

for (const code of ['EAUTH', 'ERR_TLS_CERT_ALTNAME_INVALID', 'NETWORK_CONFIG', 'NETWORK_CANCELLED', 'PROTOCOL_REJECTED']) test('fresh IMAP terminal failure never uses alternate: ' + code, async t => {
  const f = fixture(t, { code })
  await assert.rejects(f.pool.withImap('default', null, async () => assert.fail('business must not run')))
  assert.equal(f.clients.length, 1); assert.ok(f.events.includes('close:direct'))
})

test('fresh IMAP connection reset after authenticate starts never falls back', async t => {
  const f = fixture(t, { auth: true })
  await assert.rejects(f.pool.withImap('default', null, async () => assert.fail('business must not run')))
  assert.equal(f.clients.length, 1); assert.ok(f.events.includes('authenticate'))
})

test('fresh IMAP fixed selected route has no alternate', async t => {
  const f = fixture(t, { alternate: false })
  await assert.rejects(f.pool.withImap('default', null, async () => assert.fail('business must not run')))
  assert.equal(f.clients.length, 1)
})

test('withImap business ECONNRESET executes once after connect succeeds', async t => {
  const f = fixture(t); let business = 0
  t.mock.method(ImapFlow.prototype, 'connect', async function () { this.usable = true; f.clients.push(this) })
  await assert.rejects(f.pool.withImap('default', null, async () => { business++; throw Object.assign(new Error('business reset'), { code: 'ECONNRESET' }) }))
  assert.equal(business, 1); assert.equal(f.clients.length, 1)
})

test('only a healthy auto direct selection exposes the untried proxy', async () => {
  const target = { protocol: 'imap', host: 'imap.fixture.invalid', port: 143, secure: false }
  for (const scenario of [{ mode: 'auto', alternate: true }, { mode: 'direct', alternate: false }, { mode: 'proxy', alternate: false }, { mode: 'auto', unhealthy: true, alternate: false }, { mode: 'auto', bypass: true, alternate: false }]) {
    const connector = createNetworkConnector({ env: scenario.bypass ? { NO_PROXY: '.fixture.invalid' } : {}, tcp: async host => { if (scenario.unhealthy && host === 'proxy.fixture.invalid') throw Object.assign(new Error('unhealthy'), { code: 'ECONNREFUSED' }); return new Socket() }, tunnel: async () => new Socket(), ready: async () => {} })
    const opened = await connector.openMailSocketWithRoute({ accountId: 'imap-plan', input: { account: { mode: scenario.mode, proxyUrl } } }, target)
    opened.socket.destroy()
    assert.equal(opened.alternateProxyUrl, scenario.alternate ? proxyUrl : undefined, JSON.stringify(scenario))
  }
})
