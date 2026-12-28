import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import * as styleKit from '../templates/style-switcher.js'

const source = readFileSync(new URL('../templates/client.js', import.meta.url), 'utf8')
const workbench = readFileSync(new URL('../templates/workbench-ui.js', import.meta.url), 'utf8')
const sealed = 'dsh-email-sealed:v1:synthetic-opaque-reference'
const plain = value => JSON.parse(JSON.stringify(value))
const account = extra => ({ name: 'work', provider: 'outlook', user: 'owner@example.test', authKind: 'oauth2', oauthProvider: 'microsoft', ...extra })

// Reuse the real editable entry/workbench and the hook fixture approach from
// outlook-flow-ui. Stub only the same-origin settings HTTP boundary and timers.
function mount({ card, value = {}, locale = 'en', writable = true, acknowledgeAccounts = false, oauthReply } = {}) {
  const slots = [], effects = [], requests = [], saves = [], timers = new Map()
  let cursor = 0, dirty = false, tree, client, timerId = 0
  let snapshot = { settings: { value: { uiLocale: locale, ...value }, revision: 7 }, writable, accounts: [], accountsDetail: { list: [] } }
  const props = { detail: { list: card ? [card] : [] }, onAutoSave: (...args) => { saves.push(plain(args)); return acknowledgeAccounts ? Promise.resolve({ ok: true }) : undefined } }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], update => { slots[index] = typeof update === 'function' ? update(slots[index]) : update; dirty = true }]
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial } },
    useCallback(fn, deps) {
      const index = cursor++, previous = slots[index]
      if (!previous || deps.some((v, n) => !Object.is(v, previous.deps[n]))) slots[index] = { fn, deps }
      return slots[index].fn
    },
    useEffect(fn, deps) {
      const index = cursor++, previous = slots[index]
      if (!previous || !deps || deps.some((v, n) => !Object.is(v, previous.deps?.[n]))) {
        previous?.cleanup?.()
        slots[index] = { deps }
        effects.push(() => { slots[index].cleanup = fn() })
      }
    },
    useId() { const index = cursor++; return slots[index] ??= 'fixture-' + index },
  }
  runInNewContext(workbench + '\n' + source.replace('return module.exports;', 'module.exports.editors = { AccountCardsEditor, EmailSettingsSection, applyUiLocale }; return module.exports;'), {
    console, __stardustUpdatesGuard() {}, writeClipboardText() {},
    settingsCss: new Proxy({}, { get: (_target, key) => key }),
    uiCss: new Proxy({}, { get: (_target, key) => key }),
    MailboxWorkbench: 'MailboxWorkbench', DraftWorkbench: 'DraftWorkbench', ContactWorkbench: 'ContactWorkbench',
    emailUi: { styleKit, ui: {}, clsx: (...classes) => classes.filter(Boolean).join(' ') },
    window: { addEventListener() {}, removeEventListener() {}, __ModuleLoader__: { load({ factory }) { client = factory(() => react) } } },
    setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id },
    clearTimeout(id) { timers.delete(id) },
    async fetch(url, init) {
      if(oauthReply && init.method === 'POST' && JSON.parse(init.body).action.startsWith('oauth')) {
        const payload=JSON.parse(init.body);requests.push({url,payload});
        return {ok:true,json:async()=>oauthReply(payload)}
      }
      assert.equal(url, 'api/dsh-email/settings', 'fixture never calls OAuth, external network or mail')
      requests.push({ url, ...init, ...(init.body ? { payload: JSON.parse(init.body) } : {}) })
      if (init.method === 'POST') {
        const payload = JSON.parse(init.body)
        assert.equal(payload.action, 'save')
        snapshot = { ...snapshot, settings: { value: payload.value, revision: snapshot.settings.revision + 1 } }
      }
      return { ok: true, json: async () => ({ ok: true, value: snapshot }) }
    },
  })
  client.editors.applyUiLocale(locale)
  const render = () => { cursor = 0; dirty = false; tree = card ? client.editors.AccountCardsEditor(props) : client.editors.EmailSettingsSection(); return tree }
  const all = (node, predicate) => {
    if (!node || typeof node !== 'object') return []
    return [...(predicate(node) ? [node] : []), ...(node.children ?? []).flatMap(child => all(child, predicate))]
  }
  const field = label => {
    const found = all(render(), node => node.props['aria-label'] === label && ['select', 'input', 'textarea'].includes(node.type))
    assert.equal(found.length, 1, 'exactly one form control: ' + label)
    return found[0]
  }
  const button = label => {
    const found = all(render(), node => node.type === 'button' && node.children.includes(label))
    assert.equal(found.length, 1, 'exactly one button: ' + label)
    return found[0]
  }
  const settle = async () => {
    for (let turn = 0; turn < 18; turn++) {
      render()
      for (const effect of effects.splice(0)) effect()
      for (let tick = 0; tick < 8; tick++) await Promise.resolve()
      if (!dirty && !effects.length) return
    }
    assert.fail('UI fixture did not settle')
  }
  const flush = async () => {
    await settle()
    for (const [id, fn] of [...timers]) { timers.delete(id); await fn() }
    await settle()
    return requests.filter(row => row.payload?.action === 'save').at(-1)?.payload
  }
  const change = (label, value) => field(label).props.onChange({ target: { value } })
  const text = () => all(render(), () => true).flatMap(node => node.children.filter(v => typeof v === 'string')).join(' ')
  return { render, settle, flush, field, button, change, text, all, saves, requests, props, open: () => button(locale === 'en' ? 'Edit' : '编辑').props.onClick() }
}

