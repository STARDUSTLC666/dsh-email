import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEmailSettings } from '../lib/config.js'
import { resolveNetwork, createNetworkConnector } from '../lib/network.js'
import tls from 'node:tls'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'
import { getEventListeners } from 'node:events'
import { PROVIDER_NAMES, PROVIDER_PRESETS, POP3_PRESETS, BUILTIN_META, builtinTemplate, providerNetworkMode } from '../lib/providers.js'

const badProxy = 'ftp://fixture-user:fixture-secret@poison.invalid:21'
const proxyUrl = 'http://proxy.fixture.test:8080'
const customTarget = { protocol: 'smtp', host: 'smtp.custom.test', port: 465, secure: true }
function account(common = {}, own = {}) {
  const settings = resolveEmailSettings({ ...common, accounts: { fixture: { provider: 'qq', user: 'fixture@example.test', password: 'fixture-only', ...own } } })
  return settings.accounts.get('fixture')
}
const route = (cfg, target = { protocol: 'smtp', ...cfg.smtp }, env = {}) => resolveNetwork(cfg.network, target, env)

// F1: these fail if configuration parses any candidate before target-aware route selection.
for (const provider of ['qq', 'outlook']) {
  test('F1 provider-direct ignores malformed unselected legacy/global candidates: ' + provider, () => {
    const cfg = account({ proxy: badProxy, network: { proxyUrl: badProxy } }, { provider })
    assert.equal(cfg.network.legacyGlobalProxy, badProxy)
    assert.equal(cfg.proxy, badProxy)
    assert.equal(route(cfg).mode, 'direct')
    assert.equal(route(cfg).source, 'provider')
  })
}
for (const [host, env, reason] of [['127.0.0.1', {}, 'loopback-bypass'], ['[::1]', {}, 'loopback-bypass'], ['smtp.custom.test', { NO_PROXY: '.custom.test' }, 'no-proxy-bypass']]) {
  test('F1 auto bypass precedes candidate syntax at the config entry: ' + host, () => {
    const cfg = account({ proxy: badProxy }, { proxy: badProxy, network: { mode: 'auto', proxyUrl: badProxy } })
    assert.equal(cfg.network.legacyAccountProxy, badProxy)
    const selected = route(cfg, { ...customTarget, host }, env)
    assert.equal(selected.mode, 'auto')
    assert.equal(selected.reason, reason)
    assert.equal(selected.proxyUrl, undefined)
  })
}
test('F1 account proxy overrides poisoned shared candidates and provider-direct', () => {
  const cfg = account({ proxy: badProxy, network: { proxyUrl: badProxy } }, { proxy: proxyUrl })
  assert.equal(cfg.network.legacyGlobalProxy, badProxy)
  assert.equal(cfg.network.legacyAccountProxy, proxyUrl)
  assert.equal(route(cfg).source, 'legacy-account')
  assert.equal(route(cfg).mode, 'proxy')
  assert.equal(route(cfg).proxyUrl, proxyUrl + '/')
})
test('F1 selected malformed legacy proxy fails in resolver and never exposes credentials', () => {
  for (const cfg of [account({}, { proxy: badProxy }), account({ proxy: badProxy }, { imap: { host: 'imap.custom.test' }, smtp: { host: customTarget.host } })]) {
    assert.throws(() => route(cfg), error => error.code === 'NETWORK_CONFIG' && !error.message.includes('fixture-user') && !error.message.includes('fixture-secret'))
  }
})
test('F1 empty legacy account value shields shared proxy without deleting the raw source', () => {
  const cfg = account({ proxy: badProxy }, { proxy: '', imap: { host: 'imap.custom.test' }, smtp: { host: customTarget.host } })
  assert.equal(cfg.network.legacyAccountProxy, '')
  assert.equal(cfg.network.legacyGlobalProxy, badProxy)
  const selected = route(cfg)
  assert.equal(selected.mode, 'auto')
  assert.equal(selected.source, 'auto-default')
  assert.equal(selected.proxyUrl, undefined)
})

// F2: intercept the native TLS boundary, so a target.host regression is observable.
// No certificate material is loaded and the injected connector never opens a network socket.
function nativeTlsCapture(t, errorCode) {
  const seen = [], sockets = []
  t.mock.method(tls, 'connect', options => {
    seen.push(options)
    const socket = new Socket()
    sockets.push(socket)
    queueMicrotask(() => {
      if (socket.destroyed) return
      if (errorCode) socket.emit('error', Object.assign(new Error('synthetic certificate failure'), { code: errorCode }))
      else socket.emit('secureConnect')
    })
    return socket
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); for (const socket of sockets) socket.destroy() })
  return { seen, sockets }
}
function tlsCoordinator(t, captured) {
  const raw = []
  t.after(() => { for (const socket of raw) socket.destroy() })
  const socket = async () => { const s = new Socket(); raw.push(s); return s }
  return createNetworkConnector({ env: {}, tcp: socket, tunnel: socket, ready: async () => {} })
}
for (const mode of ['direct', 'proxy']) {
  for (const [host, normalized, servername] of [['smtp.custom.test', 'smtp.custom.test', 'smtp.custom.test'], ['192.0.2.17', '192.0.2.17', undefined], ['[2001:db8::17]', '2001:db8::17', undefined]]) {
    test('F2 native TLS identity retains host and DNS-only SNI: ' + mode + '/' + host, async t => {
      const captured = nativeTlsCapture(t)
      const api = tlsCoordinator(t, captured)
      const ca = Buffer.from('synthetic CA option marker')
      const signal = new AbortController().signal
      const socket = await api.openMailSocket({ accountId: 'fixture', input: { account: { mode, proxyUrl } } }, { ...customTarget, host }, signal, { ca, rejectUnauthorized: true })
      t.after(() => socket.destroy())
      assert.equal(captured.seen.length, 1)
      const options = captured.seen[0]
      assert.equal(options.host, normalized)
      assert.equal(options.servername, servername)
      assert.equal(options.minVersion, 'TLSv1.2')
      assert.equal(options.ca, ca)
      assert.equal(options.rejectUnauthorized, true)
      assert.equal(getEventListeners(signal, 'abort').length, 0)
    })
  }
}
test('F2 native TLS certificate rejection remains terminal with default verification enabled', async t => {
  const captured = nativeTlsCapture(t, 'ERR_TLS_CERT_ALTNAME_INVALID')
  const api = tlsCoordinator(t, captured)
  await assert.rejects(api.openMailSocket({ accountId: 'fixture-cert', input: { account: { mode: 'auto', proxyUrl } } }, customTarget), error => error.diagnostics.attempts.filter(a => a.stage === 'ready').length === 1 && error.diagnostics.attempts.some(a => a.route === 'direct' && a.stage === 'ready' && a.code === 'TLS_CERTIFICATE'))
  assert.equal(captured.seen.length, 1)
  assert.notEqual(captured.seen[0].rejectUnauthorized, false)
  assert.ok(captured.sockets.every(s => s.destroyed))
})

