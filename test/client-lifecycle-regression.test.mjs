import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const settle = () => new Promise(resolve => setImmediate(resolve))
const mail = { newCount: 1, messages: [{ subject: 'new arrival', from: [] }] }
const empty = { newCount: 0, messages: [] }
const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  .replace('return module.exports;', `module.exports.probe = {
    startWhaleWidget, toggle: () => toggleWhaleWidget(), EmailSettingsSection,
    preference: value => updateWhalePreference(value), getTab: () => emailActiveTab, AccountCardsEditor
  }; return module.exports;`)

// Drive the real browser entry with a deliberately uncancellable, arbitrarily
// ordered transport. Aborting a fetch alone cannot retract a resolved response.
async function mount(t, { enabled = true, whale = { url: '/image' }, react = {} } = {}) {
  const timers = new Map(), events = new Map(), calls = [], holds = new Map()
  let client, serial = 0
  const element = tag => ({ tag, children: [], attributes: new Map(),
    setAttribute(key, value) { this.attributes.set(key, String(value)) },
    appendChild(child) { this.children.push(child) },
    replaceChildren() { this.children = [] },
    get childElementCount() { return this.children.length },
    remove() { this.removed = true } })
  const document = { hidden: false, body: element('body'), createElement: element, querySelector: () => null,
    addEventListener(key, fn) { events.set(key, fn) }, removeEventListener(key) { events.delete(key) } }
  const state = { newMailPopup: enabled, hasAccounts: true, whale, revision: 1, confirm: false }
  runInNewContext(source, {
    window: { confirm: () => state.confirm, __ModuleLoader__: { load({ factory }) { client = factory(() => react) } }, addEventListener() {}, removeEventListener() {} },
    document, AbortController,
    setTimeout(fn, delay) { const id = ++serial; timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
    async fetch(url, { body, signal }) {
      const payload = body && JSON.parse(body)
      const action = payload?.action ?? 'snapshot'
      calls.push({ action, signal, payload })
      const wait = holds.get(action)
      holds.delete(action)
      const reply = wait ? await wait : undefined
      if (action === 'save') {
        if (payload.expectedRevision !== state.revision) {
          return { ok: false, status: 409, json: async () => ({ ok: false, error: { code: 'settings-conflict' } }) }
        }
        state.newMailPopup = payload.value.newMailPopup
        state.revision++
      }
      const value = reply ?? (action === 'watch' ? empty : action === 'notificationState' ? { ...state }
        : { settings: { value: { newMailPopup: state.newMailPopup }, revision: state.revision }, accounts: [] })
      return { ok: true, json: async () => ({ ok: true, value }) }
    },
  })
  const dispose = client.probe.startWhaleWidget()
  t.after(dispose)
  await settle()
  const find = (name, node = document.body) => node.attributes.get('data-whale') === name
    ? node : node.children.map(child => find(name, child)).find(Boolean)
  return { state, timers, events, calls, dispose, probe: client.probe, find,
    count: action => calls.filter(call => call.action === action).length,
    hold(action) { const d = Promise.withResolvers(); holds.set(action, d.promise); return d },
    visibility(hidden) { document.hidden = hidden; events.get('visibilitychange')() },
    async advance(delay = 30000) {
      const tasks = [...timers].filter(([, timer]) => timer.delay === delay)
      assert.equal(tasks.length, 1, 'expected exactly one timer with delay ' + delay)
      const [[id, timer]] = tasks
      timers.delete(id); timer.fn(); await settle()
    } }
}

test('hiding during notificationState cancels the read; returning immediately uses the new preference', async t => {
  const f = await mount(t)
  const stale = f.hold('notificationState')
  await f.advance()
  const request = f.calls.at(-1)
  f.visibility(true)
  f.state.newMailPopup = false
  f.visibility(false)
  await settle()
  assert.equal(f.count('notificationState'), 3, 'new foreground tick cannot wait for the obsolete one')
  assert.equal(request.signal.aborted, true)
  stale.resolve({ ...f.state, newMailPopup: true })
  await settle()
  assert.equal(f.count('watch'), 1)
  await f.advance()
  assert.equal(f.count('watch'), 1)
})

test('a superseded automatic check cannot reopen a card or reschedule over a newer poll', async t => {
  const f = await mount(t)
  const stale = f.hold('watch')
  await f.advance()
  f.visibility(true)
  const fresh = f.hold('watch')
  f.visibility(false)
  await settle()
  stale.resolve(mail)
  await settle()
  assert.equal(f.find('card'), undefined)
  assert.equal(f.timers.size, 0, 'the new check is pending')
  fresh.resolve(mail)
  await settle()
  assert.ok(f.find('item'))
  await f.advance()
  assert.equal(f.count('watch'), 4)
})

test('closing, hiding, disabling or unloading invalidates a pending manual check', async t => {
  for (const action of ['close', 'hidden', 'disable', 'unload']) {
    const f = await mount(t)
    await f.probe.toggle()
    const pending = f.hold('watch')
    f.find('check').onclick()
    await settle()
    const request = f.calls.at(-1)
    if (action === 'close') f.find('close').onclick()
    if (action === 'hidden') f.visibility(true)
    if (action === 'disable') f.probe.preference(false)
    if (action === 'unload') f.dispose()
    pending.resolve(mail)
    await settle()
    assert.equal(request.action, 'watch')
    assert.equal(request.signal?.aborted, true, action)
    assert.equal(f.find('card'), undefined, action)
    assert.equal(f.timers.size, action === 'hidden' || action === 'unload' ? 0 : 1, action)
    if (action === 'unload') assert.equal(f.events.size, 0)
  }
})

test('closing during the manual state read stops watch and leaves a reopened card untouched', async t => {
  const f = await mount(t, { enabled: false })
  await f.probe.toggle()
  const pending = f.hold('notificationState')
  f.find('check').onclick()
  f.find('close').onclick()
  await f.probe.toggle()
  const replacement = f.find('card')
  pending.resolve(f.state)
  await settle()
  assert.equal(f.count('watch'), 0)
  assert.equal(f.find('card'), replacement)
  assert.equal(f.timers.size, 2, 'only the current card and next poll own timers')
})

test('hiding before the courier artwork arrives cancels a manual summon', async t => {
  const f = await mount(t, { whale: {} })
  const pending = f.hold('notificationState')
  const opening = f.probe.toggle()
  f.visibility(true)
  pending.resolve(f.state)
  await opening
  assert.equal(f.find('card'), undefined)
  assert.equal(f.timers.size, 0)
})

test('manual and automatic checks share an in-flight watch in either order', async t => {
  const f = await mount(t)
  await f.probe.toggle()
  const first = f.hold('watch')
  await f.advance()
  f.find('check').onclick()
  await settle()
  assert.equal(f.count('watch'), 2, 'one baseline and one shared check')
  first.resolve(mail)
  await settle()
  assert.match(f.find('bubble').textContent, /1 封新邮件/)
  const second = f.hold('watch')
  f.find('check').onclick()
  await settle()
  await f.advance()
  assert.equal(f.count('watch'), 3)
  second.resolve(empty)
  await settle()
  assert.match(f.find('bubble').textContent, /暂无新邮件/)
  await f.advance()
  assert.equal(f.count('watch'), 4)
})

test('a failed check backs off, a successful poll restores cadence, and abort is not a failure', async t => {
  const f = await mount(t)
  for (const delay of [30000, 30000, 60000]) {
    const pending = f.hold('watch')
    await f.advance(delay)
    pending.reject(new Error('offline'))
    await settle()
  }
  await f.advance(120000)
  await f.advance()
  const pending = f.hold('watch')
  await f.advance()
  f.visibility(true)
  pending.reject(new Error('aborted'))
  await settle()
  assert.equal(f.timers.size, 0)
  f.visibility(false)
  await settle()
  await f.advance()
})

test('keyboard users can open the inbox from a notification row and dismiss the popup', async t => {
  const f = await mount(t)
  const pending = f.hold('watch')
  await f.advance()
  pending.resolve(mail)
  await settle()
  const row = f.find('item')
  assert.equal(row.attributes.get('role'), 'button')
  assert.equal(row.attributes.get('tabindex'), '0')
  let prevented = 0
  row.onkeydown({ key: 'Enter', preventDefault() { prevented++ } })
  assert.equal(prevented, 1)
  assert.equal(f.probe.getTab(), 'mailbox')
  f.find('card').onkeydown({ key: 'Escape', preventDefault() { prevented++ } })
  assert.equal(f.find('card'), undefined)
  assert.equal(prevented, 2)
})

const findNode = (node, predicate) => predicate(node) ? node : node?.children?.map(n => findNode(n, predicate)).find(Boolean)
const popupField = tree => findNode(tree, n => n?.children?.includes('显示新邮件弹窗')).children[0]

async function editor(t, cardProps) {
  // Keep hook state and run effect cleanup across edits of the actual settings component.
  let cursor = 0
  const slots = [], effects = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children: children.flat(Infinity) }),
    cloneElement: node => node,
    useId: () => 'test',
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v }]
    },
    useRef(initial) { return slots[cursor++] ??= { current: initial } },
    useCallback(fn) { return slots[cursor++] ??= fn },
    useEffect(fn, deps) {
      const i = cursor++
      if (!slots[i] || !deps || deps.some((v, n) => !Object.is(slots[i].deps?.[n], v))) {
        effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() } })
      }
    },
  }
  react.useLayoutEffect = react.useEffect
  const f = await mount(t, { react })
  const render = async () => {
    cursor = 0
    const tree = cardProps ? f.probe.AccountCardsEditor(cardProps) : f.probe.EmailSettingsSection({ workbench: true })
    for (const effect of effects.splice(0)) effect()
    await settle()
    return tree
  }
  await render()
  return { f, render }
}

