/**
 * Thunderbird 兼容的 Microsoft 浏览器登录（授权码 + PKCE + http://localhost 回环，监听 127.0.0.1 与 ::1）。
 *
 * 所有发往 login.microsoftonline.com 的请求都是假的：模块层注入 proxyFetch，
 * 接线层替换 globalThis.fetch。回调则用真实 fetch / http 打真实的回环端口。
 * 令牌文件只会写进每个测试自己的临时 DSH_HOME。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mockOutlookMailbox } from './outlook-mailbox-fixture.mjs'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 先把 DSH_HOME 钉到临时目录再导入插件，避免任何写入落到开发者自己的 ~/.dsh。
const SUITE_HOME = mkdtempSync(join(tmpdir(), 'dsh-email-tb-suite-'))
const ORIGINAL_HOME = process.env.DSH_HOME
process.env.DSH_HOME = SUITE_HOME
const { MicrosoftBrowserOAuth, MS_AUTHORIZE_URL, MS_TOKEN_URL, MS_FLOW_TIMEOUT_MS, MS_REDIRECT_HOST } = await import('../lib/microsoft-browser-oauth.js')
const {
  startOAuthLogin, pollOAuthLogin, submitOAuthCallback, cancelOAuthFlow, oauth2StateOf, readTokenStore, writeTokenStore, clearTokenFor, oauth2Http,
} = await import('../lib/oauth2.js')
const { OUTLOOK_OAUTH2_CLIENT_ID } = await import('../lib/config.js')
test.after(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_HOME
  rmSync(SUITE_HOME, { recursive: true, force: true })
})

const TEST_CLIENT = 'fixture-owned-outlook-app'
const CODE = 'synthetic-authorization-code-7f3a'
const ACCESS = 'synthetic-access-token-c41d'
const REFRESH = 'synthetic-refresh-token-9b20'
const cfg = { user: 'owner@contoso.onmicrosoft.com', clientId: TEST_CLIENT }
const json = (doc, status = 200) => new Response(JSON.stringify(doc), { status, headers: { 'content-type': 'application/json' } })
const tokenOk = () => json({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, token_type: 'Bearer' })

/** 每个测试独立的 DSH_HOME 与空令牌库，结束时恢复并删除。 */
function isolate(t) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-email-tb-'))
  process.env.DSH_HOME = home
  writeTokenStore({ version: 1, accounts: {} })
  t.after(() => {
    process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

/** 模块层：直接 new MicrosoftBrowserOAuth 并注入假的 token 端点、persist 与时钟。 */
function setup(t, { handler, persist, now, verifyMailbox = async () => {} } = {}) {
  isolate(t)
  const calls = []
  const persisted = []
  const auth = new MicrosoftBrowserOAuth({
    verifyMailbox,
    persist: persist ?? ((name, account, doc) => { persisted.push({ name, cfg: account, doc }); return doc.access_token }),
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

/** 从授权 URL 拼出回环回调地址；changes 里值为 null 表示删掉该参数。 */
function callback(start, changes = {}) {
  const authorization = new URL(start.url)
  const url = new URL(authorization.searchParams.get('redirect_uri'))
  url.searchParams.set('code', CODE)
  url.searchParams.set('state', authorization.searchParams.get('state'))
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) url.searchParams.delete(key)
    else url.searchParams.set(key, value)
  }
  return url
}

/** 带自定义 Host 头的原始请求（fetch 不允许改 Host）；不复用连接。address 指定实际连接的 IP。 */
function rawGet(url, headers = {}, address) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: address ?? url.hostname, port: url.port, path: url.pathname + url.search, headers, agent: false }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
  })
}

/** 本机能否绑定 ::1（禁用 IPv6 的 CI 上为 false，相关用例跳过）。 */
let ipv6Probe
function ipv6Available() {
  ipv6Probe ??= new Promise(resolve => {
    const server = net.createServer()
    server.once('error', () => resolve(false))
    server.listen({ host: '::1', port: 0, ipv6Only: true }, () => server.close(() => resolve(true)))
  })
  return ipv6Probe
}