// F3: defaults belong to metadata; exact target matching must consume that source.
const expectedDefaults = { qq: 'direct', exmail: undefined, '163': undefined, '126': undefined, sina: undefined, aliyun: undefined, gmail: 'proxy', outlook: 'direct', icloud: undefined }
for (const [id, mode] of Object.entries(expectedDefaults)) {
  test('F3 canonical metadata/template/default routing: ' + id, () => {
    assert.deepEqual(new Set(PROVIDER_NAMES), new Set(Object.keys(expectedDefaults)))
    assert.equal(BUILTIN_META[id].defaultNetworkMode, mode)
    const template = builtinTemplate(id)
    assert.equal(template.defaultNetworkMode, mode)
    for (const protocol of ['imap', 'smtp', 'pop3']) {
      const endpoint = protocol === 'pop3' ? POP3_PRESETS[id] && { host: POP3_PRESETS[id], port: 995, secure: true } : PROVIDER_PRESETS[id][protocol]
      if (!endpoint) continue
      const target = { protocol, ...endpoint }
      for (const providerId of [id, undefined, 'custom-fixture']) assert.equal(providerNetworkMode(providerId, target), mode)
      assert.equal(providerNetworkMode(id, { ...target, host: endpoint.host.toUpperCase() + '.' }), mode)
      const result = resolveNetwork({ providerId: id, global: { mode: 'proxy', proxyUrl } }, target, {})
      assert.equal(result.mode, mode ?? 'proxy')
      assert.equal(result.source, mode ? 'provider' : 'global-fallback')
    }
  })
}
test('F3 OAuth aliases read matching provider metadata independently of mailbox/provider labels', () => {
  for (const [id, hosts] of [['outlook', ['login.microsoftonline.com', 'login.live.com']], ['gmail', ['accounts.google.com', 'oauth2.googleapis.com']]]) {
    for (const host of hosts) {
      for (const providerId of [id, 'custom-fixture', 'qq', undefined]) {
        assert.equal(providerNetworkMode(providerId, { protocol: 'oauth', host }), BUILTIN_META[id].defaultNetworkMode)
        assert.equal(providerNetworkMode(providerId, { protocol: 'oauth', host: host.toUpperCase() + '.' }), expectedDefaults[id])
      }
      assert.equal(providerNetworkMode(id, { protocol: 'oauth', host: host + '.attacker.test' }), undefined)
      assert.equal(providerNetworkMode(id, { protocol: 'smtp', host }), undefined)
    }
  }
})
test('F3 custom targets and mismatched known providers never receive guessed defaults', () => {
  for (const id of PROVIDER_NAMES) {
    for (const protocol of ['imap', 'smtp', 'pop3', 'oauth', 'agentmail']) {
      assert.equal(providerNetworkMode(id, { protocol, host: 'custom.example.test' }), undefined)
    }
    for (const protocol of ['imap', 'smtp']) {
      const host = PROVIDER_PRESETS[id][protocol].host
      assert.equal(providerNetworkMode(id === 'qq' ? 'gmail' : 'qq', { protocol, host }), undefined)
      assert.equal(providerNetworkMode(id, { protocol, host: host + '.attacker.test' }), undefined)
    }
  }
})
test('F3 mail and OAuth routing derive mode from the same metadata without a second mode table', () => {
  const meta = BUILTIN_META.gmail
  const original = Object.getOwnPropertyDescriptor(meta, 'defaultNetworkMode')
  try {
    Object.defineProperty(meta, 'defaultNetworkMode', { value: 'direct', configurable: true, writable: true, enumerable: true })
    assert.equal(builtinTemplate('gmail').defaultNetworkMode, 'direct')
    for (const [protocol, host] of [['imap', 'imap.gmail.com'], ['smtp', 'smtp.gmail.com'], ['pop3', 'pop.gmail.com'], ['oauth', 'oauth2.googleapis.com'], ['oauth', 'accounts.google.com']]) {
      assert.equal(providerNetworkMode('gmail', { protocol, host }), 'direct')
    }
  } finally {
    if (original) Object.defineProperty(meta, 'defaultNetworkMode', original)
    else delete meta.defaultNetworkMode
  }
})