test('a mounted workbench previews unsaved edits, then follows changes saved by another tab', async t => {
  const { f, render } = await editor(t)
  const tree = await render()
  f.state.newMailPopup = false
  await f.advance()
  assert.equal(f.count('watch'), 1, 'opening the workbench cannot pin an old setting')
  f.state.newMailPopup = true
  await f.advance()
  assert.equal(f.count('watch'), 2)
  popupField(tree).props.onChange({ target: { checked: false } })
  await render()
  await f.advance()
  assert.equal(f.count('watch'), 2, 'local unsaved override wins while debounce is pending')
  await f.advance(800)
  await render()
  assert.equal(f.count('save'), 1)
  assert.equal(f.state.newMailPopup, false)
  f.state.newMailPopup = true
  await f.advance()
  assert.equal(f.count('watch'), 3, 'saved edits release the temporary override')
  assert.equal(f.count('snapshot'), 1, 'polls never reload the editor')
})

test('settings conflict pauses writes, keeps the draft and requires confirmation before reloading', async t => {
  const { f, render } = await editor(t)
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  f.state.revision++
  await f.advance(800)
  assert.equal(f.count('save'), 1, 'never replay the full stale form with a freshly fetched revision')
  assert.equal(f.count('snapshot'), 1)
  assert.equal(f.state.newMailPopup, true)
  const tree = await render()
  assert.equal(popupField(tree).props.checked, false)
  const discard = findNode(tree, n => n?.children?.includes('放弃修改并重新加载'))
  await discard.props.onClick()
  assert.equal(f.count('snapshot'), 1, 'cancelled reload keeps local edits')
  assert.equal(popupField(await render()).props.checked, false)
  const other = findNode(tree, n => n?.children?.includes('打开邮件后标记为已读')).children[0]
  other.props.onChange({ target: { checked: false } })
  await render()
  assert.ok([...f.timers.values()].every(timer => timer.delay !== 800), 'no more autosaves while stale')
  f.state.confirm = true
  const failedReload = f.hold('snapshot')
  const failure = discard.props.onClick()
  failedReload.reject(new Error('offline'))
  await failure
  assert.equal(popupField(await render()).props.checked, false, 'reload failure keeps local edits')
  await discard.props.onClick()
  assert.equal(popupField(await render()).props.checked, true)
  assert.equal(f.count('save'), 1)
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  await f.advance(800)
  assert.equal(f.state.newMailPopup, false, 'a reviewed edit can now be saved')
  assert.equal(f.calls.at(-1).payload.expectedRevision, 2)
})

