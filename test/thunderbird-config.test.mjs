import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { parseAccountsYaml, resolveEmailSettings } from '../lib/config.js'
import { SETTINGS_API_ROUTE } from '../lib/web.js'
import { inspectSettingsReply } from './settings-reply.mjs'

// 账号级 oauthFlow（device | thunderbird）的配置解析与设置卡片三态往返测试。
// 卡片挂载辅助 mount() 是从 test/web-actions.test.mjs 精简复制的最小必要部分
// （该文件未导出 mount）；行为保持一致：走真实 apply() 挂出的设置路由。

const TB_CLIENT_ID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753'
const DEVICE_CLIENT_ID = '15dcd5aa-00dd-487f-82d7-1d2b2c299e14'

const BASE = {
  provider: 'qq',
  user: 'me@qq.com',
  password: 'p',
  inboxFolder: 'INBOX',
  sendApproval: true,
  maxBodyChars: 20000,
  downloadDir: '',
  accountsYaml: '',
  serverPresets: '',
  imap: { host: '', port: 993, secure: true },
  smtp: { host: '', port: 465, secure: true },
}

/**
 * 为单个测试隔离 DSH_HOME：写入 mkdtemp 目录，并在 t.after 中恢复原值、删除目录。
 * 不依赖执行顺序，每个用例各自一个临时目录。
 */
function isolateHome(t) {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'dsh-email-tb-'))
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

/** 与 web-actions.test.mjs 中 mount 相同的挂载方式（精简复制）。 */
function mount(t, options = {}) {
  const config = options.config ?? { provider: 'qq', user: 'me@qq.com', password: 'test-password' }
  const overrides = options.value ?? {}
  const stored = { ...BASE, ...overrides }
  let revision = options.revision ?? 3
  const routes = []
  const cleanups = []
  const effect = callback => cleanups.push(callback())
  const replace = async (ns, value, expectedRevision) => {
    if (expectedRevision !== revision) {
      const conflict = new Error('settings revision conflict')
      conflict.code = 'SETTINGS_CONFLICT'
      throw conflict
    }
    Object.assign(stored, value)
    revision++
    return stored
  }
  const ctx = {
    settings: {
      writable: options.writable,
      replace,
      register: () => ({ get: () => stored, replace }),
      describe: () => [{ ns: 'dsh-email', user: options.user ?? { ...overrides }, revision, applies: 'live' }],
    },
    tools: { register() {} },
    effect,
    on() {},
    get() { return undefined },
    logger: { warn() {} },
    inject(_services, callback) {
      callback({
        effect,
        connection: { fetch: {
          register(route) {
            routes.push(route)
            return () => {}
          },
        } },
      })
    },
  }
  apply(ctx, config)
  t.after(() => cleanups.reverse().forEach(cleanup => cleanup()))
  const route = routes.find(candidate => candidate.path === SETTINGS_API_ROUTE)
  assert.ok(route, 'the settings route must be mounted')

  const call = async (payload, { method = 'POST', headers } = {}) => {
    const requestHeaders = new Headers()
    for (const [name, value] of Object.entries({
      host: '127.0.0.1:3080',
      'x-dsh-email-settings': '1',
      'content-type': 'application/json',
      origin: 'http://127.0.0.1:3080',
      'sec-fetch-site': 'same-origin',
      ...headers,
    })) if (value !== undefined) requestHeaders.set(name, value)
    const response = await route.fetch(new Request('http://127.0.0.1:3080' + SETTINGS_API_ROUTE, {
      method, headers: requestHeaders,
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }))
    const wireBody = await response.json()
    return { status: response.status, body: inspectSettingsReply(wireBody), wireBody }
  }
  return {
    get: () => call(undefined, { method: 'GET' }),
    post: payload => call(payload),
    call,
    stored,
  }
}

// --- 配置解析 ----------------------------------------------------------------

test('账号写 oauthFlow: thunderbird 时解析结果保留该值', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    accountsYaml: 'work: { provider: outlook, user: w@outlook.com, oauthFlow: thunderbird }\n',
  })
  assert.equal(settings.accounts.get('work').oauthFlow, 'thunderbird')
})

test('不写 oauthFlow 时解析结果没有该键（不落成 device）', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    accountsYaml: 'work: { provider: outlook, user: w@outlook.com }\n',
  })
  const account = settings.accounts.get('work')
  assert.equal('oauthFlow' in account, false)
})

test('显式写 oauthFlow: device 时同样没有该键（device 是默认值，不落键）', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    accountsYaml: 'work: { provider: outlook, user: w@outlook.com, oauthFlow: device }\n',
  })
  assert.equal('oauthFlow' in settings.accounts.get('work'), false)
})

test('顶层 oauthFlow: thunderbird 且账号未写时，账号继承 thunderbird', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    oauthFlow: 'thunderbird',
    accounts: { work: { provider: 'outlook', user: 'w@outlook.com' } },
  })
  assert.equal(settings.accounts.get('work').oauthFlow, 'thunderbird')
})

test('账号写 device 可覆盖顶层的 thunderbird，结果为默认设备码（无键）', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    oauthFlow: 'thunderbird',
    accounts: { work: { provider: 'outlook', user: 'w@outlook.com', oauthFlow: 'device' } },
  })
  assert.equal('oauthFlow' in settings.accounts.get('work'), false)
})

