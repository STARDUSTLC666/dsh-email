/**
 * 共用回环登录（loopback-oauth）与「粘贴回调地址」：模块层、oauth2 接线层、设置路由层。
 *
 * 所有发往登录服务的请求都是假的（模块层注入 proxyFetch，接线/路由层替换 globalThis.fetch）；
 * 回环回调用真实 http 打真实端口。令牌文件只写进每个测试自己的临时 DSH_HOME。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mockOutlookMailbox } from './outlook-mailbox-fixture.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SUITE_HOME = mkdtempSync(join(tmpdir(), 'dsh-email-loopback-suite-'))
const ORIGINAL_HOME = process.env.DSH_HOME
process.env.DSH_HOME = SUITE_HOME
const { MicrosoftBrowserOAuth } = await import('../lib/microsoft-browser-oauth.js')
const { GoogleOAuth, GOOGLE_TOKEN_URL, GOOGLE_MAIL_SCOPE } = await import('../lib/google-oauth.js')
const { LoopbackOAuth } = await import('../lib/loopback-oauth.js')
const { startOAuthLogin, pollOAuthLogin, submitOAuthCallback, readTokenStore, writeTokenStore, clearTokenFor } = await import('../lib/oauth2.js')
const { apply } = await import('../lib/index.js')
const { SETTINGS_API_ROUTE } = await import('../lib/web.js')
const { inspectSettingsReply } = await import('./settings-reply.mjs')
test.after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  rmSync(SUITE_HOME, { recursive: true, force: true })
})

// A developer machine may export HTTPS_PROXY / ALL_PROXY (Clash, corporate
// proxies). Every exchange in this file is mocked; an ambient proxy would take
// the request out of the mocked fetch and onto the real token endpoint, so the
// suite clears these for its own process and restores them at the end.
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
const AMBIENT_PROXY = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]))
for (const key of PROXY_ENV_KEYS) delete process.env[key]
test.after(() => {
  for (const [key, value] of Object.entries(AMBIENT_PROXY)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const TEST_CLIENT = 'fixture-owned-outlook-app'
const CODE = 'synthetic-authorization-code-5e1b'
const ACCESS = 'synthetic-access-token-77aa'
const REFRESH = 'synthetic-refresh-token-31cc'
const cfg = { user: 'owner@contoso.onmicrosoft.com', clientId: TEST_CLIENT }
const json = (doc, status = 200) => new Response(JSON.stringify(doc), { status, headers: { 'content-type': 'application/json' } })
const tokenOk = () => json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: 'Bearer' })

function isolate(t) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-email-loopback-'))
  process.env.DSH_HOME = home
  writeTokenStore({ version: 1, accounts: {} })
  t.after(() => {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
}

function setup(t, { handler, now } = {}) {
  isolate(t)
  const calls = []
  const persisted = []
  const auth = new MicrosoftBrowserOAuth({
    verifyMailbox: async () => {},
    persist: (name, login, doc) => { persisted.push({ name, login, doc }); return doc.access_token },
    proxyFetch: async (url, init, proxy) => {
      const call = { url: String(url), init, proxy, params: new URLSearchParams(init?.body) }
      calls.push(call)
      return handler ? handler(call) : tokenOk()
    },
    ...(now ? { now } : {}),
  })
  t.after(() => auth.dispose())
  return { auth, calls, persisted }
}

/** 授权完成后浏览器地址栏里的回调地址；changes 里 null 表示删掉该参数。 */
function callback(start, changes = {}, base) {
  const authorization = new URL(start.url)
  const url = new URL(base ?? authorization.searchParams.get('redirect_uri'))
  url.searchParams.set('code', CODE)
  url.searchParams.set('state', authorization.searchParams.get('state'))
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
  }
  return url
}

function assertNoSecrets(text) {
  assert.ok(!text.includes(CODE), '不得回显授权码')
  assert.ok(!text.includes(ACCESS), '不得回显 access token')
  assert.ok(!text.includes(REFRESH), '不得回显 refresh token')
}

