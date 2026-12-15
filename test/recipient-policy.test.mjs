import { authenticatedClient } from './authenticated-send-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { canonicalAddress, canonicalDomain, normalizeRecipients, parseRecipientPolicies, matchRecipients, assertRecipientsAllowed } from '../lib/recipient-policy.js'
import { resolveEmailSettings } from '../lib/config.js'
import { EmailPool } from '../lib/mail-client.js'
import { installSendApproval } from '../lib/approval.js'
const policy = { skipApproval: true, addresses: ['Alice@example.test'], domains: ['team.test'] }
test('display names, groups and Cc resolve to the Nodemailer recipient envelope', async () => {
  assert.deepEqual(await normalizeRecipients('Boss <Alice@EXAMPLE.test>, Team: bob@team.test, carol@team.test;', 'Extra <dave@else.test>'), [
    { field: 'to', address: 'Alice@example.test', name: 'Boss' }, { field: 'to', address: 'bob@team.test' }, { field: 'to', address: 'carol@team.test' }, { field: 'cc', address: 'dave@else.test', name: 'Extra' },
  ])
  assert.equal((await matchRecipients('Boss <Alice@example.test>', 'dave@else.test', policy)).skipsApproval, false)
  assert.equal((await matchRecipients('Boss <Alice@example.test>', 'dave@team.test', policy)).skipsApproval, true)
})
test('a trusted display name does not hide an untrusted mailbox; local case and subdomains remain distinct', async () => {
  for (const to of ['"Alice@example.test" <attacker@else.test>', 'alice@example.test', 'alice@sub.team.test']) assert.equal((await matchRecipients(to, '', policy)).skipsApproval, false)
})
test('IDN domains canonicalize consistently and rules do not imply trust without explicit opt-in', async () => {
  const domain = canonicalDomain('例子.测试'), address = canonicalAddress('Name@例子.测试')
  assert.equal(domain, 'xn--fsqu00a.xn--0zwm56d'); assert.equal(address, 'Name@' + domain)
  assert.equal((await matchRecipients(address, '', { domains: [domain], addresses: [], skipApproval: false })).allTrusted, true)
  assert.equal((await matchRecipients(address, '', { domains: [domain], addresses: [], skipApproval: false })).skipsApproval, false)
})
test('malformed recipients, newlines, oversized rules, wildcards and duplicate account keys fail closed', async () => {
  for (const value of ['', 'local-only', 'a@example.test\r\nBcc: attacker@else.test']) await assert.rejects(normalizeRecipients(value))
  for (const text of ['work: { skipApproval: yes }', 'work: { domains: ["*.team.test"] }', 'work: { addresses: ["Alice <a@example.test>"] }', 'work: {}\nwork: {}', 'work: &x {}\nother: *x', 'x'.repeat(65537)]) assert.throws(() => parseRecipientPolicies(text))
})
function gate(rules, configured = ['work', 'home'], sendApproval = true) {
  let handler, asks = 0, nexts = 0
  installSendApproval({ on(_event, fn) { handler = fn }, get() { return { request: async () => { asks++; return 'allowed-once' } } } }, {
    getSettingsValue: () => ({ sendApproval, trustedRecipientsYaml: rules }),
    getEffectiveSettings: () => ({ accounts: new Map(configured.map(name => [name, {}])), defaultAccount: 'work' }),
  })
  return { run: (name, args) => handler({ name, arguments: args }, async () => { nexts++; return { kind: 'allow' } }), counts: () => ({ asks, nexts }) }
}
test('saved trust skips only its account, includes Cc, leaves reply approval and delegates host permissions', async () => {
  const run = gate(JSON.stringify({ work: policy }))
  await run.run('email_send', { text: '正文', to: 'Alice@example.test', cc: 'bob@team.test' }); assert.deepEqual(run.counts(), { asks: 0, nexts: 1 })
  await run.run('email_send', { text: '正文', account: 'home', to: 'Alice@example.test' })
  await run.run('email_send', { text: '正文', account: 'work', to: 'Alice@example.test', cc: 'stranger@else.test' })
  await run.run('email_reply', { account: 'work', uid: 1 })
  assert.deepEqual(run.counts(), { asks: 3, nexts: 4 })
})
test('broken saved rules keep approval instead of granting access', async () => {
  const run = gate('work: { skipApproval: invalid }')
  await run.run('email_send', { text: '正文', to: 'Alice@example.test' }); assert.deepEqual(run.counts(), { asks: 1, nexts: 1 })
})
test('trusted recipients and global opt-out both preserve a downstream host denial', async () => {
  for (const sendApproval of [true, false]) {
    let listener, requests = 0
    installSendApproval({ on(_event, handler) { listener = handler }, get() { return { request: async () => { requests++; return 'allowed-once' } } } }, {
      getSettingsValue: () => ({ sendApproval, trustedRecipientsYaml: JSON.stringify({ work: policy }) }),
      getEffectiveSettings: () => ({ accounts: new Map([['work', {}]]), defaultAccount: 'work' }),
    })
    const denied = { kind: 'deny', reason: 'Host access policy denies sending' }
    const result = await listener({ name: 'email_send', arguments: { to: sendApproval ? 'Alice@example.test' : 'unknown@else.test', text: '正文' } }, async () => denied)
    assert.equal(result, denied)
    assert.equal(requests, 0)
  }
})
test('blocked Cc and addresses outrank trusted rules and global approval off', async () => {
  const rules = { work: { ...policy, denyAddresses: ['Alice@example.test'], denyDomains: ['blocked.test'] } }
  const p = parseRecipientPolicies(JSON.stringify(rules)).get('work')
  const matches = await matchRecipients('Boss <Alice@example.test>', 'Team: bob@blocked.test;', p)
  assert.equal(matches.blocked, true); assert.equal(matches.skipsApproval, false)
  assert.equal(matches.rows.filter(row => row.blocked).length, 2)
  await assert.rejects(assertRecipientsAllowed('bob@team.test', 'hidden@blocked.test', p), { code: 'recipient-denied' })
  assert.equal((await matchRecipients('bob@sub.blocked.test', '', p)).blocked, false)
  const run = gate(JSON.stringify(rules), undefined, false)
  assert.equal((await run.run('email_send', { text: '正文', to: 'Alice@example.test' })).kind, 'deny')
  assert.deepEqual(run.counts(), { asks: 0, nexts: 0 })
  await run.run('email_send', { text: '正文', to: 'bob@team.test' }); assert.deepEqual(run.counts(), { asks: 0, nexts: 1 })
})
test('the shared SMTP boundary blocks direct, prepared, reply-all and forward paths before connection', async () => {
  const settings = resolveEmailSettings({ user: 'sender@example.test', password: 'synthetic', imap: { host: '127.0.0.1' }, smtp: { host: '127.0.0.1' }, sendApproval: false, trustedRecipientsYaml: 'default: { denyDomains: [blocked.test] }' })
  const pool = authenticatedClient(new EmailPool(settings))
  let connections = 0
  pool.transporter = () => { connections++; throw new Error('SMTP must not connect') }
  pool.withImap = async (_name, _folder, callback) => callback({ mailbox: { exists: 1, uidValidity: 1 }, fetchOne: async () => ({ source: Buffer.from('From: Blocked <reply@blocked.test>\r\nTo: sender@example.test, other@allowed.test\r\nSubject: Test\r\nMessage-ID: <audit@example.test>\r\n\r\nOriginal') }) })
  await assert.rejects(pool.send(undefined, 'a@allowed.test', 'audit', '', 'cc@blocked.test', []), { code: 'recipient-denied' })
  await assert.rejects(pool.sendPrepared('default', 'to@blocked.test', 'audit', '', '', []), { code: 'recipient-denied' })
  for (const mode of ['reply', 'reply-all', 'forward']) await assert.rejects(pool.reply(undefined, 'INBOX', 1, mode, 'audit', 'forward@blocked.test', ''), { code: 'recipient-denied' })
  assert.equal(connections, 0); pool.dispose()
})

