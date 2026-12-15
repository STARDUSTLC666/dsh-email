import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEmailSettings, serializeAccountsYaml, parseAccountsYaml } from '../lib/config.js'

// These catch wrong routing branches and resource/replay failures, using isolated env/transport seams.
import * as network from '../lib/network.js'
import { Socket } from 'node:net'
import { getEventListeners } from 'node:events'
const mailTarget = { protocol: 'smtp', host: 'smtp.custom.test', port: 465, secure: false }
function resolve(input = {}, target = mailTarget, env = {}) {
  assert.equal(typeof network.resolveNetwork, 'function', 'source-aware resolver is required')
  return network.resolveNetwork(input, target, env)
}
const proxyUrl = 'http://proxy.fixture.test:8080'
const auto = { account: { mode: 'auto', proxyUrl } }
function coordinator(deps) {
  assert.equal(typeof network.createNetworkConnector, 'function', 'budgeted coordinator is required')
  return network.createNetworkConnector({ env: {}, ...deps })
}
function fakeSocket(route, sockets) { const s = new Socket(); s.route = route; sockets.push(s); return s }
function injected(overrides = {}) {
  const events = [], sockets = [], budgets = [], active = new Set()
  let tick = 0, timerSeq = 0
  const deps = {
    now: () => tick,
    setTimer(fn, ms) { const id = ++timerSeq; budgets.push(ms); active.add(id); if (overrides.expire === id) queueMicrotask(() => { if (active.has(id)) { tick += ms; fn() } }); return id },
    clearTimer(id) { active.delete(id) },
    async tcp(host, port) { events.push(['tcp', host, port]); tick += 2; return fakeSocket(host === 'proxy.fixture.test' ? 'health' : 'direct', sockets) },
    async tunnel(url, target) { events.push(['tunnel', target.host]); tick += 3; return fakeSocket('proxy', sockets) },
    async ready(socket) { events.push(['ready', socket.route]); tick += 4; if (socket.route === 'direct' && overrides.directError) throw Object.assign(new Error('private token error detail'), { code: overrides.directError }); if (socket.route === 'proxy' && overrides.proxyError) throw Object.assign(new Error('private proxy detail'), { code: overrides.proxyError }) },
    ...overrides,
  }
  const api = coordinator(deps)
  return { api, events, sockets, budgets, active }
}

test('resolver precedence uses account then legacy then exact provider then explicit global then auto', () => {
  const qq = { ...mailTarget, host: 'smtp.qq.com' }
  const cases = [
    [{ account: { mode: 'direct' }, legacyAccountProxy: proxyUrl, providerId: 'gmail' }, qq, 'direct', 'account'],
    [{ legacyAccountProxy: 'direct', providerId: 'gmail' }, { ...qq, host: 'smtp.gmail.com' }, 'direct', 'legacy-account'],
    [{ legacyAccountProxy: proxyUrl, providerId: 'qq' }, qq, 'proxy', 'legacy-account'],
    [{ providerId: 'qq', global: { mode: 'proxy', proxyUrl } }, qq, 'direct', 'provider'],
    [{ providerId: 'outlook', legacyGlobalProxy: proxyUrl }, { ...qq, host: 'smtp.office365.com' }, 'direct', 'provider'],
    [{ global: { mode: 'direct' } }, mailTarget, 'direct', 'global-fallback'],
    [{ legacyGlobalProxy: proxyUrl }, mailTarget, 'proxy', 'global-fallback'],
    [{ legacyAccountProxy: '', legacyGlobalProxy: proxyUrl }, mailTarget, 'auto', 'auto-default'],
    [{ legacyAccountProxy: '', legacyGlobalProxy: proxyUrl, global: { mode: 'direct' } }, mailTarget, 'direct', 'global-fallback'],
    [{ providerId: 'qq' }, mailTarget, 'auto', 'auto-default'],
    [{}, mailTarget, 'auto', 'auto-default'],
  ]
  for (const [input, target, mode, source] of cases) { const actual = resolve(input, target); assert.equal(actual.mode, mode); assert.equal(actual.source, source) }
})