// --- 模块层：粘贴回调 ---------------------------------------------------------

test('粘贴成功：兑换一次、persist 一次，poll 报 ok，页面回调端口随之关闭', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const result = await auth.submitCallback('work', cfg, '  ' + callback(start).href + '\n')
  assert.deepEqual(result, { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.get('code'), CODE)
  assert.equal(calls[0].params.get('redirect_uri'), new URL(start.url).searchParams.get('redirect_uri'), 'redirect_uri 仍是本机回环地址')
  assert.equal(persisted.length, 1)
  assert.deepEqual(persisted[0].login, { user: cfg.user, clientId: TEST_CLIENT })
  assert.deepEqual(auth.poll('work', cfg), { status: 'ok', user: cfg.user })
  await assert.rejects(fetch(callback(start)))
})

test('粘贴：不同 host / 端口 / https://localhost / 缺协议头 仍按 state 处理', async t => {
  const bases = ['https://localhost/', 'http://localhost:1/', 'http://192.0.2.10:8080/whatever']
  for (const [index, base] of bases.entries()) {
    const { auth, persisted } = setup(t)
    const name = 'h' + index
    const start = await auth.start(name, cfg)
    assert.deepEqual(await auth.submitCallback(name, cfg, callback(start, {}, base).href), { ok: true }, base)
    assert.equal(persisted.length, 1)
  }
  const { auth, persisted } = setup(t)
  const start = await auth.start('bare', cfg)
  const bare = callback(start).href.replace(/^http:\/\//, '')
  assert.deepEqual(await auth.submitCallback('bare', cfg, bare), { ok: true })
  assert.equal(persisted.length, 1)
})

test('粘贴：畸形 / 空 / 非字符串 / 过长 输入就地报错（retryable），不消耗流程', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  for (const input of ['', '   ', 'not a url', 'ftp://example.com/?code=x&state=y', undefined, null, 42, { href: 'x' }, 'x'.repeat(20000)]) {
    const result = await auth.submitCallback('work', cfg, input)
    assert.equal(result.ok, false, JSON.stringify(input)?.slice(0, 40))
    assert.equal(result.retryable, true)
    assert.match(result.message, /地址|过长/)
  }
  assert.equal(calls.length, 0)
  assert.equal(persisted.length, 0)
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
})

test('粘贴：缺 code / 缺 state / 超长 code 给准确提示，不消耗流程', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  const noCode = await auth.submitCallback('work', cfg, callback(start, { code: null }).href)
  assert.deepEqual([noCode.ok, noCode.retryable], [false, true])
  assert.match(noCode.message, /没有授权码（code）/)
  const noState = await auth.submitCallback('work', cfg, callback(start, { state: null }).href)
  assert.deepEqual([noState.ok, noState.retryable], [false, true])
  assert.match(noState.message, /缺少 state/)
  const longCode = await auth.submitCallback('work', cfg, callback(start, { code: 'c'.repeat(5000) }).href)
  assert.deepEqual([longCode.ok, longCode.retryable], [false, true])
  assert.match(longCode.message, /4096/)
  assert.equal(calls.length, 0)
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
})

test('粘贴：state 不匹配不消耗流程，之后正确地址仍成功', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const wrong = await auth.submitCallback('work', cfg, callback(start, { state: 'x'.repeat(43) }).href)
  assert.deepEqual(wrong, { ok: false, message: '地址不属于这次登录或已过期，请重新发起登录', retryable: true })
  assertNoSecrets(wrong.message)
  assert.doesNotMatch(wrong.message, /返回 DSH/)
  assert.equal(calls.length, 0)
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
  assert.equal(persisted.length, 1)
})

