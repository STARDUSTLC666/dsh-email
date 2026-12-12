import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEmailSettings } from '../lib/config.js'
import { evaluateAgentSendPolicy } from '../lib/recipient-policy.js'

const account = { provider: 'qq', user: 'sender@qq.com', password: 'fixture-only' }
const rows = [{ field: 'to', address: 'Alice@example.test' }]
const named = (input, common, policy) => {
  const work = { ...account, ...policy }
  return { ...common, ...(input === 'accounts' ? { accounts: { work } } : { accountsYaml: 'work: ' + JSON.stringify(work) }) }
}
const decision = settings => evaluateAgentSendPolicy(rows, {
  explicit: settings.accounts.get(settings.defaultAccount).agentSendPolicy,
  legacySendApproval: settings.sendApproval,
})

for (const input of ['accounts', 'accountsYaml']) {
  for (const shared of [undefined, { mode: 'approval' }]) {
    test('CFG-1 ' + input + ' rejects explicit null with legacy off and shared ' + (shared ? 'approval' : 'absent'), () => {
      const common = { sendApproval: false, ...(shared ? { agentSendPolicy: shared } : {}) }
      assert.throws(() => resolveEmailSettings(named(input, common, { agentSendPolicy: null })), /agentSendPolicy/)
    })
  }
  test('CFG-1 ' + input + ' missing account policy inherits shared approval while raw legacy flags persist', () => {
    const settings = resolveEmailSettings(named(input, { sendApproval: false, allowTrustedReply: false, agentSendPolicy: { mode: 'approval' } }))
    assert.deepEqual(settings.accounts.get('work').agentSendPolicy, { mode: 'approval' })
    assert.equal(settings.sendApproval, false)
    assert.equal(settings.allowTrustedReply, false)
    assert.deepEqual(decision(settings), { mode: 'approval', effectiveSource: 'account', autonomous: false })
  })
  test('CFG-1 ' + input + ' explicit approval overrides shared autonomous modes and legacy off', () => {
    for (const shared of [{ mode: 'exact-address', addresses: ['Alice@example.test'] }, { mode: 'self-only' }]) {
      const settings = resolveEmailSettings(named(input, { sendApproval: false, agentSendPolicy: shared }, { agentSendPolicy: { mode: 'approval' } }))
      assert.deepEqual(settings.accounts.get('work').agentSendPolicy, { mode: 'approval' })
      assert.equal(settings.sendApproval, false)
      assert.deepEqual(decision(settings), { mode: 'approval', effectiveSource: 'account', autonomous: false })
    }
  })
  test('CFG-1 ' + input + ' absent account and shared policies retain both legacy flag behaviors', () => {
    const unrestricted = resolveEmailSettings(named(input, { sendApproval: false }))
    assert.equal(unrestricted.accounts.get('work').agentSendPolicy, undefined)
    assert.deepEqual(decision(unrestricted), { mode: 'approval', effectiveSource: 'legacy-unrestricted', autonomous: true })
    const approval = resolveEmailSettings(named(input, { sendApproval: true }))
    assert.equal(approval.accounts.get('work').agentSendPolicy, undefined)
    assert.deepEqual(decision(approval), { mode: 'approval', effectiveSource: 'default', autonomous: false })
  })
}

test('CFG-1 valid flat-account policies retain normalization and explicit precedence', () => {
  const settings = resolveEmailSettings({ ...account, sendApproval: false, agentSendPolicy: { mode: 'exact-address', addresses: [' Alice@EXAMPLE.test '] } })
  assert.deepEqual(settings.accounts.get('default').agentSendPolicy, { mode: 'exact-address', addresses: ['Alice@example.test'] })
  assert.deepEqual(decision(settings), { mode: 'exact-address', effectiveSource: 'account', autonomous: true })
  assert.deepEqual(decision(resolveEmailSettings({ ...account, sendApproval: false, agentSendPolicy: { mode: 'approval' } })), { mode: 'approval', effectiveSource: 'account', autonomous: false })
})
