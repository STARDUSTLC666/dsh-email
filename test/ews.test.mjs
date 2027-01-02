import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { EmailMailboxBackend, EmailService, resolveEmailSettings } from '../lib/index.js'
import { normalizeEwsUrl, parseAccountsYaml, providerNames } from '../lib/config.js'
import { EmailSettingsSchema, validateSettingsValue } from '../lib/settings.js'
import { openSettingsText } from '../lib/settings-secrets.js'
import { EmailSettingsBackend, SETTINGS_API_ROUTE } from '../lib/web.js'
import { renderSearch } from '../lib/tool-contract.js'
import { createEmailRuntime } from '../lib/runtime.js'
import { DraftStore } from '../lib/draft-store.js'
import { authenticatedClient } from './authenticated-send-fixture.mjs'
import { FIXTURE_CERT, mime, startEwsPeer } from './helpers/ews-peer.mjs'

// Exchange (EWS) accounts against test/helpers/ews-peer.mjs, a local EWS server
// that checks NTLMv2 the way IIS does. No real Exchange server is involved.
const ACCOUNT = { provider: 'exchange', user: 'zhang@corp.example', password: 'Password', authUser: 'CORP\\zhang' }

async function fixture(t, peerOptions = {}, account = {}, settings = {}) {
  const peer = await startEwsPeer(peerOptions)
  t.after(() => peer.close())
  const resolved = resolveEmailSettings({ accounts: { corp: { ...ACCOUNT, ewsUrl: peer.url, ...account } }, ...settings })
  const service = new EmailService(resolved, { ews: { tls: { ca: FIXTURE_CERT } } })
  t.after(() => service.dispose())
  return { peer, service: authenticatedClient(service), rawService: service, settings: resolved }
}
const subjects = page => page.messages.map(message => message.subject)
const operations = peer => peer.state.requests.map(request => request.operation)
const signIns = peer => peer.state.auth.filter(entry => entry.step === 'authenticate')

test('Exchange addresses normalize to the EWS endpoint and refuse unsafe or Microsoft 365 hosts', () => {
  assert.deepEqual(normalizeEwsUrl('mail.corp.example'), { url: 'https://mail.corp.example/EWS/Exchange.asmx' })
  assert.deepEqual(normalizeEwsUrl(' https://mail.corp.example/owa/ '), { url: 'https://mail.corp.example/EWS/Exchange.asmx' })
  assert.deepEqual(normalizeEwsUrl('https://mail.corp.example:8443/ews/exchange.asmx'), { url: 'https://mail.corp.example:8443/ews/exchange.asmx' })
  assert.deepEqual(normalizeEwsUrl('http://127.0.0.1:8080'), { url: 'http://127.0.0.1:8080/EWS/Exchange.asmx' })
  for (const [value, problem] of [
    ['', /未填写/], ['http://mail.corp.example', /https/], ['ftp://mail.corp.example', /https/],
    ['https://zhang:pw@mail.corp.example', /用户名或密码/], ['https://exa mple', /有效/],
    ['outlook.office365.com', /Outlook/], ['https://mail.office365.com/EWS/Exchange.asmx', /Outlook/],
  ]) assert.match(normalizeEwsUrl(value).problem ?? '', problem, value)
})

test('an Exchange account resolves to EWS with its own sign-in, and its mistakes are named', () => {
  const corp = resolveEmailSettings({ saveSent: true, accounts: { corp: { ...ACCOUNT, ewsUrl: 'mail.corp.example', ewsAuth: 'NTLM' } } }).accounts.get('corp')
  assert.equal(corp.transport, 'ews')
  assert.deepEqual(corp.ews, { url: 'https://mail.corp.example/EWS/Exchange.asmx', auth: 'ntlm' })
  assert.equal(corp.authUser, 'CORP\\zhang')
  assert.equal(corp.saveSent, false, 'Exchange files Sent Items itself, whatever the shared saveSent says')
  const plain = resolveEmailSettings({ accounts: { corp: { provider: 'exchange', user: 'zhang@corp.example', password: 'Password', ewsUrl: 'mail.corp.example' } } }).accounts.get('corp')
  assert.equal(plain.authUser, 'zhang@corp.example')
  assert.equal(plain.ews.auth, 'auto')
  const broken = account => () => resolveEmailSettings({ accounts: { corp: { ...ACCOUNT, ewsUrl: 'mail.corp.example', ...account } } })
  assert.throws(broken({ ewsUrl: undefined }), /Exchange 服务器地址未填写/)
  assert.throws(broken({ ewsUrl: 'outlook.office365.com' }), /Outlook/)
  assert.throws(broken({ ewsAuth: 'kerberos' }), /ewsAuth/)
  assert.throws(broken({ password: '' }), /登录密码未填写/)
  assert.throws(broken({ receiveProtocol: 'pop3' }), /POP3/)
  assert.ok(providerNames().includes('exchange'))
  assert.throws(() => validateSettingsValue({ provider: 'exchange' }), /账号卡片/)
})

