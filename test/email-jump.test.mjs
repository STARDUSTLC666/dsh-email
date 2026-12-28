import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

function loadTestHooks() {
  let definition
  const react = { createElement: () => ({}), useEffect() {} }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8').replace('return module.exports;', 'module.exports._test = { normalizeJumpTarget, normalizeUidForAccount, subjectMatchesHint }; return module.exports;'), {
    window: { __ModuleLoader__: { load(entry) { definition = entry } } },
  })
  const client = definition.factory((name) => {
    if (name === 'react') return react
    throw new Error('Unexpected eager UI dependency: ' + name)
  })
  return client._test
}

test('dsh-email:jump target validation', () => {
  const { normalizeJumpTarget } = loadTestHooks()
  const parse = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(parse(normalizeJumpTarget({ uid: '101', account: 'Ansel', folder: 'INBOX', subject: 'Hello' })), { uid: '101', account: 'Ansel', folder: 'INBOX', subject: 'Hello' })
  assert.deepEqual(parse(normalizeJumpTarget({ uid: 5 })), { uid: 5 })
  assert.equal(normalizeJumpTarget({ uid: 0 }), null)
  assert.equal(normalizeJumpTarget({ uid: -1 }), null)
  assert.equal(normalizeJumpTarget({ uid: '' }), null)
  assert.equal(normalizeJumpTarget({ uid: 'a\nb' }), null)
  assert.equal(normalizeJumpTarget({ uid: '1', account: '' }), null)
  assert.equal(normalizeJumpTarget({ uid: '1', folder: 'x'.repeat(1025) }), null)
  assert.equal(normalizeJumpTarget({ uid: '1', subject: 3 }), null)
  assert.equal(normalizeJumpTarget(null), null)
  assert.equal(normalizeJumpTarget({ uid: '1', subject: 'x'.repeat(500) }).subject.length, 200)
})

test('dsh-email:jump uid normalization per account type', () => {
  const { normalizeUidForAccount } = loadTestHooks()
  assert.equal(normalizeUidForAccount('101', { incoming: 'imap' }), 101)
  assert.equal(normalizeUidForAccount(101, { incoming: 'imap' }), 101)
  assert.equal(normalizeUidForAccount('abc', { incoming: 'imap' }), null)
  assert.equal(normalizeUidForAccount('0', { incoming: 'imap' }), null)
  assert.equal(normalizeUidForAccount('012', { incoming: 'imap' }), null)
  assert.equal(normalizeUidForAccount('abc', { incoming: 'pop3' }), 'abc')
  assert.equal(normalizeUidForAccount('', { incoming: 'pop3' }), null)
  assert.equal(normalizeUidForAccount(0, {}), null)
})

test('dsh-email:jump subject hint match', () => {
  const { subjectMatchesHint } = loadTestHooks()
  assert.equal(subjectMatchesHint('THEi 高科院：时间表', 'thei 高科院：时间表'), true)
  assert.equal(subjectMatchesHint('Re: 时间表', '时间表'), false)
  assert.equal(subjectMatchesHint('anything', ''), true)
})

test('window mail jump needs explicit confirmation before selecting a panel, regardless of source', () => {
  const window = new EventTarget()
  const prompts = [], panels = [], cleanup = []
  let client, consent = false
  window.confirm = prompt => { prompts.push(prompt); return consent }
  window.__ModuleLoader__ = { load({ factory }) { client = factory(() => ({})) } }
  runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), { window })
  client.apply({
    inject(deps, mount) { if (deps.includes('layout')) mount({ layout: { selectPanel: panel => panels.push(panel) } }) },
    effect(fn, label) { if (label === 'dsh-email: mail jump') cleanup.push(fn()) },
    slots: { inject() {}, register() {} },
  })
  const send = (detail, cancelable = true) => window.dispatchEvent(new CustomEvent('dsh-email:jump', { detail, cancelable }))
  const detail = { uid: 101, source: 'dsh-inbox-planner', account: 'work', folder: 'Archive' }
  assert.equal(send(detail, false), true)
  assert.equal(send({ ...detail, account: 'work\nfake' }), true)
  assert.equal(send({ ...detail, uidValidity: -1 }), true)
  assert.equal(prompts.length, 0)
  assert.equal(send(detail), false)
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /work[\s\S]+Archive[\s\S]+101/)
  assert.deepEqual(panels, [])
  consent = true
  assert.equal(send(detail), false)
  assert.deepEqual(panels, ['dsh-email.workbench'])
  assert.deepEqual(Object.keys(detail), ['uid', 'source', 'account', 'folder'])
  cleanup[0]()
  assert.equal(send(detail), true)
  assert.equal(prompts.length, 2)
})

test('jumpRead never marks read or harvests contacts, normal reads retain their policy', async () => {
  const { EmailMailboxBackend } = await import('../lib/mailbox-web.js')
  const reads = [], contacts = []
  const message = { account: 'work', folder: 'INBOX', uid: 52, from: [{ address: 'test@example.invalid' }] }
  const pool = { async read(...args) { reads.push(args); return message } }
  const settings = { accounts: new Map([['work', { inboxFolder: 'INBOX', user: 'self@example.invalid' }]]), defaultAccount: 'work' }
  const backend = new EmailMailboxBackend({ getEffectiveSettings: () => settings, getPool: () => pool }, {}, undefined,
    { async observe(rows) { contacts.push(...rows) } })
  const call = action => backend.fetch(new Request('https://host.test/api/dsh-email/mailbox', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-dsh-email-mailbox': '1' },
    body: JSON.stringify({ action, account: 'work', folder: 'INBOX', uid: 52 }),
  }))
  assert.equal((await call('jumpRead')).status, 200)
  assert.deepEqual(reads[0][4], { markRead: false })
  assert.equal(contacts.length, 0)
  message.uid = 53
  assert.ok(!(await call('jumpRead')).ok)
  assert.equal(contacts.length, 0)
  message.uid = 52
  assert.equal((await call('read')).status, 200)
  assert.equal(reads[2][4], undefined)
  assert.equal(contacts.length, 1)
})