async function globalView(value = {}, options = {}) { const view = mount({ value, ...options }); await view.settle(); return view }
const savedAccount = view => view.saves.at(-1)[0][0]

// These tests exercise user events through render -> draft -> actual serializer
// or authenticated settings request. They do not match source text snippets.
test('unrelated global edits preserve omitted settings and the original six tabs', async () => {
  const view = await globalView()
  const tabs = view.render().props.navigation.props.items.map(item => item.id)
  assert.deepEqual(plain(tabs), ['mailbox', 'drafts', 'contacts', 'accounts', 'rules', 'tasks'])
  assert.equal(view.field('Connection routing').props.value, '')
  assert.equal(view.field('Assistant sending').props.value, '')
  view.change('Reply quote language', 'fr')
  const { value, expectedRevision } = await view.flush()
  assert.equal(expectedRevision, 7)
  for (const key of ['network', 'agentSendPolicy', 'allowedDirectories']) assert.equal(Object.hasOwn(value, key), false, key + ' stays omitted')
})

test('global mode edits roundtrip the opaque proxy without rendering it', async () => {
  const view = await globalView({ network: { mode: 'proxy', proxyUrl: sealed } })
  assert.equal(view.field('Proxy URL').props.value, '')
  assert.deepEqual(view.field('Connection routing').children.map(n => n.props.value), ['', 'direct', 'proxy', 'auto'])
  for (const mode of ['direct', 'auto', 'proxy', '']) {
    view.change('Connection routing', mode)
    assert.equal(view.field('Connection routing').props.value, mode)
    assert.equal(view.field('Proxy URL').props.value, '')
    const { value } = await view.flush()
    assert.deepEqual(value.network, { ...(mode ? { mode } : {}), proxyUrl: sealed })
  }
  assert.equal(view.text().includes(sealed), false)
})

test('global proxy input retains typed text across rerender and supports explicit clear', async () => {
  const view = await globalView({ network: { mode: 'auto', proxyUrl: sealed }, proxy: sealed })
  view.change('Proxy URL', 'socks5://fixture:secret@proxy.example.test:1080')
  assert.equal(view.field('Proxy URL').props.type, 'password')
  assert.equal(view.field('Proxy URL').props.autoComplete, 'new-password')
  assert.equal(view.field('Proxy URL').props.value, 'socks5://fixture:secret@proxy.example.test:1080')
  assert.equal((await view.flush()).value.network.proxyUrl, 'socks5://fixture:secret@proxy.example.test:1080')
  view.button('Clear saved proxy').props.onClick()
  assert.equal(view.field('Proxy URL').props.value, '')
  const { value } = await view.flush()
  assert.equal(value.network.proxyUrl, '')
  assert.equal(value.proxy, '')
  assert.equal(value.network.mode, 'auto')
})