/** host:port 上能否建立 TCP 连接。 */
function portOpen(host, port) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port })
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', () => resolve(false))
  })
}

/** 127.0.0.1 与 ::1 上该端口都已不可连接。 */
async function assertPortClosed(port) {
  assert.equal(await portOpen('127.0.0.1', port), false, '127.0.0.1:' + port + ' 仍在监听')
  if (await ipv6Available()) assert.equal(await portOpen('::1', port), false, '[::1]:' + port + ' 仍在监听')
}

async function hit(url) {
  const response = await fetch(url)
  return { status: response.status, text: await response.text() }
}

/** 断言一段文本里没有授权码和任何令牌。 */
function assertNoSecrets(text) {
  assert.ok(!text.includes(CODE), '不得回显授权码')
  assert.ok(!text.includes(ACCESS), '不得回显 access token')
  assert.ok(!text.includes(REFRESH), '不得回显 refresh token')
}

/** 捕获 poll 抛出的错误，顺便检查不泄密。 */
function pollError(auth, name, account) {
  let caught
  try { auth.poll(name, account) } catch (error) { caught = error }
  assert.ok(caught instanceof Error, 'poll 应当抛错')
  assertNoSecrets(caught.message)
  return caught
}

// --- 模块层 ------------------------------------------------------------------

test('授权 URL：参数齐全，使用账号登记的客户端 ID，回环地址无尾斜杠', async t => {
  const { auth } = setup(t)
  const start = await auth.start('work', cfg)
  assert.equal(start.expiresIn, 600)
  const url = new URL(start.url)
  assert.equal(url.origin + url.pathname, MS_AUTHORIZE_URL)
  const q = url.searchParams
  assert.equal(q.get('response_type'), 'code')
  assert.equal(q.get('client_id'), TEST_CLIENT)
  const scopes = q.get('scope').split(' ')
  for (const scope of ['offline_access', 'https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send']) {
    assert.ok(scopes.includes(scope), '缺少 scope ' + scope)
  }
  assert.equal(q.get('login_hint'), cfg.user)
  assert.match(q.get('state'), /^[A-Za-z0-9_-]{43}$/)
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.match(q.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/)
  assert.equal(MS_REDIRECT_HOST, 'localhost')
  assert.match(q.get('redirect_uri'), /^http:\/\/localhost:\d+$/, 'redirect_uri 为 http://localhost:<端口>，不得带尾斜杠')
  assert.ok(Number(new URL(q.get('redirect_uri')).port) > 0)
  assert.equal(auth.flowState('work', cfg), 'pending')
})

test('授权 URL：账号自带 clientId 时使用账号的应用 ID，login_hint 去掉首尾空白', async t => {
  const { auth } = setup(t)
  const own = { user: '  me@contoso.com ', clientId: ' 11111111-2222-3333-4444-555555555555 ' }
  const url = new URL((await auth.start('own', own)).url)
  assert.equal(url.searchParams.get('client_id'), '11111111-2222-3333-4444-555555555555')
  assert.equal(url.searchParams.get('login_hint'), 'me@contoso.com')
})

test('PKCE：token 请求里的 code_verifier 按 S256 重算等于授权 URL 的 code_challenge', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  const challenge = new URL(start.url).searchParams.get('code_challenge')
  assert.equal((await hit(callback(start))).status, 200)
  assert.equal(calls.length, 1)
  const verifier = calls[0].params.get('code_verifier')
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/, 'verifier 必须符合 RFC 7636 字符集与长度')
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge)
  assert.notEqual(verifier, challenge)
})