test('v2 envelope includes Bcc and exact deny outranks every autonomous mode', async () => {
  const r = await import('../lib/recipient-policy.js')
  assert.equal(typeof r.normalizeEnvelope, 'function')
  const rows = await r.normalizeEnvelope('Name <Alice@例子.测试>', 'bob@team.test', 'hidden@blocked.test')
  assert.deepEqual(rows, [{ field: 'to', address: 'Alice@xn--fsqu00a.xn--0zwm56d', name: 'Name' }, { field: 'cc', address: 'bob@team.test' }, { field: 'bcc', address: 'hidden@blocked.test' }])
  assert.throws(() => r.assertRecipientsAllowed(rows, { ...policy, denyDomains: ['blocked.test'] }), { code: 'recipient-denied' })
  for (const value of ['bad\t@example.test', 'name\x7f@example.test']) await assert.rejects(r.normalizeEnvelope(value))
  await assert.rejects(r.normalizeEnvelope(Array.from({ length: 100 }, (_, i) => 'a' + i + '@example.test').join(','), '', 'one-more@example.test'))
})

test('v2 exact addresses and self-only preserve local case and exclude display/auth aliases', async () => {
  const r = await import('../lib/recipient-policy.js')
  assert.equal(typeof r.evaluateAgentSendPolicy, 'function')
  const rows = [{ field: 'to', address: 'qq@qq.com' }, { field: 'bcc', address: 'Name@gmail.com' }]
  assert.equal(r.evaluateAgentSendPolicy(rows, { explicit: { mode: 'self-only' }, selfAddresses: ['qq@qq.com', 'Name@gmail.com'] }).autonomous, true)
  for (const address of ['name@gmail.com', 'login@example.test', 'Alias <qq@qq.com>', 'replyto@example.test']) assert.equal(r.evaluateAgentSendPolicy([{ field: 'to', address }], { explicit: { mode: 'self-only' }, selfAddresses: ['qq@qq.com', 'Name@gmail.com'] }).autonomous, false)
  assert.equal(r.evaluateAgentSendPolicy(rows, { explicit: { mode: 'exact-address', addresses: ['qq@qq.com'] } }).autonomous, false)
})