test('a custom server preset that was already called "exchange" keeps serving its IMAP accounts', () => {
  const serverPresets = 'exchange:\n  imap: { host: imap.corp.example }\n  smtp: { host: smtp.corp.example }\n'
  const settings = resolveEmailSettings({ serverPresets, defaultAccount: 'legacy', accounts: {
    legacy: { provider: 'exchange', user: 'zhang@corp.example', password: 'app-password' },
    ews: { ...ACCOUNT, ewsUrl: 'mail.corp.example' },
  } })
  assert.equal(settings.accounts.get('legacy').transport, undefined)
  assert.equal(settings.accounts.get('legacy').imap.host, 'imap.corp.example')
  assert.equal(settings.accounts.get('ews').transport, 'ews')
})

test('NTLMv2 signs in over TLS with a MIC, the target name and the TLS channel binding', async t => {
  const { peer, service } = await fixture(t, { tls: true, requireChannelBinding: true })
  peer.addItem({ subject: 'Quarterly report' })
  assert.deepEqual(subjects(await service.list('corp', 'INBOX', 10, 0, false)), ['Quarterly report'])
  await service.list('corp', 'INBOX', 10, 0, true)
  assert.equal(signIns(peer).length, 2, 'each request authenticates its own handshake')
  for (const entry of signIns(peer)) {
    assert.deepEqual([entry.user, entry.domain, entry.scheme], ['zhang', 'CORP', 'NTLM'])
    assert.deepEqual([entry.proofOk, entry.micOk, entry.channelBindingOk, entry.sameConnection], [true, true, true, true])
    assert.equal(entry.targetName, 'HTTP/localhost')
  }
  assert.equal(peer.state.auth.filter(entry => entry.step === 'none').length, 1, 'the offered schemes are probed once per session')
  assert.ok(peer.state.requests.every(request => request.version === 'Exchange2013_SP1' && request.login === 'CORP\\zhang'))
})

test('NTLM offered only inside Negotiate still signs in', async t => {
  const { peer, service } = await fixture(t, { schemes: ['Negotiate'] })
  await service.list('corp', 'INBOX', 10, 0, false)
  assert.deepEqual(signIns(peer).map(entry => [entry.scheme, entry.proofOk, entry.micOk]), [['Negotiate', true, true]])
})

test('Basic is used over HTTPS when the server offers nothing else, or when chosen', async t => {
  const only = await fixture(t, { tls: true, schemes: ['Basic'] })
  only.peer.addItem({ subject: 'Over Basic' })
  assert.deepEqual(subjects(await only.service.list('corp', 'INBOX', 10, 0, false)), ['Over Basic'])
  assert.deepEqual(only.peer.state.auth.map(entry => [entry.step, entry.login]), [['none', undefined], ['basic', 'CORP\\zhang']])
  const chosen = await fixture(t, { tls: true, schemes: ['NTLM', 'Basic'] }, { ewsAuth: 'basic' })
  await chosen.service.list('corp', 'INBOX', 10, 0, false)
  assert.deepEqual(chosen.peer.state.auth.map(entry => entry.step), ['basic'], 'an explicit choice skips the probe and NTLM')
})

test('listing pages newest first with exact counts, unread and date filters', async t => {
  const { peer, service } = await fixture(t)
  const oldest = peer.addItem({ subject: 'Oldest', received: '2026-11-01T08:00:00Z', read: true })
  peer.addItem({ subject: 'Middle', received: '2026-11-15T08:00:00Z', flagged: true })
  peer.addItem({ subject: 'Newest', received: '2026-12-01T08:00:00Z', fromName: 'Wang Wu', routing: 'EX' })
  const page = await service.list('corp', 'INBOX', 2, 0, false)
  assert.deepEqual(subjects(page), ['Newest', 'Middle'])
  assert.deepEqual([page.folder, page.count, page.countExact, page.hasMore], ['INBOX', 3, true, true])
  assert.equal(typeof page.messages[0].uid, 'string')
  assert.deepEqual(page.messages[0].from, [{ name: 'Wang Wu' }], 'an Exchange legacy DN is not a reply address')
  assert.deepEqual([page.messages[1].seen, page.messages[1].flagged], [false, true])
  const rest = await service.list('corp', 'INBOX', 2, 2, false)
  assert.deepEqual(rest.messages.map(message => message.uid), [oldest])
  assert.equal(rest.hasMore, false)
  assert.deepEqual(subjects(await service.list('corp', 'INBOX', 10, 0, true)), ['Newest', 'Middle'])
  const window = await service.list('corp', 'INBOX', 10, 0, false, new Date('2026-11-10T00:00:00Z'), new Date('2026-11-20T00:00:00Z'))
  assert.deepEqual(subjects(window), ['Middle'])
})