test('回环回调成功：页面完成、persist 一次、token 请求无密钥且 redirect_uri 逐字节一致', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const redirect = new URL(start.url).searchParams.get('redirect_uri')
  const page = await hit(callback(start))
  assert.equal(page.status, 200)
  assert.match(page.text, /登录完成，请返回 DSH/)
  assertNoSecrets(page.text)

  assert.equal(persisted.length, 1)
  assert.equal(persisted[0].name, 'work')
  assert.deepEqual(persisted[0].cfg, { user: cfg.user, clientId: TEST_CLIENT }, 'persist 显式拿到 user 与 clientId，不带代理等其余字段')
  assert.equal(persisted[0].cfg.user, cfg.user)
  assert.equal(persisted[0].doc.access_token, ACCESS)

  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.url, MS_TOKEN_URL)
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
  assert.deepEqual([...call.params.keys()].sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri'])
  assert.ok(!call.params.has('client_secret'), '公共客户端不得发送 client_secret')
  assert.equal(call.params.get('grant_type'), 'authorization_code')
  assert.equal(call.params.get('code'), CODE)
  assert.equal(call.params.get('client_id'), TEST_CLIENT)
  assert.equal(call.params.get('redirect_uri'), redirect, 'redirect_uri 必须与授权请求逐字节一致')

  assert.deepEqual(auth.poll('work', cfg), { status: 'ok', user: cfg.user })
  assert.equal(auth.flowState('work', cfg), 'none')
  // 授权码只能用一次：成功后端口已关闭
  await assert.rejects(fetch(callback(start)))
})

test('state 校验：错误/缺失/重复的 state 与错误 Host 头一律 403，且不消费流程', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const good = callback(start)
  const state = good.searchParams.get('state')

  const wrong = await hit(callback(start, { state: 'x'.repeat(43) }))
  assert.equal(wrong.status, 403)
  assert.match(wrong.text, /登录回调校验失败，请返回 DSH 重试/)
  assertNoSecrets(wrong.text)

  assert.equal((await hit(callback(start, { state: '中'.repeat(43) }))).status, 403)
  assert.equal((await hit(callback(start, { state: null }))).status, 403)
  const doubled = callback(start)
  doubled.searchParams.append('state', state)
  assert.equal((await hit(doubled)).status, 403)
  const favicon = new URL('/favicon.ico', good)
  assert.equal((await hit(favicon)).status, 403)
  const badHost = await rawGet(good, { host: 'evil.com:' + good.port })
  assert.equal(badHost.status, 403)
  assert.match(badHost.text, /登录回调校验失败/)
  for (const host of ['127.0.0.1:1', 'localhost:1', 'localhost', 'localhost.evil.com:' + good.port, '[::2]:' + good.port]) {
    assert.equal((await rawGet(good, { host })).status, 403, host)
  }

  assert.equal(calls.length, 0, '校验失败不得发起 token 请求')
  assert.equal(persisted.length, 0)
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
  assert.equal(auth.flowState('work', cfg), 'pending')

  const ok = await hit(good)
  assert.equal(ok.status, 200)
  assert.match(ok.text, /登录完成/)
  assert.equal(auth.poll('work', cfg).status, 'ok')
})

test('缺少授权码：400 提示重新登录，流程仍为 pending，之后仍可完成', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  const missing = await hit(callback(start, { code: null }))
  assert.equal(missing.status, 400)
  assert.match(missing.text, /授权页没有返回授权码，请重新发起登录/)
  const empty = await hit(callback(start, { code: '' }))
  assert.equal(empty.status, 400)
  assert.equal(calls.length, 0)
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
  assert.equal(auth.flowState('work', cfg), 'pending')
  assert.equal((await hit(callback(start))).status, 200)
})

test('用户拒绝授权：400 提示拒绝，poll 抛出同一条消息', async t => {
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const denied = await hit(callback(start, { code: null, error: 'access_denied', error_description: 'AADSTS65004: User declined to consent' }))
  assert.equal(denied.status, 400)
  assert.match(denied.text, /你在授权页拒绝了授权，请重新发起登录/)
  assert.equal(calls.length, 0)
  assert.equal(persisted.length, 0)
  const error = pollError(auth, 'work', cfg)
  assert.equal(error.name, 'MicrosoftBrowserOAuthError')
  assert.equal(error.message, denied.text)
  assert.equal(auth.flowState('work', cfg), 'none')
})

