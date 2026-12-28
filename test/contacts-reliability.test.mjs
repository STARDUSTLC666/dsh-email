import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
import { ContactsStore, MAX_CONTACTS } from '../lib/contacts.js'

const early = '2026-01-01T00:00:00.000Z', late = '2026-01-02T00:00:00.000Z'
async function book(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-contacts-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return { home, store: new ContactsStore(home) }
}

test('absorbing a learned contact returns the persisted usage, newest timestamp and curated name', async t => {
  const { home, store } = await book(t)
  const old = await store.save({ name: '张小明', address: 'old@example.invalid', note: '保留' })
  const address = 'new@example.invalid'
  await store.observe([old], { now: early })
  await store.observe([{ address, name: 'Header' }], { now: late })
  await store.observe([{ address }], { now: early })
  const merged = await store.save({ id: old.id, address })
  assert.equal(merged.uses, 2)
  assert.equal(merged.lastSeenAt, late)
  assert.equal(merged.name, old.name)
  assert.equal(merged.note, old.note)
  assert.match(merged.keys, /zxm new/)
  assert.deepEqual(await new ContactsStore(home).list(), [merged])
})

test('a batch learns the first real name once even if a bare address was listed first', async t => {
  const { store } = await book(t)
  const address = '100123@example.invalid'
  const result = await store.observe([
    { address }, { address, name: address.toUpperCase() },
    { address, name: '张小明' }, { address, name: '张三' },
  ])
  assert.deepEqual(result, { added: 1, updated: 0 })
  const [row] = await store.suggest('ZxM')
  assert.equal(row.name, '张小明')
  assert.equal(row.uses, 1)
})