test('opening a message marks it read without a read receipt; a reply draft leaves it unread', async t => {
  const { peer, service } = await fixture(t)
  const uid = peer.addItem({ subject: '会议纪要', raw: mime({ subject: '会议纪要', text: '明天十点开会' }) })
  const preview = await service.read('corp', uid, 'INBOX', undefined, { markRead: false })
  assert.equal(preview.seen, false)
  assert.equal(peer.state.updates.length, 0)
  const opened = await service.read('corp', uid, 'INBOX')
  assert.equal(opened.subject, '会议纪要')
  assert.match(opened.text, /明天十点开会/)
  assert.deepEqual([opened.seen, opened.markedRead], [true, true])
  assert.deepEqual(peer.state.updates, [{ id: uid, uri: 'message:IsRead', suppressReadReceipts: 'true', disposition: 'SaveOnly' }])
  assert.equal(peer.items.find(item => item.id === uid).read, true)
})

test('search matches subject and sender on the server, then falls back to the body', async t => {
  const { peer, service } = await fixture(t)
  peer.addItem({ subject: 'Budget 2027', fromName: 'Finance Team', fromEmail: 'finance@corp.example', body: 'numbers inside' })
  peer.addItem({ subject: 'Lunch', body: 'the secret word is pineapple' })
  const bySubject = await service.search('corp', 'budget', 'INBOX', 10, 0)
  assert.deepEqual([subjects(bySubject), bySubject.searchSource, bySubject.countExact], [['Budget 2027'], 'server', true])
  assert.deepEqual(subjects(await service.search('corp', 'finance@corp', 'INBOX', 10, 0)), ['Budget 2027'])
  assert.deepEqual(subjects(await service.search('corp', 'Finance Team', 'INBOX', 10, 0)), ['Budget 2027'])
  const byBody = await service.search('corp', 'pineapple', 'INBOX', 10, 0)
  assert.deepEqual([subjects(byBody), byBody.serverMatchCount], [['Lunch'], 1])
  assert.match(peer.state.requests.at(-1).xml, /FieldURI="item:Body"/)
  await assert.rejects(async () => service.search('corp', 'x', 'INBOX', 10, 0, undefined, undefined, undefined, { headerScanOffset: 5 }), /headerScanOffset/)
  await assert.rejects(async () => service.search('corp', '   ', 'INBOX', 10, 0), /搜索内容/)
})

test('a body search the server refuses still answers with the header result', async t => {
  const { peer, service } = await fixture(t, { bodySearchFails: true })
  peer.addItem({ subject: 'Lunch' })
  const result = await service.search('corp', 'pineapple', 'INBOX', 10, 0)
  assert.deepEqual([result.count, result.serverSearchFailed], [0, true])
})

test('flags change through UpdateItem; moves accept folder paths and well-known names', async t => {
  const { peer, service } = await fixture(t)
  const uid = peer.addItem({ subject: 'Flag me' })
  const state = result => [result.seen, result.flagged]
  assert.deepEqual(state(await service.mark('corp', 'INBOX', uid, 'star')), [false, true])
  assert.deepEqual(state(await service.mark('corp', 'INBOX', uid, 'read')), [true, true])
  assert.deepEqual(state(await service.mark('corp', 'INBOX', uid, 'unread')), [false, true])
  assert.deepEqual(state(await service.mark('corp', 'INBOX', uid, 'unstar')), [false, false])
  assert.ok(peer.state.updates.every(update => update.suppressReadReceipts === 'true' && update.disposition === 'SaveOnly'))
  const moved = await service.mark('corp', 'INBOX', uid, 'move', 'INBOX/项目／2026')
  assert.deepEqual([moved.movedTo, ...state(moved)], ['INBOX/项目／2026', false, false])
  assert.match(peer.state.requests.at(-1).xml, /<m:ReturnNewItemIds>true<\/m:ReturnNewItemIds><\/m:MoveItem>/)
  assert.notEqual(moved.movedUid, uid, 'Exchange gives a moved message a new id')
  assert.deepEqual(peer.state.moves.map(move => move.to), ['F-projects'])
  const project = await service.list('corp', 'INBOX/项目／2026', 10, 0, false)
  assert.deepEqual(project.messages.map(message => message.uid), [moved.movedUid])
  const trashed = await service.mark('corp', 'INBOX/项目／2026', moved.movedUid, 'move', 'Trash')
  assert.equal(trashed.movedTo, '已删除邮件', 'an alias reports the real folder path')
  assert.equal(peer.state.moves.at(-1).to, 'F-deleted')
  assert.equal((await service.list('corp', 'Trash', 10, 0, false)).count, 1)
  await assert.rejects(service.mark('corp', 'INBOX', trashed.movedUid, 'move', 'Nowhere'), /找不到 Exchange 文件夹/)
  await assert.rejects(service.mark('corp', '已删除邮件', trashed.movedUid, 'move', 'Trash'), /无需移动/)
})

