import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// Account editor interactions against the generated browser bundle.
// 渲染方式同 editor-save-state.test.mjs：在 vm 里跑打包后的 lib/client.js，React 用最小桩。
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function editor(props) {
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
  runInNewContext(source.replace('return module.exports;', 'module.exports.editors = { AccountCardsEditor }; return module.exports;'), {
    console,
    window: { __ModuleLoader__: { load({ factory }) { client = factory(() => react) } } },
  })
  const render = () => { cursor = 0; return client.editors.AccountCardsEditor(props) }
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.children ?? []) { const found = find(child, predicate); if (found) return found }
  }
  const text = (node, pattern) => find(node, n => n.children.some(v => typeof v === 'string' && pattern.test(v)))
  const open = () => find(render(), n => n.type === 'button' && n.children.includes('编辑')).props.onClick()
  const advanced = () => find(render(), n => n.type === 'details' && /dshe-advanced-box/.test(n.props.className ?? ''))
  const toggle = () => find(render(), n => n.type === 'select' && n.props['aria-label'] === 'Outlook 登录方式')
  const panel = () => {
    const node = find(render(), n => typeof n.type === 'function' && n.type.name === 'OauthLoginPanel')
    return node ? node.type(node.props) : undefined
  }
  return { render, find, text, open, advanced, toggle, panel }
}

const gmail = extra => ({ name: 'mail', provider: 'gmail', user: 'owner@gmail.com', authKind: 'oauth2', oauthProvider: 'google', ...extra })
const outlook = extra => ({ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthProvider: 'microsoft', oauthDefaultClientId: 'fixture-community-app', ...extra })

test('Outlook shows the three account choices, including its inherited method', () => {
  const view=editor({ detail:{list:[outlook({oauthDefaultFlow:'browser',oauthFlow:'browser'})]}, onAutoSave() {} })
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
  assert.ok(view.text(help, /Exchange（公司自建，EWS）/))
  assert.equal(view.text(help, /暂不支持/), undefined)
  view.toggle().props.onChange({target:{value:'device'}})
  assert.equal(view.toggle().props.value,'device')
  assert.ok(view.text(view.panel(), /登录 Microsoft 账号/))
  view.toggle().props.onChange({target:{value:'browser'}})
  assert.equal(view.toggle().props.value,'browser')
  assert.ok(view.text(view.panel(), /使用浏览器登录 Outlook/))
  view.toggle().props.onChange({target:{value:''}})
  assert.equal(view.toggle().props.value,'')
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
  assert.equal(view.toggle(),undefined)
  checkbox.props.onChange({target:{checked:true}})
  assert.equal(saves.at(-1)?.[0]?.[0]?.graphWrite,true)
})
