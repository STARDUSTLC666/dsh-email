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
  await assert.rejects(() => g.mark('synthetic', 'read'), /read-only/)
  assert.equal(calls.length, n)
})

test('preview mark and move only modify the selected item, and never retry an uncertain change', async () => {
  const calls = []
  const g = new ExchangeOnlineGraph(async () => 'token', true, undefined, async (url, init) => {
    calls.push([init.method, url.pathname, JSON.parse(init.body)])
    if (calls.length > 1) throw Error('transport disconnected')
    return new Response(null, { status: 204 })
  })
  await g.mark('opaque/id', 'read')
  await assert.rejects(() => g.move('opaque/id', 'trash'), error => error instanceof GraphRequestError && error.uncertain)
  assert.deepEqual(calls, [
    ['PATCH', '/v1.0/me/messages/opaque%2Fid', { isRead: true }],
    ['POST', '/v1.0/me/messages/opaque%2Fid/move', { destinationId: 'trash' }],
  ])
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
    assert.deepEqual(new Set(authorize.searchParams.get('scope').split(' ')), new Set([...graphScopes(false).split(' '),'openid','profile']))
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
  const settings = resolveEmailSettings({ defaultAccount: 'demo', sendTransport: 'graph', accounts: { demo, legacy: { provider: 'outlook', user: 'old@example.invalid' } } })
  assert.equal(settings.accounts.get('demo').password, '')
  assert.equal(settings.accounts.get('demo').graphWrite, false)
  assert.equal(settings.accounts.get('demo').sendTransport, undefined)
  assert.equal(settings.accounts.get('legacy').sendTransport, 'graph')
  assert.equal(settings.accounts.get('legacy').imap.host, 'outlook.office365.com')
  const service = new EmailService(settings)
  try {
    await assert.rejects(() => service.send('demo', 'test@example.invalid', 'test', 'body', '', []), { code: 'AUTHORIZATION_REQUIRED' })
    await assert.rejects(() => service.sendPrepared('demo'), { code: 'AUTHORIZATION_REQUIRED' })
    await assert.rejects(() => service.reply('demo'), { code: 'AUTHORIZATION_REQUIRED' })
    await assert.rejects(() => service.prepareReply('demo'), /not yet available/)
    await assert.rejects(() => service.mark('demo', 'INBOX', 'message', 'read'), /read-only/)
    await assert.rejects(() => service.watchApi('demo', 'INBOX', 5, 'test'), /not available/)
  } finally { service.dispose() }
})

test('read-only Graph listing, message IDs and attachment limits use the selected mailbox', async t => {
  const { resolveEmailSettings } = await import('../lib/config.js')
  const { EmailService } = await import('../lib/mail-service.js')
  const { graphLogin } = await import('../lib/exchange-online-login.js')
  const { graphHttp } = await import('../lib/microsoft-graph.js')
  const { readFile } = await import('node:fs/promises')
  const workspace = await mkdtemp(join(tmpdir(), 'exchange-preview-'))
  const account = { provider: 'exchange-graph', user: 'preview@example.invalid', network: { mode: 'direct' } }
  const service = new EmailService(resolveEmailSettings({ accounts: { demo: account } }))
  t.after(async () => {
    delete graphHttp.fetch
    service.dispose()
    await rm(workspace, { recursive: true, force: true })
  })
  t.mock.method(graphLogin, 'token', async (name, cfg) => {
    assert.equal(name, 'demo')
    assert.equal(cfg.write, false)
    assert.equal(cfg.network.account.mode, 'direct')
    return 'synthetic-token'
  })
  const row = { id: 'opaque/id', subject: 'Synthetic', hasAttachments: true, isRead: false }
  graphHttp.fetch = async (input, init) => {
    const url = new URL(input)
    assert.equal(init.headers.Authorization, 'Bearer synthetic-token')
    assert.equal(init.method, 'GET')
    assert.equal(url.origin, 'https://graph.microsoft.com')
    if (url.pathname === '/v1.0/me/mailFolders/inbox/messages') return Response.json({ value: [row] })
    if (url.pathname === '/v1.0/me/messages/opaque%2Fid') return Response.json({ ...row, body: { contentType: 'text', content: 'Fixture' } })
    if (url.pathname.endsWith('/attachments')) return Response.json({ value: [{ id: 'file', name: '../example.txt', size: 4 }] })
    assert.equal(url.pathname, '/v1.0/me/messages/opaque%2Fid/attachments/file')
    return Response.json({ '@odata.type': '#microsoft.graph.fileAttachment', contentBytes: Buffer.from('text').toString('base64') })
  }
  const page = await service.list('demo', '', 5, 0, false)
  assert.equal(page.messages[0].uid, row.id)
  const message = await service.read('demo', row.id, 'INBOX')
  assert.equal(message.markedRead, false)
  assert.equal(message.attachments.length, 1)
  await assert.rejects(service.downloadAttachment('demo', '', row.id, 1, workspace, undefined, 2), /size limit/)
  const attachment = await service.downloadAttachment('demo', '', row.id, 1, workspace)
  assert.ok(attachment.path.startsWith(join(workspace, '.dsh-email-downloads')))
  assert.equal(await readFile(attachment.path, 'utf8'), 'text')
})

test('an Exchange Online refresh in flight cannot block logout or recreate a removed credential', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-graph-refresh-'))
  const cfg = { user: 'preview@example.invalid', clientId: '00000000-0000-0000-0000-000000000001' }
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const login = new ExchangeOnlineLogin(() => folder, async (input, init) => {
    const url = new URL(input)
    if (url.hostname === 'graph.microsoft.com') return Response.json({ mail: cfg.user, id: 'inbox' })
    if (new URLSearchParams(init.body).get('grant_type') === 'refresh_token') {
      started.resolve()
      await release.promise
    }
    return Response.json({ access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', expires_in: 60, scope: 'User.Read Mail.Read' })
  })
  t.after(async () => {
    release.resolve()
    login.dispose()
    await rm(folder, { force: true, recursive: true })
  })
  const authorize = new URL((await login.start('demo', cfg, () => cfg)).url)
  const callback = new URL(authorize.searchParams.get('redirect_uri'))
  callback.searchParams.set('state', authorize.searchParams.get('state'))
  callback.searchParams.set('code', 'synthetic')
  await login.submit('demo', cfg, callback.href)
  const pending = login.token('demo', cfg)
  await started.promise
  login.logout('demo', cfg)
  release.resolve()
  await assert.rejects(pending, /sign-in changed/)
  assert.equal(login.state('demo', cfg), 'none')
})
