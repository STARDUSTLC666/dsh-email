import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EmailService, resolveEmailSettings } from '../lib/index.js'
import { buildEmailTools } from '../lib/tools.js'
import { createMailboxPeer } from './helpers/mailbox-peer.mjs'

const settings = () => resolveEmailSettings({ provider: 'qq', user: 'fixture@qq.com', password: 'synthetic-password' })

function fakeService() {
  const config = settings(), service = new EmailService(config), stores = []
  service.withImap = async (_account, _folder, run) => run({
    mailbox: { exists: 1, uidValidity: 1 },
    async fetchOne(uid) {
      return { uid, flags: new Set(), source: Buffer.from('Subject: Hi\\r\\n\\r\\nbody'), envelope: { subject: 'Hi', from: [], to: [], cc: [] }, bodyStructure: { childNodes: [{ part: '1', type: 'text/plain', size: 4 }] } }
    },
    async download(_uid, _part) { return { meta: {}, content: Readable.from(['body']) } },
    async messageFlagsAdd(uid) { stores.push(uid); return true },
  })
  return { config, service, stores }
}

test('email_read with markRead false leaves the unread state alone; without it the setting decides', async () => {
  const { config, service, stores } = fakeService()
  const tools = buildEmailTools({ getPool: () => service, getEffectiveSettings: () => config })
  const read = tools.find((tool) => tool.name === 'email_read')
  const peeked = await read.execute({ uid: 7, markRead: false })
  assert.equal(peeked.uid, 7)
  assert.deepEqual(stores, [], 'no \\\\Seen STORE')
  await read.execute({ uid: 8 })
  assert.deepEqual(stores, [8], 'default: marked read, as before')
})

test('email_read declares the optional markRead parameter', () => {
  const { config, service } = fakeService()
  const read = buildEmailTools({ getPool: () => service, getEffectiveSettings: () => config }).find((tool) => tool.name === 'email_read')
  const props = read.parameters?.properties ?? read.parameters?.schema?.properties ?? {}
  assert.ok(props.markRead || JSON.stringify(read.parameters).includes('markRead'))
  assert.match(read.description, /markRead is false/)
})

/** email_read wired to a real IMAP conversation with the in-memory mailbox peer. */
async function wireRead(t, extra = {}) {
  const peer = await createMailboxPeer()
  const config = resolveEmailSettings({
    user: 'fixture@example.test', password: 'synthetic-only',
    imap: { host: '127.0.0.1', port: peer.port, secure: false },
    smtp: { host: '127.0.0.1', port: peer.smtpPort, secure: false },
    ...extra,
  })
  const service = new EmailService(config)
  t.after(async () => { service.dispose(); await peer.close() })
  const read = buildEmailTools({ getPool: () => service, getEffectiveSettings: () => config }).find((tool) => tool.name === 'email_read')
  return { peer, read, seen: () => peer.folders.get('INBOX').messages[0].seen }
}

// RFC 3501 / 3516: BODY[], BINARY[], RFC822 and RFC822.TEXT set \Seen implicitly;
// the .PEEK forms and RFC822.SIZE do not.
const implicitSeen = /BODY\[|BINARY\[|RFC822(?:\.TEXT)?(?![.\w])/i

test('email_read markRead false stays read-only on the wire: EXAMINE, BODY.PEEK, no STORE', { timeout: 20000 }, async (t) => {
  const { peer, read, seen } = await wireRead(t)
  const result = await read.execute({ uid: 7, markRead: false })
  assert.ok(result.text.length > 0)
  assert.equal(result.seen, false)
  assert.equal(result.markedRead, undefined)
  assert.equal(seen(), false, 'still unread on the server')
  assert.ok(peer.commands.some((command) => /^EXAMINE /i.test(command)))
  assert.ok(!peer.commands.some((command) => /^SELECT /i.test(command)), 'no writable SELECT')
  assert.ok(!peer.commands.some((command) => /STORE /i.test(command)), 'no STORE')
  assert.ok(peer.commands.some((command) => /BODY\.PEEK\[/i.test(command)), 'the body was fetched')
  assert.ok(!peer.commands.some((command) => implicitSeen.test(command)), 'no fetch item that sets \\Seen implicitly')
})

test('email_read markRead true does not override a markReadOnOpen the user turned off', { timeout: 20000 }, async (t) => {
  const { peer, read, seen } = await wireRead(t, { markReadOnOpen: false })
  const result = await read.execute({ uid: 7, markRead: true })
  assert.equal(result.markedRead, undefined)
  assert.equal(seen(), false)
  assert.ok(!peer.commands.some((command) => /STORE /i.test(command)))
})