test('a second edit during an in-flight save is serialized, even when reverting the first edit', async t => {
  const { f, render } = await editor(t)
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  const first = f.hold('save')
  await f.advance(800)
  popupField(await render()).props.onChange({ target: { checked: true } })
  await render()
  await f.advance(800)
  assert.equal(f.count('save'), 1, 'second save waits for the first revision')
  first.resolve()
  await settle()
  assert.deepEqual(f.calls.filter(c => c.action === 'save').map(c => [c.payload.expectedRevision, c.payload.value.newMailPopup]),
    [[1, false], [2, true]])
  assert.equal(f.state.newMailPopup, true)
  assert.equal(f.count('snapshot'), 1)
})

test('a conflict also blocks a newer queued save and an immediate card save', async t => {
  const { f, render } = await editor(t)
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  const first = f.hold('save')
  await f.advance(800)
  popupField(await render()).props.onChange({ target: { checked: true } })
  await render()
  await f.advance(800)
  f.state.revision++
  first.resolve()
  await settle()
  const cards = findNode(await render(), n => n?.type?.name === 'AccountCardsEditor')
  const result = await cards.props.onAutoSave([], '', true)
  assert.equal(result.ok, false)
  assert.equal(f.count('save'), 1)
  assert.equal(f.count('serializeAccounts'), 0)
})