test('粘贴：没有进行中流程，或账号绑定（邮箱 / 应用 ID）已变化，ok:false 且不可重试', async t => {
  const { auth, calls } = setup(t)
  const none = await auth.submitCallback('work', cfg, 'http://127.0.0.1:1/?code=a&state=b')
  assert.deepEqual([none.ok, none.retryable], [false, false])
  assert.match(none.message, /没有进行中的浏览器登录/)
  const start = await auth.start('work', cfg)
  for (const other of [{ user: 'someone@contoso.com' }, { ...cfg, clientId: '11111111-2222-3333-4444-555555555555' }]) {
    const result = await auth.submitCallback('work', other, callback(start).href)
    assert.deepEqual([result.ok, result.retryable], [false, false])
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
})

test('粘贴：error=access_denied 按拒绝授权报，流程结束，poll 抛同一条', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const result = await auth.submitCallback('work', cfg, callback(start, { code: null, error: 'access_denied', error_description: 'AADSTS65004: declined' }).href)
  assert.equal(result.ok, false)
  assert.equal(result.retryable, false)
  assert.match(result.message, /拒绝了授权/)
  assert.doesNotMatch(result.message, /授权码/)
  assert.equal(calls.length, 0)
  assert.equal(persisted.length, 0)
  assert.throws(() => auth.poll('work', cfg), error => error.message === result.message)
  // 别的错误码带上描述
  const other = setup(t)
  const s2 = await other.auth.start('w2', cfg)
  const failed = await other.auth.submitCallback('w2', cfg, callback(s2, { code: null, error: 'invalid_scope', error_description: 'scope is bad' }).href)
  assert.match(failed.message, /授权失败：scope is bad/)
})

test('粘贴：成功后重复提交不再兑换；并发两次只兑换一次', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
  assert.equal(calls.length, 1)
  assert.equal(persisted.length, 1)

  let release
  const slow = setup(t, { handler: () => new Promise(resolve => { release = () => resolve(tokenOk()) }) })
  const s2 = await slow.auth.start('w2', cfg)
  const first = slow.auth.submitCallback('w2', cfg, callback(s2).href)
  const second = await slow.auth.submitCallback('w2', cfg, callback(s2).href)
  assert.deepEqual([second.ok, second.retryable], [false, true])
  assert.match(second.message, /正在完成登录/)
  release()
  assert.deepEqual(await first, { ok: true })
  assert.equal(slow.calls.length, 1)
  assert.equal(slow.persisted.length, 1)
})

test('粘贴：cancel 后、超时后提交都不兑换', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  auth.cancel('work')
  const cancelled = await auth.submitCallback('work', cfg, callback(start).href)
  assert.deepEqual([cancelled.ok, cancelled.retryable], [false, false])

  let clock = 1_000_000
  const timed = setup(t, { now: () => clock })
  const s2 = await timed.auth.start('w2', cfg)
  clock += 600_000
  const late = await timed.auth.submitCallback('w2', cfg, callback(s2).href)
  assert.deepEqual([late.ok, late.retryable], [false, false])
  assert.match(late.message, /超时/)
  assert.equal(calls.length + timed.calls.length, 0)
})

test('粘贴：兑换失败（AADSTS7000218 / 50011）为终态，文案指向正确的修复', async t => {
  const cases = [
    [{ error: 'invalid_client', error_description: 'AADSTS7000218: client_secret required', error_codes: [7000218] }, /允许公共客户端流[\s\S]*设备码应用/],
    [{ error: 'invalid_request', error_description: 'AADSTS50011: redirect mismatch', error_codes: [50011] }, /http:\/\/localhost/],
  ]
  for (const [index, [body, expect]] of cases.entries()) {
    const { auth, persisted } = setup(t, { handler: () => json(body, 400) })
    const start = await auth.start('e' + index, cfg)
    const result = await auth.submitCallback('e' + index, cfg, callback(start).href)
    assert.deepEqual([result.ok, result.retryable], [false, false])
    assert.match(result.message, expect)
    assertNoSecrets(result.message)
    assert.equal(persisted.length, 0)
  }
})