test('QQ and Microsoft targets stay direct without reading poisoned proxy candidates', () => {
  const env = Object.defineProperty({}, 'HTTPS_PROXY', { get() { throw Error('must not inspect env proxy') } })
  for (const target of [{ protocol: 'imap', host: 'imap.qq.com' }, { protocol: 'smtp', host: 'smtp.office365.com' }, { protocol: 'oauth', host: 'login.microsoftonline.com' }, { protocol: 'oauth', host: 'login.live.com' }]) {
    assert.equal(resolve({ account: { proxyUrl: 'ftp://unused.test' } }, { ...mailTarget, ...target }, env).mode, 'direct')
  }
  assert.equal(resolve({ account: { mode: 'direct', proxyUrl: 'ftp://unused.test' }, legacyAccountProxy: 'garbage://unused' }, mailTarget, env).mode, 'direct')
})

test('Google requires proxy without downgrade and recognizes OAuth hosts independently of mailbox suffixes', () => {
  for (const target of [{ protocol: 'imap', host: 'imap.gmail.com' }, { protocol: 'oauth', host: 'oauth2.googleapis.com' }, { protocol: 'oauth', host: 'accounts.google.com' }]) {
    assert.throws(() => resolve({}, { ...mailTarget, ...target }), e => e.code === 'PROXY_REQUIRED')
    const r = resolve({}, { ...mailTarget, ...target }, { HTTPS_PROXY: proxyUrl }); assert.equal(r.mode, 'proxy'); assert.equal(r.proxySource, 'env')
  }
  const cfg = one({ user: 'fixture@qq.com', password: 'fixture-only', imap: { host: 'imap.custom.test' }, smtp: { host: mailTarget.host } })
  assert.equal(resolve(cfg.network).mode, 'auto')
})

test('proxy candidate priority preserves source and legacy bare auto/proxy hostnames', () => {
  const candidates = { account: { mode: 'proxy', proxyUrl: 'account.test:81' }, legacyAccountProxy: 'legacy.test:82', global: { proxyUrl: 'global.test:83' }, legacyGlobalProxy: 'oldglobal.test:84' }
  const env = { HTTPS_PROXY: 'env.test:85' }
  for (const [input, host, source] of [[candidates, 'account.test', 'account'], [{ ...candidates, account: { mode: 'proxy' } }, 'legacy.test', 'legacy-account'], [{ ...candidates, account: { mode: 'proxy' }, legacyAccountProxy: '' }, 'global.test', 'global'], [{ account: { mode: 'proxy' }, legacyGlobalProxy: 'oldglobal.test:84' }, 'oldglobal.test', 'legacy-global'], [{ account: { mode: 'proxy' } }, 'env.test', 'env']]) {
    const r = resolve(input, mailTarget, env); assert.equal(new URL(r.proxyUrl).hostname, host); assert.equal(r.proxySource, source)
  }
  assert.equal(resolve({ legacyAccountProxy: 'auto' }).proxyUrl, 'http://auto/')
  assert.equal(resolve({ legacyAccountProxy: 'proxy' }).proxyUrl, 'http://proxy/')
  assert.match(resolve({ account: { mode: 'direct' }, legacyAccountProxy: proxyUrl }).reason, /legacy-shadowed/)
  assert.throws(() => resolve({ account: { mode: 'proxy', proxyUrl: 'ftp://bad.test' } }), e => e.code === 'NETWORK_CONFIG')
})

test('only auto applies loopback and NO_PROXY before reading candidates', () => {
  const bad = { HTTPS_PROXY: 'ftp://unused.test', NO_PROXY: '.custom.test:9999' }
  const r = resolve(auto, mailTarget, bad); assert.equal(r.mode, 'auto'); assert.equal(r.reason, 'no-proxy-bypass'); assert.equal(r.proxyUrl, undefined)
  for (const host of ['localhost', 'nested.localhost', '127.0.0.2', '[::1]']) assert.equal(resolve({ account: { mode: 'auto', proxyUrl: 'ftp://unused.test' } }, { ...mailTarget, host }, {}).reason, 'loopback-bypass')
  assert.equal(resolve({ account: { mode: 'proxy', proxyUrl } }, { ...mailTarget, host: 'localhost' }, bad).mode, 'proxy')
})