test('folders map the mailbox tree to paths, hide calendars and hidden folders, and follow FindFolder pages', async t => {
  const { peer, service } = await fixture(t, { folderPageSize: 2 })
  peer.addItem({ folder: 'F-projects', subject: 'Unread project mail' })
  const { folders } = await service.folders('corp', false)
  assert.deepEqual(folders.map(row => [row.path, row.specialUse]), [
    ['INBOX', '\\Inbox'], ['草稿', '\\Drafts'], ['已发送邮件', '\\Sent'], ['已删除邮件', '\\Trash'], ['垃圾邮件', '\\Junk'], ['INBOX/项目／2026', ''],
  ])
  const project = folders.find(row => row.path === 'INBOX/项目／2026')
  assert.deepEqual([project.name, project.parentPath, project.unseen, project.delimiter], ['项目/2026', 'INBOX', 1, '/'])
  assert.equal(operations(peer).filter(operation => operation === 'FindFolder').length, 4, 'small pages are followed to the end')
  await service.folders('corp', false)
  assert.equal(operations(peer).filter(operation => operation === 'GetFolder').length, 1, 'the tree is cached briefly')
  await service.folders('corp', false, undefined, { refresh: true })
  assert.equal(operations(peer).filter(operation => operation === 'GetFolder').length, 2)
})

test('attachments and inline images come from the message MIME', async t => {
  const { peer, service } = await fixture(t)
  const workspace = await mkdtemp(join(tmpdir(), 'ews-attachment-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const uid = peer.addItem({ subject: 'Files', raw: mime({ subject: 'Files', attachment: { name: 'report.txt', content: 'quarterly numbers' }, inline: { cid: 'logo@corp.example', content: 'PNGDATA' } }) })
  const message = await service.read('corp', uid, 'INBOX')
  assert.deepEqual(message.attachments.map(item => item.filename), ['report.txt', 'logo.png'])
  const saved = await service.downloadAttachment('corp', 'INBOX', uid, 0, workspace)
  assert.equal(await readFile(saved.path, 'utf8'), 'quarterly numbers')
  assert.ok(saved.path.startsWith(join(workspace, '.dsh-email-downloads')))
  const ref = contentId => ({ account: 'corp', folder: 'INBOX', uid, index: 1, attachment: { contentId } })
  assert.equal((await service.readInlineAttachment(ref('logo@corp.example'), 1024)).toString(), 'PNGDATA')
  await assert.rejects(service.readInlineAttachment(ref('other@corp.example'), 1024), /内嵌图片已改变/)
  await assert.rejects(service.downloadAttachment('corp', 'INBOX', uid, 0, workspace, undefined, 4), /下载上限/)
})

test('the workbench moves Exchange mail to Deleted Items after a preview, and can undo it', async t => {
  const { peer, service, settings } = await fixture(t)
  const first = peer.addItem({ subject: 'Old newsletter' }), second = peer.addItem({ subject: 'Expired offer' })
  const backend = new EmailMailboxBackend({ getEffectiveSettings: () => settings, getPool: () => service }, {})
  const { accounts } = await backend.action({ action: 'accounts' })
  assert.deepEqual([accounts[0].incoming, accounts[0].trashSupported], ['ews', true])
  const preview = await backend.action({ action: 'trashPreview', account: 'corp', folder: 'INBOX', uids: [first, second] })
  assert.deepEqual([preview.target, preview.uidValidity, preview.messages.map(row => row.subject)], ['已删除邮件', 0, ['Old newsletter', 'Expired offer']])
  assert.equal(peer.state.moves.length, 0, 'a preview moves nothing')
  const moved = await backend.action({ action: 'trashConfirm', account: 'corp', folder: 'INBOX', receipt: preview.id, confirmed: true })
  assert.deepEqual([moved.count, moved.target, typeof moved.undo], [2, '已删除邮件', 'string'])
  assert.deepEqual(peer.state.moves.map(move => move.to), ['F-deleted', 'F-deleted'])
  assert.match(peer.state.requests.at(-1).xml, /<m:ReturnNewItemIds>true<\/m:ReturnNewItemIds>/)
  assert.equal((await service.list('corp', 'INBOX', 10, 0, false)).count, 0)
  await backend.action({ action: 'undoTrash', account: 'corp', folder: '已删除邮件', receipt: moved.undo, confirmed: true })
  assert.deepEqual(subjects(await service.list('corp', 'INBOX', 10, 0, false)).sort(), ['Expired offer', 'Old newsletter'])
  await assert.rejects(backend.action({ action: 'trashPreview', account: 'corp', folder: 'INBOX', uids: [7] }), /邮件标识无效/)
  await assert.rejects(backend.action({ action: 'trashPreview', account: 'corp', folder: '已删除邮件', uids: [first] }), /已经在此文件夹/)
})

test('sending submits the composed MIME with SendAndSaveCopy into Sent Items, after the recipient policy', async t => {
  const { peer, service } = await fixture(t, {}, { senderName: '张三' }, { trustedRecipientsYaml: 'corp:\n  denyAddresses: [blocked@corp.example]\n' })
  const sent = await service.send('corp', 'li@corp.example', '周报', '本周完成了 EWS 接入', undefined, undefined)
  assert.deepEqual(sent.accepted, ['li@corp.example'])
  assert.equal(peer.state.sent.length, 1)
  const [copy] = peer.state.sent
  assert.deepEqual([copy.disposition, copy.savedTo, copy.characterSet], ['SendAndSaveCopy', 'F-sent', 'UTF-8'])
  assert.match(copy.raw, /^From: .*<zhang@corp\.example>\r?$/m)
  assert.match(copy.raw, /^To: li@corp\.example\r?$/m)
  assert.match(copy.raw, /^Message-ID: <[^>]+@corp\.example>\r?$/mi)
  await assert.rejects(service.send('corp', 'blocked@corp.example', 'x', 'y', undefined, undefined), /禁止|blocked/i)
  assert.equal(peer.state.sent.length, 1, 'a blocked recipient never reaches Exchange')
})

test('Exchange refusals and a connection lost after sending are reported as what they are', async t => {
  const refused = await fixture(t, { sendFails: 'ErrorSendAsDenied' })
  await assert.rejects(refused.service.send('corp', 'li@corp.example', 'x', 'y', undefined, undefined), /Send As/)
  const dropped = await fixture(t, { dropOn: 'CreateItem' })
  await assert.rejects(dropped.service.send('corp', 'li@corp.example', 'x', 'y', undefined, undefined), /无法确认服务器是否已处理.*已发送邮件/)
  assert.equal(operations(dropped.peer).filter(operation => operation === 'CreateItem').length, 1, 'a send is never repeated on its own')
})

test('a reply threads on the original Message-ID and goes to the original sender', async t => {
  const { peer, service } = await fixture(t)
  const uid = peer.addItem({ subject: 'Budget', raw: mime({ subject: 'Budget', messageId: 'budget-1@corp.example', text: 'Please review' }) })
  const reply = await service.reply('corp', 'INBOX', uid, 'reply', 'Looks good', '', undefined)
  assert.deepEqual([reply.subject, reply.to, reply.accepted], ['Re: Budget', ['Li Lei <li@corp.example>'], ['li@corp.example']])
  assert.match(peer.state.sent[0].raw, /^In-Reply-To: <budget-1@corp\.example>\r?$/mi)
  assert.match(peer.state.sent[0].raw, /^References: <budget-1@corp\.example>\r?$/mi)
  const reviewed = await service.sendPrepared('corp', 'li@corp.example', 'Re: Budget', 'Reviewed draft', '', [], undefined, { uid, folder: 'INBOX', mode: 'reply' })
  assert.deepEqual(reviewed.accepted, ['li@corp.example'])
  assert.match(peer.state.sent[1].raw, /^In-Reply-To: <budget-1@corp\.example>\r?$/mi)
  assert.equal(peer.items.find(item => item.id === uid).read, false, 'replying does not open the original')
})

test('watch records a baseline, then reports each new unread message once', async t => {
  const { peer, service } = await fixture(t)
  peer.addItem({ subject: 'Already here' })
  const first = await service.watchApi('corp', 'INBOX', 5, 'tool')
  assert.deepEqual([first.firstRun, first.newCount, first.totalUnread], [true, 0, 1])
  peer.addItem({ subject: 'New and unread', received: '2026-12-02T08:00:00Z' })
  peer.addItem({ subject: 'New but read', received: '2026-12-02T09:00:00Z', read: true })
  const second = await service.watchApi('corp', 'INBOX', 5, 'tool')
  assert.deepEqual([second.firstRun, subjects(second), second.totalUnread], [false, ['New and unread'], 2])
  assert.equal((await service.watchApi('corp', 'INBOX', 5, 'tool')).newCount, 0)
})

test('a refused password is reported once, then not retried against the domain account for a while', async t => {
  const { peer, service } = await fixture(t, {}, { password: 'wrong-password' })
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /拒绝登录（HTTP 401）.*域\\用户名/)
  assert.equal(signIns(peer).length, 1)
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /5 分钟内不再自动登录/)
  assert.equal(signIns(peer).length, 1, 'background checks must not lock the account')
  const both = await fixture(t, { tls: true, schemes: ['NTLM', 'Basic'] }, { password: 'wrong-password' })
  await assert.rejects(both.service.list('corp', 'INBOX', 10, 0, false), /改为 Basic/)
})