test('v2 migration is explicit mode then legacy-off then saved exact addresses then approval', async () => {
  const r = await import('../lib/recipient-policy.js')
  assert.equal(typeof r.evaluateAgentSendPolicy, 'function')
  const rows = [{ field: 'to', address: 'Alice@example.test' }]
  assert.deepEqual(r.evaluateAgentSendPolicy(rows, {}), { mode: 'approval', effectiveSource: 'default', autonomous: false })
  assert.equal(r.evaluateAgentSendPolicy(rows, { explicit: { mode: 'approval' }, legacySendApproval: false }).autonomous, false)
  assert.equal(r.evaluateAgentSendPolicy(rows, { legacySendApproval: false }).effectiveSource, 'legacy-unrestricted')
  assert.equal(r.evaluateAgentSendPolicy(rows, { legacyPolicy: policy }).autonomous, true)
  assert.equal(r.evaluateAgentSendPolicy([{ field: 'to', address: 'any@team.test' }], { legacyPolicy: policy }).autonomous, false)
  assert.equal(r.evaluateAgentSendPolicy(rows, { legacyPolicy: policy, reply: true, allowTrustedReply: false }).autonomous, false)
  assert.equal(r.evaluateAgentSendPolicy(rows, { legacyPolicy: policy, reply: true, allowTrustedReply: true }).autonomous, true)
})

test('resolved v2 modes, receive-only and allowed directories preserve raw legacy flags', () => {
  const raw = { provider: 'qq', user: 'qq@qq.com', password: 'fixture', sendApproval: false, allowTrustedReply: false, mailMode: 'receive-only', agentSendPolicy: { mode: 'approval' }, allowedDirectories: ['F:/fixture'] }
  const settings = resolveEmailSettings(raw)
  assert.equal(settings.accounts.get('default').mailMode, 'receive-only')
  assert.deepEqual(settings.accounts.get('default').agentSendPolicy, { mode: 'approval' })
  assert.deepEqual(settings.allowedDirectories, ['F:/fixture'])
  assert.equal(settings.sendApproval, false)
  assert.equal(settings.allowTrustedReply, false)
  assert.throws(() => resolveEmailSettings({ ...raw, agentSendPolicy: { mode: 'domain' } }))
})

const rawControlCases = [
  ['trailing CRLF', 'Alice@example.test\r\n', 'example.test\r\n'],
  ['embedded domain TAB', 'Alice@exa\tmple.test', 'exa\tmple.test'],
]
for (const [label, address, domain] of rawControlCases) {
  test('CFG-2 exact-address policy rejects raw ' + label, async () => {
    const { parseAgentSendPolicy } = await import('../lib/recipient-policy.js')
    assert.throws(() => parseAgentSendPolicy({ mode: 'exact-address', addresses: [address] }))
  })
  for (const key of ['addresses', 'domains', 'denyAddresses', 'denyDomains']) {
    test('CFG-2 legacy ' + key + ' rejects raw ' + label + ' preserved by quoted YAML', () => {
      const raw = key.endsWith('Domains') || key === 'domains' ? domain : address
      const yaml = 'work:\n  ' + key + ': [' + JSON.stringify(raw) + ']\n'
      assert.throws(() => parseRecipientPolicies(yaml))
    })
  }
}