test('auto probes proxy TCP first, destroys health socket, then tries direct and one healthy proxy', async () => {
  const x = injected({ directError: 'ECONNRESET' })
  const socket = await x.api.openMailSocket({ accountId: 'auto-order', input: auto }, mailTarget)
  assert.equal(socket.route, 'proxy')
  assert.deepEqual(x.events, [['tcp', 'proxy.fixture.test', 8080], ['tcp', mailTarget.host, 465], ['ready', 'direct'], ['tunnel', mailTarget.host], ['ready', 'proxy']])
  assert.deepEqual(x.budgets, [250, 1500, 1500]); assert.equal(x.sockets[0].destroyed, true); assert.equal(x.sockets[1].destroyed, true); assert.equal(x.active.size, 0)
  const [record] = network.recentNetworkRecords('auto-order'); assert.equal(record.actualRoute, 'proxy'); assert.equal(record.fallbackReason, 'ECONNRESET'); assert.equal(record.committed, true); assert.ok(record.totalMs > 0)
  socket.destroy()
})

test('dead proxy health still tries direct and reports both path failures without proxy fallback', async () => {
  const x = injected({ tcp: async () => { throw Object.assign(new Error('not for logs'), { code: 'ECONNREFUSED' }) } })
  await assert.rejects(x.api.openMailSocket({ accountId: 'both-failed', input: auto }, mailTarget), e => {
    assert.equal(e.code, 'NETWORK_FAILED'); assert.deepEqual(e.diagnostics.attempts.map(a => [a.route, a.stage, a.code]), [['proxy', 'health', 'ECONNREFUSED'], ['direct', 'ready', 'ECONNREFUSED']]); return true
  })
  assert.deepEqual(x.budgets, [250, 1500]); assert.equal(x.active.size, 0)
})

test('250ms health deadline cancels a late socket and direct remains usable', async () => {
  let resolveLate
  const late = new Socket()
  const x = injected({ expire: 1, tcp: async host => host === 'proxy.fixture.test' ? new Promise(resolve => { resolveLate = resolve }) : new Socket() })
  const socket = await x.api.openMailSocket({ accountId: 'health-timeout', input: auto }, mailTarget)
  resolveLate(late); await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.destroyed, true); assert.deepEqual(x.budgets, [250, 1500]); assert.equal(x.active.size, 0)
  assert.equal(network.recentNetworkRecords('health-timeout')[0].attempts[0].code, 'NETWORK_TIMEOUT'); socket.destroy()
})

test('direct DNS/TCP/TLS/readiness share one 1500ms deadline before healthy-proxy fallback', async () => {
  const x = injected({ expire: 2, ready: async socket => { if (socket.route === 'direct') return new Promise(() => {}) } })
  const socket = await x.api.openMailSocket({ accountId: 'direct-timeout', input: auto }, mailTarget)
  assert.equal(socket.route, 'proxy'); assert.deepEqual(x.budgets, [250, 1500, 1500]); assert.equal(x.active.size, 0)
  assert.equal(network.recentNetworkRecords('direct-timeout')[0].fallbackReason, 'NETWORK_TIMEOUT'); socket.destroy()
})

test('auto bypass performs no health or alternate and no candidate parsing', async () => {
  const x = injected({ env: { NO_PROXY: '*' } })
  const socket = await x.api.openMailSocket({ accountId: 'bypass', input: { account: { mode: 'auto', proxyUrl: 'ftp://unused.test' } } }, mailTarget)
  assert.deepEqual(x.events.map(e => e[0]), ['tcp', 'ready']); assert.deepEqual(x.budgets, [1500]); socket.destroy()
})

test('certificate/auth/protocol failures never fallback even after healthy proxy', async () => {
  for (const code of ['CERT_HAS_EXPIRED', 'EAUTH', 'PROTOCOL_REJECTED']) {
    const x = injected({ directError: code })
    await assert.rejects(x.api.openMailSocket({ accountId: 'terminal-' + code, input: auto }, mailTarget))
    assert.equal(x.events.some(e => e[0] === 'tunnel'), false); assert.equal(x.active.size, 0)
  }
})

