import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { EmailService, resolveEmailSettings } from '../lib/index.js'
import { buildEmailTools } from '../lib/tools.js'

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