test('saved directory roots edit in the global form, preserving multiline drafts and explicit empty arrays', async () => {
  const roots = [String.raw`C:\Mail Files`, String.raw`\\server\share\exports`]
  const view = await globalView({ allowedDirectories: roots })
  assert.equal(view.field('Allowed folders (one absolute path per line)').props.value, roots.join('\n'))
  const extraRoot = String.raw`D:\Approved Exports`
  const draft = ' ' + roots[0] + ' \n' + roots[1] + '\n' + extraRoot + '\n'
  view.change('Allowed folders (one absolute path per line)', draft)
  assert.equal(view.field('Allowed folders (one absolute path per line)').props.value, draft)
  assert.deepEqual((await view.flush()).value.allowedDirectories, [...roots, extraRoot])
  assert.equal(view.field('Allowed folders (one absolute path per line)').props.value, draft)
  view.change('Allowed folders (one absolute path per line)', '')
  assert.deepEqual((await view.flush()).value.allowedDirectories, [])
})

test('global assistant policy is an explicit choice that retains legacy settings and reply opt-in', async () => {
  const view = await globalView({ sendApproval: false, allowTrustedReply: false, trustedRecipientsYaml: sealed })
  assert.equal(view.field('Assistant sending').props.value, '')
  assert.match(view.text(), /Legacy sending confirmation is off/)
  assert.equal(view.requests.length, 1, 'loading does not migrate or save')
  view.change('Assistant sending', 'exact-address')
  const draft = ' Person@EXAMPLE.test \nsecond@example.test\n'
  view.change('Allowed email addresses (one per line)', draft)
  assert.equal(view.field('Allowed email addresses (one per line)').props.value, draft)
  let payload = await view.flush()
  assert.deepEqual(payload.value.agentSendPolicy, { mode: 'exact-address', addresses: ['Person@EXAMPLE.test', 'second@example.test'] })
  assert.equal(payload.value.sendApproval, false)
  assert.equal(payload.value.allowTrustedReply, false)
  assert.equal(payload.value.trustedRecipientsYaml, sealed)
  for (const mode of ['self-only', 'approval', 'exact-address']) {
    view.change('Assistant sending', mode)
    payload = await view.flush()
    assert.equal(payload.value.agentSendPolicy.mode, mode)
  }
  assert.equal(view.field('Allowed email addresses (one per line)').props.value, draft)
  view.change('Allowed email addresses (one per line)', '')
  assert.deepEqual((await view.flush()).value.agentSendPolicy.addresses, [])
})

test('default policy stays unpinned and describes old exact-address rules without granting domains autonomy', async () => {
  const view = await globalView({ sendApproval: true, allowTrustedReply: false })
  assert.equal(view.field('Assistant sending').props.value, '')
  assert.match(view.text(), /confirm each send by default/i)
  assert.match(view.text(), /domains do not grant automatic sending/i)
  view.change('Assistant sending', 'approval')
  assert.deepEqual((await view.flush()).value.agentSendPolicy, { mode: 'approval' })
  assert.equal(view.field('Assistant sending').children[0].props.disabled, true, 'backend has no policy delete API')
})

test('account form loads projected network and policy but unrelated edits keep both omitted', async () => {
  const view = mount({ card: account({ network: { mode: 'auto', proxyUrl: sealed }, agentSendPolicy: { mode: 'exact-address', addresses: ['kept@example.test'] } }) })
  await view.settle(); view.open()
  assert.equal(view.field('Connection routing').props.value, 'auto')
  assert.equal(view.field('Proxy URL').props.value, '')
  assert.equal(view.field('Assistant sending').props.value, 'exact-address')
  assert.equal(view.field('Allowed email addresses (one per line)').props.value, 'kept@example.test')
  view.change('Outlook sign-in method', 'browser')
  assert.equal(Object.hasOwn(savedAccount(view), 'network'), false)
  assert.equal(Object.hasOwn(savedAccount(view), 'agentSendPolicy'), false)
  assert.equal(savedAccount(view).oauthFlow, 'browser')
  assert.equal(view.all(view.render(), node => node.props['aria-label'] === 'Allowed folders (one absolute path per line)').length, 0, 'no invented per-account directory field')
})

test('account routing preserves sealed proxy through all modes and inheritance', async () => {
  const view = mount({ card: account({ network: { mode: 'proxy', proxyUrl: sealed } }) })
  await view.settle(); view.open()
  for (const mode of ['direct', 'auto', 'proxy', '']) {
    view.change('Connection routing', mode)
    assert.deepEqual(savedAccount(view).network, { ...(mode ? { mode } : {}), proxyUrl: sealed })
    assert.equal(view.field('Proxy URL').props.value, '')
    assert.equal(Object.hasOwn(savedAccount(view), 'proxy'), false)
  }
})

