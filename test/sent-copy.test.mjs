import { authenticatedClient } from './authenticated-send-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { EmailPool, resolveEmailSettings } from '../lib/index.js'
import { simpleParser } from 'mailparser'
import { createSmtpPeer } from './helpers/smtp-peer.mjs'
import { imageBytes, messageSource } from './helpers/mailbox-peer.mjs'

/** Loopback only. APPEND literals are captured as bytes; SMTP never forwards. */
async function fixture(t, { saveSent = true, sentFolder, existing = false, refuseAppend = false, missingSent = false, hangSearch = false, onSearch } = {}) {
  const smtp = await createSmtpPeer(), sockets = new Set(), commands = [], appended = []
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket))
    const send = line => socket.write(line + '\r\n')
    send('* PREAUTH [CAPABILITY IMAP4rev1 UIDPLUS SPECIAL-USE] sent-copy fixture')
    let input = Buffer.alloc(0), literal
    socket.on('data', chunk => {
      input = Buffer.concat([input, chunk])
      while (input.length) {
        if (literal) {
          if (input.length < literal.size + 2) return
          const content = Buffer.from(input.subarray(0, literal.size)); input = input.subarray(literal.size + 2)
          if (refuseAppend) send(literal.tag + ' NO storage quota exceeded')
          else { appended.push(content); send(literal.tag + ' OK [APPENDUID 77 1] stored') }
          literal = undefined; continue
        }
        const end = input.indexOf('\r\n'); if (end < 0) return
        const line = input.subarray(0, end).toString(); input = input.subarray(end + 2)
        if (!line) continue
        const split = line.indexOf(' '), tag = line.slice(0, split), command = line.slice(split + 1)
        commands.push(command)
        if (/^CAPABILITY/i.test(command)) send('* CAPABILITY IMAP4rev1 UIDPLUS SPECIAL-USE')
        else if (/^LIST/i.test(command)) {
          if (/ ""$/.test(command)) send('* LIST (\\Noselect) "/" ""')
          else {
            send('* LIST (\\Inbox) "/" "INBOX"')
            if (!missingSent) send('* LIST (\\Sent) "/" "INBOX.Sent"')
            send('* LIST () "/" "ArchivedOutgoing"')
          }
        } else if (/^(SELECT|EXAMINE)/i.test(command)) {
          send('* FLAGS (\\Seen)'); send('* 0 EXISTS'); send('* OK [UIDVALIDITY 77] validity'); send('* OK [UIDNEXT 1] next')
        } else if (/^(UID )?SEARCH/i.test(command)) {
          if (hangSearch) continue
          onSearch?.(); send('* SEARCH' + (existing ? ' 12' : ''))
        } else if (/^APPEND/i.test(command)) {
          const size = Number(command.match(/\{(\d+)\}$/)?.[1])
          if (!size) { send(tag + ' BAD invalid APPEND literal'); continue }
          literal = { size, tag }; send('+ ready for literal'); continue
        } else if (/^LOGOUT/i.test(command)) { send('* BYE done'); socket.end(tag + ' OK logout\r\n'); continue }
        else if (!/^NOOP/i.test(command)) { send(tag + ' BAD unexpected fixture command'); continue }
        send(tag + ' OK completed')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const settings = resolveEmailSettings({ user: 'sender@example.invalid', password: 'synthetic-only', saveSent, ...(sentFolder === undefined ? {} : { sentFolder }), imap: { host: '127.0.0.1', port: server.address().port, secure: false }, smtp: { host: '127.0.0.1', port: smtp.port, secure: false } })
  const pool = authenticatedClient(new EmailPool(settings))
  t.after(async () => { pool.dispose(); for (const socket of sockets) socket.destroy(); await Promise.all([smtp.close(), new Promise(resolve => server.close(resolve))]) })
  return { pool, smtp, commands, appended, settings }
}

test('Sent copies require explicit opt-in and validate transport and folder settings', () => {
  const common = { provider: 'qq', user: 'sender@qq.com', password: 'synthetic' }
  assert.equal(resolveEmailSettings(common).accounts.get('default').saveSent, false)
  assert.equal(resolveEmailSettings({ ...common, saveSent: true }).accounts.get('default').saveSent, true)
  assert.equal(resolveEmailSettings({ ...common, saveSent: true, accounts: { work: { saveSent: false } } }).accounts.get('work').saveSent, false)
  assert.throws(() => resolveEmailSettings({ ...common, saveSent: 'true' }), /saveSent/)
  assert.throws(() => resolveEmailSettings({ ...common, sentFolder: 'Sent\r\nNOOP' }), /sentFolder/)
  assert.throws(() => resolveEmailSettings({ ...common, saveSent: true, receiveProtocol: 'pop3' }), /POP3.*saveSent/)
  assert.throws(() => resolveEmailSettings({ provider: 'agentmail', user: 'sender@example.invalid', password: 'key', saveSent: true }), /AgentMail.*saveSent/)
})

test('ordinary send appends the exact delivered MIME once, preserving fixed Message-ID and inline image bytes', { timeout: 15000 }, async t => {
  const f = await fixture(t), root = await mkdtemp(join(import.meta.dirname, '.sent-copy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'chart.png'); await writeFile(file, imageBytes)
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Sent MIME fixture', 'Plain alternative', undefined, [file], undefined, '<p>HTML fixture</p><img src="cid:chart.png">')
  assert.deepEqual(receipt.sentCopy, { status: 'saved', folder: 'INBOX.Sent' })
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 1)
  assert.deepEqual(f.appended[0], Buffer.from(f.smtp.messages[0] + '\r\n'))
  const parsed = await simpleParser(f.appended[0], { keepCidLinks: true })
  assert.equal(parsed.messageId, receipt.messageId)
  assert.match(parsed.html, /cid:img1/)
  assert.equal(parsed.attachments[0].contentId, '<img1>')
  assert.deepEqual(parsed.attachments[0].content, imageBytes)
  assert.ok(f.commands.some(command => command.startsWith('EXAMINE ')), 'deduplication uses read-only selection')
  assert.ok(f.commands.some(command => command.includes('HEADER MESSAGE-ID ')), 'server copy lookup uses the delivered Message-ID')
  assert.ok(!f.commands.some(command => /^CREATE|^SELECT /.test(command)))
})

test('default server mode performs one SMTP delivery with no IMAP commands', async t => {
  const f = await fixture(t, { saveSent: false })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Server-managed Sent', 'Body', undefined, [])
  assert.equal(receipt.sentCopy, undefined); assert.equal(f.smtp.messages.length, 1)
  assert.deepEqual(f.commands, []); assert.deepEqual(f.appended, [])
})

test('a Message-ID already saved by the provider is not appended again', async t => {
  const f = await fixture(t, { existing: true })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Existing server copy', 'Body', undefined, [])
  assert.deepEqual(receipt.sentCopy, { status: 'exists', folder: 'INBOX.Sent' })
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 0)
  assert.ok(!f.commands.some(command => command.startsWith('APPEND ')))
})

test('APPEND refusal retains the SMTP receipt and never resubmits SMTP', async t => {
  const f = await fixture(t, { refuseAppend: true })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Copy refused', 'Body', undefined, [])
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /不要重发/)
  assert.deepEqual(receipt.accepted, ['sink@example.invalid']); assert.match(receipt.response, /250/)
  assert.equal(f.smtp.messages.length, 1)
  assert.equal(f.commands.filter(command => command.startsWith('APPEND ')).length, 1)
})

test('a missing Sent folder reports copy failure without creating arbitrary folders', async t => {
  const f = await fixture(t, { missingSent: true })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'No Sent folder', 'Body', undefined, [])
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /sentFolder/)
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 0)
  assert.ok(!f.commands.some(command => /^CREATE|^APPEND/.test(command)))
})

