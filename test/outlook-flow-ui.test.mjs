import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import * as styleKit from '../templates/style-switcher.js'

// Execute the editable account UI with its real workbench/style helpers.
// React hooks are a local fixture; no generated bundle, browser or mail service is used.
const source = readFileSync(new URL('../templates/client.js', import.meta.url), 'utf8')
const workbench = readFileSync(new URL('../templates/workbench-ui.js', import.meta.url), 'utf8')

function editor(props, locale = 'zh') {
  const slots = []
  let cursor = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => { slots[index] = typeof value === 'function' ? value(slots[index]) : value }]
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial } },
    useEffect() {},
  }
  let client
  runInNewContext(workbench + '\n' + source.replace('return module.exports;', 'module.exports.editors = { AccountCardsEditor, applyUiLocale }; return module.exports;'), {
    console,
    emailUi: { styleKit, ui: {}, clsx: (...classes) => classes.filter(Boolean).join(' ') },
    window: { __ModuleLoader__: { load({ factory }) { client = factory(() => react) } } },
  })
  client.editors.applyUiLocale(locale)
  const render = () => { cursor = 0; return client.editors.AccountCardsEditor(props) }
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.children ?? []) { const found = find(child, predicate); if (found) return found }
  }
  const text = (node, pattern) => find(node, n => n.children.some(v => typeof v === 'string' && pattern.test(v)))
  const open = () => find(render(), n => n.type === 'button' && n.children.includes(locale === 'zh' ? '编辑' : 'Edit')).props.onClick()
  const advanced = () => find(render(), n => n.type === 'details' && /dshe-advanced-box/.test(n.props.className ?? ''))
  const toggle = () => find(render(), n => n.type === 'select' && n.props['aria-label'] === (locale === 'zh' ? 'Outlook 登录方式' : 'Outlook sign-in method'))
  const panel = () => {
    const node = find(render(), n => typeof n.type === 'function' && n.type.name === 'OauthLoginPanel')
    return node ? node.type(node.props) : undefined
  }
  return { render, find, text, open, advanced, toggle, panel }
}

const gmail = extra => ({ name: 'mail', provider: 'gmail', user: 'owner@gmail.com', authKind: 'oauth2', oauthProvider: 'google', ...extra })
const outlook = extra => ({ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthProvider: 'microsoft', oauthDefaultClientId: 'fixture-community-app', ...extra })

test('Outlook shows the three account choices, including its inherited method', () => {
  const saves = []
  const view=editor({ detail:{list:[outlook({oauthDefaultFlow:'browser',oauthFlow:'browser'})]}, onAutoSave: (...args) => saves.push(args) })
  view.open()
  assert.equal(view.toggle().props.value,'')
  assert.deepEqual([...view.toggle().children].map(option=>option.props.value),['','device','browser'])
  assert.ok(view.text(view.toggle(),/继承全局（浏览器登录）/))
  assert.equal(view.advanced().props.open, false)
  assert.equal(view.find(view.advanced(), n => n.props?.['aria-label'] === 'Outlook 登录方式'), undefined)
  assert.ok(view.text(view.render(), /不确定就保留全局设置/))
  const help = view.find(view.render(), n => n.type === 'details' && view.text(n, /公司 Exchange 邮箱怎么连/))
  assert.ok(help)
  assert.ok(!help.props.open)
  assert.ok(view.text(help, /Exchange Online/))
  assert.ok(view.text(help, /自定义服务器/))
  view.toggle().props.onChange({target:{value:'device'}})
  assert.equal(view.toggle().props.value,'device')
  assert.equal(saves.at(-1)[0][0].oauthFlow, 'device')
  assert.equal(saves.at(-1)[2], false)
  assert.equal(view.text(view.panel(), /使用浏览器登录 Outlook/), undefined)
  view.toggle().props.onChange({target:{value:'browser'}})
  assert.equal(view.toggle().props.value,'browser')
  assert.equal(saves.at(-1)[0][0].oauthFlow, 'browser')
  assert.ok(view.text(view.panel(), /使用浏览器登录 Outlook/))
  view.toggle().props.onChange({target:{value:''}})
  assert.equal(view.toggle().props.value,'')
  assert.equal(saves.at(-1)[0][0].oauthFlow, '')
  assert.ok(view.text(view.panel(), /使用浏览器登录 Outlook/), 'inheriting again uses the global browser method')
})