test('account proxy blank means retain until an explicit clear; new values survive rapid unrelated edits', async () => {
  const view = mount({ card: account({ network: { mode: 'proxy', proxyUrl: sealed }, proxyMode: 'custom', hasProxy: true }) })
  await view.settle(); view.open()
  view.change('Connection routing', 'auto')
  assert.equal(savedAccount(view).network.proxyUrl, sealed)
  view.change('Proxy URL', 'http://fixture:secret@proxy.example.test:8080')
  view.change('Outlook sign-in method', 'device')
  assert.equal(savedAccount(view).network.proxyUrl, 'http://fixture:secret@proxy.example.test:8080')
  assert.equal(view.field('Proxy URL').props.value, 'http://fixture:secret@proxy.example.test:8080')
  view.button('Clear saved proxy').props.onClick()
  assert.deepEqual(savedAccount(view).network, { mode: 'auto', proxyUrl: '' })
  assert.equal(savedAccount(view).proxy, '')
  assert.equal(savedAccount(view).oauthFlow, 'device')
})

test('legacy account routing and policy remain untouched until an explicit new choice', async () => {
  const view = mount({ card: account({ proxyMode: 'direct' }) })
  await view.settle(); view.open()
  assert.equal(view.field('Connection routing').props.value, '')
  assert.match(view.text(), /Legacy connection: direct/i)
  assert.equal(view.field('Assistant sending').props.value, '')
  view.change('Outlook sign-in method', 'browser')
  for (const key of ['network', 'agentSendPolicy', 'proxy']) assert.equal(Object.hasOwn(savedAccount(view), key), false)
  view.change('Connection routing', 'auto')
  assert.deepEqual(savedAccount(view).network, { mode: 'auto' })
  view.change('Assistant sending', 'self-only')
  assert.deepEqual(savedAccount(view).agentSendPolicy, { mode: 'self-only' })
})

test('account exact addresses and explicit empty list survive rerender and mode changes', async () => {
  const view = mount({ card: account({ agentSendPolicy: { mode: 'approval' } }) })
  await view.settle(); view.open()
  view.change('Assistant sending', 'exact-address')
  const draft = ' first@example.test\nsecond@example.test\n'
  view.change('Allowed email addresses (one per line)', draft)
  view.change('Assistant sending', 'approval')
  view.change('Assistant sending', 'exact-address')
  assert.equal(view.field('Allowed email addresses (one per line)').props.value, draft)
  assert.deepEqual(savedAccount(view).agentSendPolicy, { mode: 'exact-address', addresses: ['first@example.test', 'second@example.test'] })
  view.change('Allowed email addresses (one per line)', '')
  assert.deepEqual(savedAccount(view).agentSendPolicy.addresses, [])
})

test('erasing a replacement proxy restores the saved reference until explicit clear', async () => {
  const global = await globalView({ network: { mode: 'proxy', proxyUrl: sealed } })
  global.change('Proxy URL', 'http://replacement.example.test:8080')
  global.change('Proxy URL', '')
  assert.equal(global.field('Proxy URL').props.value, '')
  global.change('Connection routing', 'auto')
  assert.equal((await global.flush()).value.network.proxyUrl, sealed)
  const view = mount({ card: account({ network: { mode: 'proxy', proxyUrl: sealed } }) })
  await view.settle(); view.open()
  const route = view.field('Connection routing'), proxy = view.field('Proxy URL'), oauth = view.field('Outlook sign-in method')
  route.props.onChange({ target: { value: 'auto' } })
  proxy.props.onChange({ target: { value: 'http://replacement.example.test:8080' } })
  oauth.props.onChange({ target: { value: 'browser' } })
  assert.equal(savedAccount(view).network.mode, 'auto')
  assert.equal(savedAccount(view).network.proxyUrl, 'http://replacement.example.test:8080')
  assert.equal(savedAccount(view).oauthFlow, 'browser')
  view.change('Proxy URL', '')
  assert.equal(savedAccount(view).network.proxyUrl, sealed)
})