test('a redirect is reported with its target and never followed', async t => {
  const { peer, service } = await fixture(t, { redirect: true })
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /跳转（HTTP 302 → login\.elsewhere\.example）/)
  assert.equal(peer.state.auth.length, 0, 'no credentials were offered')
})

test('SOAP faults, response codes and malformed ids become readable messages', async t => {
  const { service } = await fixture(t, { fault: 'FindItem' })
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /Exchange 暂时繁忙.*ErrorServerBusy/)
  await assert.rejects(service.read('corp', 'not a valid id!', 'INBOX'), /email_list 返回的邮件标识/)
  await assert.rejects(service.read('corp', 123, 'INBOX'), /email_list 返回的邮件标识/)
  const other = await fixture(t, { mailbox: 'someone-else@corp.example' })
  await assert.rejects(other.service.list('corp', 'INBOX', 10, 0, false), /这个邮箱地址在 Exchange 中不存在/)
  await assert.rejects(other.service.read('corp', 'AAMkADmissing', 'INBOX'), /邮件不存在或已被移动.*ErrorItemNotFound/)
})

test('the settings page tests an Exchange card over EWS and reports the inbox counters', async t => {
  const peer = await startEwsPeer()
  t.after(() => peer.close())
  peer.addItem({ subject: 'One' })
  peer.addItem({ subject: 'Two', read: true })
  const accountsYaml = 'corp:\n  provider: exchange\n  user: zhang@corp.example\n  authUser: CORP\\zhang\n  password: Password\n  ewsUrl: ' + peer.url + '\n'
  const backend = new EmailSettingsBackend({ settings: { writable: true, describe: () => [{ ns: 'dsh-email', user: {}, revision: 1, applies: 'live' }] } }, { get: () => ({}) }, {})
  const result = await backend.test({ accountsYaml }, 'corp')
  assert.deepEqual([result.ok, result.protocol, result.ewsUrl, result.messages, result.unread], [true, 'EWS', peer.url, 2, 1])
  const wrong = { accountsYaml: accountsYaml.replace('password: Password', 'password: not-the-password') }
  await assert.rejects(backend.test(wrong, 'corp'), error => /^账号 "corp" · Exchange 127\.0\.0\.1:\d+：Exchange 拒绝登录/.test(error.message) && !error.message.includes('not-the-password'))
})

