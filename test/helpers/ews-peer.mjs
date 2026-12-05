// A small Exchange Web Services peer for protocol tests: NTLMv2 (with MIC and
// TLS channel binding checks, bound to one connection like IIS), Basic, and the
// EWS operations dsh-email uses, over an in-memory mailbox.
//
// Options: tls, schemes, accounts, mailbox, folderPageSize, bodySearchFails,
// sendFails (an EWS response code), fault (an operation answered with a SOAP
// fault), dropOn (an operation whose connection is cut), redirect,
// requireChannelBinding.
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHash, createHmac, randomBytes, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseXml, child, children, path, text, attr, localName } from '../../lib/ews-xml.js'

const M = 'http://schemas.microsoft.com/exchange/services/2006/messages'
const T = 'http://schemas.microsoft.com/exchange/services/2006/types'
export const FIXTURE_CERT = readFileSync(new URL('../fixtures/smtp-test-ca.pem', import.meta.url))
const FIXTURE_KEY = readFileSync(new URL('../fixtures/smtp-test-key.pem', import.meta.url))
// MS-NLMP 4.2.2.1.2: NTOWFv1("Password"). The peer never computes MD4 itself.
const PASSWORD_NT_HASH = Buffer.from('a4f49c406510bdcab6824ee7c30fd852', 'hex')

const esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const utf16 = value => Buffer.from(value, 'utf16le')
const hmac = (key, data) => createHmac('md5', key).update(data).digest()
const fileTime = date => { const out = Buffer.alloc(8); out.writeBigUInt64LE((BigInt(date.getTime()) + 11644473600000n) * 10000n); return out }