test('HTTP_PROXY 环境下粘贴仍成功：粘贴路径不发任何网络请求（不回放到回环端口）', async t => {
  const saved = { HTTP_PROXY: process.env.HTTP_PROXY, http_proxy: process.env.http_proxy, NO_PROXY: process.env.NO_PROXY }
  process.env.HTTP_PROXY = 'http://127.0.0.1:9'
  process.env.http_proxy = 'http://127.0.0.1:9'
  delete process.env.NO_PROXY
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('粘贴路径不得发起 fetch') })
  const realRequest = http.request
  let requests = 0
  http.request = (...args) => { requests++; return realRequest.apply(http, args) }
  syncBuiltinESMExports()
  t.after(() => { http.request = realRequest; syncBuiltinESMExports() })
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  assert.deepEqual(await auth.submitCallback('work', cfg, callback(start).href), { ok: true })
  assert.equal(calls.length, 1, '只有注入的 token 端点被调用')
  assert.equal(persisted.length, 1)
  assert.equal(requests, 0)
})

test('兑换网络错误：附上脱敏后的原因，代理凭据不外泄', async t => {
  const { auth } = setup(t, { handler: () => { throw new Error('connect ECONNREFUSED via http://proxy-user:proxy-secret-zz@10.0.0.1:3128') } })
  const start = await auth.start('work', { ...cfg, proxy: 'http://proxy-user:proxy-secret-zz@10.0.0.1:3128' })
  const result = await auth.submitCallback('work', { ...cfg }, callback(start).href)
  assert.equal(result.ok, false)
  assert.match(result.message, /无法连接微软登录服务（login\.microsoftonline\.com）：.*ECONNREFUSED/)
  assert.doesNotMatch(result.message, /proxy-secret-zz/)
})

test('兑换响应流式限长：超过 64 KiB 报响应过大', async t => {
  const big = new ReadableStream({ start(c) { for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(8192).fill(32)); c.close() } })
  const { auth } = setup(t, { handler: () => new Response(big, { status: 200 }) })
  const start = await auth.start('work', cfg)
  const result = await auth.submitCallback('work', cfg, callback(start).href)
  assert.match(result.message, /响应过大/)
})

test('流程结束后 flow.cfg 收窄：不残留代理凭据', async t => {
  for (const finish of ['ok', 'cancel', 'denied']) {
    const { auth } = setup(t)
    const account = { ...cfg, proxy: 'http://u:secret-proxy@10.0.0.1:3128' }
    const start = await auth.start('work', account)
    if (finish === 'ok') await auth.submitCallback('work', account, callback(start).href)
    if (finish === 'denied') await auth.submitCallback('work', account, callback(start, { code: null, error: 'access_denied' }).href)
    const flow = auth.loop.flows.get('work')
    if (finish === 'cancel') {
      const before = flow
      auth.cancel('work')
      assert.equal(JSON.stringify(before.cfg).includes('secret-proxy'), false)
      continue
    }
    assert.equal(JSON.stringify(flow.cfg).includes('secret-proxy'), false, finish)
    assert.equal(flow.verifier, '')
    assert.equal(flow.state, '')
  }
})

test('dispose 期间正在 listen 的 start 被取消，不残留监听', async t => {
  const realCreateServer = http.createServer
  const servers = []
  http.createServer = (...args) => { const server = realCreateServer.apply(http, args); servers.push(server); return server }
  syncBuiltinESMExports()
  t.after(() => { http.createServer = realCreateServer; syncBuiltinESMExports() })
  const { auth } = setup(t)
  const pending = auth.start('work', cfg)
  auth.dispose()
  await assert.rejects(pending, /登录已取消/)
  // localhost 回调可能开了 127.0.0.1 与 ::1 两个监听，都不得残留。
  assert.ok(servers.length >= 1 && servers.length <= 2)
  assert.ok(servers.every(server => !server.listening))
  assert.equal(auth.flowState('work', cfg), 'none')
})

