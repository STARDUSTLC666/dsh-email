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


for (const global of ['device', 'browser']) {
  for (const choice of ['', 'device', 'browser']) {
    test('save, edit another field and reload Outlook login: global ' + global + ', account ' + (choice || 'inherit'), async t => {
      isolateHome(t)
      const accountsYaml = 'work: {provider: outlook, user: work@example.test, clientId: fixture-owned-app}\n'
      const {get, post, stored} = mount(t, {config:{oauthFlow:global},value:{accountsYaml}})
      const first = (await get()).body.value.accountsDetail.list[0]
      assert.equal(first.oauthFlow, global)
      assert.equal(first.oauthFlowSetting, undefined)
      const row = { name:'work', provider:'outlook', user:'work@example.test', authKind:'oauth2', oauthFlow:choice }
      for (let revision=3; revision<=4; revision++) {
        const result = await post({action:'serializeAccounts', accountsYaml:stored.accountsYaml, accounts:[row], defaultAccount:'work'})
        assert.equal(result.body.ok,true)
        const saved = await post({action:'save', value:{...stored,accountsYaml:result.body.value.accountsYaml},expectedRevision:revision})
        assert.equal(saved.body.ok,true)
        const card=(await get()).body.value.accountsDetail.list[0]
        assert.equal(card.oauthFlow, choice || global)
        assert.equal(card.oauthFlowSetting, choice || undefined)
        assert.equal(parseAccountsYaml(stored.accountsYaml).map.work.oauthFlow, choice || undefined)
        const resolved = resolveEmailSettings({oauthFlow:global,accountsYaml:stored.accountsYaml}).accounts.get('work')
        assert.equal(resolved.oauthFlow ?? 'device', choice || global)
        row.senderName='Edited name'
      }
    })
  }
}

test('preview settings request browser sign-in but supply no implicit registration', t => {
  isolateHome(t)
  const row = resolveEmailSettings({ oauthFlow:'thunderbird',
    accountsYaml:'work: {provider: outlook, user: work@example.test}\n' }).accounts.get('work')
  assert.equal(row.oauthFlow,'browser')
  assert.equal(row.clientId,undefined)
})
test('unknown methods are rejected by settings and runtime', async t => {
  const {post}=mount(t,{config:{}})
  const accountsYaml='work: {provider: outlook, user: work@example.test}\n'
  const result=await post({action:'serializeAccounts',accountsYaml,accounts:[{name:'work',provider:'outlook',user:'work@example.test',oauthFlow:'invalid'}]})
  assert.equal(result.body.ok,false)
  assert.throws(()=>resolveEmailSettings({accountsYaml,oauthFlow:'invalid'}),/device 或 browser/)
})

test('card and runtime normalize the same hand-written Outlook method', async t => {
  isolateHome(t)
  const accountsYaml = 'work: {provider: outlook, user: work@example.test, oauthFlow: " DEVICE "}\n'
  const {get} = mount(t,{config:{oauthFlow:'browser'}, value:{accountsYaml}})
  const card = (await get()).body.value.accountsDetail.list[0]
  assert.equal(card.oauthFlowSetting, 'device')
  assert.equal(card.oauthFlow, 'device')
  const account = resolveEmailSettings({oauthFlow:'browser', accountsYaml}).accounts.get('work')
  assert.equal(account.oauthFlow ?? 'device', 'device')
})