test('an explicit existing Sent path overrides discovery', async t => {
  const f = await fixture(t, { sentFolder: 'ArchivedOutgoing' })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Custom Sent path', 'Body', undefined, [])
  assert.deepEqual(receipt.sentCopy, { status: 'saved', folder: 'ArchivedOutgoing' })
  assert.ok(f.commands.some(command => /^APPEND ArchivedOutgoing /.test(command)))
})

test('SMTP failure never opens IMAP or APPENDs', async t => {
  const f = await fixture(t)
  let attempts = 0
  f.pool.transporter = () => ({ async sendMail() { attempts++; throw new Error('SMTP refused') }, close() {} })
  await assert.rejects(f.pool.send('default', 'sink@example.invalid', 'SMTP refused', 'Body', undefined, []), /SMTP refused/)
  assert.equal(attempts, 1); assert.deepEqual(f.commands, []); assert.deepEqual(f.appended, [])
})

test('prepared replies retain threading headers and propagate the saved-copy receipt', async t => {
  const f = await fixture(t)
  f.pool.withImap = async (_name, _folder, run) => run({ mailbox: { uidValidity: 1 }, fetchOne: async () => ({ headers: Buffer.from('Message-ID: <original@fixture.invalid>\r\nReferences: <earlier@fixture.invalid>\r\n\r\n') }) })
  const receipt = await f.pool.sendPrepared('default', 'sink@example.invalid', 'Re: Threaded fixture', 'Reply body', '', [], undefined, { uid: 1, folder: 'INBOX', uidValidity: 1 })
  assert.equal(receipt.sentCopy.status, 'saved')
  assert.deepEqual(f.appended[0], Buffer.from(f.smtp.messages[0] + '\r\n'))
  const parsed = await simpleParser(f.appended[0])
  assert.equal(parsed.inReplyTo, '<original@fixture.invalid>')
  assert.deepEqual(parsed.references, ['<earlier@fixture.invalid>', '<original@fixture.invalid>'])
})