test('共用骨架：HTTP 回调与粘贴走同一条校验——HTTP 带错 Host 仍 403，粘贴不校验 Host', async t => {
  const provider = {
    callbackPath: '/cb', binding: c => c.user, narrow: c => ({ user: c.user }),
    authorizeUrl: (_c, { state, redirect }) => 'https://auth.example/?state=' + state + '&redirect_uri=' + encodeURIComponent(redirect),
    redeem: async () => () => { committed++ },
    error: m => new Error(m), isError: () => true, fallback: 'x', doneText: 'done',
  }
  let committed = 0
  const loop = new LoopbackOAuth(provider)
  t.after(() => loop.dispose())
  const start = await loop.start('a', { user: 'u' })
  const redirect = new URL(new URL(start.url).searchParams.get('redirect_uri'))
  assert.equal(redirect.pathname, '/cb')
  const state = new URL(start.url).searchParams.get('state')
  const wrongPath = await fetch(new URL('/other?state=' + state + '&code=c', redirect))
  assert.equal(wrongPath.status, 403)
  assert.deepEqual(await loop.submitCallback('a', { user: 'u' }, 'https://localhost/elsewhere?code=c&state=' + state), { ok: true })
  // 未声明 redirectHost 的 provider 保持 127.0.0.1（Google 的行为）
  assert.equal(redirect.hostname, '127.0.0.1')
  assert.equal(committed, 1)
})

// --- Google：粘贴同样可用 ------------------------------------------------------

test('Google 浏览器登录也支持粘贴回调地址', async t => {
  const gcfg = { user: 'owner@gmail.com', clientId: '123-desktop.apps.googleusercontent.com', oauthProvider: 'google' }
  let store = { version: 1, accounts: {} }
  const calls = []
  const auth = new GoogleOAuth({ read: () => structuredClone(store), write: x => { store = structuredClone(x) } }, {
    fetch: async url => {
      calls.push(String(url))
      return String(url) === GOOGLE_TOKEN_URL
        ? json({ access_token: 'g-access', refresh_token: 'g-refresh', scope: GOOGLE_MAIL_SCOPE, expires_in: 3600 })
        : json({ email: gcfg.user, email_verified: true })
    },
  })
  t.after(() => auth.dispose())
  const start = await auth.start('gmail', gcfg)
  const authorization = new URL(start.url)
  const pasted = 'http://localhost:9999/oauth/google/callback?state=' + authorization.searchParams.get('state') + '&code=g-code&scope=x'
  const wrong = await auth.submitCallback('gmail', gcfg, pasted.replace(/state=[^&]+/, 'state=nope'))
  assert.deepEqual([wrong.ok, wrong.retryable], [false, true])
  assert.deepEqual(await auth.submitCallback('gmail', gcfg, pasted), { ok: true })
  assert.equal(store.accounts.gmail.refreshToken, 'g-refresh')
  assert.equal(auth.poll('gmail', gcfg).status, 'ok')
  assert.equal(calls.length, 2)
})

// --- oauth2 接线层 -------------------------------------------------------------

function fakeMicrosoft(t, handler) {
  mockOutlookMailbox(t)
  const realFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('https://login.microsoftonline.com/')) {
      calls.push({ url, params: new URLSearchParams(init?.body) })
      return handler ? handler(url) : tokenOk()
    }
    return realFetch(input, init)
  }
  t.after(() => { globalThis.fetch = realFetch })
  return { calls, realFetch }
}

