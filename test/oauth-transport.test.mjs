import test from 'node:test'
import assert from 'node:assert/strict'
import { GoogleOAuth, GOOGLE_TOKEN_URL, GOOGLE_MAIL_SCOPE } from '../lib/google-oauth.js'
import { MicrosoftBrowserOAuth } from '../lib/microsoft-browser-oauth.js'
import { startHttpProxy } from './helpers/proxy-peer.mjs'
import { recentNetworkRecords } from '../lib/network.js'

const json = doc => new Response(JSON.stringify(doc), { headers: { 'content-type': 'application/json' } })
const callback = start => { const auth = new URL(start.url); const url = new URL(auth.searchParams.get('redirect_uri')); url.searchParams.set('state', auth.searchParams.get('state')); url.searchParams.set('code', 'synthetic-code'); return url.href }
const googleCfg = { user: 'fixture@gmail.com', clientId: '123-fixture.apps.googleusercontent.com', oauthProvider: 'google' }

test('Microsoft mailbox verification uses the same account route selector as IMAP', async t => {
  const proxy = await startHttpProxy({ status: 407 }); t.after(() => proxy.close())
  const { ImapFlow } = await import('imapflow')
  t.mock.method(ImapFlow.prototype, 'connect', async () => { throw new Error('local preflight guard') })
  const { verifyMicrosoftMailbox } = await import('../lib/microsoft-mailbox.js')
  await assert.rejects(verifyMicrosoftMailbox('fixture@outlook.com', 'synthetic-token', 'direct', undefined,
    { accountId: 'ms-mailbox-route', input: { account: { mode: 'proxy', proxyUrl: proxy.url } } }))
  assert.deepEqual(proxy.seen.map(row => [row.method, row.target]), [['CONNECT', 'outlook.office365.com:993']])
})


test('Google default exchange uses its copied account network instead of legacy proxy', async t => {
  const selected = await startHttpProxy({ status: 407 }), legacy = await startHttpProxy({ status: 407 })
  t.after(() => selected.close()); t.after(() => legacy.close())
  const cfg = { ...googleCfg, proxy: legacy.url, network: { account: { mode: 'proxy', proxyUrl: selected.url } } }
  const auth = new GoogleOAuth({ read: () => ({ version: 1, accounts: {} }), write: () => assert.fail('rejected proxy must not persist') })
  t.after(() => auth.dispose())
  const start = await auth.start('google-snapshot-route', cfg)
  cfg.network.account.proxyUrl = legacy.url
  const result = await auth.submitCallback('google-snapshot-route', cfg, callback(start))
  assert.equal(result.ok, false)
  assert.deepEqual(selected.seen.map(row => [row.method, row.target]), [['CONNECT', 'oauth2.googleapis.com:443']])
  assert.equal(legacy.seen.length, 0)
})

test('Microsoft browser keeps explicit fetch injection and marks route unverified', async t => {
  const legacy = await startHttpProxy({ status: 407 }); t.after(() => legacy.close())
  let persisted = 0, exchanges = 0
  const auth = new MicrosoftBrowserOAuth({
    persist: () => { persisted++; return 'synthetic-access' },
    verifyMailbox: async () => {},
    fetch: async (_url, init) => { exchanges++; assert.equal(init.redirect, 'error'); return json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' }) },
  })
  t.after(() => auth.dispose())
  const cfg = { user: 'fixture@outlook.com', clientId: 'synthetic-client', proxy: legacy.url, network: { account: { mode: 'proxy', proxyUrl: legacy.url } } }
  const start = await auth.start('ms-explicit-fetch', cfg)
  const result = await auth.submitCallback('ms-explicit-fetch', cfg, callback(start))
  assert.equal(result.ok, true); assert.equal(exchanges, 1); assert.equal(persisted, 1)
  assert.equal(legacy.seen.length, 0)
  const record = recentNetworkRecords('ms-explicit-fetch').at(-1)
  assert.equal(record.routeVerification, 'route-unverified'); assert.equal(record.actualRoute, undefined)
})

test('Microsoft browser default exchange preserves account network snapshot', async t => {
  const selected = await startHttpProxy({ status: 407 }), legacy = await startHttpProxy({ status: 407 })
  t.after(() => selected.close()); t.after(() => legacy.close())
  const cfg = { user: 'fixture@outlook.com', clientId: 'synthetic-client', proxy: legacy.url, network: { account: { mode: 'proxy', proxyUrl: selected.url } } }
  const auth = new MicrosoftBrowserOAuth({ persist: () => assert.fail('rejected proxy must not persist'), verifyMailbox: async () => {} })
  t.after(() => auth.dispose())
  const start = await auth.start('ms-snapshot-route', cfg)
  cfg.network.account.proxyUrl = legacy.url
  const result = await auth.submitCallback('ms-snapshot-route', cfg, callback(start))
  assert.equal(result.ok, false)
  assert.deepEqual(selected.seen.map(row => [row.method, row.target]), [['CONNECT', 'login.microsoftonline.com:443']])
  assert.equal(legacy.seen.length, 0)
})

test('Google explicit fetch does not dial a configured proxy and records unverified routes', async t => {
  const proxy = await startHttpProxy({ status: 407 }); t.after(() => proxy.close())
  let store = { version: 1, accounts: {} }
  const auth = new GoogleOAuth({ read: () => structuredClone(store), write: value => { store = value } }, { fetch: async url => url === GOOGLE_TOKEN_URL ? json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', scope: GOOGLE_MAIL_SCOPE }) : json({ email: googleCfg.user, email_verified: true }) })
  t.after(() => auth.dispose())
  const cfg = { ...googleCfg, network: { account: { mode: 'proxy', proxyUrl: proxy.url } } }
  const start = await auth.start('google-explicit-fetch', cfg)
  assert.equal((await auth.submitCallback('google-explicit-fetch', cfg, callback(start))).ok, true)
  assert.equal(store.accounts['google-explicit-fetch'].accessToken, 'synthetic-access')
  assert.equal(proxy.seen.length, 0)
  const records = recentNetworkRecords('google-explicit-fetch')
  assert.equal(records.length, 2); assert.ok(records.every(row => row.routeVerification === 'route-unverified' && row.actualRoute === undefined))
})
