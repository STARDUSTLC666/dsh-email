import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertGraphScopes, ExchangeOnlineGraph, GraphRequestError, graphScopes } from '../lib/exchange-online-graph.js'
import { ExchangeOnlineLogin } from '../lib/exchange-online-login.js'

test('delegated permissions are narrow, and Outlook IMAP permissions are not Graph permissions', () => {
  assert.match(graphScopes(false), /offline_access.*graph.microsoft.com\/Mail.Read$/)
  assert.doesNotMatch(graphScopes(false), /Mail.Send|Mail.ReadWrite/)
  assert.doesNotThrow(() => assertGraphScopes('User.Read Mail.ReadWrite Mail.Send', true))
  assert.throws(() => assertGraphScopes('User.Read https://outlook.office.com/Mail.Read', false), /required permissions/)
  assert.throws(() => assertGraphScopes('User.Read Mail.Read', true), /required permissions/)
})

test('mailbox test binds to the actual mail address and walks only fixed Graph endpoints', async () => {
  const calls = []
  const g = new ExchangeOnlineGraph(async () => 'test-token', false, undefined, async (url, init) => {
    calls.push(url)
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Authorization, 'Bearer test-token')
    if (url.pathname === '/v1.0/me') return Response.json({ mail: 'demo@example.invalid', userPrincipalName: 'different@example.invalid' })
    return Response.json({ id: 'inbox-id' })
  })
  await g.verify('demo@example.invalid')
  assert.deepEqual(calls.map(url => url.pathname), ['/v1.0/me', '/v1.0/me/mailFolders/inbox'])
  await assert.rejects(() => g.verify('different@example.invalid'), /does not match/)
  await g.read('https://another.invalid/path')
  assert.equal(calls.at(-1).origin, 'https://graph.microsoft.com')
  await assert.rejects(() => g.read('..'), /Invalid/)
  const n = calls.length
  await assert.rejects(() => g.sendMime(Buffer.from('synthetic')), /read-only/)
  assert.equal(calls.length, n)
})

test('approved MIME is sent once; HTTP 202 is acceptance, a dropped response is uncertain', async () => {
  const mime = Buffer.from('To: recipient@example.invalid\r\nSubject: Demo\r\n\r\nSynthetic')
  let calls = 0
  const g = new ExchangeOnlineGraph(async () => 'token', true, undefined, async (url, init) => {
    assert.equal(url.pathname, '/v1.0/me/sendMail')
    assert.equal(init.headers['Content-Type'], 'text/plain')
    assert.deepEqual(Buffer.from(init.body, 'base64'), mime)
    calls++
    if (calls === 2) throw Error('transport disconnected')
    return new Response(null, { status: 202 })
  })
  assert.deepEqual(await g.sendMime(mime), { accepted: true })
  await assert.rejects(() => g.sendMime(mime), error => error instanceof GraphRequestError && error.uncertain)
  assert.equal(calls, 2)
})

test('synthetic PKCE login verifies the mailbox and never shares tokens between privilege levels', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-graph-login-'))
  const cfg = { user: 'preview@example.invalid', clientId: '00000000-0000-0000-0000-000000000001', proxy: 'direct' }
  const calls = []
  const login = new ExchangeOnlineLogin(() => folder, async (input, init) => {
    const url = new URL(input)
    calls.push(url.pathname)
    if (url.hostname === 'login.microsoftonline.com') {
      assert.equal(url.pathname, '/organizations/oauth2/v2.0/token')
      const form = new URLSearchParams(init.body)
      assert.match(form.get('code_verifier'), /^[A-Za-z0-9_-]{43,128}$/)
      return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 3600, scope: 'User.Read Mail.Read' })
    }
    if (url.pathname === '/v1.0/me') return Response.json({ mail: cfg.user })
    assert.equal(url.pathname, '/v1.0/me/mailFolders/inbox')
    return Response.json({ id: 'inbox' })
  })
  try {
    const start = await login.start('demo', cfg, () => cfg)
    const authorize = new URL(start.url)
    assert.equal(authorize.pathname, '/organizations/oauth2/v2.0/authorize')
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(authorize.searchParams.get('scope'), graphScopes(false))
    const callback = new URL(authorize.searchParams.get('redirect_uri'))
    callback.searchParams.set('state', authorize.searchParams.get('state'))
    callback.searchParams.set('code', 'synthetic')
    await login.submit('demo', cfg, callback.href)
    assert.equal(login.state('demo', cfg), 'logged-in')
    assert.equal(await login.token('demo', cfg), 'synthetic-access')
    await assert.rejects(() => login.token('demo', { ...cfg, write: true }), /Sign in/)
    await assert.rejects(() => login.token('another', cfg), /Sign in/)
    assert.equal(calls.length, 3)
    login.logout('demo', cfg)
    assert.equal(login.state('demo', cfg), 'none')
  } finally {
    login.dispose()
    await rm(folder, { force: true, recursive: true })
  }
})

test('Graph is routed separately from Outlook and defaults to read-only', async () => {
  const { resolveEmailSettings } = await import('../lib/config.js')
  const { EmailService } = await import('../lib/mail-service.js')
  const demo = { provider: 'exchange-graph', user: 'preview@example.invalid', clientId: '00000000-0000-0000-0000-000000000001', password: 'discard-me' }
  const settings = resolveEmailSettings({ defaultAccount: 'demo', accounts: { demo, legacy: { provider: 'outlook', user: 'old@example.invalid' } } })
  assert.equal(settings.accounts.get('demo').password, '')
  assert.equal(settings.accounts.get('demo').graphWrite, false)
  assert.equal(settings.accounts.get('legacy').imap.host, 'outlook.office365.com')
  const service = new EmailService(settings)
  try {
    await assert.rejects(() => service.send('demo', 'test@example.invalid', 'test', 'body', '', []), /read-only/)
    await assert.rejects(() => service.watchApi('demo', 'INBOX', 5, 'test'), /not available/)
  } finally { service.dispose() }
})