test('非法取值 oauthFlow: bogus 报错，文案含「只能是 device 或 thunderbird」', t => {
  isolateHome(t)
  assert.throws(
    () => resolveEmailSettings({
      accountsYaml: 'work: { provider: outlook, user: w@outlook.com, oauthFlow: bogus }\n',
    }),
    /只能是 device 或 thunderbird/,
  )
})

test('Gmail 的 OAuth2 账号配 oauthFlow: thunderbird 合法，解析结果带 Thunderbird 的 Google 应用', t => {
  // 注：Gmail 默认是密码认证（isOAuth2Account 只认 outlook 与 Exchange 主机），
  // 只有显式 authKind: oauth2 才会进入 thunderbird 分支，所以这里必须写 authKind。
  // 细节（缺省凭据、显式优先）见 google-thunderbird.test.mjs。
  isolateHome(t)
  const account = resolveEmailSettings({
    accountsYaml: 'mail: { provider: gmail, user: me@gmail.com, authKind: oauth2, oauthFlow: thunderbird }\n',
  }).accounts.get('mail')
  assert.equal(account.oauthFlow, 'thunderbird')
  assert.equal(account.clientId, '406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com')
})

test('password 认证账号写 oauthFlow: thunderbird 不报错，且解析结果不带该键（静默忽略）', t => {
  isolateHome(t)
  const settings = resolveEmailSettings({
    accountsYaml: 'qqmail: { provider: qq, user: me@qq.com, password: fixture-pw, authKind: password, oauthFlow: thunderbird }\n',
  })
  const account = settings.accounts.get('qqmail')
  assert.equal(account.authKind, 'password')
  assert.equal('oauthFlow' in account, false)
})

// --- 卡片三态往返 ---------------------------------------------------------------

test('源 YAML 有 oauthFlow: thunderbird 时，卡片快照带 thunderbird 且默认 clientId 为 TB id', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com, oauthFlow: thunderbird }\n'
  const result = await post({ action: 'parseAccounts', value: { accountsYaml: yaml } })
  assert.equal(result.body.ok, true)
  const card = result.body.value.list[0]
  assert.equal(card.oauthFlow, 'thunderbird')
  assert.equal(card.oauthDefaultClientId, TB_CLIENT_ID)
})

test('源 YAML 没有 oauthFlow 的 outlook 账号：卡片无 oauthFlow 键，默认 clientId 为插件内置 id', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com }\n'
  const result = await post({ action: 'parseAccounts', value: { accountsYaml: yaml } })
  assert.equal(result.body.ok, true)
  const card = result.body.value.list[0]
  assert.equal('oauthFlow' in card, false)
  assert.equal(card.oauthDefaultClientId, DEVICE_CLIENT_ID)
})

test('卡片 oauthFlow: thunderbird 且账号填了自己的 clientId 时，显式 id 优先', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com }\n'
  const result = await post({
    action: 'serializeAccounts',
    accountsYaml: yaml,
    accounts: [{ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthFlow: 'thunderbird', clientId: 'mine' }],
    defaultAccount: 'work',
  })
  assert.equal(result.body.ok, true)
  const reparsed = await post({ action: 'parseAccounts', value: { accountsYaml: result.body.value.accountsYaml } })
  const card = reparsed.body.value.list[0]
  assert.equal(card.oauthFlow, 'thunderbird')
  assert.equal(card.clientId, 'mine')
  assert.equal(card.oauthDefaultClientId, undefined)
})

test('保存：卡片 oauthFlow: thunderbird 写入 YAML 键', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com }\n'
  const result = await post({
    action: 'serializeAccounts',
    accountsYaml: yaml,
    accounts: [{ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthFlow: 'thunderbird' }],
    defaultAccount: 'work',
  })
  assert.equal(result.body.ok, true)
  assert.equal(parseAccountsYaml(result.body.value.accountsYaml).map.work.oauthFlow, 'thunderbird')
})

test('保存：卡片 oauthFlow 为空串或 device 时删除 YAML 里的 oauthFlow 键', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com, oauthFlow: thunderbird }\n'
  for (const flow of ['', 'device']) {
    const result = await post({
      action: 'serializeAccounts',
      accountsYaml: yaml,
      accounts: [{ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthFlow: flow }],
      defaultAccount: 'work',
    })
    assert.equal(result.body.ok, true, `oauthFlow=${JSON.stringify(flow)} 应保存成功`)
    assert.equal('oauthFlow' in parseAccountsYaml(result.body.value.accountsYaml).map.work, false, `oauthFlow=${JSON.stringify(flow)} 应删除该键`)
  }
})

test('保存：卡片未建模 oauthFlow（undefined）时保留源 YAML 里原有的 thunderbird', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com, oauthFlow: thunderbird }\n'
  const result = await post({
    action: 'serializeAccounts',
    accountsYaml: yaml,
    accounts: [{ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthFlow: undefined }],
    defaultAccount: 'work',
  })
  assert.equal(result.body.ok, true)
  assert.equal(parseAccountsYaml(result.body.value.accountsYaml).map.work.oauthFlow, 'thunderbird')
})

test('非法卡片值 serializeAccounts 抛错，文案含「device 或 thunderbird」', async t => {
  isolateHome(t)
  const { post } = mount(t, { config: {} })
  const yaml = 'work: { provider: outlook, user: w@outlook.com }\n'
  const result = await post({
    action: 'serializeAccounts',
    accountsYaml: yaml,
    accounts: [{ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthFlow: 'bogus' }],
    defaultAccount: 'work',
  })
  assert.equal(result.body.ok, false)
  assert.match(JSON.stringify(result.body), /device 或 thunderbird/)
})
