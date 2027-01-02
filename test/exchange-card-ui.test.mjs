import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// The Exchange account card in the generated browser bundle, rendered with the
// minimal React stand-in used by editor-save-state.test.mjs.
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace('return module.exports;', 'module.exports.editors = { AccountCardsEditor }; return module.exports;')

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
  runInNewContext(source, { console, window: { __ModuleLoader__: { load({ factory }) { client = factory(() => react) } } } })
  const render = () => { cursor = 0; return client.editors.AccountCardsEditor(props) }
  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return undefined
    if (predicate(node)) return node
    for (const child of node.children ?? []) { const found = find(child, predicate); if (found) return found }
  }
  const text = pattern => find(render(), node => node.children.some(value => typeof value === 'string' && pattern.test(value)))
  const open = () => find(render(), node => node.type === 'button' && node.children.includes('编辑')).props.onClick()
  const providerSelect = () => find(render(), node => node.type === 'select' && node.children.some(option => option?.props?.value === 'exchange'))
  const address = () => find(render(), node => node.type === 'input' && node.props.placeholder === 'mail.corp.example')
  return { text, open, providerSelect, address }
}

const exchangeCard = extra => ({
  name: 'corp', provider: 'exchange', user: 'zhang@corp.example', hasPassword: true, authKind: 'password',
  ewsUrl: 'mail.corp.example', authUser: 'CORP\\zhang', ...extra,
})

test('an Exchange card asks for the server address and saves only once it has one', () => {
  const states = [], saves = []
  const view = editor({ detail: { list: [exchangeCard()] }, onDraftStatus: blocked => states.push(blocked), onAutoSave: (...args) => saves.push(args) })
  assert.ok(view.text(/Exchange · EWS mail\.corp\.example/))
  view.open()
  assert.equal(view.address().props.value, 'mail.corp.example')
  assert.ok(view.text(/^域账号密码$/))
  assert.ok(view.text(/^Windows 登录名（可选）$/))
  view.address().props.onChange({ target: { value: '' } })
  assert.deepEqual([saves.length, states.at(-1)], [0, true])
  assert.ok(view.text(/Exchange 账号还没有服务器地址/))
  view.address().props.onChange({ target: { value: 'ex01.corp.example' } })
  assert.deepEqual([saves.length, states.at(-1)], [1, false])
  const [[card]] = saves[0]
  assert.deepEqual([card.provider, card.ewsUrl, card.ewsAuth, card.authUser, card.saveSent], ['exchange', 'ex01.corp.example', '', 'CORP\\zhang', false])
  assert.equal(card.password, undefined, 'the stored domain password is kept')
})

test('the provider list offers on-premises Exchange, and an unfinished card says what is missing', () => {
  const view = editor({ detail: { list: [exchangeCard({ ewsUrl: '' })] } })
  assert.ok(view.text(/Exchange · 尚未填写服务器地址/))
  view.open()
  const options = view.providerSelect().children.map(option => [option.props.value, option.children.join('')])
  assert.deepEqual(options.filter(([value]) => value === 'exchange'), [['exchange', 'Exchange（公司自建，EWS）']])
})

test('switching an Exchange card to another provider clears the Windows sign-in name', () => {
  const saves = []
  const view = editor({ detail: { list: [exchangeCard()] }, onAutoSave: (...args) => saves.push(args) })
  view.open()
  view.providerSelect().props.onChange({ target: { value: 'qq' } })
  const [[card]] = saves.at(-1)
  assert.deepEqual([card.provider, card.authUser, card.ewsUrl], ['qq', '', undefined])
  assert.equal(view.address(), undefined)
})
