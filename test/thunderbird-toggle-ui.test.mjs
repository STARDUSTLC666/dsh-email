import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// 「Thunderbird 兼容模式」开关：登录面板不再有登录方式下拉，开关只在 OAuth 卡片的高级设置里。
// 渲染方式同 editor-save-state.test.mjs：在 vm 里跑打包后的 lib/client.js，React 用最小桩。
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const MOZILLA_GOOGLE_ID = '406964657835-aq8lmia8j95dhl1a2bvharmfk3t1hgqj.apps.googleusercontent.com'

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
  const toggle = () => find(render(), n => typeof n.type === 'function' && n.props.label === 'Thunderbird 兼容模式')
  const panel = () => {
    const node = find(render(), n => typeof n.type === 'function' && n.type.name === 'OauthLoginPanel')
    return node ? node.type(node.props) : undefined
  }
  return { render, find, text, open, advanced, toggle, panel }
}

const gmail = extra => ({ name: 'mail', provider: 'gmail', user: 'owner@gmail.com', authKind: 'oauth2', oauthProvider: 'google', ...extra })
const outlook = extra => ({ name: 'work', provider: 'outlook', user: 'w@outlook.com', authKind: 'oauth2', oauthProvider: 'microsoft', oauthDefaultClientId: '15dcd5aa-00dd-487f-82d7-1d2b2c299e14', ...extra })

test('源码：登录面板不再有「登录方式」下拉框', () => {
  assert.doesNotMatch(source, /dshe-oauth-flow/)
  assert.doesNotMatch(source, /flowField/)
  assert.doesNotMatch(source, /onOauthFlow/)
})

test('OAuth 卡片的高级设置里有开关，默认关闭且高级区不展开；登录面板没有下拉', () => {
  for (const card of [outlook(), gmail()]) {
    const view = editor({ detail: { list: [card] }, onAutoSave() {} })
    view.open()
    const toggle = view.toggle()
    assert.ok(toggle, card.provider + ' 卡片有开关')
    assert.equal(toggle.props.checked, false)
    assert.ok(view.text(view.advanced(), /仅当正常登录被所属组织拦截/), '开关旁有警示')
    assert.equal(view.advanced().props.open, false)
    const panel = view.panel()
    assert.equal(view.find(panel, n => n.type === 'select'), undefined, '登录面板没有下拉框')
    assert.equal(view.text(panel, /当前使用 Thunderbird 兼容模式/), undefined)
  }
})

test('密码卡片没有这个开关', () => {
  const view = editor({ detail: { list: [{ name: 'qq', provider: 'qq', user: 'me@qq.com', hasPassword: true }] } })
  view.open()
  assert.ok(view.advanced())
  assert.equal(view.toggle(), undefined)
})

test('Google 卡片已开启：高级区默认展开，隐藏客户端 ID 输入并显示内置 ID 与提示', () => {
  const view = editor({ detail: { list: [gmail({ oauthFlow: 'thunderbird', oauthDefaultClientId: MOZILLA_GOOGLE_ID })] }, onAutoSave() {} })
  view.open()
  assert.equal(view.toggle().props.checked, true)
  assert.equal(view.advanced().props.open, true)
  assert.ok(view.text(view.advanced(), /开启后无需填写自己的 Google 客户端 ID/))
  const panel = view.panel()
  assert.ok(view.text(panel, /当前使用 Thunderbird 兼容模式（可在高级设置中关闭）/))
  assert.equal(view.find(panel, n => n.type === 'input'), undefined, '没有客户端 ID / 密钥输入')
  assert.equal(view.text(panel, /请先填写自己的 Google Desktop app 客户端 ID/), undefined)
  assert.ok(view.text(panel, new RegExp('Thunderbird 的公开客户端 ID：' + MOZILLA_GOOGLE_ID.replace(/\./g, '\\.'))))
  assert.ok(view.find(panel, n => n.type === 'button' && n.children.some(v => typeof v === 'string' && /Thunderbird 兼容/.test(v))))
})

test('Google 卡片关闭时仍要求自己的客户端 ID', () => {
  const view = editor({ detail: { list: [gmail()] }, onAutoSave() {} })
  view.open()
  const panel = view.panel()
  assert.ok(view.find(panel, n => n.type === 'input' && n.props.placeholder === '…apps.googleusercontent.com'))
  assert.ok(view.text(panel, /请先填写自己的 Google Desktop app 客户端 ID/))
})

test('切换开关写回草稿（未保存时草稿优先），开启后高级区展开，关闭写回空串', () => {
  const saves = []
  const view = editor({ detail: { list: [outlook()] }, onAutoSave: (...args) => saves.push(args) })
  view.open()
  view.toggle().props.onChange(true)
  assert.equal(view.toggle().props.checked, true, '快照还是旧值时草稿优先')
  assert.equal(view.advanced().props.open, true)
  assert.ok(view.text(view.panel(), /当前使用 Thunderbird 兼容模式/))
  assert.equal(saves.at(-1)?.[0]?.[0]?.oauthFlow, 'thunderbird', '开 → 写入 thunderbird')
  view.toggle().props.onChange(false)
  assert.equal(view.toggle().props.checked, false)
  assert.equal(saves.at(-1)?.[0]?.[0]?.oauthFlow, '', '关 → 空串（后端删键）')
  assert.equal(view.text(view.panel(), /当前使用 Thunderbird 兼容模式/), undefined)
})