test('failed account persistence never starts OAuth against the previously saved account', async t => {
  const { f, render } = await editor(t, {
    detail: { list: [{ name: 'work', provider: 'outlook', user: 'owner@example.test', authKind: 'oauth2', oauthProvider: 'microsoft' }] },
    onAutoSave: async () => ({ ok: false, reason: 'settings-conflict' }),
  })
  const edit = findNode(await render(), n => n?.type === 'button' && n.children.includes('编辑'))
  edit.props.onClick()
  const panel = () => render().then(tree => findNode(tree, n => n?.type?.name === 'OauthLoginPanel'))
  await (await panel()).props.onStart()
  assert.equal(f.count('oauthLogin'), 0)
  assert.equal((await panel()).props.disabled, false)
})

test('a manual check supersedes a pending background state read without checking twice', async t => {
  const f = await mount(t)
  await f.probe.toggle()
  const pending = f.hold('notificationState')
  await f.advance()
  const request = f.calls.at(-1)
  f.find('check').onclick()
  await settle()
  pending.resolve(f.state)
  await settle()
  assert.equal(f.count('watch'), 2, 'initial baseline plus the requested manual check')
  assert.equal(request.signal.aborted, true)
  await f.advance()
  assert.equal(f.count('watch'), 3)
})

test('clearing the last mailbox removes old automatic notifications and resets the silent baseline', async t => {
  const f = await mount(t)
  const first = f.hold('watch')
  await f.advance()
  first.resolve(mail)
  await settle()
  assert.ok(f.find('item'))
  f.state.hasAccounts = false
  await f.advance()
  assert.equal(f.find('item'), undefined)
  f.state.hasAccounts = true
  const next = f.hold('watch')
  await f.advance()
  next.resolve(mail)
  await settle()
  assert.equal(f.find('item'), undefined)
})

test('undoing a notification edit before autosave cancels the write and any unwanted check', async t => {
  const { f, render } = await editor(t)
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  await f.advance(800)
  const saved = await render()
  popupField(saved).props.onChange({ target: { checked: true } })
  await render()
  const pending = f.hold('watch')
  await f.advance()
  const request = f.calls.at(-1)
  assert.equal(request.action, 'watch')
  popupField(await render()).props.onChange({ target: { checked: false } })
  await render()
  pending.resolve(mail)
  await settle()
  assert.equal(request.signal.aborted, true)
  assert.equal(f.count('save'), 1)
  assert.ok([...f.timers.values()].every(timer => timer.delay !== 800))
})