test('token 端点错误映射：invalid_grant、AADSTS50011、AADSTS7000218，均不泄露授权码', async t => {
  const cases = [
    { body: { error: 'invalid_grant', error_description: 'AADSTS70008: The provided authorization code has expired.', error_codes: [70008] }, expect: /授权码已过期或已被使用，请重新登录/ },
    { body: { error: 'invalid_request', error_description: 'AADSTS50011: redirect mismatch', error_codes: [50011] }, expect: /AADSTS50011/ },
    { body: { error: 'invalid_client', error_description: 'AADSTS7000218: client_assertion or client_secret required', error_codes: [7000218] }, expect: /允许公共客户端流[\s\S]*设备码/ },
  ]
  for (const [index, item] of cases.entries()) {
    const { auth, persisted } = setup(t, { handler: () => json(item.body, 400) })
    const name = 'err' + index
    const start = await auth.start(name, cfg)
    const page = await hit(callback(start))
    assert.equal(page.status, 400)
    assert.match(page.text, item.expect)
    assertNoSecrets(page.text)
    assert.equal(persisted.length, 0)
    const error = pollError(auth, name, cfg)
    assert.match(error.message, item.expect)
    assert.equal(error.message, page.text)
  }
})

test('同一账号同一配置连续 start：返回同一个 URL，只开一个回环端口', async t => {
  const realCreateServer = http.createServer
  let opened = 0
  http.createServer = (...args) => { opened++; return realCreateServer.apply(http, args) }
  syncBuiltinESMExports()
  t.after(() => { http.createServer = realCreateServer; syncBuiltinESMExports() })

  // 每个流程的监听数：127.0.0.1 一个，本机有 ::1 时再加一个（同端口）。
  const per = (await ipv6Available()) ? 2 : 1
  const { auth } = setup(t)
  const first = await auth.start('work', cfg)
  const second = await auth.start('work', { ...cfg, user: cfg.user.toUpperCase() })
  assert.equal(second.url, first.url)
  assert.equal(opened, per)
  // 两次几乎同时的点击也共享同一个监听
  const [a, b] = await Promise.all([auth.start('other', cfg), auth.start('other', cfg)])
  assert.equal(a.url, b.url)
  assert.equal(opened, 2 * per)
  // 换了应用 ID 则旧流程作废、重开端口
  const changed = await auth.start('work', { ...cfg, clientId: '11111111-2222-3333-4444-555555555555' })
  assert.notEqual(changed.url, first.url)
  assert.equal(opened, 3 * per)
  await assertPortClosed(Number(new URL(callback(first)).port))
  await assert.rejects(fetch(callback(first)), error => error.cause?.code === 'ECONNREFUSED')
})

test('cancel：端口关闭（ECONNREFUSED），poll 抛错', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  auth.cancel('work')
  await assert.rejects(fetch(callback(start)), error => error.cause?.code === 'ECONNREFUSED')
  assert.equal(calls.length, 0)
  const error = pollError(auth, 'work', cfg)
  assert.match(error.message, /请先开始 Outlook 浏览器登录/)
  assert.equal(auth.flowState('work', cfg), 'none')
})

test('超时：注入时钟推进 10 分钟后 poll 抛超时，flowState 变 none', async t => {
  let clock = 1_000_000
  const { auth } = setup(t, { now: () => clock })
  assert.equal(MS_FLOW_TIMEOUT_MS, 600_000)
  const start = await auth.start('work', cfg)
  clock += MS_FLOW_TIMEOUT_MS - 1
  assert.deepEqual(auth.poll('work', cfg), { status: 'pending' })
  clock += 1
  const error = pollError(auth, 'work', cfg)
  assert.match(error.message, /登录已超时（10 分钟），请重新发起登录/)
  assert.match(pollError(auth, 'work', cfg).message, /登录已超时/)
  assert.equal(auth.flowState('work', cfg), 'none')
  await assert.rejects(fetch(callback(start)))
})

test('超时后的回调不会兑换授权码', async t => {
  let clock = 5_000
  const { auth, calls } = setup(t, { now: () => clock })
  const start = await auth.start('work', cfg)
  clock += MS_FLOW_TIMEOUT_MS
  const late = await hit(callback(start))
  assert.equal(late.status, 409)
  assert.match(late.text, /已使用或已过期/)
  assert.equal(calls.length, 0)
})

