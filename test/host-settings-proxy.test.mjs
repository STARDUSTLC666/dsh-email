import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../lib/host-config.js'
import { createEmailRuntime } from '../lib/runtime.js'
import { EmailSettingsBackend } from '../lib/web.js'

function nativeSettingsFixture(t, raw) {
  let revision = 0
  const ctx = {
    fiber: { entry: { options: { id: 'tool-email' } } },
    settings: { writable: true, describe: () => [{ ns: 'tool-email', revision }], async update(ns, section, expected) {
      assert.equal(ns, 'tool-email')
      assert.equal(expected, revision)
      for (const key of Object.keys(section)) assert.equal(Config.dict[key]?.meta.volatile, true, key + ' is not editable')
      Object.assign(raw, section)
      revision++
    } },
    effect() {},
  }
  const open = () => {
    const runtime = createEmailRuntime(ctx, raw, () => ({ startIdleSweep() {}, dispose() {} }))
    t.after(() => runtime.dispose())
    return { runtime, backend: new EmailSettingsBackend(ctx, runtime.settingsScope, raw) }
  }
  return { open }
}

test('native shorthand Sent-copy options remain visible and survive an account form save and reload', async t => {
  const raw = { provider: 'qq', user: 'fixture@example.test', password: 'fixture-only', saveSent: true, sentFolder: 'INBOX.Outgoing' }
  const { open } = nativeSettingsFixture(t, raw)
  const { runtime, backend } = open()
  const before = await backend.snapshot()
  assert.equal(before.accountsDetail.list[0].saveSent, true)
  assert.equal(before.accountsDetail.list[0].sentFolder, 'INBOX.Outgoing')

  // Saving the actual form shape exercises the host's volatile-field contract.
  await backend.save({ ...runtime.getSettingsValue(), newMailPopup: false }, 0)
  const reloaded = open()
  const after = await reloaded.backend.snapshot()
  assert.equal(after.accountsDetail.list[0].saveSent, true)
  assert.equal(after.accountsDetail.list[0].sentFolder, 'INBOX.Outgoing')
  assert.equal(after.settings.value.newMailPopup, false)
  const account = reloaded.runtime.getEffectiveSettings().accounts.get('default')
  assert.equal(account.saveSent, true)
  assert.equal(account.sentFolder, 'INBOX.Outgoing')
})

test('native YAML accounts display inherited Sent options while keeping explicit account overrides', async t => {
  const source = 'inherited: {provider: qq, user: inherited@example.test, password: fixture-only}\ndisabled: {provider: qq, user: disabled@example.test, password: fixture-only, saveSent: false, sentFolder: ""}\ndefaultAccount: inherited\n'
  const raw = { saveSent: true, sentFolder: 'SharedSent', accountsYaml: source }
  const { open } = nativeSettingsFixture(t, raw)
  const { backend } = open()
  const snapshot = await backend.snapshot()
  assert.equal(snapshot.accountsDetail.list[0].saveSent, true)
  assert.equal(snapshot.accountsDetail.list[0].sentFolder, 'SharedSent')
  assert.equal(snapshot.accountsDetail.list[1].saveSent, false)
  assert.equal(snapshot.accountsDetail.list[1].sentFolder, '')
  assert.equal(raw.accountsYaml, source, 'snapshot projection must preserve the configuration document')
})

test('native mapped accounts inherit Sent defaults and retain explicit opt-out after an account form save', async t => {
  const accounts = {
    inherited: { user: 'inherited@example.test' },
    disabled: { user: 'disabled@example.test', saveSent: false, sentFolder: 'CustomSent' },
  }
  const raw = { provider: 'qq', password: 'fixture-only', saveSent: true, sentFolder: 'INBOX.Outgoing', accounts, defaultAccount: 'inherited' }
  const { open } = nativeSettingsFixture(t, raw)
  const { runtime, backend } = open()
  const before = await backend.snapshot()
  const cards = new Map(before.accountsDetail.list.map(card => [card.name, card]))
  assert.equal(cards.get('inherited').saveSent, true)
  assert.equal(cards.get('inherited').sentFolder, 'INBOX.Outgoing')
  assert.equal(cards.get('disabled').saveSent, false)
  assert.equal(cards.get('disabled').sentFolder, 'CustomSent')

  // The native form intentionally migrates projected accounts into editable YAML.
  await backend.save({ ...runtime.getSettingsValue(), newMailPopup: false }, 0)
  assert.deepEqual(raw.accounts, {})
  assert.equal(raw.saveSent, true)
  assert.equal(raw.sentFolder, 'INBOX.Outgoing')
  const reloaded = open()
  const effective = reloaded.runtime.getEffectiveSettings().accounts
  assert.equal(effective.get('inherited').saveSent, true)
  assert.equal(effective.get('inherited').sentFolder, 'INBOX.Outgoing')
  assert.equal(effective.get('disabled').saveSent, false)
  assert.equal(effective.get('disabled').sentFolder, 'CustomSent')
  assert.equal(reloaded.runtime.getSettingsValue().newMailPopup, false)
})