test('explicit proxy has one route and no direct downgrade after tunnel failure', async () => {
  const x = injected({ tunnel: async () => { throw Object.assign(new Error('secret'), { code: 'PROXY_CONNECT_REFUSED' }) } })
  await assert.rejects(x.api.openMailSocket({ accountId: 'proxy-only', input: { account: { mode: 'proxy', proxyUrl } } }, mailTarget))
  assert.deepEqual(x.events, []); assert.deepEqual(x.budgets, [30000])
})

test('cancellation closes pending and late sockets and removes parent listeners/timers', async () => {
  const controller = new AbortController(), late = new Socket()
  let resolveLate
  const x = injected({ tcp: async () => new Promise(resolve => { resolveLate = resolve }) })
  const p = x.api.openMailSocket({ accountId: 'cancelled', input: auto }, mailTarget, controller.signal)
  await new Promise(resolve => setImmediate(resolve)); controller.abort(new Error('private cancellation detail'))
  await assert.rejects(p, e => e.code === 'NETWORK_CANCELLED'); resolveLate(late); await new Promise(resolve => setImmediate(resolve))
  assert.equal(late.destroyed, true); assert.equal(x.active.size, 0); assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('SMTP/HTTP handoff locks route before callback and does not replay an unknown committed outcome', async () => {
  for (const protocol of ['smtp', 'oauth', 'agentmail']) {
    const x = injected(), id = 'commit-' + protocol; let calls = 0
    await assert.rejects(x.api.runConnection({ accountId: id, input: auto }, { ...mailTarget, protocol }, async () => { calls++; throw Object.assign(new Error('post-write reset'), { code: 'ECONNRESET' }) }))
    assert.equal(calls, 1); assert.equal(x.events.some(e => e[0] === 'tunnel'), false); assert.equal(network.recentNetworkRecords(id)[0].committed, true)
  }
})

test('diagnostics redact account/proxy credentials and raw errors, remain immutable, and evict oldest beyond 100', async () => {
  const id = 'private-address@example.test', x = injected()
  for (let i = 0; i < 102; i++) {
    const s = await x.api.openMailSocket({ accountId: id, input: { account: { mode: 'proxy', proxyUrl: 'http://private-user:private-password@proxy.fixture.test:8080' } } }, mailTarget); s.destroy()
  }
  const records = network.recentNetworkRecords(id); assert.equal(records.length, 100); assert.equal(network.recentNetworkRecords().length, 100)
  const text = JSON.stringify(records); for (const value of [id, 'private-user', 'private-password', 'private token error detail']) assert.equal(text.includes(value), false)
  assert.equal(records[0].proxyEndpoint, 'http://proxy.fixture.test:8080'); assert.match(records[0].accountRef, /^[a-f0-9]{24}$/); assert.notEqual(records[0].operationId, records[99].operationId)
  assert.equal(Object.isFrozen(records), true); assert.equal(Object.isFrozen(records[0].attempts), true)
})



import { createServer as localServer, connect as localConnect } from 'node:net'
import { createServer as localTlsServer } from 'node:tls'
import { createTlsFixture } from './tls-fixture.mjs'
async function peer(t, banner, tlsOptions) {
  const sockets = new Set(), received = []
  const accept = socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {})
    socket.on('data', data => received.push(data))
    if (banner !== undefined) { socket.write(banner.slice(0, 2)); setImmediate(() => { if (!socket.destroyed) socket.write(banner.slice(2)) }) }
  }
  const server = tlsOptions ? localTlsServer(tlsOptions, accept) : localServer(accept)
  if (tlsOptions) server.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)) })
  server.on('tlsClientError', () => {})
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) })
  return { server, received, sockets, port: server.address().port }
}
function localTcp(host, port, signal) {
  return new Promise((resolve, reject) => {
    const s = localConnect({ host: host === 'smtp.fixture.test' ? '127.0.0.1' : host, port, signal })
    s.once('error', reject); s.once('connect', () => { s.removeListener('error', reject); s.on('error', () => {}); s.pause(); resolve(s) })
  })
}