test('persist 失败：回调页 400 且显示 persist 的错误，poll 抛同一条', async t => {
  const { auth } = setup(t, { persist: () => { throw new Error('无法写入登录数据（测试）') } })
  const start = await auth.start('work', cfg)
  const page = await hit(callback(start))
  assert.equal(page.status, 400)
  assert.match(page.text, /无法写入登录数据（测试）/)
  assertNoSecrets(page.text)
  const error = pollError(auth, 'work', cfg)
  assert.equal(error.message, page.text)
})

test('安全性：成功响应缺 access_token 或返回非 JSON 时也不回显授权码与令牌', async t => {
  const bodies = [
    () => json({ refresh_token: REFRESH, note: CODE }),
    () => new Response('<html>' + CODE + ACCESS + '</html>', { status: 502 }),
    () => new Response('not json ' + ACCESS, { status: 200 }),
  ]
  for (const [index, body] of bodies.entries()) {
    const { auth } = setup(t, { handler: body })
    const start = await auth.start('s' + index, cfg)
    const page = await hit(callback(start))
    assert.equal(page.status, 400)
    assertNoSecrets(page.text)
    pollError(auth, 's' + index, cfg)
  }
})

// --- localhost 回调：双栈监听 / Host 校验 / 退回 IPv4 ---------------------------------

/**
 * 替换 http.createServer：listen 到 ::1 时按 plan 依次注入错误码（null 表示放行真实 listen），
 * 记录所有创建的 server。loopback-oauth 用具名导入，靠 syncBuiltinESMExports 生效。
 */
function patchServers(t, plan = []) {
  const realCreateServer = http.createServer
  const servers = []
  const queue = [...plan]
  http.createServer = (...args) => {
    const server = realCreateServer.apply(http, args)
    const realListen = server.listen
    server.listen = function (options, ...rest) {
      if (options?.host === '::1' && queue.length > 0) {
        const code = queue.shift()
        if (code !== null) {
          process.nextTick(() => server.emit('error', Object.assign(new Error('listen ' + code + ' ::1 (测试注入)'), { code })))
          return server
        }
      }
      return realListen.call(server, options, ...rest)
    }
    servers.push(server)
    return server
  }
  syncBuiltinESMExports()
  t.after(() => { http.createServer = realCreateServer; syncBuiltinESMExports() })
  return servers
}

test('localhost 回调：同一端口同时监听 127.0.0.1 与 ::1，绝不监听通配地址', async t => {
  const servers = patchServers(t)
  const { auth } = setup(t)
  const start = await auth.start('work', cfg)
  const port = Number(new URL(callback(start)).port)
  const addresses = servers.filter(server => server.listening).map(server => server.address())
  for (const address of addresses) {
    assert.equal(address.port, port)
    assert.ok(['127.0.0.1', '::1'].includes(address.address), '只允许回环地址：' + address.address)
  }
  assert.deepEqual(addresses.map(a => a.address).sort(), (await ipv6Available()) ? ['127.0.0.1', '::1'] : ['127.0.0.1'])
})

test('localhost 回调：从 127.0.0.1 连接成功，兑换用的 redirect_uri 与授权请求一致', async t => {
  const { auth, calls } = setup(t)
  const start = await auth.start('work', cfg)
  const good = callback(start)
  const page = await rawGet(good, { host: 'localhost:' + good.port }, '127.0.0.1')
  assert.equal(page.status, 200)
  assert.match(page.text, /登录完成/)
  assert.equal(calls[0].params.get('redirect_uri'), 'http://localhost:' + good.port)
  assert.equal(calls[0].params.get('redirect_uri'), new URL(start.url).searchParams.get('redirect_uri'))
  await assertPortClosed(Number(good.port))
})