export function mime({ from = 'Li Lei <li@corp.example>', to = 'zhang@corp.example', subject = 'Hello', date = new Date('2026-12-01T08:00:00Z'), text: body = 'Hi', messageId, attachment, inline } = {}) {
  const head = [
    'From: ' + from, 'To: ' + to, 'Subject: ' + subject, 'Date: ' + date.toUTCString(),
    ...(messageId ? ['Message-ID: <' + messageId + '>'] : []), 'MIME-Version: 1.0',
  ]
  if (!attachment && !inline) return [...head, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body, ''].join('\r\n')
  const boundary = 'b-' + randomBytes(6).toString('hex')
  const parts = ['--' + boundary, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', body]
  if (attachment) parts.push('--' + boundary, 'Content-Type: application/octet-stream; name="' + attachment.name + '"', 'Content-Disposition: attachment; filename="' + attachment.name + '"', 'Content-Transfer-Encoding: base64', '', Buffer.from(attachment.content).toString('base64'))
  if (inline) parts.push('--' + boundary, 'Content-Type: image/png; name="logo.png"', 'Content-Disposition: inline; filename="logo.png"', 'Content-ID: <' + inline.cid + '>', 'Content-Transfer-Encoding: base64', '', Buffer.from(inline.content).toString('base64'))
  parts.push('--' + boundary + '--', '')
  return [...head, 'Content-Type: multipart/mixed; boundary="' + boundary + '"', '', ...parts].join('\r\n')
}

function avPairs(info) {
  const out = new Map()
  for (let pos = 0; pos + 4 <= info.length;) {
    const id = info.readUInt16LE(pos), length = info.readUInt16LE(pos + 2)
    pos += 4
    if (id === 0) break
    out.set(id, info.subarray(pos, pos + length))
    pos += length
  }
  return out
}
const field = (message, offset) => { const length = message.readUInt16LE(offset), at = message.readUInt32LE(offset + 4); return message.subarray(at, at + length) }

function challengeMessage(serverChallenge, timestamp) {
  const pairs = [[2, utf16('CORP')], [1, utf16('EX01')], [4, utf16('corp.example')], [3, utf16('ex01.corp.example')], [7, timestamp]]
  const info = Buffer.concat([...pairs.map(([id, value]) => { const head = Buffer.alloc(4); head.writeUInt16LE(id, 0); head.writeUInt16LE(value.length, 2); return Buffer.concat([head, value]) }), Buffer.alloc(4)])
  const target = utf16('CORP'), header = Buffer.alloc(56)
  header.write('NTLMSSP\0', 0, 'latin1')
  header.writeUInt32LE(2, 8)
  header.writeUInt16LE(target.length, 12); header.writeUInt16LE(target.length, 14); header.writeUInt32LE(56, 16)
  header.writeUInt32LE(0xe28a8215, 20)
  serverChallenge.copy(header, 24)
  header.writeUInt16LE(info.length, 40); header.writeUInt16LE(info.length, 42); header.writeUInt32LE(56 + target.length, 44)
  Buffer.from([10, 0, 0x7c, 0x4f, 0, 0, 0, 15]).copy(header, 48)
  return Buffer.concat([header, target, info])
}

export async function startEwsPeer(options = {}) {
  const accounts = options.accounts ?? { 'CORP\\zhang': 'Password', 'zhang@corp.example': 'Password' }
  const schemes = options.schemes ?? ['Negotiate', 'NTLM']
  const mailbox = options.mailbox ?? 'zhang@corp.example'
  const state = { requests: [], auth: [], sent: [], updates: [], moves: [], failures: [] }
  const connections = new WeakMap()
  let connectionCount = 0, itemCount = 0
  const folders = [
    { id: 'F-root', parent: null, name: 'Top of Information Store', distinguished: 'msgfolderroot', cls: 'IPF.Note' },
    { id: 'F-inbox', parent: 'F-root', name: '收件箱', distinguished: 'inbox', cls: 'IPF.Note' },
    { id: 'F-drafts', parent: 'F-root', name: '草稿', distinguished: 'drafts', cls: 'IPF.Note' },
    { id: 'F-sent', parent: 'F-root', name: '已发送邮件', distinguished: 'sentitems', cls: 'IPF.Note' },
    { id: 'F-deleted', parent: 'F-root', name: '已删除邮件', distinguished: 'deleteditems', cls: 'IPF.Note' },
    { id: 'F-junk', parent: 'F-root', name: '垃圾邮件', distinguished: 'junkemail', cls: 'IPF.Note' },
    { id: 'F-projects', parent: 'F-inbox', name: '项目/2026', cls: 'IPF.Note' },
    { id: 'F-calendar', parent: 'F-root', name: '日历', cls: 'IPF.Appointment', element: 'CalendarFolder' },
    { id: 'F-sync', parent: 'F-root', name: 'Sync Issues', cls: 'IPF.Note', hidden: true },
  ]
  const items = []
  // routing 'EX' is a colleague: like real Exchange, the sender address properties then hold the
  // Exchange-internal address, and only 0x5D01/0x5D02 hold the SMTP form. element 'MeetingRequest' etc.
  // gives an item type other than Message.
  const addItem = ({ folder = 'F-inbox', raw, received, read = false, flagged = false, subject, fromName = 'Li Lei', fromEmail = 'li@corp.example', routing = 'SMTP', body = '', element = 'Message' }) => {
    const id = 'AAMkAD' + Buffer.from('item-' + (++itemCount)).toString('base64')
    const source = Buffer.from(raw ?? mime({ subject, text: body }))
    items.push({ id, changeKey: 'CQAAAB' + itemCount, folder, raw: source, received: received ?? new Date(Date.UTC(2026, 11, 1, 8, itemCount)).toISOString(), read, flagged, subject: subject ?? 'Hello', fromName, fromEmail, routing, body, element, hasAttachments: /multipart\/mixed/.test(source.toString('latin1')) })
    return id
  }
  const legacyDn = item => '/O=CORP/OU=EXCHANGE ADMINISTRATIVE GROUP/CN=RECIPIENTS/CN=' + item.fromEmail.split('@')[0].toUpperCase()
  const folderOf = node => {
    const id = attr(node, 'Id')
    if (localName(node.name) === 'DistinguishedFolderId') {
      const owner = text(path(node, 'Mailbox', 'EmailAddress')).trim()
      if (owner && owner.toLowerCase() !== mailbox) return { error: 'ErrorNonExistentMailbox' }
      const found = folders.find(folder => folder.distinguished === id)
      return found ? { folder: found } : { error: 'ErrorFolderNotFound' }
    }
    const found = folders.find(folder => folder.id === id)
    return found ? { folder: found } : { error: 'ErrorFolderNotFound' }
  }
  const unread = folder => items.filter(item => item.folder === folder.id && !item.read).length
  const folderXml = (folder, element = folder.element ?? 'Folder') => '<t:' + element + '><t:FolderId Id="' + folder.id + '" ChangeKey="AQ"/>'
    + (folder.parent ? '<t:ParentFolderId Id="' + folder.parent + '" ChangeKey="AQ"/>' : '')
    + '<t:FolderClass>' + folder.cls + '</t:FolderClass><t:DisplayName>' + esc(folder.name) + '</t:DisplayName>'
    + '<t:TotalCount>' + items.filter(item => item.folder === folder.id).length + '</t:TotalCount><t:UnreadCount>' + unread(folder) + '</t:UnreadCount>'
    + (folder.hidden ? '<t:ExtendedProperty><t:ExtendedFieldURI PropertyTag="0x10f4" PropertyType="Boolean"/><t:Value>true</t:Value></t:ExtendedProperty>' : '')
    + '</t:' + element + '>'
  const itemXml = (item, { mimeContent = false } = {}) => '<t:' + item.element + '><t:ItemId Id="' + item.id + '" ChangeKey="' + item.changeKey + '"/>'
    + (mimeContent ? '<t:MimeContent CharacterSet="UTF-8">' + item.raw.toString('base64') + '</t:MimeContent>' : '')
    + '<t:Subject>' + esc(item.subject) + '</t:Subject><t:DateTimeReceived>' + item.received + '</t:DateTimeReceived><t:Size>' + item.raw.length + '</t:Size>'
    + '<t:HasAttachments>' + item.hasAttachments + '</t:HasAttachments>'
    + '<t:From><t:Mailbox><t:Name>' + esc(item.fromName) + '</t:Name><t:EmailAddress>' + esc(item.routing === 'EX' ? legacyDn(item) : item.fromEmail) + '</t:EmailAddress><t:RoutingType>' + item.routing + '</t:RoutingType></t:Mailbox></t:From>'
    + '<t:IsRead>' + item.read + '</t:IsRead><t:Flag><t:FlagStatus>' + (item.flagged ? 'Flagged' : 'NotFlagged') + '</t:FlagStatus></t:Flag></t:' + item.element + '>'

  const valueOf = (item, target) => {
    const uri = attr(target, 'FieldURI'), tag = (attr(target, 'PropertyTag') ?? '').toLowerCase()
    if (uri === 'message:IsRead') return String(item.read)
    if (uri === 'item:DateTimeReceived') return item.received
    if (uri === 'item:Subject') return item.subject
    if (uri === 'item:Body') { if (options.bodySearchFails) throw Object.assign(new Error('body'), { code: 'ErrorUnsupportedPathForQuery' }); return item.body || item.raw.toString('utf8') }
    if (tag === '0x0c1a' || tag === '0x0042') return item.fromName
    if (tag === '0x0c1f' || tag === '0x0065') return item.routing === 'EX' ? legacyDn(item) : item.fromEmail
    if (tag === '0x5d01' || tag === '0x5d02') return item.fromEmail
    throw Object.assign(new Error('unknown field ' + (uri || tag)), { code: 'ErrorInvalidPropertyRequest' })
  }
  const matches = (item, node) => {
    const name = localName(node.name), kids = children(node)
    if (name === 'And') return kids.every(kid => matches(item, kid))
    if (name === 'Or') return kids.some(kid => matches(item, kid))
    if (name === 'Contains') return valueOf(item, kids[0]).toLowerCase().includes(String(attr(kids[1], 'Value')).toLowerCase())
    const constant = attr(path(node, 'FieldURIOrConstant', 'Constant'), 'Value'), actual = valueOf(item, kids[0])
    if (name === 'IsEqualTo') return actual === constant
    if (name === 'IsGreaterThanOrEqualTo') return actual >= constant
    if (name === 'IsLessThan') return actual < constant
    throw Object.assign(new Error('unsupported ' + name), { code: 'ErrorInvalidRestriction' })
  }

  const ok = (op, inner = '') => '<m:' + op + 'ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>' + inner + '</m:' + op + 'ResponseMessage>'
  const fail = (op, code) => '<m:' + op + 'ResponseMessage ResponseClass="Error"><m:MessageText>' + code + ' (fixture)</m:MessageText><m:ResponseCode>' + code + '</m:ResponseCode><m:DescriptiveLinkKey>0</m:DescriptiveLinkKey></m:' + op + 'ResponseMessage>'
  const wrap = (op, messages) => '<m:' + op + 'Response xmlns:m="' + M + '" xmlns:t="' + T + '"><m:ResponseMessages>' + messages + '</m:ResponseMessages></m:' + op + 'Response>'

  const operations = {
    GetFolder(op) {
      return children(child(op, 'FolderIds')).map(node => {
        const found = folderOf(node)
        return found.error ? fail('GetFolder', found.error) : ok('GetFolder', '<m:Folders>' + folderXml(found.folder) + '</m:Folders>')
      }).join('')
    },
    FindFolder(op) {
      const parent = folderOf(children(child(op, 'ParentFolderIds'))[0])
      if (parent.error) return fail('FindFolder', parent.error)
      const descendants = []
      const walk = id => { for (const folder of folders.filter(row => row.parent === id)) { descendants.push(folder); if (attr(op, 'Traversal') === 'Deep') walk(folder.id) } }
      walk(parent.folder.id)
      const view = child(op, 'IndexedPageFolderView'), offset = Number(attr(view, 'Offset') ?? 0), max = Number(attr(view, 'MaxEntriesReturned') ?? 1000)
      const page = descendants.slice(offset, offset + Math.min(max, options.folderPageSize ?? max))
      return ok('FindFolder', '<m:RootFolder IndexedPagingOffset="' + (offset + page.length) + '" TotalItemsInView="' + descendants.length + '" IncludesLastItemInRange="' + (offset + page.length >= descendants.length) + '"><t:Folders>'
        + page.map(folder => folderXml(folder)).join('') + '</t:Folders></m:RootFolder>')
    },
    FindItem(op) {
      const parent = folderOf(children(child(op, 'ParentFolderIds'))[0])
      if (parent.error) return fail('FindItem', parent.error)
      const view = child(op, 'IndexedPageItemView'), offset = Number(attr(view, 'Offset') ?? 0), max = Number(attr(view, 'MaxEntriesReturned') ?? 1000)
      const filter = children(child(op, 'Restriction'))[0]
      // Exchange validates the whole restriction before running it.
      const mentions = node => /^0x5d0[12]$/i.test(attr(node, 'PropertyTag') ?? '') || children(node).some(mentions)
      if (options.smtpSearchUnsupported && filter && mentions(filter)) return fail('FindItem', 'ErrorInvalidRestriction')
      let rows
      try { rows = items.filter(item => item.folder === parent.folder.id && (!filter || matches(item, filter))) } catch (error) { return fail('FindItem', error.code ?? 'ErrorInternalServerError') }
      rows.sort((a, b) => b.received.localeCompare(a.received))
      const page = rows.slice(offset, offset + max)
      return ok('FindItem', '<m:RootFolder IndexedPagingOffset="' + (offset + page.length) + '" TotalItemsInView="' + rows.length + '" IncludesLastItemInRange="' + (offset + page.length >= rows.length) + '"><t:Items>'
        + page.map(item => itemXml(item)).join('') + '</t:Items></m:RootFolder>')
    },
    GetItem(op) {
      const mimeContent = text(path(op, 'ItemShape', 'IncludeMimeContent')) === 'true'
      return children(child(op, 'ItemIds')).map(node => {
        const item = items.find(row => row.id === attr(node, 'Id'))
        return item ? ok('GetItem', '<m:Items>' + itemXml(item, { mimeContent }) + '</m:Items>') : fail('GetItem', 'ErrorItemNotFound')
      }).join('')
    },
    UpdateItem(op) {
      return children(child(op, 'ItemChanges')).map(change => {
        const item = items.find(row => row.id === attr(child(change, 'ItemId'), 'Id'))
        if (!item) return fail('UpdateItem', 'ErrorItemNotFound')
        for (const set of children(child(change, 'Updates'), 'SetItemField')) {
          const uri = attr(child(set, 'FieldURI'), 'FieldURI'), message = child(set, 'Message')
          state.updates.push({ id: item.id, uri, suppressReadReceipts: attr(op, 'SuppressReadReceipts'), disposition: attr(op, 'MessageDisposition') })
          if (uri === 'message:IsRead') item.read = text(child(message, 'IsRead')) === 'true'
          else if (uri === 'item:Flag') item.flagged = text(path(message, 'Flag', 'FlagStatus')) === 'Flagged'
          else return fail('UpdateItem', 'ErrorInvalidPropertySet')
        }
        return ok('UpdateItem', '<m:Items><t:Message><t:ItemId Id="' + item.id + '" ChangeKey="' + item.changeKey + 'x"/></t:Message></m:Items>')
      }).join('')
    },
    MoveItem(op) {
      const target = folderOf(children(child(op, 'ToFolderId'))[0])
      if (target.error) return fail('MoveItem', target.error)
      return children(child(op, 'ItemIds')).map(node => {
        const item = items.find(row => row.id === attr(node, 'Id'))
        if (!item) return fail('MoveItem', 'ErrorItemNotFound')
        state.moves.push({ from: item.folder, to: target.folder.id, id: item.id })
        item.folder = target.folder.id
        item.id = 'AAMkAD' + Buffer.from('moved-' + (++itemCount)).toString('base64')
        return ok('MoveItem', '<m:Items><t:Message><t:ItemId Id="' + item.id + '" ChangeKey="AQ"/></t:Message></m:Items>')
      }).join('')
    },
    CreateItem(op) {
      const saved = folderOf(children(child(op, 'SavedItemFolderId'))[0])
      if (saved.error) return fail('CreateItem', saved.error)
      if (options.sendFails) return fail('CreateItem', options.sendFails)
      const raw = Buffer.from(text(path(op, 'Items', 'Message', 'MimeContent')), 'base64')
      state.sent.push({ disposition: attr(op, 'MessageDisposition'), savedTo: saved.folder.id, raw: raw.toString('utf8'), characterSet: attr(path(op, 'Items', 'Message', 'MimeContent'), 'CharacterSet') })
      addItem({ folder: saved.folder.id, raw: raw.toString('utf8'), read: true, subject: /^Subject: (.*)$/m.exec(raw.toString('utf8'))?.[1] ?? '' })
      return ok('CreateItem', '<m:Items/>')
    },
    // Only the MailTips configuration; maxMessageSize null leaves the element out.
    GetServiceConfiguration(op) {
      if (text(path(op, 'RequestedConfiguration', 'ConfigurationName')).trim() !== 'MailTips') return fail('ServiceConfiguration', 'ErrorInvalidArgument')
      const size = options.maxMessageSize === undefined ? 10485760 : options.maxMessageSize
      return '<m:ServiceConfigurationResponseMessageType ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:MailTipsConfiguration>'
        + '<t:MailTipsEnabled>true</t:MailTipsEnabled><t:MaxRecipientsPerGetMailTipsRequest>50</t:MaxRecipientsPerGetMailTipsRequest>'
        + (size === null ? '' : '<t:MaxMessageSize>' + size + '</t:MaxMessageSize>')
        + '<t:LargeAudienceThreshold>25</t:LargeAudienceThreshold><t:ShowExternalRecipientCount>false</t:ShowExternalRecipientCount>'
        + '<t:InternalDomains><t:Domain Name="corp.example"/></t:InternalDomains></m:MailTipsConfiguration></m:ServiceConfigurationResponseMessageType>'
    },
  }

  const offered = () => schemes.map(scheme => scheme === 'Basic' ? 'Basic realm="mail.corp.example"' : scheme)
  const deny = res => { res.statusCode = 401; res.setHeader('WWW-Authenticate', offered()); res.setHeader('Content-Length', '0'); res.end() }

  /** Returns the account login when the request may proceed; otherwise answers it. */
  function authenticate(req, res) {
    const socket = req.socket
    if (!connections.has(socket)) connections.set(socket, { id: ++connectionCount })
    const connection = connections.get(socket)
    const header = String(req.headers.authorization ?? '')
    const [scheme, token] = header.split(' ')
    if (!scheme) { state.auth.push({ connection: connection.id, step: 'none' }); deny(res); return undefined }
    if (scheme === 'Basic' && schemes.includes('Basic')) {
      const [login, ...rest] = Buffer.from(token ?? '', 'base64').toString('utf8').split(':')
      state.auth.push({ connection: connection.id, step: 'basic', login })
      if (accounts[login] !== undefined && accounts[login] === rest.join(':')) return login
      deny(res); return undefined
    }
    if ((scheme === 'NTLM' || scheme === 'Negotiate') && schemes.includes(scheme)) {
      const message = Buffer.from(token ?? '', 'base64')
      const type = message.length >= 12 ? message.readUInt32LE(8) : 0
      if (type === 1) {
        const serverChallenge = randomBytes(8)
        const challenge = challengeMessage(serverChallenge, fileTime(new Date()))
        connection.ntlm = { negotiate: message, challenge, serverChallenge }
        state.auth.push({ connection: connection.id, step: 'negotiate', scheme })
        res.statusCode = 401
        res.setHeader('WWW-Authenticate', scheme + ' ' + challenge.toString('base64'))
        res.setHeader('Content-Length', '0')
        res.end()
        return undefined
      }
      if (type === 3) {
        const pending = connection.ntlm
        connection.ntlm = undefined
        const user = field(message, 36).toString('utf16le'), domain = field(message, 28).toString('utf16le'), nt = field(message, 20)
        const login = domain ? domain + '\\' + user : user
        const entry = { connection: connection.id, step: 'authenticate', scheme, user, domain, workstation: field(message, 44).toString('utf16le'), sameConnection: pending !== undefined }
        state.auth.push(entry)
        if (!pending || accounts[login] !== 'Password') { deny(res); return undefined }
        const key = hmac(PASSWORD_NT_HASH, utf16(user.toUpperCase() + domain))
        const proof = hmac(key, Buffer.concat([pending.serverChallenge, nt.subarray(16)]))
        entry.proofOk = proof.equals(nt.subarray(0, 16))
        const pairs = avPairs(nt.subarray(44))
        const zeroed = Buffer.from(message); zeroed.fill(0, 72, 88)
        entry.micOk = hmac(hmac(key, proof), Buffer.concat([pending.negotiate, pending.challenge, zeroed])).equals(message.subarray(72, 88))
        entry.targetName = pairs.get(9)?.toString('utf16le')
        entry.channelBinding = pairs.get(10)
        if (socket.encrypted) {
          const der = new X509Certificate(FIXTURE_CERT).raw
          const application = Buffer.concat([Buffer.from('tls-server-end-point:'), createHash('sha256').update(der).digest()])
          const expected = createHash('md5').update(Buffer.concat([Buffer.alloc(16), Buffer.from([application.length, 0, 0, 0]), application])).digest()
          entry.channelBindingOk = expected.equals(entry.channelBinding ?? Buffer.alloc(0))
        }
        if (!entry.proofOk || !entry.micOk || (options.requireChannelBinding && !entry.channelBindingOk)) { deny(res); return undefined }
        return login
      }
    }
    state.auth.push({ connection: connection.id, step: 'rejected', scheme })
    deny(res)
    return undefined
  }

  const handler = async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    if (options.redirect) { res.statusCode = 302; res.setHeader('Location', 'https://login.elsewhere.example/owa/'); res.end(); return }
    const login = authenticate(req, res)
    if (login === undefined) return
    res.setHeader('Content-Type', 'text/xml; charset=utf-8')
    let root
    try { root = parseXml(body) } catch { res.statusCode = 500; res.end('<html>bad request</html>'); return }
    const operation = children(path(root, 'Body'))[0]
    const name = operation ? localName(operation.name) : ''
    const version = attr(path(root, 'Header', 'RequestServerVersion'), 'Version')
    state.requests.push({ operation: name, login, connection: connections.get(req.socket).id, version, anchor: req.headers['x-anchormailbox'], xml: body })
    // The request arrived; the connection dies before any answer.
    if (options.dropOn === name) { req.socket.destroy(); return }
    const envelope = inner => '<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Header><h:ServerVersionInfo MajorVersion="15" MinorVersion="2" MajorBuildNumber="2562" MinorBuildNumber="17" xmlns:h="' + T + '"/></s:Header><s:Body>' + inner + '</s:Body></s:Envelope>'
    // fault: an operation name (ErrorServerBusy, no back-off) or { operation, code, backOffMs }. Shaped like
    // Exchange's faults: a generic detail Message, the specific faultstring, and MessageXml.
    const fault = typeof options.fault === 'string' ? { operation: options.fault } : options.fault
    if ((fault && fault.operation === name) || !version) {
      const code = fault?.code ?? 'ErrorServerBusy'
      const schema = code === 'ErrorSchemaValidation'
      const faultstring = schema ? 'The request failed schema validation: The element \'FindItem\' has invalid child element \'Bogus\'.' : 'The server cannot service this request right now. Try again later.'
      const messageXml = schema ? '<t:MessageXml xmlns:t="' + T + '"><t:LineNumber>1</t:LineNumber><t:LinePosition>612</t:LinePosition><t:Violation>The element \'FindItem\' has invalid child element \'Bogus\'.</t:Violation></t:MessageXml>'
        : fault?.backOffMs ? '<t:MessageXml xmlns:t="' + T + '"><t:Value Name="BackOffMilliseconds">' + fault.backOffMs + '</t:Value></t:MessageXml>' : ''
      res.statusCode = 500
      res.end(envelope('<s:Fault><faultcode xmlns:a="' + T + '">a:' + code + '</faultcode><faultstring xml:lang="en-US">' + esc(faultstring) + '</faultstring><detail><e:ResponseCode xmlns:e="' + T + '/errors">' + code + '</e:ResponseCode><e:Message xmlns:e="' + T + '/errors">' + (schema ? 'The request failed schema validation.' : 'The server cannot service this request right now.') + '</e:Message>' + messageXml + '</detail></s:Fault>'))
      return
    }
    const run = operations[name]
    if (!run) { res.statusCode = 500; res.end(envelope('<s:Fault><faultcode>s:Client</faultcode><faultstring>unsupported ' + esc(name) + '</faultstring></s:Fault>')); return }
    res.statusCode = 200
    res.end(envelope(wrap(name, run(operation))))
  }
  const server = options.tls
    ? createHttpsServer({ key: FIXTURE_KEY, cert: FIXTURE_CERT }, handler)
    : createHttpServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const url = (options.tls ? 'https://localhost:' : 'http://127.0.0.1:') + port + '/EWS/Exchange.asmx'
  return {
    url, port, state, items, folders, addItem,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}