test('direct reply propagates saved-copy status and thread identity', async t => {
  const f = await fixture(t)
  f.pool.withImap = async (_name, _folder, run) => run({ mailbox: { uidValidity: 1 }, fetchOne: async () => ({ uid: 7, source: messageSource('Original fixture'), headers: Buffer.from('Message-ID: <original@fixture.invalid>\r\n\r\n') }) })
  const receipt = await f.pool.reply('default', 'INBOX', 7, 'reply', 'Reply fixture', '', undefined)
  assert.equal(receipt.sentCopy.status, 'saved'); assert.equal(receipt.originalUid, 7)
  assert.equal((await simpleParser(f.appended[0])).inReplyTo, '<original@fixture.invalid>')
  assert.equal(f.smtp.messages.length, 1)
})

test('caller cancellation after SMTP success returns the accepted receipt with a separate copy failure', async t => {
  const controller = new AbortController()
  const f = await fixture(t, { onSearch: () => controller.abort(new Error('cancel optional copy')) })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Cancelled copy', 'Body', undefined, [], controller.signal)
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /cancel optional copy/)
  assert.deepEqual(receipt.accepted, ['sink@example.invalid'])
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 0)
})

test('pool disposal during Sent lookup cancels the independent connection without losing the SMTP receipt', async t => {
  const f = await fixture(t, { onSearch: () => f.pool.dispose() })
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Disposed during copy', 'Body', undefined, [])
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /卸载/)
  assert.deepEqual(receipt.accepted, ['sink@example.invalid']); assert.match(receipt.response, /250/)
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 0)
  assert.ok(f.commands.some(command => command.includes('HEADER MESSAGE-ID ')), 'disposal happened with an active independent IMAP connection')
  assert.ok(!f.commands.some(command => command.startsWith('APPEND ')), 'an unloaded pool must not continue into APPEND')
})

test('SMTP success settling after disposal cannot start a new Sent connection', async t => {
  const f = await fixture(t)
  let submissions = 0, connections = 0
  f.pool.transporter = () => ({ async sendMail() {
    submissions++
    f.pool.dispose()
    return { accepted: ['sink@example.invalid'], rejected: [], response: '250 synthetic SMTP accepted' }
  }, close() {} })
  f.pool.createImap = () => { connections++; throw new Error('Disposed pool opened a Sent connection') }
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'SMTP settled after disposal', 'Body', undefined, [])
  assert.deepEqual(receipt.accepted, ['sink@example.invalid']); assert.match(receipt.response, /250/)
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /卸载/)
  assert.equal(submissions, 1); assert.equal(connections, 0)
  assert.deepEqual(f.commands, []); assert.deepEqual(f.appended, [])
})

test('a stalled IMAP copy times out independently without losing its SMTP receipt', { timeout: 22000 }, async t => {
  const f = await fixture(t, { hangSearch: true }), started = Date.now()
  const receipt = await f.pool.send('default', 'sink@example.invalid', 'Timed-out copy', 'Body', undefined, [])
  assert.equal(receipt.sentCopy.status, 'failed'); assert.match(receipt.sentCopy.error, /超时/)
  assert.deepEqual(receipt.accepted, ['sink@example.invalid'])
  assert.ok(Date.now() - started < 20000, 'optional storage must not wait for the longer IMAP socket timeout')
  assert.equal(f.smtp.messages.length, 1); assert.equal(f.appended.length, 0)
})