test('blank proxy after a successful autosave retains the latest saved replacement', async () => {
  const replacement = 'http://replacement.example.test:8080'
  const global = await globalView({ network: { mode: 'proxy', proxyUrl: sealed } })
  global.change('Proxy URL', replacement)
  assert.equal((await global.flush()).value.network.proxyUrl, replacement)
  global.change('Proxy URL', '')
  global.change('Connection routing', 'auto')
  assert.equal((await global.flush()).value.network.proxyUrl, replacement)
  const view = mount({ card: account({ network: { mode: 'proxy', proxyUrl: sealed } }), acknowledgeAccounts: true })
  await view.settle(); view.open()
  view.change('Proxy URL', replacement)
  await view.settle()
  view.change('Proxy URL', '')
  assert.equal(savedAccount(view).network.proxyUrl, replacement)
})

test('AgentMail exposes the same projected account configuration without a service call', async () => {
  const view = mount({ card: account({ provider: 'agentmail', authKind: 'password', user: 'inbox-fixture', network: { mode: 'direct' }, agentSendPolicy: { mode: 'approval' } }) })
  await view.settle(); view.open()
  assert.equal(view.field('Connection routing').props.value, 'direct')
  view.change('Connection routing', 'auto')
  assert.deepEqual(savedAccount(view).network, { mode: 'auto' })
  view.change('Assistant sending', 'exact-address')
  view.change('Allowed email addresses (one per line)', 'person@example.test')
  assert.deepEqual(savedAccount(view).agentSendPolicy, { mode: 'exact-address', addresses: ['person@example.test'] })
})

test('read-only global settings disable the added controls', async () => {
  const view = await globalView({ network: { mode: 'proxy', proxyUrl: sealed }, agentSendPolicy: { mode: 'exact-address', addresses: [] } }, { writable: false })
  for (const label of ['Connection routing', 'Proxy URL', 'Assistant sending', 'Allowed email addresses (one per line)', 'Allowed folders (one absolute path per line)']) assert.equal(view.field(label).props.disabled, true, label)
  assert.equal(view.button('Clear saved proxy').props.disabled, true)
})

test('configuration labels are localized without rendering stored proxy references', async () => {
  const view = await globalView({ network: { mode: 'proxy', proxyUrl: sealed } }, { locale: 'zh' })
  assert.ok(view.field('连接方式'))
  assert.ok(view.field('代理地址'))
  assert.ok(view.field('助手发信'))
  assert.ok(view.field('允许访问的文件夹（每行一个绝对路径）'))
  assert.equal(view.text().includes(sealed), false)
})

test('account mail mode stays inherited until edited and then autosaves receive-only', async () => {
  const view = mount({ card: account({}) })
  await view.settle(); view.open()
  assert.equal(view.field('Mail mode').props.value, '')
  view.change('Mail mode', 'receive-only')
  await view.flush()
  assert.equal(savedAccount(view).mailMode, 'receive-only')
})
test('Graph login failure leaves the IMAP SMTP login independent and selectable',async()=>{
 const view=mount({card:account({clientId:'fixture-app',sendTransport:'graph',oauthState:'logged-in'}),acknowledgeAccounts:true,oauthReply:()=>({ok:false,message:'Graph 登录网址无效。'})})
 await view.settle();view.open()
 await view.button('Authorize Graph sending').props.onClick();await view.settle()
 const panels=view.all(view.render(),node=>typeof node.type==='function'&&node.type.name==='OauthLoginPanel')
 const smtp=panels.find(node=>node.props.purpose==='mail')
 assert.ok(smtp,'a separately identified IMAP/SMTP panel remains')
 assert.equal(smtp.props.session,null)
 assert.equal(smtp.props.disabled,false)
 await smtp.props.onStart();await view.settle()
 const loginCalls=view.requests.filter(r=>r.payload?.action==='oauthLogin')
 assert.equal(loginCalls[0].payload.purpose,'graph')
 assert.equal(loginCalls.at(-1).payload.purpose,undefined,'SMTP re-login never inherits Graph purpose')
 view.change('Outlook sending channel','smtp')
 assert.equal(savedAccount(view).sendTransport,'smtp')
})
test('choosing an Outlook channel before entering a mailbox keeps the account draft local', async () => {
  const view = mount({ card: account({ user: '' }) })
  await view.settle()
  view.open()
  view.change('Outlook sending channel', 'graph')
  await view.flush()
  assert.equal(view.saves.length, 0)
  assert.equal(view.field('Outlook sending channel').props.value, 'graph')
})