// A selector nested under the connection details is inaccessible while they are closed.
test('Outlook method is available in the login area without opening advanced settings', () => {
  for (const oauthFlowSetting of ['', 'browser']) {
    const view = editor({ detail: { list: [outlook({ oauthDefaultFlow: 'device', oauthFlow: oauthFlowSetting || 'device', oauthFlowSetting })] } })
    view.open()
    const tree = view.render()
    const advanced = view.find(tree, node => node.type === 'details' && /dshe-advanced-box/.test(node.props.className ?? ''))
    const isMethod = node => node.type === 'select' && node.props['aria-label'] === 'Outlook 登录方式'
    assert.ok(view.find(tree, isMethod), 'the account exposes its Outlook method')
    assert.equal(Boolean(view.find(advanced, isMethod)), false, 'Outlook method must be outside advanced settings')
    assert.equal(Boolean(advanced.props.open), false, 'a saved login method must not expand connection settings')
    const loginArea = view.find(tree, node => node.children.some(isMethodOrField) && node.children.some(isLogin))
    function isLogin(node) { return typeof node?.type === 'function' && node.type.name === 'OauthLoginPanel' }
    function isMethodOrField(node) { return Boolean(view.find(node, isMethod)) }
    assert.ok(loginArea, 'the method and login panel share the account login area')
    assert.ok(loginArea.children.findIndex(isMethodOrField) < loginArea.children.findIndex(isLogin), 'choose a method before its login panel')
  }
})
test('Gmail keeps its application input and has no Outlook method selector', () => {
  const view=editor({detail:{list:[gmail()]}, onAutoSave() {} })
  view.open()
  assert.equal(view.toggle(),undefined)
  assert.equal(view.text(view.render(), /Exchange Online/), undefined)
  assert.ok(view.find(view.panel(),node=>node.type==='input' && /googleusercontent/.test(node.props.placeholder || '')))
})
test('password accounts do not show an Outlook login method selector', () => {
  const view=editor({detail:{list:[{name:'local',provider:'qq',user:'fixture@example.test',hasPassword:true}]}})
  view.open()
  assert.equal(view.toggle(),undefined)
})

// Missing help or hiding it in advanced settings loses the published Exchange path.
test('Outlook offers bilingual Exchange guidance beside the account login method', () => {
  for (const [locale, summary, hint, custom] of [
    ['zh', '公司 Exchange 邮箱怎么连？', /不确定就保留全局设置/, /自定义服务器/],
    ['en', 'How do I connect a work Exchange mailbox?', /Not sure\? Keep the global setting/, /Custom server/],
  ]) {
    const view = editor({ detail: { list: [outlook()] } }, locale)
    view.open()
    const tree = view.render()
    const isHelp = node => node.type === 'details' && node.children.some(child => child?.type === 'summary' && child.children.includes(summary))
    const help = view.find(tree, isHelp)
    assert.ok(help, locale + ': Exchange connection guidance is available')
    const advanced = view.find(tree, node => node.type === 'details' && /dshe-advanced-box/.test(node.props.className ?? ''))
    assert.equal(Boolean(view.find(advanced, isHelp)), false, 'Exchange guidance is outside advanced settings')
    assert.equal(Boolean(help.props.open), false, 'the optional help starts collapsed')
    assert.ok(view.text(tree, hint), locale + ': the selector explains how to choose a login method')
    assert.ok(view.text(help, /Microsoft 365.*Exchange Online.*Graph.*(?:只读|read-only)/))
    assert.ok(view.text(help, /IMAP.*SMTP AUTH/))
    assert.ok(view.text(help, custom))
    assert.ok(view.text(help, /EWS.*MAPI/))
    const other = editor({ detail: { list: [outlook({ provider: 'other-microsoft' })] } }, locale)
    other.open()
    assert.ok(other.toggle(), 'other Microsoft OAuth accounts retain the login-method choice')
    assert.equal(other.find(other.render(), isHelp), undefined, 'Exchange help is scoped to the Outlook preset')
  }
})

test('Graph uses browser login only and makes write consent explicit in the account editor', () => {
  const draft = {name:'preview',provider:'exchange-graph',user:'preview@example.invalid',clientId:'00000000-0000-0000-0000-000000000001',authKind:'oauth2',oauthProvider:'microsoft',oauthFlow:'browser',graphWrite:false}
  const saves=[]
  const view=editor({detail:{list:[draft]},onAutoSave:(...args)=>saves.push(args)})
  view.open()
  const select=view.find(view.render(), n=>n.type==='select' && n.children.some(c=>c?.props?.value==='exchange-graph'))
  assert.ok(select)
  const label=view.find(view.render(), n=>n.type==='label' && n.children.some(c=>typeof c==='string' && (c.includes('Graph') && /new sign-in|\u9700\u91cd\u65b0\u6388\u6743/.test(c))))
  assert.ok(label)
  const checkbox=view.find(label,n=>n.type==='input'&&n.props.type==='checkbox')
  assert.equal(checkbox.props.checked,false)
  assert.ok(view.panel())
  assert.ok(view.text(view.panel(), /使用浏览器登录 Microsoft 365/))
  assert.equal(view.text(view.panel(), /登录 Outlook|自定义/),undefined)
  assert.equal(view.text(view.render(), /未定义预设/),undefined)
  assert.ok(view.text(view.render(), /Microsoft Graph · 只读/))
  assert.equal(view.toggle(),undefined)
  assert.equal(view.text(view.render(), /IMAP \/ SMTP/), undefined)
  assert.equal(view.find(view.render(), n => n.type === 'select' && n.children.some(c => c?.props?.value === 'password')), undefined)
  checkbox.props.onChange({target:{checked:true}})
  assert.equal(saves.at(-1)?.[0]?.[0]?.graphWrite,true)
  assert.ok(view.text(view.render(), /Microsoft Graph · 读写和发信/))
})