// Account cards -> accountsYaml, through the same route the settings page uses.
const settingsHost = '10.0.0.10:3080'
function settingsBackend() {
  let value = EmailSettingsSchema({ accountsYaml: '' })
  const ctx = { settings: { writable: true, describe: () => [{ ns: 'dsh-email', revision: 0, user: value }], async replace(_ns, next) { value = structuredClone(next) } } }
  return new EmailSettingsBackend(ctx, { get: () => value }, {})
}
async function serialize(backend, accounts, accountsYaml = '') {
  const response = await backend.fetch(new Request('http://internal' + SETTINGS_API_ROUTE, {
    method: 'POST',
    headers: { host: settingsHost, origin: 'http://' + settingsHost, 'x-dsh-email-settings': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'serializeAccounts', accounts, accountsYaml, defaultAccount: '' }),
  }))
  const body = await response.json()
  if (response.status !== 200) throw new Error(body.error?.message ?? 'HTTP ' + response.status)
  return openSettingsText('accountsYaml', body.value.accountsYaml)
}

test('an Exchange card stores its EWS address and sign-in; switching provider drops the Windows credentials', async () => {
  const backend = settingsBackend()
  const card = { name: 'corp', provider: 'exchange', user: 'zhang@corp.example', ewsUrl: ' mail.corp.example ', saveSent: false, receiveProtocol: 'imap' }
  const yaml = await serialize(backend, [{ ...card, password: 'Password', authUser: 'CORP\\zhang', ewsAuth: 'ntlm' }])
  const stored = parseAccountsYaml(yaml).map.corp
  assert.deepEqual([stored.provider, stored.ewsUrl, stored.ewsAuth, stored.authUser, stored.password], ['exchange', 'mail.corp.example', 'ntlm', 'CORP\\zhang', 'Password'])
  assert.deepEqual([stored.imap, stored.smtp, stored.pop3], [undefined, undefined, undefined])
  assert.equal(resolveEmailSettings({ accountsYaml: yaml }).accounts.get('corp').transport, 'ews')
  const auto = parseAccountsYaml(await serialize(backend, [{ ...card, ewsAuth: '' }], yaml)).map.corp
  assert.deepEqual([auto.ewsAuth, auto.password, auto.authUser], [undefined, 'Password', 'CORP\\zhang'], "'' returns to auto; an omitted password is kept")
  const qq = parseAccountsYaml(await serialize(backend, [{ name: 'corp', provider: 'qq', user: 'zhang@qq.com' }], yaml)).map.corp
  assert.deepEqual([qq.provider, qq.ewsUrl, qq.ewsAuth, qq.password, qq.authUser], ['qq', undefined, undefined, undefined, undefined])
  const back = parseAccountsYaml(await serialize(backend, [{ ...card }], 'corp:\n  provider: qq\n  user: zhang@qq.com\n  authUser: zhang\n  password: qq-app-code\n')).map.corp
  assert.deepEqual([back.provider, back.password, back.authUser], ['exchange', undefined, undefined], 'a mail app password never goes to Exchange')
  await assert.rejects(serialize(backend, [{ ...card, ewsAuth: 'kerberos' }]), /ntlm|basic|登录方式/i)
})

// Behaviours the independent review flagged as likely to differ on a real server.

test('a refused email sign-in names the domain the server reported', async t => {
  const { service } = await fixture(t, {}, { authUser: undefined, password: 'wrong-password' })
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /服务器所在的域是 CORP，可以把「Windows 登录名」改成「CORP\\zhang」/)
})

test('a proxy that cannot reach Exchange is reported with the direct-connection fix', async t => {
  const closed = createServer()
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve))
  const port = closed.address().port
  await new Promise(resolve => closed.close(resolve))
  const { peer, service } = await fixture(t, {}, { proxy: 'http://127.0.0.1:' + port })
  await assert.rejects(service.list('corp', 'INBOX', 10, 0, false), /经代理 127\.0\.0\.1:\d+ 连接 Exchange 失败.*「直接连接」/)
  assert.equal(peer.state.auth.length, 0)
})