test('接线：登录进行中切回 device，回调既不落盘也不覆盖设备码令牌', async t => {
  isolate(t)
  const { calls, realFetch } = fakeMicrosoft(t)
  const name = 'switch'
  t.after(() => clearTokenFor(name))
  const deviceToken = { provider: 'microsoft', user: cfg.user, clientId: '15dcd5aa-00dd-487f-82d7-1d2b2c299e14', refreshToken: 'device-refresh', accessToken: 'device-access', expiresAt: Date.now() + 3600_000 }
  writeTokenStore({ version: 1, accounts: { [name]: deviceToken } })
  let current = { user: cfg.user, oauthProvider: 'microsoft', oauthFlow: 'browser', clientId: TEST_CLIENT, proxy: 'direct' }
  const start = await startOAuthLogin(name, current, () => current)
  assert.equal(start.flow, 'browser')
  current = { user: cfg.user, oauthProvider: 'microsoft', proxy: 'direct' }
  const response = await realFetch(callback(start))
  assert.equal(response.status, 400)
  assert.match(await response.text(), /账号配置已改变/)
  assert.equal(calls.length, 1)
  assert.deepEqual(readTokenStore().accounts[name], deviceToken)
})

test('接线：submitOAuthCallback 对设备码账号返回 ok:false', async t => {
  isolate(t)
  const result = await submitOAuthCallback('dev', { user: cfg.user, oauthProvider: 'microsoft' }, 'http://127.0.0.1:1/?code=a&state=b')
  assert.deepEqual([result.ok, result.retryable], [false, false])
  assert.match(result.message, /设备码/)
})

// --- 设置路由层 ----------------------------------------------------------------

const BASE = {
  provider: 'qq', user: 'me@qq.com', password: 'p', inboxFolder: 'INBOX', sendApproval: true, maxBodyChars: 20000,
  downloadDir: '', accountsYaml: '', serverPresets: '', imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true },
}

/** 精简版 mount（同 thunderbird-config.test.mjs）：走真实 apply() 挂出的设置路由。 */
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
    return { status: response.status, body: inspectSettingsReply(await response.json()) }
  }
  return { post, stored, revision: () => revision }
}

// Hermetic by construction: the browser login is mocked, so the account must
// declare a direct connection. Without it an ambient HTTPS_PROXY would carry the
// exchange to the real Microsoft endpoint and the mock would never be called.
const BROWSER_YAML = 'work: { provider: outlook, user: w@outlook.com, oauthFlow: browser, clientId: fixture-owned-outlook-app, proxy: direct }\n'

test('路由：oauthLogin 报 flow，oauthSubmit 返回扁平对象（输入错误 retryable，成功 ok），oauthPoll 随后 ok', async t => {
  isolate(t)
  const { calls, realFetch } = fakeMicrosoft(t)
  t.after(() => clearTokenFor('work'))
  const { post } = mount(t, { accountsYaml: BROWSER_YAML })
  const login = await post({ action: 'oauthLogin', account: 'work' })
  assert.equal(login.status, 200)
  assert.equal(login.body.ok, true)
  assert.equal(login.body.flow, 'browser')
  assert.equal(login.body.provider, 'microsoft')
  assert.equal('code' in login.body, false)

  const bad = await post({ action: 'oauthSubmit', account: 'work', callback: 'garbage' })
  assert.equal(bad.status, 200)
  assert.equal(bad.body.ok, false)
  assert.equal(bad.body.retryable, true)
  assert.equal(typeof bad.body.message, 'string')
  assert.equal(bad.body.value, undefined, '扁平对象，不套 { ok, value } 信封')
  const notString = await post({ action: 'oauthSubmit', account: 'work', callback: { x: 1 } })
  assert.equal(notString.body.retryable, true)

  const good = await post({ action: 'oauthSubmit', account: 'work', callback: callback(login.body, {}, 'https://localhost/').href })
  assert.deepEqual(good.body, { ok: true, status: 'ok', flow: 'browser', user: 'w@outlook.com' })
  assert.equal(calls.length, 1)
  assert.equal(readTokenStore().accounts.work.clientId, TEST_CLIENT)
  assert.deepEqual((await post({ action: 'oauthPoll', account: 'work' })).body, { ok: true, status: 'ok', user: 'w@outlook.com' })
  await assert.rejects(realFetch(callback(login.body)))
})