test('production anonymous SMTP/IMAP/POP3 greeting parser restores fragmented bytes and sends no credentials', async t => {
  for (const [protocol, banner] of [['smtp', '220-fixture multi\r\n220 fixture ready\r\n'], ['imap', '* OK fixture ready\r\n'], ['pop3', '+OK fixture ready\r\n']]) {
    const p = await peer(t, banner), api = coordinator({})
    const socket = await api.openMailSocket({ accountId: 'greeting-' + protocol, input: { account: { mode: 'direct' } } }, { protocol, host: '127.0.0.1', port: p.port, secure: false })
    assert.equal(socket.isPaused(), true); assert.equal(socket.read().toString(), banner); assert.equal(p.received.length, 0)
    assert.equal(socket.listenerCount('readable'), 0); socket.destroy()
  }
})

test('production TLS readiness honors fixture CA and certificate failure stays terminal', async t => {
  const { cert, key } = createTlsFixture()
  const p = await peer(t, '+OK fixture ready\r\n', { key, cert }), api = coordinator({})
  const target = { protocol: 'pop3', host: '127.0.0.1', port: p.port, secure: true }
  const socket = await api.openMailSocket({ accountId: 'tls-ca', input: { account: { mode: 'direct' } } }, target, undefined, { ca: cert })
  assert.equal(socket.authorized, true); assert.equal(socket.read().toString(), '+OK fixture ready\r\n'); socket.destroy()
  await assert.rejects(api.openMailSocket({ accountId: 'tls-rejected', input: { account: { mode: 'direct' } } }, target), e => e.diagnostics.attempts.at(-1).code === 'TLS_CERTIFICATE')
  assert.equal(network.recentNetworkRecords('tls-rejected')[0].committed, false)
  assert.equal(p.received.length, 0, 'untrusted TLS must fail before any login or application bytes')
})

test('production wrong-SAN TLS is terminal before credentials even with a healthy proxy', async t => {
  const { key, cert } = createTlsFixture()
  const p = await peer(t, '+OK fixture ready\r\n', { key, cert }), health = await peer(t)
  let tunnelAttempts = 0
  const api = coordinator({ tcp: localTcp, tunnel: async () => { tunnelAttempts++; throw new Error('certificate failure must stay terminal') } })
  const target = { protocol: 'pop3', host: 'smtp.fixture.test', port: p.port, secure: true }
  await assert.rejects(
    api.openMailSocket({ accountId: 'tls-wrong-san-terminal', input: { account: { mode: 'auto', proxyUrl: 'http://127.0.0.1:' + health.port } } }, target, undefined, { ca: cert }),
    error => error.diagnostics.attempts.at(-1).code === 'TLS_CERTIFICATE',
  )
  const record = network.recentNetworkRecords('tls-wrong-san-terminal')[0]
  assert.deepEqual(record.attempts.map(attempt => [attempt.route, attempt.stage, attempt.code ?? attempt.status]), [['proxy', 'health', 'ok'], ['direct', 'ready', 'TLS_CERTIFICATE']])
  assert.equal(record.committed, false); assert.equal(record.fallbackReason, undefined); assert.equal(tunnelAttempts, 0)
  assert.equal(p.received.length, 0, 'wrong-SAN TLS must fail before any login or application bytes')
  assert.equal(health.received.length, 0, 'health probe must remain anonymous')
})

test('production anonymous greeting has an actual 1500ms auto deadline and leaves no open peer', async t => {
  const p = await peer(t), api = coordinator({}), controller = new AbortController()
  await assert.rejects(api.openMailSocket({ accountId: 'real-timeout', input: { account: { mode: 'auto' } } }, { protocol: 'smtp', host: '127.0.0.1', port: p.port, secure: false }, controller.signal), e => e.diagnostics.attempts.at(-1).code === 'NETWORK_TIMEOUT')
  const record = network.recentNetworkRecords('real-timeout')[0]
  assert.equal(record.attempts.length, 1); assert.ok(record.attempts[0].ms >= 1400); assert.equal(record.committed, false)
  await new Promise(resolve => setImmediate(resolve)); assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(p.received.length, 0)
})