test('localhost 回调：从 ::1 连接成功（浏览器把 localhost 解析成 IPv6）', async t => {
  if (!(await ipv6Available())) return t.skip('本机不可用 ::1')
  const { auth, calls, persisted } = setup(t)
  const start = await auth.start('work', cfg)
  const good = callback(start)
  const page = await rawGet(good, { host: 'localhost:' + good.port }, '::1')
  assert.equal(page.status, 200)
  assert.match(page.text, /登录完成/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].params.get('redirect_uri'), 'http://localhost:' + good.port)
  assert.equal(persisted.length, 1)
  assert.deepEqual(auth.poll('work', cfg), { status: 'ok', user: cfg.user })
  await assertPortClosed(Number(good.port))
})

test('Host 头：localhost / 127.0.0.1 / [::1]（含大写）带本端口都接受，evil.com:端口 拒绝', async t => {
  const hosts = ['localhost', '127.0.0.1', '[::1]', 'LocalHost']
  for (const [index, name] of hosts.entries()) {
    const { auth, calls } = setup(t)
    const flow = 'h' + index
    const start = await auth.start(flow, cfg)
    const good = callback(start)
    const evil = await rawGet(good, { host: 'evil.com:' + good.port }, '127.0.0.1')
    assert.equal(evil.status, 403)
    assert.equal(calls.length, 0, 'evil.com 不得触发兑换')
    const page = await rawGet(good, { host: name + ':' + good.port }, '127.0.0.1')
    assert.equal(page.status, 200, name)
    assert.equal(calls.length, 1)
  }
})

for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) {
  test('::1 不可用（' + code + '）：静默退回仅 IPv4，仍用 localhost 回调并能登录', async t => {
    const servers = patchServers(t, [code])
    const { auth, calls } = setup(t)
    const start = await auth.start('work', cfg)
    const good = callback(start)
    assert.equal(good.hostname, 'localhost')
    assert.equal(servers.filter(server => server.listening).length, 1, '只剩 IPv4 监听')
    const page = await rawGet(good, { host: 'localhost:' + good.port }, '127.0.0.1')
    assert.equal(page.status, 200)
    assert.equal(calls[0].params.get('redirect_uri'), 'http://localhost:' + good.port)
    assert.deepEqual(auth.poll('work', cfg), { status: 'ok', user: cfg.user })
    assert.ok(servers.every(server => !server.listening), '失败的 ::1 与 IPv4 监听都已关闭')
  })
}

test('::1 同端口已被占用（EADDRINUSE）：整体换端口重试，旧端口释放，登录成功', async t => {
  if (!(await ipv6Available())) return t.skip('本机不可用 ::1')
  const servers = patchServers(t, ['EADDRINUSE', null])
  const { auth } = setup(t)
  const start = await auth.start('work', cfg)
  assert.equal(servers.length, 4, '第一次 IPv4 + 失败的 ::1，第二次两个')
  const listening = servers.filter(server => server.listening)
  assert.equal(listening.length, 2)
  const good = callback(start)
  for (const server of listening) assert.equal(server.address().port, Number(good.port))
  assert.equal(servers[0].listening, false, '第一次的 IPv4 监听已关闭')
  const page = await rawGet(good, { host: 'localhost:' + good.port }, '::1')
  assert.equal(page.status, 200)
})

test('::1 一直被占用：重试有限次后报开端口失败，不残留任何监听', async t => {
  const servers = patchServers(t, Array(20).fill('EADDRINUSE'))
  const { auth } = setup(t)
  await assert.rejects(auth.start('work', cfg), /开启登录回调端口/)
  assert.ok(servers.length > 2 && servers.length <= 16, '有限次重试：' + servers.length)
  assert.ok(servers.every(server => !server.listening))
  assert.equal(auth.flowState('work', cfg), 'none')
})