test('a complete account form can persist through the native volatile config contract and reload', async t => {
  const raw = {}
  let revision = 0
  const ctx = {
    fiber: { entry: { options: { id: 'tool-email' } } },
    settings: { writable: true, describe: () => [{ ns: 'tool-email', revision }], async update(ns, section, expected) {
      assert.equal(ns, 'tool-email')
      assert.equal(expected, revision)
      // The current host rejects the entire save if even one submitted field
      // is missing from the volatile schema, including default-valued fields.
      for (const key of Object.keys(section)) assert.equal(Config.dict[key]?.meta.volatile, true, key + ' is not editable')
      Object.assign(raw, section)
      revision++
    } },
    effect() {},
  }
  const pool = () => ({ startIdleSweep() {}, dispose() {} })
  const runtime = createEmailRuntime(ctx, raw, pool)
  t.after(() => runtime.dispose())
  const backend = new EmailSettingsBackend(ctx, runtime.settingsScope, raw)
  const value = { ...runtime.getSettingsValue(), newMailPopup: false,
    accountsYaml: 'work: {provider: qq, user: fixture@example.test, password: fixture-only, proxy: direct}\n' }
  await backend.save(value, 0)
  const reloaded = createEmailRuntime(ctx, raw, pool)
  t.after(() => reloaded.dispose())
  const snapshot = await new EmailSettingsBackend(ctx, reloaded.settingsScope, raw).snapshot()
  assert.equal(snapshot.accountsDetail.list[0].proxyMode, 'direct')
  assert.equal(snapshot.settings.value.newMailPopup, false)
  assert.equal(reloaded.getEffectiveSettings().accounts.get('work').proxy, 'direct')
  assert.equal(Config.dict.proxy.meta.role, 'secret')
})

test('consumer configuration survives the same volatile contract and reloads intact', async t => {
  const raw = {}
  let revision = 0
  const ctx = {
    fiber: { entry: { options: { id: 'tool-email' } } },
    settings: { writable: true, describe: () => [{ ns: 'tool-email', revision }], async update(ns, section, expected) {
      assert.equal(ns, 'tool-email')
      assert.equal(expected, revision)
      for (const key of Object.keys(section)) assert.equal(Config.dict[key]?.meta.volatile, true, key + ' is not editable')
      Object.assign(raw, section)
      revision++
    } },
    effect() {},
  }
  const pool = () => ({ startIdleSweep() {}, dispose() {} })
  const runtime = createEmailRuntime(ctx, raw, pool)
  t.after(() => runtime.dispose())
  const backend = new EmailSettingsBackend(ctx, runtime.settingsScope, raw)
  const consumers = [{ id: 'alice', account: 'work', folder: 'INBOX', senders: ['alice@example.test'], subject: 'invoice', enabled: true }]
  const value = {
    ...runtime.getSettingsValue(),
    accountsYaml: 'work: {provider: qq, user: fixture@example.test, password: fixture-only}\n',
    consumers,
    consumerPollSeconds: 45,
  }
  await backend.save(value, 0)
  const reloaded = createEmailRuntime(ctx, raw, pool)
  t.after(() => reloaded.dispose())
  const stored = reloaded.getSettingsValue()
  assert.deepEqual(stored.consumers, consumers)
  assert.equal(stored.consumerPollSeconds, 45)

  // A second save must keep the values rather than resetting them to schema defaults.
  const second = new EmailSettingsBackend(ctx, reloaded.settingsScope, raw)
  await second.save({ ...stored, consumerPollSeconds: 90 }, 1)
  const again = createEmailRuntime(ctx, raw, pool)
  t.after(() => again.dispose())
  assert.deepEqual(again.getSettingsValue().consumers, consumers)
  assert.equal(again.getSettingsValue().consumerPollSeconds, 90)
})

test('invalid consumer configuration is rejected before it reaches the settings store', async t => {
  const raw = {}
  const ctx = {
    fiber: { entry: { options: { id: 'tool-email' } } },
    settings: { writable: true, describe: () => [{ ns: 'tool-email', revision: 0 }], async update() { throw new Error('must not be called') } },
    effect() {},
  }
  const runtime = createEmailRuntime(ctx, raw, () => ({ startIdleSweep() {}, dispose() {} }))
  t.after(() => runtime.dispose())
  const backend = new EmailSettingsBackend(ctx, runtime.settingsScope, raw)
  const base = runtime.getSettingsValue()
  await assert.rejects(backend.save({ ...base, consumers: [{ id: 'bad id', account: 'work' }] }, 0), /invalid id/)
  await assert.rejects(backend.save({ ...base, consumerPollSeconds: 5 }, 0), /between 30 and 3600/)
})