test('sender search finds colleagues by SMTP address, and still works where that property is refused', async t => {
  const { peer, service } = await fixture(t)
  peer.addItem({ subject: 'From a colleague', fromName: 'Li Lei', fromEmail: 'li@corp.example', routing: 'EX' })
  assert.deepEqual(subjects(await service.search('corp', 'li@corp.example', 'INBOX', 10, 0)), ['From a colleague'])
  const strict = await fixture(t, { smtpSearchUnsupported: true })
  strict.peer.addItem({ subject: 'From a colleague', fromName: 'Li Lei', fromEmail: 'li@corp.example', routing: 'EX' })
  assert.deepEqual(subjects(await strict.service.search('corp', 'Li Lei', 'INBOX', 10, 0)), ['From a colleague'])
})

test('the body fallback covers only the newest bodySearchLimit messages, and says so', async t => {
  const { peer, service } = await fixture(t, {}, {}, { bodySearchLimit: 5 })
  for (let index = 1; index <= 7; index++) peer.addItem({ subject: 'Message ' + index, body: index === 1 ? 'ancient-word' : index === 7 ? 'recent-word' : 'filler' })
  const recent = await service.search('corp', 'recent-word', 'INBOX', 10, 0)
  assert.deepEqual([subjects(recent), recent.bodyScan], [['Message 7'], { scanned: 5, scanLimit: 5 }])
  const ancient = await service.search('corp', 'ancient-word', 'INBOX', 10, 0)
  assert.deepEqual([ancient.count, ancient.bodyScan], [0, { scanned: 5, scanLimit: 5 }])
  assert.match(renderSearch(ancient)[0].text, /正文只搜了最近 5 封/)
})

test('Exchange back-off pauses this account, and fault details say what failed', async t => {
  const busy = await fixture(t, { fault: { operation: 'FindItem', backOffMs: 45000 } })
  await assert.rejects(busy.service.list('corp', 'INBOX', 10, 0, false), /Exchange 暂时繁忙/)
  const sent = busy.peer.state.requests.length
  await assert.rejects(busy.service.list('corp', 'INBOX', 10, 0, false), /请约 4\d 秒后再试/)
  assert.equal(busy.peer.state.requests.length, sent, 'no request while Exchange asked for a pause')
  const schema = await fixture(t, { fault: { operation: 'FindItem', code: 'ErrorSchemaValidation' } })
  await assert.rejects(schema.service.list('corp', 'INBOX', 10, 0, false), error =>
    /invalid child element 'Bogus'.*LineNumber: 1; LinePosition: 612 \(ErrorSchemaValidation\)$/.test(error.message) && error.message.split('Bogus').length === 2)
})