test('终态（成功 / 拒绝 / 兑换失败 / cancel / 超时 / dispose）后 127.0.0.1 与 ::1 都不可连接', async t => {
  const finishes = {
    ok: async ({ start }) => assert.equal((await hit(callback(start))).status, 200),
    denied: async ({ start }) => assert.equal((await hit(callback(start, { code: null, error: 'access_denied' }))).status, 400),
    failed: async ({ start }) => assert.equal((await hit(callback(start))).status, 400),
    cancel: async ({ auth }) => auth.cancel('work'),
    timeout: async ({ auth, tick }) => { tick(MS_FLOW_TIMEOUT_MS); assert.throws(() => auth.poll('work', cfg), /超时/) },
    dispose: async ({ auth }) => auth.dispose(),
  }
  for (const [kind, finish] of Object.entries(finishes)) {
    let clock = 1_000_000
    const servers = patchServers(t)
    const { auth } = setup(t, { now: () => clock, ...(kind === 'failed' ? { handler: () => json({ error: 'invalid_grant' }, 400) } : {}) })
    const start = await auth.start('work', cfg)
    const port = Number(new URL(callback(start)).port)
    assert.equal(await portOpen('127.0.0.1', port), true)
    if (await ipv6Available()) assert.equal(await portOpen('::1', port), true)
    await finish({ auth, start, tick: ms => { clock += ms } })
    await assertPortClosed(port)
    assert.ok(servers.every(server => !server.listening), kind + '：仍有监听')
  }
})

test('粘贴：http://localhost:端口/?code=… 与 https://localhost/?code=… 都能完成登录', async t => {
  for (const [index, base] of [null, 'https://localhost/'].entries()) {
    const { auth, calls, persisted } = setup(t)
    const name = 'p' + index
    const start = await auth.start(name, cfg)
    const pasted = callback(start)
    const url = new URL(base ?? pasted.href)
    url.searchParams.set('code', CODE)
    url.searchParams.set('state', pasted.searchParams.get('state'))
    if (base === null) assert.match(url.href, /^http:\/\/localhost:\d+\/\?/)
    assert.deepEqual(await auth.submitCallback(name, cfg, url.href), { ok: true }, url.origin)
    assert.equal(calls[0].params.get('redirect_uri'), new URL(start.url).searchParams.get('redirect_uri'), '兑换仍用原 redirect_uri')
    assert.equal(persisted.length, 1)
    await assertPortClosed(Number(pasted.port))
  }
  // 缺协议头的 localhost:端口/?… 也按地址处理
  const { auth } = setup(t)
  const start = await auth.start('bare', cfg)
  const bare = callback(start).href.replace(/^http:\/\//, '')
  assert.match(bare, /^localhost:\d+\/\?/)
  assert.deepEqual(await auth.submitCallback('bare', cfg, bare), { ok: true })
})

test('回退开关：redirectHost 设为 127.0.0.1 时只监听 IPv4、Host 只认 127.0.0.1', async t => {
  isolate(t)
  const servers = patchServers(t)
  const auth = new MicrosoftBrowserOAuth({
    verifyMailbox: async () => {}, persist: (_n, _l, doc) => doc.access_token, proxyFetch: async () => tokenOk(), redirectHost: '127.0.0.1' })
  t.after(() => auth.dispose())
  const start = await auth.start('work', cfg)
  const good = callback(start)
  assert.match(new URL(start.url).searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(servers.filter(server => server.listening).length, 1)
  assert.equal((await rawGet(good, { host: 'localhost:' + good.port })).status, 403)
  assert.equal((await rawGet(good, { host: '127.0.0.1:' + good.port })).status, 200)
})

// --- 接线层 ------------------------------------------------------------------

/** 替换 globalThis.fetch：只拦截 token 端点，其余（回环回调）走真实 fetch。 */
function fakeGlobalFetch(t, handler) {
  mockOutlookMailbox(t)
  const realFetch = globalThis.fetch
  const calls = []
  oauth2Http.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('https://login.microsoftonline.com/')) {
      calls.push({ url, params: new URLSearchParams(init?.body) })
      return handler ? handler(url) : tokenOk()
    }
    return realFetch(input, init)
  }
  t.after(() => { delete oauth2Http.fetch })
  return { calls, realFetch }
}