test('changing Outlook to Gmail clears saved Graph settings before autosave', async () => {
  const view = mount({ card: account({ sendTransport: 'graph', graphLoginUser: 'alias@example.test', graphState: 'logged-in' }) })
  await view.settle()
  view.open()
  view.change('Provider', 'gmail')
  await view.flush()
  const saved = savedAccount(view)
  assert.equal(saved.provider, 'gmail')
  assert.equal(saved.sendTransport, 'smtp')
  assert.equal(saved.graphLoginUser, '')
  view.change('Provider', 'outlook')
  assert.equal(view.field('Outlook sending channel').props.value, 'smtp')
  assert.doesNotMatch(view.text(), /Graph sending is authorized/)
})

test('other Microsoft OAuth providers never offer an unsupported Graph sending channel', async () => {
  const view = mount({ card: account({ provider: 'other-microsoft' }) })
  await view.settle()
  view.open()
  assert.equal(view.all(view.render(), node => node.props['aria-label'] === 'Outlook sending channel').length, 0)
})

test('switching to password SMTP clears the Graph send selection in the same save',async()=>{
 const view=mount({card:account({clientId:'fixture-app',sendTransport:'graph'})});await view.settle();view.open()
 view.change('Authentication','password')
 assert.equal(savedAccount(view).authKind,'password')
 assert.equal(savedAccount(view).sendTransport,'smtp')
})
test('Graph Microsoft login email autosaves separately and can be cleared without changing sender',async()=>{
 const view=mount({card:account({clientId:'fixture-app',sendTransport:'graph'})});await view.settle();view.open()
 view.change('Microsoft sign-in email (optional)','login@qq.com')
 assert.equal(savedAccount(view).graphLoginUser,'login@qq.com');assert.equal(savedAccount(view).user,'owner@example.test')
 view.change('Mail mode','receive-only')
 assert.equal(savedAccount(view).graphLoginUser,'login@qq.com')
 view.change('Microsoft sign-in email (optional)','')
 assert.equal(savedAccount(view).graphLoginUser,'')
 const existing=mount({card:account({clientId:'fixture-app',sendTransport:'graph',graphLoginUser:'saved@qq.com'})});await existing.settle();existing.open()
 assert.equal(existing.field('Microsoft sign-in email (optional)').props.value,'saved@qq.com')
})
test('Outlook Graph channel selection autosaves and keeps the separate authorization button visible',async()=>{
 const view=mount({card:account({clientId:'fixture-app',graphState:'none'})});await view.settle();view.open()
 assert.equal(view.field('Outlook sending channel').props.value,'smtp')
 view.change('Outlook sending channel','graph')
 assert.equal(savedAccount(view).sendTransport,'graph')
 assert.ok(view.button('Authorize Graph sending'))
 assert.match(view.text(),/User.Read and Mail.Send/)
 view.props.detail.list[0]={...view.props.detail.list[0],sendTransport:'graph',graphState:'logged-in'}
 assert.match(view.text(),/Graph sending is authorized/)
 view.change('Mail mode','receive-only')
 assert.equal(savedAccount(view).sendTransport,'graph')
})

test('draft limit shows the default, validates before autosave and respects read-only settings', async () => {
  const view = await globalView()
  const input = () => view.field('Draft limit').props
  assert.equal(input().defaultValue, 50)
  assert.equal(input().min, 1)
  assert.equal(input().max, 300)
  for (const valueAsNumber of [NaN, 0, 1.5, 301]) {
    input().onBlur({ currentTarget: { valueAsNumber } })
    assert.equal(await view.flush(), undefined)
    assert.equal(input()['aria-invalid'], true)
  }
  input().onBlur({ currentTarget: { valueAsNumber: 300 } })
  assert.equal((await view.flush()).value.maxDrafts, 300)
  assert.equal(input()['aria-invalid'], undefined)
  const readonly = await globalView({ maxDrafts: 175 }, { writable: false, locale: 'zh' })
  assert.equal(readonly.field('草稿数量上限').props.defaultValue, 175)
  assert.equal(readonly.field('草稿数量上限').props.disabled, true)
})