test('inline images and attachments reuse the MIME of the message just opened', async t => {
  const { peer, service } = await fixture(t)
  const workspace = await mkdtemp(join(tmpdir(), 'ews-mime-cache-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const uid = peer.addItem({ subject: 'Report', raw: mime({ subject: 'Report', attachment: { name: 'a.txt', content: 'A' }, inline: { cid: 'logo@corp.example', content: 'PNG' } }) })
  await service.read('corp', uid, 'INBOX')
  await service.readInlineAttachment({ account: 'corp', folder: 'INBOX', uid, index: 1, attachment: { contentId: 'logo@corp.example' } }, 1024)
  await service.downloadAttachment('corp', 'INBOX', uid, 0, workspace)
  assert.equal(peer.state.requests.filter(request => /<t:IncludeMimeContent>true/.test(request.xml)).length, 1)
})

test('meeting requests are listed, and folders report why the mailbox root is missing', async t => {
  const { peer, service } = await fixture(t)
  peer.addItem({ subject: 'Weekly sync', element: 'MeetingRequest' })
  assert.deepEqual(subjects(await service.list('corp', 'INBOX', 10, 0, false)), ['Weekly sync'])
  const other = await fixture(t, { mailbox: 'someone-else@corp.example' })
  await assert.rejects(other.service.folders('corp', false), /这个邮箱地址在 Exchange 中不存在.*ErrorNonExistentMailbox/)
})

test('requests name the mailbox for routing and the computer as the NTLM workstation', async t => {
  const { peer, service } = await fixture(t)
  await service.list('corp', 'INBOX', 10, 0, false)
  assert.equal(peer.state.requests[0].anchor, 'zhang@corp.example')
  assert.equal(signIns(peer)[0].workstation, hostname().split('.')[0].toUpperCase().slice(0, 15))
})

test('a message over the organization size limit is refused before it is uploaded', async t => {
  const { peer, service } = await fixture(t, { maxMessageSize: 4000 })
  await assert.rejects(service.send('corp', 'li@corp.example', 'Large', 'x'.repeat(6000), undefined, undefined), /超过 Exchange 允许的 4 KB.*邮件没有发出/)
  assert.equal(peer.state.sent.length, 0)
  await service.send('corp', 'li@corp.example', 'Small', 'fits', undefined, undefined)
  assert.equal(peer.state.sent.length, 1)
  assert.equal(operations(peer).filter(operation => operation === 'GetServiceConfiguration').length, 1, 'the limit is asked once')
})

test('legacy entry points cannot submit EWS mail without a current invocation', async t => {
  const { peer, rawService } = await fixture(t)
  await assert.rejects(rawService.send('corp', 'li@corp.example', 'x', 'body'), { code: 'AUTHORIZATION_REQUIRED' })
  await assert.rejects(rawService.reply('corp', 'INBOX', 'item', 'reply', 'body', ''), { code: 'AUTHORIZATION_REQUIRED' })
  await assert.rejects(rawService.sendPrepared('corp', 'li@corp.example', 'x', 'body', '', []), { code: 'AUTHORIZATION_REQUIRED' })
  assert.deepEqual(operations(peer), [])
})

async function runtimeFixture(t, options = {}) {
  const peer = await startEwsPeer(options)
  const home = await mkdtemp(join(tmpdir(), 'ews-entry-'))
  const account = { ...ACCOUNT, ewsUrl: peer.url, network: { mode: 'direct' } }
  const ctx = { settings: {}, effect() {}, get: () => ({ request: async () => 'allowed-once' }) }
  const runtime = createEmailRuntime(ctx, { accounts: { corp: account } }, undefined, { store: new DraftStore(home) })
  t.after(async () => { runtime.dispose(); await peer.close(); await rm(home, { recursive: true, force: true }) })
  const args = Object.freeze({ account: 'corp', to: 'li@corp.example', subject: 'Approved EWS test', text: 'Reviewed text', requestId: '10000000-0000-4000-8000-000000000074' })
  async function gate(input = args) {
    return runtime.broker.run({ name: input.uid ? 'email_reply' : 'email_send', arguments: input, agent: { session: { header: { cwd: home } } } }, async () => ({ kind: 'allow' }))
  }
  async function submit() {
    assert.deepEqual(await gate(), { kind: 'allow' })
    return runtime.getPool().sendIntent(args, runtime.broker.take(args))
  }
  return { peer, account, runtime, args, gate, submit }
}

test('EWS rejects hidden recipients and receive-only accounts, then submits an approved intent just once', async t => {
  const f = await runtimeFixture(t)
  assert.equal(f.runtime.capability('corp').bcc, 'unsupported')
  await assert.rejects(f.gate(Object.freeze({ ...f.args, bcc: 'hidden@corp.example' })), { code: 'BCC_UNSUPPORTED' })
  f.account.mailMode = 'receive-only'
  await assert.rejects(f.gate(), { code: 'ACCOUNT_CANNOT_SEND' })
  assert.deepEqual(operations(f.peer), [])
  f.account.mailMode = 'send-receive'
  const sent = await f.submit()
  assert.equal(sent.state, 'submitted')
  assert.deepEqual(sent.accepted, ['li@corp.example'])
  const duplicate = await f.submit()
  assert.equal(duplicate.receipt.messageId, sent.receipt.messageId)
  assert.equal(f.peer.state.sent.length, 1)
})

test('changing the EWS endpoint during size discovery invalidates the approval before CreateItem', async t => {
  const options = {}
  const f = await runtimeFixture(t, options)
  const before = f.runtime.identity('corp')
  Object.defineProperty(options, 'maxMessageSize', { get() {
    f.account.ewsUrl = f.peer.url.replace('Exchange.asmx', 'Other.asmx')
    return 10485760
  } })
  const result = await f.submit()
  const after = f.runtime.identity('corp')
  assert.notEqual(after.accountIdentity, before.accountIdentity)
  assert.notEqual(after.identityRevision, before.identityRevision)
  assert.equal(result.state, 'blocked')
  assert.deepEqual(operations(f.peer), ['GetServiceConfiguration'])
  assert.equal(f.peer.state.sent.length, 0)
})

test('EWS uses the account network mode ahead of a legacy proxy and global settings', async t => {
  const { service, peer } = await fixture(t, {}, { network: { mode: 'direct' }, proxy: 'http://127.0.0.1:1' }, { network: { mode: 'proxy' } })
  peer.addItem({ subject: 'Direct connection' })
  assert.deepEqual(subjects(await service.list('corp', 'INBOX', 10, 0, false)), ['Direct connection'])
})

test('the runtime can recheck EWS reply content on the same connection before submission', { timeout: 10000 }, async t => {
  const f = await runtimeFixture(t)
  const uid = f.peer.addItem({ subject: 'Budget', raw: mime({ subject: 'Budget', messageId: 'budget-2@corp.example', text: 'Please review' }) })
  const args = Object.freeze({ account: 'corp', folder: 'INBOX', uid, mode: 'reply', text: 'Approved reply' })
  assert.deepEqual(await f.gate(args), { kind: 'allow' })
  const sent = await f.runtime.getPool().sendIntent(args, f.runtime.broker.take(args))
  assert.equal(sent.state, 'submitted')
  assert.equal(f.peer.state.sent.length, 1)
  assert.match(f.peer.state.sent[0].raw, /^In-Reply-To: <budget-2@corp\.example>\r?$/mi)
  assert.equal(f.peer.items.find(row => row.id === uid).read, false)
})
