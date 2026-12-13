import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmailRuntime } from '../lib/runtime.js'
import { EmailMailboxBackend } from '../lib/mailbox-web.js'

function setup(t, config, settings = {}) {
  const runtime = createEmailRuntime({ settings, effect() {} }, config,
    () => ({ startIdleSweep() {}, dispose() {} }))
  t.after(() => runtime.dispose())
  const backend = new EmailMailboxBackend(runtime)
  const request = action => backend.fetch(new Request('http://127.0.0.1/api/dsh-email/mailbox', {
    method: 'POST', body: JSON.stringify({ action }),
    headers: { 'content-type': 'application/json', 'x-dsh-email-mailbox': '1' },
  }))
  return { runtime, request }
}

test('a blank mailbox lists no accounts without weakening reads or tool validation', async t => {
  const { runtime, request } = setup(t, { provider: '', accounts: {}, imap: { host: '', port: 993 }, accountsYaml: '# no accounts' })
  const res = await request('accounts')
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).value, { accounts: [], defaultAccount: '' })
  assert.equal((await request('folders')).status, 400)
  assert.throws(() => runtime.getEffectiveSettings())
})

test('broken or incomplete accounts still produce actionable errors', async t => {
  for (const config of [{ provider: 'qq' }, { user: 'missing@example.invalid' }, { accountsYaml: 'bad: [' },
    { accounts: { work: {} } }, { defaultAccount: 'removed' }, { smtp: { host: 'smtp.example.invalid' } }]) {
    const { request } = setup(t, config)
    const res = await request('accounts')
    assert.equal(res.status, 400)
    assert.ok((await res.json()).error.message)
  }
})

test('the same modern or legacy mailbox can move between blank and configured profiles', async t => {
  for (const legacy of [false, true]) {
    let yaml = ''
    const { request } = setup(t, legacy ? {} : { accountsYaml: { get: () => yaml } }, legacy ? {
      register: () => ({ get: () => ({ accountsYaml: yaml }) }),
      describe: () => [{ ns: 'dsh-email', user: { accountsYaml: yaml } }],
    } : {})
    const list = async () => (await (await request('accounts')).json()).value
    assert.deepEqual((await list()).accounts, [])
    yaml = 'work: { provider: qq, user: demo@example.invalid, password: synthetic }'
    const configured = await list()
    assert.equal(configured.defaultAccount, 'work')
    assert.equal(configured.accounts[0].user, 'demo@example.invalid')
    assert.doesNotMatch(JSON.stringify(configured), /synthetic/)
    yaml = ''
    assert.deepEqual((await list()).accounts, [])
  }
})