test('Graph settings save and start browser login with the chosen permission level', async t => {
  isolateHome(t)
  const clientId = '00000000-0000-0000-0000-000000000001'
  const user = 'preview@example.invalid'
  const { get, post, stored } = mount(t, { config: {}, value: { accountsYaml: 'preview: { provider: exchange-graph, user: ' + user + ', clientId: ' + clientId + ' }' } })
  const before = (await get()).body.value.accountsDetail.list[0]
  assert.equal(before.provider, 'exchange-graph')
  assert.equal(before.graphWrite, false)
  assert.equal(before.oauthFlow, 'browser')
  const login = async () => {
    const answer = (await post({ action: 'oauthLogin', account: 'preview' })).body
    assert.equal(answer.ok, true, answer.message)
    const url = new URL(answer.url)
    assert.equal(url.pathname, '/organizations/oauth2/v2.0/authorize')
    return url.searchParams.get('scope')
  }
  assert.doesNotMatch(await login(), /Mail.Send/)
  const serialized = (await post({ action: 'serializeAccounts', accountsYaml: stored.accountsYaml,
    accounts: [{ name: 'preview', provider: 'exchange-graph', user, clientId, graphWrite: true }], defaultAccount: 'preview' })).body
  assert.equal(serialized.ok, true)
  const saved = (await post({ action: 'save', expectedRevision: 3, value: { ...stored, accountsYaml: serialized.value.accountsYaml } })).body
  assert.equal(saved.ok, true, saved.message)
  assert.equal((await get()).body.value.accountsDetail.list[0].graphWrite, true)
  assert.match(await login(), /Mail.Send/)
  assert.equal((await post({ action: 'oauthCancel', account: 'preview' })).body.ok, true)
})

test('legacy IMAP presets survive an editor round trip alongside native EWS and Graph accounts', async t => {
  isolateHome(t)
  const serverPresets = ['exchange','exchange-graph'].map(k =>
    k + ':\n  imap: { host: imap.example.test }\n  smtp: { host: smtp.example.test }\n').join('')
  const accountsYaml = [
    'office: {provider: exchange, user: staff@example.test, password: old-mail}',
    'school: {provider: exchange-graph, user: pupil@example.test, password: old-school}',
    'corp: {provider: exchange, ewsUrl: mail.example.test, user: corp@example.test, password: win-pass}',
    'cloud: {provider: exchange-graph, graphWrite: false, user: cloud@example.test}',
  ].join('\n')
  const {get,post}=mount(t,{config:{},value:{accountsYaml,serverPresets}})
  const rows=(await get()).body.value.accountsDetail.list
  assert.deepEqual(rows.filter(row=>row.legacyServerPreset).map(row=>row.name).sort(),['office','school'])
  assert.equal(rows.find(r=>r.name==='school').authKind,'password')
  const accounts=rows.map(({name,user,provider,ewsUrl,graphWrite})=>({name,user,provider,ewsUrl,graphWrite}))
  const reply=(await post({action:'serializeAccounts',accountsYaml,serverPresets,accounts,defaultAccount:'office'})).body
  assert.ok(reply.ok,reply.message)
  const cfg=resolveEmailSettings({serverPresets,accountsYaml:reply.value.accountsYaml}).accounts
  assert.equal(cfg.get('corp').transport,'ews')
  assert.equal(cfg.get('cloud').transport,'graph')
  assert.equal(cfg.get('cloud').mailMode,'receive-only')
  for(const [name,password] of [['office','old-mail'],['school','old-school']]){
    assert.equal(cfg.get(name).transport,undefined)
    assert.equal(cfg.get(name).imap.host,'imap.example.test')
    assert.equal(cfg.get(name).authPassword,password)
  }
})

test('changing between EWS and Graph never transfers a domain password or write consent', async t => {
  isolateHome(t)
  const accountsYaml='work: {provider: exchange, user: staff@example.test, ewsUrl: mail.example.test, authUser: staff, password: domain-secret}'
  const {post}=mount(t,{config:{},value:{accountsYaml}})
  const change=async(yaml,values)=>{
    const r=(await post({action:'serializeAccounts',accountsYaml:yaml,accounts:[{name:'work',user:'staff@example.test',...values}],defaultAccount:'work'})).body
    assert.ok(r.ok,r.message)
    return r.value.accountsYaml
  }
  const cloud=await change(accountsYaml,{provider:'exchange-graph',graphWrite:true})
  assert.doesNotMatch(cloud,/ewsUrl|authUser|domain-secret|password/i)
  const back=await change(cloud,{provider:'exchange',ewsUrl:'mail.example.test'})
  assert.doesNotMatch(back,/graphWrite|domain-secret|password/i)
})