test('real closed proxy listener and live TCP-only broken tunnel preserve both routes without request data', async t => {
  const targetPeer = await peer(t, '220 fixture ready\r\n')
  const closed = await peer(t)
  const closedPort = closed.port; await new Promise(resolve => closed.server.close(resolve))
  const api = coordinator({ tcp: async (host, port, signal) => {
    if (host === 'smtp.fixture.test') throw Object.assign(new Error('direct fixture offline'), { code: 'ECONNRESET' })
    return localTcp(host, port, signal)
  } })
  await assert.rejects(api.openMailSocket({ accountId: 'closed-listener', input: { account: { mode: 'auto', proxyUrl: 'http://127.0.0.1:' + closedPort } } }, { ...mailTarget, host: 'smtp.fixture.test' }), e => {
    assert.deepEqual(e.diagnostics.attempts.map(a => a.code), ['ECONNREFUSED', 'ECONNRESET']); return true
  })
  const broken = await peer(t)
  const api2 = coordinator({ tcp: async (host, port, signal) => {
    if (host === 'smtp.fixture.test') throw Object.assign(new Error('direct fixture offline'), { code: 'ECONNRESET' })
    return localTcp(host, port, signal)
  } })
  await assert.rejects(api2.openMailSocket({ accountId: 'tcp-alive-tunnel-dead', input: { account: { mode: 'auto', proxyUrl: 'http://127.0.0.1:' + broken.port } } }, { ...mailTarget, host: 'smtp.fixture.test', port: targetPeer.port }), e => {
    assert.deepEqual(e.diagnostics.attempts.map(a => [a.route, a.status]), [['proxy', 'ok'], ['direct', 'failed'], ['proxy', 'failed']]); assert.equal(e.diagnostics.attempts.at(-1).code, 'NETWORK_TIMEOUT'); return true
  })
})

test('cancelling production readiness drops readable listeners and closes the socket before any login', async t => {
  const p = await peer(t), controller = new AbortController(), api = coordinator({})
  const accepted = new Promise(resolve => p.server.once('connection', resolve))
  const pending = api.openMailSocket({ accountId: 'real-cancel', input: { account: { mode: 'auto' } } }, { protocol: 'imap', host: '127.0.0.1', port: p.port, secure: false }, controller.signal)
  await accepted; controller.abort()
  await assert.rejects(pending, e => e.code === 'NETWORK_CANCELLED')
  await new Promise(resolve => setImmediate(resolve)); assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(p.received.length, 0)
})

for (const termination of ['cancellation', 'deadline']) {
  test('auto direct failure then real SOCKS ' + termination + ' closes the pending handshake without late credentials', async t => {
    const p = await peer(t), timers = new Map(), budgets = [], controller = new AbortController()
    let reached, tick = 0
    const held = new Promise(resolve => { reached = resolve })
    p.server.on('connection', socket => socket.once('data', () => reached(socket)))
    const api = coordinator({
      now: () => tick,
      setTimer(callback, ms) { const id = {}; budgets.push(ms); timers.set(id, callback); return id },
      clearTimer(id) { timers.delete(id) },
      tcp: async (host, port, signal) => {
        if (host === 'smtp.fixture.test') throw Object.assign(new Error('synthetic direct failure'), { code: 'ECONNRESET' })
        return localTcp(host, port, signal)
      },
    })
    const id = 'socks-cleanup-' + termination
    const pending = api.openMailSocket({ accountId: id, input: { account: { mode: 'auto', proxyUrl: 'socks5h://synthetic-user:synthetic-pass@127.0.0.1:' + p.port } } }, { ...mailTarget, host: 'smtp.fixture.test' }, controller.signal)
    const rejected = assert.rejects(pending, error => {
      assert.equal(error.code, termination === 'cancellation' ? 'NETWORK_CANCELLED' : 'NETWORK_FAILED')
      assert.deepEqual(error.diagnostics.attempts.map(a => [a.route, a.stage, a.code ?? a.status]), [['proxy', 'health', 'ok'], ['direct', 'ready', 'ECONNRESET'], ['proxy', 'ready', termination === 'cancellation' ? 'NETWORK_CANCELLED' : 'NETWORK_TIMEOUT']])
      assert.equal(error.diagnostics.committed, false)
      return true
    })
    const socket = await held, before = Buffer.concat(p.received)
    assert.deepEqual(budgets, [250, 1500, 1500])
    if (termination === 'cancellation') controller.abort(new Error('synthetic cancellation'))
    else { tick = 1500; assert.equal(timers.size, 1); [...timers.values()][0]() }
    await rejected
    socket.write(Buffer.from([5, 2]), () => {})
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(p.sockets.size, 0, 'the real SOCKS handshake must end with its route budget or cancellation')
    assert.deepEqual(Buffer.concat(p.received), before, 'no authentication may follow a late method-selection reply')
    assert.equal(timers.size, 0)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.equal(network.recentNetworkRecords(id)[0].fallbackReason, 'ECONNRESET')
  })
}