const controls = [...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)), '\x7f']
test('CFG-2 canonical addresses reject every raw C0/DEL in leading, trailing, local and domain positions', () => {
  for (const control of controls) {
    for (const value of [control + 'Alice@example.test', 'Alice@example.test' + control, 'Ali' + control + 'ce@example.test', 'Alice@exa' + control + 'mple.test']) {
      assert.throws(() => canonicalAddress(value), JSON.stringify(value))
    }
  }
})
test('CFG-2 canonical domains reject every raw C0/DEL before trimming and IDN conversion', () => {
  for (const control of controls) {
    for (const value of [control + 'example.test', 'example.test' + control, 'exa' + control + 'mple.test']) {
      assert.throws(() => canonicalDomain(value), JSON.stringify(value))
    }
  }
})
test('CFG-2 saved exact-address policies reject every raw C0/DEL at the boundaries and within domains', async () => {
  const { parseAgentSendPolicy } = await import('../lib/recipient-policy.js')
  for (const control of controls) {
    for (const value of [control + 'Alice@example.test', 'Alice@example.test' + control, 'Alice@exa' + control + 'mple.test']) {
      assert.throws(() => parseAgentSendPolicy({ mode: 'exact-address', addresses: [value] }), JSON.stringify(value))
    }
  }
})
for (const key of ['addresses', 'domains', 'denyAddresses', 'denyDomains']) {
  test('CFG-2 legacy ' + key + ' rejects every raw C0/DEL preserved in YAML scalars', () => {
    const addressList = key === 'addresses' || key === 'denyAddresses'
    for (const control of controls) {
      const clean = addressList ? 'Alice@example.test' : 'example.test'
      const embedded = (addressList ? 'Alice@exa' : 'exa') + control + 'mple.test'
      for (const value of [control + clean, clean + control, embedded]) {
        assert.throws(() => parseRecipientPolicies('work:\n  ' + key + ': [' + JSON.stringify(value) + ']\n'), JSON.stringify(value))
      }
    }
  })
}
test('CFG-2 valid space trimming, IDN, quoted locals, case, plus, dots and exact subdomains remain compatible', async () => {
  const { parseAgentSendPolicy, evaluateAgentSendPolicy } = await import('../lib/recipient-policy.js')
  const saved = parseAgentSendPolicy({ mode: 'exact-address', addresses: [' Alice@例子.测试 ', ' "Quoted Local"@EXAMPLE.test ', ' Name.One+tag@EXAMPLE.test ', ' Alice@EXAMPLE.test ', 'Alice@sub.EXAMPLE.test'] })
  assert.deepEqual(saved, { mode: 'exact-address', addresses: ['Alice@xn--fsqu00a.xn--0zwm56d', '"Quoted Local"@example.test', 'Name.One+tag@example.test', 'Alice@example.test', 'Alice@sub.example.test'] })
  assert.equal(canonicalDomain(' 例子.测试. '), 'xn--fsqu00a.xn--0zwm56d')
  const legacy = parseRecipientPolicies(JSON.stringify({ work: { skipApproval: true, addresses: [' Alice@例子.测试 '], domains: [' 例子.测试. '], denyAddresses: [' "Quoted Local"@EXAMPLE.test '], denyDomains: [' sub.EXAMPLE.test '] } })).get('work')
  assert.deepEqual(legacy, { skipApproval: true, addresses: ['Alice@xn--fsqu00a.xn--0zwm56d'], domains: ['xn--fsqu00a.xn--0zwm56d'], denyAddresses: ['"Quoted Local"@example.test'], denyDomains: ['sub.example.test'] })
  for (const address of ['Alice@xn--fsqu00a.xn--0zwm56d', '"Quoted Local"@example.test', 'Name.One+tag@example.test', 'Alice@example.test', 'Alice@sub.example.test']) {
    assert.equal(evaluateAgentSendPolicy([{ field: 'to', address }], { explicit: saved }).autonomous, true)
  }
  for (const address of ['alice@example.test', 'NameOne+tag@example.test', 'Name.One@example.test', 'Alice@other.example.test']) {
    assert.equal(evaluateAgentSendPolicy([{ field: 'to', address }], { explicit: saved }).autonomous, false)
  }
})