test('接线：start → 回环回调 → 令牌落盘 → oauth2StateOf 报 logged-in', async t => {
  isolate(t)
  const { calls, realFetch } = fakeGlobalFetch(t)
  const name = 'tb-wire'
  const account = { user: 'Owner@Contoso.com', oauthProvider: 'microsoft', oauthFlow: 'browser', clientId: TEST_CLIENT, proxy: 'direct' }
  t.after(() => clearTokenFor(name))
  const start = await startOAuthLogin(name, account)
  assert.equal(start.flow, 'browser')
  assert.equal(new URL(start.url).searchParams.get('client_id'), TEST_CLIENT)
  assert.deepEqual(oauth2StateOf(name, account.user, TEST_CLIENT, 'microsoft', undefined, 'browser'), { state: 'pending' })

  const response = await realFetch(callback(start))
  const text = await response.text()
  assert.equal(response.status, 200)
  assert.match(text, /登录完成/)
  assertNoSecrets(text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, MS_TOKEN_URL)
  assert.ok(!calls[0].params.has('client_secret'))

  assert.equal((await pollOAuthLogin(name, account)).status, 'ok')
  const entry = readTokenStore().accounts[name]
  assert.equal(entry.clientId, TEST_CLIENT)
  assert.equal(entry.user, account.user)
  assert.equal(entry.accessToken, ACCESS)
  assert.equal(entry.refreshToken, REFRESH)
  assert.ok(entry.expiresAt > Date.now())
  assert.deepEqual(oauth2StateOf(name, account.user, TEST_CLIENT, 'microsoft', undefined, 'browser'), { state: 'logged-in', user: account.user })
  assert.equal(oauth2StateOf(name, 'owner@contoso.com', '', 'microsoft', undefined, 'browser').state, 'none')
})

test('browser sign-in needs its own app and a mailbox-verified token', async t => {
  const {auth, calls} = setup(t)
  await assert.rejects(auth.start('missing', {user:cfg.user}), /客户端 ID/)
  assert.equal(calls.length, 0)
  const entry = { user: cfg.user, clientId: TEST_CLIENT, refreshToken: REFRESH, accessToken: ACCESS, expiresAt: Date.now() + 3600000 }
  writeTokenStore({ version: 1, accounts: { work: entry } })
  assert.equal(oauth2StateOf('work', cfg.user, TEST_CLIENT, 'microsoft', undefined, 'browser').state, 'none')
  writeTokenStore({ version: 1, accounts: { work: { ...entry, mailboxVerified: true } } })
  assert.equal(oauth2StateOf('work', cfg.user, TEST_CLIENT, 'microsoft', undefined, 'browser').state, 'logged-in')
  assert.equal(oauth2StateOf('work', cfg.user, '', 'microsoft', undefined, 'device').state, 'none')
})

test('接线：token 端点报 AADSTS50011 时不落盘，poll 抛映射后的文案', async t => {
  isolate(t)
  const { realFetch } = fakeGlobalFetch(t, () => json({ error: 'invalid_request', error_description: 'AADSTS50011: The redirect URI does not match.', error_codes: [50011] }, 400))
  const name = 'tb-wire-fail'
  const account = { user: cfg.user, oauthProvider: 'microsoft', oauthFlow: 'browser', clientId: TEST_CLIENT, proxy: 'direct' }
  t.after(() => clearTokenFor(name))
  const start = await startOAuthLogin(name, account)
  const response = await realFetch(callback(start))
  const text = await response.text()
  assert.equal(response.status, 400)
  assert.match(text, /AADSTS50011/)
  assertNoSecrets(text)
  await assert.rejects(pollOAuthLogin(name, account), /AADSTS50011/)
  assert.deepEqual(readTokenStore().accounts, {})
  assert.equal(oauth2StateOf(name, account.user, TEST_CLIENT, 'microsoft', undefined, 'browser').state, 'none')
})

test('a denied mailbox never becomes logged in and never writes a token', async t => {
  const {auth,persisted} = setup(t, { verifyMailbox: async (user, token) => {
    assert.equal(user, cfg.user)
    assert.equal(token, ACCESS)
    throw new Error('Mailbox access denied')
  } })
  const start = await auth.start('work', cfg)
  const result = await auth.submitCallback('work', cfg, callback(start).toString())
  assert.equal(result.ok, false)
  assert.equal(persisted.length, 0)
  assert.throws(() => auth.poll('work', cfg), /Mailbox access denied/)
})