const row = { provider: 'qq', user: 'fixture@example.test', password: 'fixture-only' }
const one = config => { const s = resolveEmailSettings(config); return s.accounts.get(s.defaultAccount) }

test('network migration retains account mode and both legacy sources instead of flattening them', () => {
  const raw = { network: { mode: 'auto', proxyUrl: 'http://global.test:8080' }, proxy: 'http://legacy-global.test:8081', accounts: { work: { ...row, network: { mode: 'direct' }, proxy: 'socks5://legacy-account.test:1080' } } }
  const cfg = one(raw)
  assert.equal(cfg.providerId, 'qq')
  assert.deepEqual(cfg.network, { providerId: 'qq', account: { mode: 'direct' }, legacyAccountProxy: 'socks5://legacy-account.test:1080', global: { mode: 'auto', proxyUrl: 'http://global.test:8080' }, legacyGlobalProxy: 'http://legacy-global.test:8081' })
  assert.equal(cfg.proxy, 'socks5://legacy-account.test:1080')
  assert.equal(raw.accounts.work.proxy, 'socks5://legacy-account.test:1080')
})

test('explicit legacy empty account remains distinguishable from missing for global shielding', () => {
  const empty = one({ proxy: 'global.test:8080', accounts: { work: { ...row, proxy: '' } } })
  const missing = one({ proxy: 'global.test:8080', accounts: { work: row } })
  assert.equal(empty.network?.legacyAccountProxy, '')
  assert.equal(empty.network?.legacyGlobalProxy, 'global.test:8080')
  assert.equal(Object.hasOwn(missing.network ?? {}, 'legacyAccountProxy'), false)
})

test('top-level shorthand remains global fallback rather than an explicit account preference', () => {
  const cfg = one({ ...row, network: { mode: 'auto', proxyUrl: 'proxy.test:80' }, proxy: 'direct' })
  assert.deepEqual(cfg.network, { providerId: 'qq', global: { mode: 'auto', proxyUrl: 'proxy.test:80' }, legacyGlobalProxy: 'direct' })
})

test('AgentMail early resolution carries network context too', () => {
  const cfg = one({ accounts: { api: { provider: 'agentmail-eu', user: 'fixture@agentmail.eu', apiKey: 'fixture-key', network: { mode: 'proxy', proxyUrl: 'proxy.test:8080' } } } })
  assert.equal(cfg.providerId, 'agentmail-eu')
  assert.deepEqual(cfg.network, { providerId: 'agentmail-eu', account: { mode: 'proxy', proxyUrl: 'proxy.test:8080' } })
})

test('invalid new mode is a configuration error even when no connection is opened', () => {
  for (const mode of ['inherit', '', 'DIRECT', false]) assert.throws(() => one({ ...row, network: { mode } }), /network.mode/)
})

test('direct account ignores unused malformed proxy candidates while retaining the legacy value', () => {
  const cfg = one({ accounts: { work: { ...row, network: { mode: 'direct', proxyUrl: 'ftp://unused.test' }, proxy: 'ftp://also-unused.test' } } })
  assert.equal(cfg.network.account.mode, 'direct')
  assert.equal(cfg.proxy, 'ftp://also-unused.test')
})

test('old proxy fields and absent new fields round trip without forced YAML migration', () => {
  const raw = { work: { ...row, proxy: '' }, old: { ...row, proxy: 'auto' }, newer: { ...row, proxy: 'proxy', network: { mode: 'auto' } } }
  const text = serializeAccountsYaml(raw, 'work')
  assert.deepEqual(parseAccountsYaml(text).map, raw)
  const cfg = one({ accountsYaml: text })
  assert.equal(cfg.network?.legacyAccountProxy, '')
  assert.equal(Object.hasOwn(raw.work, 'network'), false)
})