test('路由：设备码账号调 oauthSubmit 返回 ok:false', async t => {
  isolate(t)
  const { post } = mount(t, { accountsYaml: 'work: { provider: outlook, user: w@outlook.com }\n' })
  const result = await post({ action: 'oauthSubmit', account: 'work', callback: 'http://127.0.0.1:1/?code=a&state=b' })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.equal(result.body.retryable, false)
})

test('路由：保存设置把登录方式切回 device 时取消进行中的浏览器登录，回调不落盘', async t => {
  isolate(t)
  const { calls, realFetch } = fakeMicrosoft(t)
  t.after(() => clearTokenFor('work'))
  const mounted = mount(t, { accountsYaml: BROWSER_YAML })
  const login = await mounted.post({ action: 'oauthLogin', account: 'work' })
  assert.equal(login.body.flow, 'browser')
  const saved = await mounted.post({ action: 'save', expectedRevision: mounted.revision(), value: { ...BASE, accountsYaml: 'work: { provider: outlook, user: w@outlook.com }\n' } })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  await assert.rejects(realFetch(callback(login.body)), error => error.cause?.code === 'ECONNREFUSED')
  assert.equal(calls.length, 0)
  assert.deepEqual(readTokenStore().accounts, {})
  const pasted = await mounted.post({ action: 'oauthSubmit', account: 'work', callback: callback(login.body).href })
  assert.equal(pasted.body.ok, false)
})

test('路由：保存不相关的改动不会取消进行中的浏览器登录', async t => {
  isolate(t)
  fakeMicrosoft(t)
  t.after(() => clearTokenFor('work'))
  const mounted = mount(t, { accountsYaml: BROWSER_YAML })
  const login = await mounted.post({ action: 'oauthLogin', account: 'work' })
  const saved = await mounted.post({ action: 'save', expectedRevision: mounted.revision(), value: { ...BASE, accountsYaml: BROWSER_YAML, maxBodyChars: 12345 } })
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  assert.deepEqual((await mounted.post({ action: 'oauthPoll', account: 'work' })).body, { ok: true, status: 'pending' })
  const done = await mounted.post({ action: 'oauthSubmit', account: 'work', callback: callback(login.body).href })
  assert.equal(done.body.ok, true)
})

test('测试不依赖环境代理：HTTPS_PROXY 指向不可达端口时仍走注入的 fetch', async t => {
  isolate(t)
  const { calls } = fakeMicrosoft(t)
  t.after(() => clearTokenFor('work'))
  const saved = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]))
  for (const key of PROXY_ENV_KEYS) process.env[key] = 'http://127.0.0.1:1'
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const mounted = mount(t, { accountsYaml: BROWSER_YAML })
  const login = await mounted.post({ action: 'oauthLogin', account: 'work' })
  assert.equal(login.body.flow, 'browser')
  const done = await mounted.post({ action: 'oauthSubmit', account: 'work', callback: callback(login.body).href })
  assert.deepEqual(done.body, { ok: true, status: 'ok', flow: 'browser', user: 'w@outlook.com' })
  assert.equal(calls.length, 1, '兑换必须命中被替换的 fetch，不能落到环境代理')
})

test('接线：pollOAuthLogin 按账号分派（Google 账号走 Google 流程）', async t => {
  isolate(t)
  await assert.rejects(pollOAuthLogin('g', { user: 'a@gmail.com', clientId: '1-x.apps.googleusercontent.com', oauthProvider: 'google' }), /请先开始 Google 登录/)
  await assert.rejects(pollOAuthLogin('t', { user: cfg.user, oauthProvider: 'microsoft', oauthFlow: 'browser' }), /请先开始 Outlook 浏览器登录/)
  await assert.rejects(pollOAuthLogin('d', { user: cfg.user, oauthProvider: 'microsoft' }), /尚未发起设备码登录/)
})