test('learning respects the total book cap and never evicts a manual contact', async t => {
  const { store } = await book(t)
  await store.list()
  const db = new DatabaseSync(join(store.root, 'contacts-v2.sqlite3'))
  try {
    // Seed in one statement to avoid 49,999 per-entry transactions.
    db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < ?)
      INSERT INTO contact (id, address, name, note, source, keys, uses, last_seen_at, created_at, updated_at)
      SELECT printf('00000000-0000-4000-8000-%012d', i), i || '@example.invalid', '', '', 'manual', '',
        0, '', ?, ? FROM seq`).run(MAX_CONTACTS - 1, early, early)
    await store.observe([{ address: 'old@example.invalid' }], { now: early })
    await store.observe([{ address: 'new@example.invalid' }], { now: late })
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM contact').get().n, MAX_CONTACTS)
    assert.deepEqual(db.prepare("SELECT address FROM contact WHERE source='auto'").all().map(r => r.address), ['new@example.invalid'])
  } finally {
    db.close()
  }
})

function panel(context = {}) {
  const source = readFileSync(new URL('../templates/panels/contacts.js', import.meta.url), 'utf8')
  const sandbox = { emailUi: { contactBook: {} }, ...context }
  runInNewContext(source, sandbox)
  return sandbox
}

test('host and composer keep identical ranking with many ties, exact matches, accents and pinyin', async t => {
  const { store } = await book(t)
  const ui = panel()
  for (let i = 0; i < 16; i++) {
    const address = 'same@abc' + (i || '') + '.invalid'
    await store.save({ address, name: i ? 'Émilie ' + i : '张小明' })
    await store.observe([{ address }], { now: i % 2 === 0 ? early : late })
  }
  const rows = await store.list()
  ui.adoptContactRows(rows)
  const expected = rows.map(r => r.address)
  assert.deepEqual((await store.suggest('', 1000)).map(r => r.address), expected)
  assert.deepEqual((await store.suggest('same', 3)).map(r => r.address), expected.slice(0, 3))
  for (const needle of ['', 'same', 'ÉMI', 'saME@abc', 'zxm', 'invalid', '张', 'same@abc.invalid', 'zzz']) {
    assert.deepEqual(Array.from(ui.contactMatches(needle), r => r.address),
      (await store.suggest(needle)).map(r => r.address), needle)
  }
  assert.equal(ui.contactAddressError('test\u0007@example.invalid'), true)
})

test('compose fields share a pending request, recover from failures and ignore stale completions', async () => {
  const pending = []
  const ui = panel({ mailboxApi: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) })
  const fields = [ui.refreshContactBook(), ui.refreshContactBook(), ui.refreshContactBook()]
  assert.equal(pending.length, 1)
  const newer = ui.refreshContactBook(true)
  pending[1].resolve({ contacts: [{ address: 'new@example.invalid' }] })
  await newer
  pending[0].resolve({ contacts: [{ address: 'old@example.invalid' }] })
  await Promise.all(fields)
  assert.equal(ui.contactMatches('')[0].address, 'new@example.invalid')
  const offline = ui.refreshContactBook()
  pending[2].reject(new Error('offline'))
  await offline
  assert.equal(ui.contactMatches('')[0].address, 'new@example.invalid')
  const retry = ui.refreshContactBook()
  ui.adoptContactRows([])
  pending[3].resolve({ contacts: [{ address: 'deleted@example.invalid' }] })
  await retry
  assert.equal(ui.contactMatches('').length, 0, 'a late response cannot undo the panel reload')
})

test('the panel paginates before rendering, searches pinyin across pages and distinguishes empty results', async () => {
  const contacts = Array.from({ length: 101 }, (_, id) => ({
    id: String(id), address: id + '@example.invalid', name: id === 100 ? '张小明' : 'M', keys: id === 100 ? 'zhangxiaoming zxm' : 'm',
  }))
  const slots = []
  let cursor = 0
  const ui = panel({
    AbortController, dt: (_zh, en) => en, React: { useMemo: fn => fn() },
    W: new Proxy({}, { get: (_, key) => key }),
    h: (type, props, ...children) => ({ type, props, children: children.flat() }),
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = initial
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
    },
    useRef: current => ({ current }),
    useEffect(fn) { if (slots.length && !slots.started) { slots.started = true; fn() } },
    mailboxApi: async () => ({ contacts }),
  })
  function render() {
    cursor = 0
    const nodes = []
    function walk(node) {
      if (!node || typeof node !== 'object') return
      nodes.push(node)
      node.children.forEach(walk)
    }
    walk(ui.ContactWorkbench({ active: true }))
    return {
      rows: nodes.filter(node => node.type === 'li').map(n => n.props.key),
      next: () => nodes.find(n => n.children.includes('Next page')).props.onClick(),
      search: value => nodes.find(n => n.props?.type === 'search').props.onChange({ target: { value } }),
      empty: nodes.find(n => n.type === 'Empty')?.props.title,
    }
  }
  render()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(render().rows.length, 50)
  render().next()
  assert.equal(render().rows[0], '50')
  render().search('ZxM')
  assert.deepEqual(render().rows, ['100'])
  render().search('nobody')
  assert.equal(render().empty, 'No matching contacts')
  render().search('')
  assert.equal(render().rows[0], '0')
})

test('a refresh cannot silently move the keyboard selection to a different recipient', () => {
  const slots = []
  let cursor = 0, accepted
  const ui = panel({
    dt: (_zh, en) => en, React: { useMemo: fn => fn() },
    h: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = initial
      return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value }]
    },
    useRef: current => ({ current }),
    useEffect() {},
  })
  function field() {
    cursor = 0
    return ui.RecipientField({ id: 'to', value: 'a', onChange: value => { accepted = value } }).children[0].props
  }
  const choose = key => field().onKeyDown({ key, preventDefault() {} })
  const alice = { id: 'alice', address: 'alice@example.invalid' }
  const amy = { id: 'amy', address: 'amy@example.invalid' }
  ui.adoptContactRows([alice, amy])
  field().onFocus({ currentTarget: { selectionStart: 1 } })
  choose('ArrowDown')
  ui.adoptContactRows([amy, alice])
  assert.equal(field()['aria-activedescendant'], 'to-suggestions-1')
  choose('Enter')
  assert.equal(accepted, alice.address)
  accepted = undefined
  field().onFocus({ currentTarget: { selectionStart: 1 } })
  choose('ArrowDown')
  ui.adoptContactRows([alice])
  assert.equal(field()['aria-activedescendant'], undefined)
  choose('Tab')
  assert.equal(accepted, undefined)
})
