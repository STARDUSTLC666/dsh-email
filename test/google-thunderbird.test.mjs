/**
 * Gmail 的 Thunderbird 兼容模式：配置解析、Google 浏览器登录（Mozilla 的 Google Desktop
 * 客户端 + PKCE + http://127.0.0.1 回环）、令牌续期、令牌互不冒充、设置卡片与路由。
 *
 * 所有发往 Google 的请求都是假的（模块层注入 fetch，路由层替换 globalThis.fetch）；
 * 回环回调用真实 http 打真实端口。令牌文件只写进本文件自己的临时 DSH_HOME。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SUITE_HOME = mkdtempSync(join(tmpdir(), 'dsh-email-google-tb-'))
const ORIGINAL_HOME = process.env.DSH_HOME
process.env.DSH_HOME = SUITE_HOME
const { resolveEmailSettings, googleOAuthClientOf, THUNDERBIRD_GOOGLE_CLIENT_ID, THUNDERBIRD_GOOGLE_CLIENT_SECRET } = await import('../lib/config.js')
const { GoogleOAuth, GOOGLE_TOKEN_URL, GOOGLE_MAIL_SCOPE } = await import('../lib/google-oauth.js')
const { oauth2StateOf, getFreshAccessToken, readTokenStore, writeTokenStore, clearTokenFor, clientIdOf, oauthLoginFlowOf } = await import('../lib/oauth2.js')
const { apply } = await import('../lib/index.js')
const { SETTINGS_API_ROUTE } = await import('../lib/web.js')
const { inspectSettingsReply } = await import('./settings-reply.mjs')
test.after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  rmSync(SUITE_HOME, { recursive: true, force: true })
})

// Mozilla OAuth2Providers.sys.mjs（accounts.google.com 条目）原文值。
const MOZILLA_ID = '406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com'
const MOZILLA_SECRET = 'kSmqreRr0qwBWJgbf5Y-PjSU'
const OWN_ID = '123-desktop.apps.googleusercontent.com'
const OWN_SECRET = 'synthetic-own-secret'
const USER = 'owner@gmail.com'
const tbCfg = { user: USER, oauthProvider: 'google', oauthFlow: 'thunderbird' }
const ownCfg = { user: USER, oauthProvider: 'google', clientId: OWN_ID, clientSecret: OWN_SECRET }
const json = (doc, status = 200) => new Response(JSON.stringify(doc), { status, headers: { 'content-type': 'application/json' } })

function setup(t, handler) {
  let store = { version: 1, accounts: {} }
  const calls = []
  const auth = new GoogleOAuth({ read: () => structuredClone(store), write: x => { store = structuredClone(x) } }, {
    fetch: async (url, init) => {
      const call = { url: String(url), init, params: new URLSearchParams(init?.body) }
      calls.push(call)
      if (handler) return handler(call)
      return call.url === GOOGLE_TOKEN_URL
        ? json({ access_token: 'tb-access', refresh_token: 'tb-refresh', scope: GOOGLE_MAIL_SCOPE + ' openid', expires_in: 3600 })
        : json({ email: USER, email_verified: true })
    },
  })
  t.after(() => auth.dispose())
  return { auth, calls, store: () => store, set: x => { store = x } }
}
const callbackOf = start => {
  const authorization = new URL(start.url)
  const url = new URL(authorization.searchParams.get('redirect_uri'))
  url.searchParams.set('state', authorization.searchParams.get('state'))
  url.searchParams.set('code', 'synthetic-authorization-code')
  return url
}

// --- 配置 -------------------------------------------------------------------------

test('常量与 Mozilla 原文一致', () => {
  assert.equal(THUNDERBIRD_GOOGLE_CLIENT_ID, MOZILLA_ID)
  assert.equal(THUNDERBIRD_GOOGLE_CLIENT_SECRET, MOZILLA_SECRET)
})

test('配置：Gmail + oauthFlow: thunderbird 合法，缺省填入 Thunderbird 的 Google 凭据', () => {
  const account = resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: thunderbird }\n',
  }).accounts.get('mail')
  assert.equal(account.oauthProvider, 'google')
  assert.equal(account.oauthFlow, 'thunderbird')
  assert.equal(account.clientId, MOZILLA_ID)
  assert.equal(account.clientSecret, MOZILLA_SECRET)
  assert.equal(clientIdOf(account), MOZILLA_ID)
  assert.equal(oauthLoginFlowOf(account), 'google')
})

test('配置：显式 clientId 优先（与微软一致），密钥用账号自己的', () => {
  const account = resolveEmailSettings({
    accountsYaml: `mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: thunderbird, clientId: ${OWN_ID}, clientSecret: ${OWN_SECRET} }\n`,
  }).accounts.get('mail')
  assert.equal(account.clientId, OWN_ID)
  assert.equal(account.clientSecret, OWN_SECRET)
})

test('配置：账号里残留的其他注册密钥不会和 Thunderbird 的 ID 配对', () => {
  const account = resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: thunderbird, clientSecret: stale-other-secret }\n',
  }).accounts.get('mail')
  assert.equal(account.clientId, MOZILLA_ID)
  assert.equal(account.clientSecret, MOZILLA_SECRET)
})

test('配置：不开 Thunderbird 的 Gmail OAuth 不受影响（没有内置 ID）', () => {
  const account = resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2 }\n',
  }).accounts.get('mail')
  assert.equal('oauthFlow' in account, false)
  assert.equal(account.clientId, undefined)
  assert.equal(account.clientSecret, undefined)
  assert.deepEqual(googleOAuthClientOf({}), { clientId: '', clientSecret: '' })
})

test('配置：非法 oauthFlow 仍报错；密码认证的 Gmail 静默忽略 thunderbird', () => {
  assert.throws(() => resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: bogus }\n',
  }), /只能是 device 或 thunderbird/)
  const password = resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, password: fixture-pw, oauthFlow: thunderbird }\n',
  }).accounts.get('mail')
  assert.equal(password.authKind, 'password')
  assert.equal('oauthFlow' in password, false)
  assert.equal(password.clientSecret, undefined)
})

// --- Google 浏览器登录（模块层） ---------------------------------------------------

test('流程：授权 URL 含 Mozilla client id、PKCE S256，redirect 为 http://127.0.0.1:<端口>（无路径）', async t => {
  const s = setup(t)
  const start = await s.auth.start('gmail', tbCfg)
  const authorization = new URL(start.url)
  assert.equal(authorization.origin + authorization.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(authorization.searchParams.get('client_id'), MOZILLA_ID)
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
  assert.ok(authorization.searchParams.get('code_challenge'))
  assert.match(authorization.searchParams.get('scope'), /https:\/\/mail\.google\.com\//)
  assert.match(authorization.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(start.url.includes(MOZILLA_SECRET), false, '授权 URL 不带密钥')

  const response = await fetch(callbackOf(start))
  assert.equal(response.status, 200)
  assert.doesNotMatch(await response.text(), new RegExp(MOZILLA_SECRET))
  const exchange = s.calls[0]
  assert.equal(exchange.url, GOOGLE_TOKEN_URL)
  assert.equal(exchange.params.get('client_id'), MOZILLA_ID)
  assert.equal(exchange.params.get('client_secret'), MOZILLA_SECRET, '兑换带 Thunderbird 的密钥')
  assert.equal(exchange.params.get('redirect_uri'), authorization.searchParams.get('redirect_uri'))
  assert.equal(createHash('sha256').update(exchange.params.get('code_verifier')).digest('base64url'), authorization.searchParams.get('code_challenge'))
  assert.equal(s.store().accounts.gmail.clientId, MOZILLA_ID)
  assert.equal(JSON.stringify(s.store()).includes(MOZILLA_SECRET), false, '令牌文件不存密钥')
  assert.equal(s.auth.poll('gmail', tbCfg).status, 'ok')
})

test('流程：自注册客户端仍用 /oauth/google/callback 路径', async t => {
  const s = setup(t)
  const start = await s.auth.start('gmail', ownCfg)
  assert.match(new URL(start.url).searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/oauth\/google\/callback$/)
})

test('续期：Thunderbird 令牌用 Thunderbird 的密钥续期', async t => {
  const s = setup(t, () => json({ access_token: 'renewed', expires_in: 3600 }))
  s.set({ version: 1, accounts: { gmail: { provider: 'google', user: USER, clientId: MOZILLA_ID, refreshToken: 'tb-refresh', accessToken: 'old', expiresAt: 0 } } })
  assert.equal(await s.auth.accessToken('gmail', tbCfg), 'renewed')
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].params.get('grant_type'), 'refresh_token')
  assert.equal(s.calls[0].params.get('client_id'), MOZILLA_ID)
  assert.equal(s.calls[0].params.get('client_secret'), MOZILLA_SECRET)
})

test('互不冒充：Thunderbird 令牌与自注册令牌在切换后都要求重新登录', async t => {
  const s = setup(t)
  const tbEntry = { provider: 'google', user: USER, clientId: MOZILLA_ID, refreshToken: 'tb-refresh', accessToken: 'tb', expiresAt: Date.now() + 3600_000 }
  s.set({ version: 1, accounts: { gmail: tbEntry } })
  assert.equal(s.auth.state('gmail', tbCfg).state, 'logged-in')
  assert.equal(s.auth.state('gmail', ownCfg).state, 'none')
  assert.equal(s.auth.state('gmail', { user: USER, oauthProvider: 'google' }).state, 'none')
  await assert.rejects(s.auth.accessToken('gmail', ownCfg), /重新登录/)
  s.set({ version: 1, accounts: { gmail: { ...tbEntry, clientId: OWN_ID, accessToken: 'own' } } })
  assert.equal(s.auth.state('gmail', ownCfg).state, 'logged-in')
  assert.equal(s.auth.state('gmail', tbCfg).state, 'none')
  await assert.rejects(s.auth.accessToken('gmail', tbCfg), /重新登录/)
  assert.equal(s.calls.length, 0)
})

test('登录期间切换开关：回调不落盘', async t => {
  const s = setup(t)
  let current = tbCfg
  const start = await s.auth.start('gmail', tbCfg, () => current)
  current = ownCfg
  const response = await fetch(callbackOf(start))
  assert.equal(response.status, 400)
  assert.match(await response.text(), /账号配置已改变/)
  assert.deepEqual(s.store().accounts, {})
})

test('粘贴回调：Google + Thunderbird 也可粘贴地址栏完成登录', async t => {
  const s = setup(t)
  const start = await s.auth.start('gmail', tbCfg)
  const state = new URL(start.url).searchParams.get('state')
  const pasted = 'http://127.0.0.1:9/?state=' + state + '&code=pasted-code&scope=x'
  assert.deepEqual(await s.auth.submitCallback('gmail', tbCfg, pasted), { ok: true })
  assert.equal(s.calls[0].params.get('code'), 'pasted-code')
  assert.equal(s.calls[0].params.get('client_secret'), MOZILLA_SECRET)
  assert.equal(s.store().accounts.gmail.clientId, MOZILLA_ID)
})

test('兑换失败的错误消息不含密钥', async t => {
  const s = setup(t, () => json({ error: 'invalid_client', error_description: 'bad ' + MOZILLA_SECRET }, 401))
  const start = await s.auth.start('gmail', tbCfg)
  const response = await fetch(callbackOf(start))
  assert.equal(response.status, 400)
  const text = await response.text()
  assert.match(text, /Thunderbird 兼容模式/)
  assert.doesNotMatch(text, new RegExp(MOZILLA_SECRET))
})

// --- oauth2 接线层 -----------------------------------------------------------------

test('接线：oauth2StateOf 用卡片原始值（clientId 为空）判定 Thunderbird 令牌', t => {
  t.after(() => clearTokenFor('g'))
  writeTokenStore({ version: 1, accounts: { g: { provider: 'google', user: USER, clientId: MOZILLA_ID, refreshToken: 'r', accessToken: 'a', expiresAt: Date.now() + 3600_000 } } })
  assert.equal(oauth2StateOf('g', USER, '', 'google', undefined, 'thunderbird').state, 'logged-in')
  assert.equal(oauth2StateOf('g', USER, '', 'google', undefined, undefined).state, 'none')
  assert.equal(oauth2StateOf('g', USER, OWN_ID, 'google', OWN_SECRET, 'thunderbird').state, 'none')
})

test('接线：getFreshAccessToken 对 Thunderbird-Google 账号用 Thunderbird 的令牌，切走后拒绝', async t => {
  t.after(() => clearTokenFor('g'))
  writeTokenStore({ version: 1, accounts: { g: { provider: 'google', user: USER, clientId: MOZILLA_ID, refreshToken: 'r', accessToken: 'tb-live', expiresAt: Date.now() + 3600_000 } } })
  const tb = resolveEmailSettings({ accountsYaml: 'g: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: thunderbird }\n' }).accounts.get('g')
  assert.equal(await getFreshAccessToken('g', tb), 'tb-live')
  const own = resolveEmailSettings({ accountsYaml: `g: { provider: gmail, user: owner@gmail.com, authKind: oauth2, clientId: ${OWN_ID} }\n` }).accounts.get('g')
  await assert.rejects(getFreshAccessToken('g', own), /重新登录/)
  assert.ok(readTokenStore().accounts.g, '拒绝不删令牌')
})

// --- 设置卡片与路由 -------------------------------------------------------------------

const BASE = {
  provider: 'qq', user: 'me@qq.com', password: 'p', inboxFolder: 'INBOX', sendApproval: true, maxBodyChars: 20000,
  downloadDir: '', accountsYaml: '', serverPresets: '', imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true },
}

function mount(t, value) {
  const stored = { ...BASE, ...value }
  let revision = 3
  const routes = []
  const cleanups = []
  const effect = cb => cleanups.push(cb())
  const replace = async (ns, next, expected) => {
    if (expected !== revision) throw Object.assign(new Error('settings revision conflict'), { code: 'SETTINGS_CONFLICT' })
    Object.assign(stored, next)
    revision++
    return stored
  }
  const ctx = {
    settings: { replace, register: () => ({ get: () => stored, replace }), describe: () => [{ ns: 'dsh-email', user: { ...value }, revision, applies: 'live' }] },
    tools: { register() {} }, effect, on() {}, get() { return undefined }, logger: { warn() {} },
    inject(_s, cb) { cb({ effect, connection: { fetch: { register(route) { routes.push(route); return () => {} } } } }) },
  }
  apply(ctx, {})
  t.after(() => cleanups.reverse().forEach(c => c()))
  const route = routes.find(r => r.path === SETTINGS_API_ROUTE)
  const post = async payload => {
    const response = await route.fetch(new Request('http://127.0.0.1:3080' + SETTINGS_API_ROUTE, {
      method: 'POST',
      headers: { host: '127.0.0.1:3080', 'x-dsh-email-settings': '1', 'content-type': 'application/json', origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify(payload),
    }))
    const text = await response.text()
    return { status: response.status, text, body: inspectSettingsReply(JSON.parse(text)) }
  }
  return { post, revision: () => revision }
}

function fakeGoogle(t) {
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url === GOOGLE_TOKEN_URL) {
      calls.push({ url, params: new URLSearchParams(init?.body) })
      return json({ access_token: 'route-access', refresh_token: 'route-refresh', scope: GOOGLE_MAIL_SCOPE, expires_in: 3600 })
    }
    if (url.startsWith('https://openidconnect.googleapis.com/')) return json({ email: USER, email_verified: true })
    return realFetch(input, init)
  }
  t.after(() => { globalThis.fetch = realFetch })
  return { calls, realFetch }
}

const TB_YAML = 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, oauthFlow: thunderbird }\n'

test('卡片：Google + Thunderbird 报 Thunderbird 的 Google client id，内置密钥不回显', async t => {
  const { post } = mount(t, { accountsYaml: TB_YAML })
  const result = await post({ action: 'parseAccounts', value: { accountsYaml: TB_YAML } })
  assert.equal(result.body.ok, true)
  const card = result.body.value.list[0]
  assert.equal(card.oauthProvider, 'google')
  assert.equal(card.oauthFlow, 'thunderbird')
  assert.equal(card.oauthDefaultClientId, MOZILLA_ID)
  assert.equal(card.hasClientSecret, false)
  assert.equal(result.text.includes(MOZILLA_SECRET), false)
  const off = await post({ action: 'parseAccounts', value: { accountsYaml: 'mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2 }\n' } })
  assert.equal(off.body.value.list[0].oauthDefaultClientId, undefined)
})

test('路由：Google + Thunderbird 登录走 google 流程，粘贴回调成功并以 Mozilla id 落盘', async t => {
  t.after(() => clearTokenFor('mail'))
  const { calls } = fakeGoogle(t)
  const { post } = mount(t, { accountsYaml: TB_YAML })
  const login = await post({ action: 'oauthLogin', account: 'mail' })
  assert.equal(login.body.ok, true, JSON.stringify(login.body))
  assert.equal(login.body.flow, 'google')
  assert.equal(login.body.provider, 'google')
  assert.equal(login.text.includes(MOZILLA_SECRET), false)
  const authorization = new URL(login.body.url)
  assert.equal(authorization.searchParams.get('client_id'), MOZILLA_ID)
  const pasted = 'http://127.0.0.1:9/?state=' + authorization.searchParams.get('state') + '&code=c'
  const done = await post({ action: 'oauthSubmit', account: 'mail', callback: pasted })
  assert.deepEqual(done.body, { ok: true, status: 'ok', flow: 'google', user: USER })
  assert.equal(calls[0].params.get('client_secret'), MOZILLA_SECRET)
  assert.equal(readTokenStore().accounts.mail.clientId, MOZILLA_ID)
})

test('路由：保存时关掉开关会取消进行中的 Google 登录，回调不落盘', async t => {
  t.after(() => clearTokenFor('mail'))
  const { calls, realFetch } = fakeGoogle(t)
  const mounted = mount(t, { accountsYaml: TB_YAML })
  const login = await mounted.post({ action: 'oauthLogin', account: 'mail' })
  assert.equal(login.body.ok, true)
  const saved = await mounted.post({ action: 'save', expectedRevision: mounted.revision(), value: { ...BASE, accountsYaml: `mail: { provider: gmail, user: owner@gmail.com, authKind: oauth2, clientId: ${OWN_ID} }\n` } })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const redirect = new URL(new URL(login.body.url).searchParams.get('redirect_uri'))
  redirect.searchParams.set('state', new URL(login.body.url).searchParams.get('state'))
  redirect.searchParams.set('code', 'c')
  await assert.rejects(realFetch(redirect), error => error.cause?.code === 'ECONNREFUSED')
  assert.equal(calls.length, 0)
  assert.equal(readTokenStore().accounts.mail, undefined)
})
