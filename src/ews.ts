import { randomUUID } from 'node:crypto'
import { mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { simpleParser } from 'mailparser'
import type { ResolvedEmailConfig, ResolvedEmailSettings } from './config.js'
import { extractMessageIds, type OriginalDigest } from './mail-client.js'
import { parseRawMessage, sanitizeFilename } from './parse.js'
import { mailContentId } from './rich-body.js'
import { hostname } from 'node:os'
import { EwsHttpError, EwsHttpSession, PROXY_HINT_ZH, type EwsHttpOptions } from './ews-http.js'
import {
  attr, child, children, esc, EwsResponseError, path, responseError, responseMessages, serverBusy, singleResponse, soapEnvelope, text, parseXml, type XmlElement,
} from './ews-xml.js'
import type {
  AddressEntry, EmailAttachmentResult, EmailFolderRow, EmailFoldersResult, EmailListResult, EmailMarkAction, EmailMarkResult,
  EmailMovePreview, EmailMoveResult, EmailReadResult, EmailSearchResult, EmailWatchResult, ListedMessage,
} from './types.js'

export type MessageRef = number | string

/** Whole messages travel base64-encoded inside one SOAP response. */
const MESSAGE_RESPONSE_LIMIT = 64 * 1024 * 1024
const FOLDER_CACHE_MS = 60000
const SLASH_STAND_IN = '／'
/** Back-off when Exchange says it is busy without saying for how long, and the longest one honoured. */
const BUSY_DEFAULT_MS = 30000
const BUSY_MAX_MS = 5 * 60 * 1000
/** MIME kept for a message's attachments and inline images: a short window, a few messages, bounded bytes. */
const MIME_CACHE_MS = 60000
const MIME_CACHE_ENTRIES = 4
const MIME_CACHE_BYTES = 48 * 1024 * 1024
/** The NTLM workstation field, as Windows fills it: the computer name. */
const WORKSTATION = hostname().split('.')[0]!.toUpperCase().slice(0, 15)

const LIST_FIELDS = ['item:Subject', 'message:From', 'item:DateTimeReceived', 'message:IsRead', 'item:HasAttachments', 'item:Size', 'item:Flag']
  .map(field => '<t:FieldURI FieldURI="' + field + '"/>').join('')

/** Well-known folders, in display order: EWS id, path used by tools, IMAP-style special use. */
const WELL_KNOWN: ReadonlyArray<readonly [string, string]> = [
  ['inbox', '\\Inbox'], ['drafts', '\\Drafts'], ['sentitems', '\\Sent'], ['deleteditems', '\\Trash'], ['junkemail', '\\Junk'],
]
/** Folder names tools and older settings may use for the well-known folders. */
const ALIASES: Record<string, string> = {
  inbox: 'inbox', drafts: 'drafts', draft: 'drafts',
  sent: 'sentitems', 'sent items': 'sentitems', sentitems: 'sentitems', 'sent messages': 'sentitems',
  trash: 'deleteditems', deleted: 'deleteditems', 'deleted items': 'deleteditems', deleteditems: 'deleteditems',
  junk: 'junkemail', 'junk email': 'junkemail', junkemail: 'junkemail', spam: 'junkemail',
}
const MAIL_FOLDER_CLASSES = new Set(['', 'IPF.Note', 'IPF.Imap'])

interface FolderInfo extends EmailFolderRow { id: string }
interface Located { xml: string; path: string }

/** The message for an Exchange error, keeping its code on the returned Error for callers that branch on it. */
function friendly(error: unknown): Error {
  const viaProxy = (error as { viaProxy?: string } | undefined)?.viaProxy
  const proxyNote = viaProxy ? '（本次经过代理 ' + viaProxy + '；' + PROXY_HINT_ZH + '）' : ''
  if (error instanceof EwsResponseError) {
    const known: Record<string, string> = {
      ErrorNonExistentMailbox: '这个邮箱地址在 Exchange 中不存在，请核对邮箱地址 / This mailbox does not exist in Exchange',
      ErrorAccessDenied: '当前登录账号无权访问这个邮箱 / The signed-in account cannot access this mailbox',
      ErrorItemNotFound: '邮件不存在或已被移动，请刷新列表 / The message no longer exists or was moved; refresh the list',
      ErrorInvalidIdMalformed: '邮件标识无效，请使用列表返回的 uid / Invalid message id; use the uid from the list',
      ErrorFolderNotFound: '找不到这个文件夹 / Folder not found',
      ErrorServerBusy: 'Exchange 暂时繁忙，请稍后重试 / Exchange is busy; retry later',
      ErrorMessageSizeExceeded: '邮件超过 Exchange 允许的大小，请缩小附件 / The message exceeds the size Exchange allows',
      ErrorQuotaExceeded: '邮箱空间已满 / The mailbox is over its quota',
      ErrorSendAsDenied: '当前登录账号没有以这个地址发信的权限（Send As） / The signed-in account may not send as this address',
      ErrorInvalidServerVersion: '需要 Exchange 2013 SP1 或更新版本 / Exchange 2013 SP1 or later is required',
      ErrorMailboxMoveInProgress: '邮箱正在迁移，请稍后重试 / The mailbox is being moved; retry later',
    }
    const message = (known[error.code] ?? 'Exchange 返回错误 / Exchange returned an error: ' + error.message.slice(0, 500)) + ' (' + error.code + ')'
    return Object.assign(new Error(message), { code: error.code })
  }
  if (error instanceof EwsHttpError) return error
  const code = String((error as NodeJS.ErrnoException | undefined)?.code ?? '')
  if (/^ERR_SSL_|^EPROTO$/.test(code) && !/CERT/.test(code)) {
    return new Error('无法与 Exchange 建立加密连接（' + code + '）：服务器可能只支持 TLS 1.2 以下的旧版本，或这个地址不是 HTTPS 服务' + proxyNote
      + ' / Could not set up TLS with Exchange (' + code + '); the server may only offer TLS older than 1.2, or the address is not an HTTPS service')
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS/.test(code)) {
    return new Error('Exchange 服务器证书不受信任或与地址不符：请核对服务器地址；公司自签证书需先装入系统证书库' + proxyNote
      + ' / The Exchange certificate is not trusted or does not match the address (' + code + ')')
  }
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) {
    return new Error('无法连接 Exchange 服务器（' + code + '）：请核对服务器地址和网络；公司内网的服务器要先连上公司网络或 VPN' + proxyNote
      + ' / Could not reach the Exchange server (' + code + '); an intranet server needs the company network or VPN')
  }
  if ((error as Error | undefined)?.name === 'AbortError' || (error as Error | undefined)?.name === 'TimeoutError') return error as Error
  return error instanceof Error ? error : new Error(String(error))
}

const isTrue = (node: XmlElement | undefined): boolean => text(node).trim() === 'true'

function address(node: XmlElement | undefined): AddressEntry[] {
  const mailbox = child(node, 'Mailbox')
  if (!mailbox) return []
  const name = text(child(mailbox, 'Name')).trim()
  const email = text(child(mailbox, 'EmailAddress')).trim()
  // Internal senders can come back as an Exchange legacy DN; that is not an address anyone can reply to.
  const routing = text(child(mailbox, 'RoutingType')).trim().toUpperCase()
  const usable = email !== '' && routing !== 'EX' && email.includes('@')
  return [{ ...(name ? { name } : {}), ...(usable ? { address: email } : {}) }]
}

function listedRow(item: XmlElement): ListedMessage | undefined {
  const id = attr(child(item, 'ItemId'), 'Id')
  if (!id) return undefined
  const read = child(item, 'IsRead')
  return {
    uid: id,
    date: text(child(item, 'DateTimeReceived')).trim(),
    from: address(child(item, 'From')),
    subject: text(child(item, 'Subject')).slice(0, 4096),
    // Reports and other non-message items carry no read state; treat them as read.
    seen: read ? isTrue(read) : true,
    flagged: text(path(item, 'Flag', 'FlagStatus')).trim() === 'Flagged',
    size: Number(text(child(item, 'Size'))) || 0,
    hasAttachments: isTrue(child(item, 'HasAttachments')),
  }
}

const field = (uri: string): string => '<t:FieldURI FieldURI="' + uri + '"/>'
const extended = (tag: string, type = 'String'): string => '<t:ExtendedFieldURI PropertyTag="' + tag + '" PropertyType="' + type + '"/>'
const compare = (operator: string, uri: string, value: string): string =>
  '<t:' + operator + '>' + field(uri) + '<t:FieldURIOrConstant><t:Constant Value="' + esc(value) + '"/></t:FieldURIOrConstant></t:' + operator + '>'
const contains = (target: string, value: string): string =>
  '<t:Contains ContainmentMode="Substring" ContainmentComparison="IgnoreCase">' + target + '<t:Constant Value="' + esc(value) + '"/></t:Contains>'
function restriction(conditions: string[]): string {
  if (conditions.length === 0) return ''
  return '<m:Restriction>' + (conditions.length === 1 ? conditions[0] : '<t:And>' + conditions.join('') + '</t:And>') + '</m:Restriction>'
}
function dateConditions(since?: Date, until?: Date): string[] {
  return [
    ...(since ? [compare('IsGreaterThanOrEqualTo', 'item:DateTimeReceived', since.toISOString())] : []),
    ...(until ? [compare('IsLessThan', 'item:DateTimeReceived', until.toISOString())] : []),
  ]
}

/** Exchange Server through EWS: folders, listing, search, reading, flags, moves and MIME submission. */
export class EwsClient {
  private sessions = new Map<string, { key: string; session: EwsHttpSession }>()
  private queues = new Map<string, Promise<unknown>>()
  private folderCache = new Map<string, { at: number; folders: FolderInfo[] }>()
  private watches = new Map<string, { known: Set<string>; pending: ListedMessage[] }>()
  private active = new Set<AbortController>()
  /** When Exchange asked this account's requests to pause (ErrorServerBusy, HTTP 503/429). */
  private busyUntil = new Map<string, number>()
  /** Recently fetched MIME, so a message's inline images and attachments do not each download it again. */
  private mimeCache = new Map<string, { at: number; raw: Promise<Buffer>; size: number }>()
  /** The organization's message size limit (MailTips), or null when Exchange did not say. */
  private sizeLimits = new Map<string, number | null>()
  private closed = false

  constructor(private settings: ResolvedEmailSettings, private options: EwsHttpOptions = {}) {}

  private account(name: string): ResolvedEmailConfig & { ews: NonNullable<ResolvedEmailConfig['ews']> } {
    const cfg = this.settings.accounts.get(name)
    if (cfg?.transport !== 'ews' || !cfg.ews) throw new Error('Exchange 账号不存在 / Unknown Exchange account')
    return cfg as ResolvedEmailConfig & { ews: NonNullable<ResolvedEmailConfig['ews']> }
  }

  private session(name: string): EwsHttpSession {
    const cfg = this.account(name)
    const key = JSON.stringify([cfg.ews.url, cfg.ews.auth, cfg.user, cfg.authUser, cfg.authPassword, cfg.network])
    const current = this.sessions.get(name)
    if (current?.key === key) return current.session
    current?.session.close()
    const session = new EwsHttpSession({
      url: cfg.ews.url, auth: cfg.ews.auth, login: cfg.authUser, password: cfg.authPassword, mailbox: cfg.user, workstation: WORKSTATION,
      network: cfg.network,
    }, this.options)
    this.sessions.set(name, { key, session })
    this.busyUntil.delete(name)
    return session
  }

  private mailbox(name: string): string {
    return '<t:Mailbox><t:EmailAddress>' + esc(this.account(name).user) + '</t:EmailAddress></t:Mailbox>'
  }

  private distinguished(name: string, id: string): string {
    return '<t:DistinguishedFolderId Id="' + id + '">' + this.mailbox(name) + '</t:DistinguishedFolderId>'
  }

  /** One SOAP call, serialized per account: NTLM authenticates the single connection. */
  private async call(name: string, body: string, signal?: AbortSignal, options: { limit?: number; timeoutMs?: number } = {}): Promise<XmlElement> {
    // Reads and flag changes may be resent after a dropped keep-alive connection; moves and sends may not.
    const repeatable = /^<m:(?:GetFolder|FindFolder|FindItem|GetItem|UpdateItem|GetServiceConfiguration)[\s>]/.test(body)
    if (this.closed) throw new Error('Exchange 账号已关闭，请重试 / The Exchange account was closed; retry')
    const waitMs = (this.busyUntil.get(name) ?? 0) - Date.now()
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000)
      throw new Error('Exchange 要求暂停请求，请约 ' + seconds + ' 秒后再试 / Exchange asked clients to pause; retry in about ' + seconds + ' s (ErrorServerBusy)')
    }
    const controller = new AbortController()
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
    combined.throwIfAborted()
    this.active.add(controller)
    const previous = this.queues.get(name) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      combined.throwIfAborted()
      const xml = await this.session(name).post(soapEnvelope(body), combined, { ...options, idempotent: repeatable })
      combined.throwIfAborted()
      const root = parseXml(xml)
      // Honour Exchange's back-off: more requests while it is throttling only extend the throttling.
      const backOff = serverBusy(root)
      if (backOff !== undefined) this.pause(name, backOff || BUSY_DEFAULT_MS)
      return root
    })
    this.queues.set(name, next)
    try {
      return await next
    } catch (error) {
      if (error instanceof EwsHttpError && (error.status === 503 || error.status === 429)) this.pause(name, BUSY_DEFAULT_MS)
      throw friendly(error)
    } finally {
      this.active.delete(controller)
      void next.catch(() => {}).finally(() => { if (this.queues.get(name) === next) this.queues.delete(name) })
    }
  }

  private pause(name: string, ms: number): void {
    this.busyUntil.set(name, Date.now() + Math.min(Math.max(ms, 1000), BUSY_MAX_MS))
  }

  /** The folders for these ids, in order; a missing one is undefined, except the first, whose error is thrown. */
  private async getFolders(name: string, ids: string[], signal?: AbortSignal): Promise<Array<XmlElement | undefined>> {
    const root = await this.call(name, '<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>'
      + field('folder:DisplayName') + field('folder:UnreadCount') + field('folder:TotalCount')
      + '</t:AdditionalProperties></m:FolderShape><m:FolderIds>' + ids.join('') + '</m:FolderIds></m:GetFolder>', signal)
    let messages: XmlElement[]
    try { messages = responseMessages(root, 'GetFolder') } catch (error) { throw friendly(error) }
    // The first folder is the one the caller cannot do without; report why it is missing.
    const first = messages[0] && responseError(messages[0])
    if (first) throw friendly(first)
    return messages.map(message => responseError(message) ? undefined : children(child(message, 'Folders'))[0])
  }

  /** Check the sign-in and the mailbox: read the inbox's counters. */
  async test(name: string, signal?: AbortSignal): Promise<{ folder: string; total: number; unread: number }> {
    const root = await this.call(name, '<m:GetFolder><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>'
      + field('folder:DisplayName') + field('folder:UnreadCount') + field('folder:TotalCount')
      + '</t:AdditionalProperties></m:FolderShape><m:FolderIds>' + this.distinguished(name, 'inbox') + '</m:FolderIds></m:GetFolder>', signal)
    let folder: XmlElement | undefined
    try { folder = children(child(singleResponse(root, 'GetFolder'), 'Folders'))[0] } catch (error) { throw friendly(error) }
    return { folder: text(child(folder, 'DisplayName')), total: Number(text(child(folder, 'TotalCount'))) || 0, unread: Number(text(child(folder, 'UnreadCount'))) || 0 }
  }

  private async folderTree(name: string, signal?: AbortSignal, refresh = false): Promise<FolderInfo[]> {
    const cached = this.folderCache.get(name)
    if (!refresh && cached && Date.now() - cached.at < FOLDER_CACHE_MS) return cached.folders
    const known = await this.getFolders(name, ['msgfolderroot', ...WELL_KNOWN.map(([id]) => id)].map(id => this.distinguished(name, id)), signal)
    const rootId = attr(child(known[0], 'FolderId'), 'Id')
    if (!rootId) throw new Error('Exchange 未返回邮箱根文件夹 / Exchange returned no mailbox root folder')
    const special = new Map<string, string>()
    WELL_KNOWN.forEach(([, use], index) => {
      const folderId = attr(child(known[index + 1], 'FolderId'), 'Id')
      if (folderId) special.set(folderId, use)
    })
    const rows: Array<{ id: string; parent: string; name: string; unread: number }> = []
    for (let offset = 0; offset < 5000;) {
      const root = await this.call(name, '<m:FindFolder Traversal="Deep"><m:FolderShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>'
        + field('folder:DisplayName') + field('folder:ParentFolderId') + field('folder:FolderClass') + field('folder:UnreadCount') + extended('0x10F4', 'Boolean')
        + '</t:AdditionalProperties></m:FolderShape><m:IndexedPageFolderView MaxEntriesReturned="1000" Offset="' + offset + '" BasePoint="Beginning"/>'
        + '<m:ParentFolderIds>' + this.distinguished(name, 'msgfolderroot') + '</m:ParentFolderIds></m:FindFolder>', signal)
      let message: XmlElement
      try { message = singleResponse(root, 'FindFolder') } catch (error) { throw friendly(error) }
      const page = child(message, 'RootFolder')
      const folders = children(child(page, 'Folders'))
      for (const folder of folders) {
        const id = attr(child(folder, 'FolderId'), 'Id')
        const parent = attr(child(folder, 'ParentFolderId'), 'Id')
        const folderClass = text(child(folder, 'FolderClass')).trim()
        const hidden = children(folder, 'ExtendedProperty').some(property => isTrue(child(property, 'Value')))
        if (!id || !parent || hidden || !MAIL_FOLDER_CLASSES.has(folderClass)) continue
        rows.push({ id, parent, name: text(child(folder, 'DisplayName')).trim() || '(unnamed)', unread: Number(text(child(folder, 'UnreadCount'))) || 0 })
      }
      offset += folders.length
      if (folders.length === 0 || attr(page, 'IncludesLastItemInRange') !== 'false') break
    }
    const byId = new Map(rows.map(row => [row.id, row]))
    const paths = new Map<string, string>()
    const pathOf = (id: string, depth = 0): string | undefined => {
      if (paths.has(id)) return paths.get(id)
      const row = byId.get(id)
      if (!row || depth > 64) return undefined
      const segment = special.get(id) === '\\Inbox' ? 'INBOX' : row.name.replaceAll('/', SLASH_STAND_IN)
      const parent = row.parent === rootId ? '' : pathOf(row.parent, depth + 1)
      if (parent === undefined) return undefined
      const value = parent ? parent + '/' + segment : segment
      paths.set(id, value)
      return value
    }
    const folders: FolderInfo[] = []
    for (const row of rows) {
      const folderPath = pathOf(row.id)
      if (folderPath === undefined) continue
      const parentPath = folderPath.includes('/') ? folderPath.slice(0, folderPath.lastIndexOf('/')) : ''
      folders.push({ id: row.id, name: row.name, path: folderPath, specialUse: special.get(row.id) ?? '', subscribed: true, delimiter: '/', parentPath, unseen: row.unread })
    }
    const rank = (row: FolderInfo): number => { const index = WELL_KNOWN.findIndex(([, use]) => use === row.specialUse); return index < 0 ? WELL_KNOWN.length : index }
    folders.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))
    this.folderCache.set(name, { at: Date.now(), folders })
    return folders
  }

  async folders(name: string, signal?: AbortSignal, options: { refresh?: boolean } = {}): Promise<EmailFoldersResult> {
    const folders = await this.folderTree(name, signal, options.refresh === true)
    return { account: name, folders: folders.map(({ id: _id, ...row }) => row) }
  }

  /** The FolderId XML for a tool or workbench folder path. */
  private async locate(name: string, folder: string, signal?: AbortSignal): Promise<Located> {
    const wanted = (folder || this.account(name).inboxFolder).trim()
    if (wanted.toUpperCase() === 'INBOX') return { xml: this.distinguished(name, 'inbox'), path: 'INBOX' }
    const alias = ALIASES[wanted.toLowerCase()]
    for (const refresh of [false, true]) {
      const tree = await this.folderTree(name, signal, refresh)
      const found = tree.find(row => row.path === wanted)
      if (found) return { xml: '<t:FolderId Id="' + esc(found.id) + '"/>', path: found.path }
      // "Trash", "Sent" and the like name a well-known folder; report its real path.
      if (alias) {
        const use = WELL_KNOWN.find(([id]) => id === alias)?.[1]
        return { xml: this.distinguished(name, alias), path: tree.find(row => row.specialUse === use)?.path ?? wanted }
      }
    }
    throw new Error('找不到 Exchange 文件夹「' + wanted + '」，请用 email_folders 返回的路径 / Exchange folder not found; use a path from email_folders')
  }

  private async findItems(name: string, folderXml: string, limit: number, offset: number, conditions: string[], signal?: AbortSignal): Promise<{ rows: ListedMessage[]; total: number; last: boolean }> {
    const root = await this.call(name, '<m:FindItem Traversal="Shallow"><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>' + LIST_FIELDS
      + '</t:AdditionalProperties></m:ItemShape><m:IndexedPageItemView MaxEntriesReturned="' + limit + '" Offset="' + offset + '" BasePoint="Beginning"/>'
      + restriction(conditions)
      + '<m:SortOrder><t:FieldOrder Order="Descending">' + field('item:DateTimeReceived') + '</t:FieldOrder></m:SortOrder>'
      + '<m:ParentFolderIds>' + folderXml + '</m:ParentFolderIds></m:FindItem>', signal)
    let message: XmlElement
    try { message = singleResponse(root, 'FindItem') } catch (error) { throw friendly(error) }
    const page = child(message, 'RootFolder')
    const rows = children(child(page, 'Items')).map(listedRow).filter((row): row is ListedMessage => row !== undefined)
    return { rows, total: Number(attr(page, 'TotalItemsInView')) || 0, last: attr(page, 'IncludesLastItemInRange') !== 'false' }
  }

  async list(name: string, folder: string, limit: number, offset: number, unread: boolean, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailListResult> {
    const located = await this.locate(name, folder, signal)
    const conditions = [...(unread ? [compare('IsEqualTo', 'message:IsRead', 'false')] : []), ...dateConditions(since, until)]
    const page = await this.findItems(name, located.xml, Math.max(1, Math.min(limit, 1000)), Math.max(0, offset), conditions, signal)
    return { account: name, folder: located.path, uidValidity: 0, count: page.total, countExact: true, hasMore: !page.last, messages: page.rows }
  }

  async search(name: string, query: string, folder: string, limit: number, offset: number, since?: Date, until?: Date, signal?: AbortSignal): Promise<EmailSearchResult> {
    const needle = query.trim().slice(0, 255)
    if (needle === '') throw new Error('请填写搜索内容 / Enter something to search for')
    const located = await this.locate(name, folder, signal)
    const pageSize = Math.max(1, Math.min(limit, 1000)), start = Math.max(0, offset), dates = dateConditions(since, until)
    // Subject, sender name and sender address. For colleagues, 0x0C1F and 0x0065 hold the Exchange-internal
    // address; the SMTP form is in 0x5D01 (sender) and 0x5D02 (sent representing).
    const senders = ['0x0C1A', '0x0C1F', '0x0042', '0x0065']
    const headers = (tags: string[]): string => '<t:Or>' + [field('item:Subject'), ...tags.map(tag => extended(tag))].map(target => contains(target, needle)).join('') + '</t:Or>'
    let page
    try {
      page = await this.findItems(name, located.xml, pageSize, start, [headers([...senders, '0x5D01', '0x5D02']), ...dates], signal)
    } catch (error) {
      // A server that will not restrict on the SMTP address properties still searches the rest.
      const code = (error as { code?: string } | undefined)?.code ?? ''
      if (!/^Error(InvalidRestriction|UnsupportedPathForQuery|InvalidPropertyRequest|InvalidExtendedProperty)/.test(code)) throw error
      page = await this.findItems(name, located.xml, pageSize, start, [headers(senders), ...dates], signal)
    }
    let bodyScan: { scanned: number; scanLimit: number } | undefined, bodyFailed = false
    // Like the IMAP path: when subject and sender find nothing, search the bodies of the newest bodySearchLimit
    // messages only. A body restriction makes the store read every body it covers, so it gets a date floor.
    if (page.total === 0 && this.settings.bodySearchFallback) {
      try {
        const window = this.settings.bodySearchLimit
        const edge = await this.findItems(name, located.xml, 1, window - 1, dates, signal)
        const floor = edge.total > window ? edge.rows[0]?.date : undefined
        const bounded = floor ? [compare('IsGreaterThanOrEqualTo', 'item:DateTimeReceived', floor)] : []
        page = await this.findItems(name, located.xml, pageSize, start, [contains(field('item:Body'), needle), ...dates, ...bounded], signal)
        bodyScan = { scanned: Math.min(edge.total, window), scanLimit: window }
      } catch (error) {
        signal?.throwIfAborted()
        bodyFailed = true
      }
    }
    return {
      account: name, query, folder: located.path, offset, count: page.total, countExact: true, hasMore: !page.last, messages: page.rows,
      searchSource: 'server', ...(bodyFailed ? { serverSearchFailed: true } : {}), ...(bodyScan ? { serverMatchCount: page.total, bodyScan } : {}),
    }
  }

  private id(uid: MessageRef): string {
    if (typeof uid !== 'string' || !/^[A-Za-z0-9+/=_-]{8,1024}$/.test(uid)) {
      throw new Error('Exchange uid 必须使用 email_list 返回的邮件标识 / Use the uid returned by email_list for Exchange accounts')
    }
    return uid
  }

  private async item(name: string, uid: MessageRef, signal?: AbortSignal): Promise<{ raw: Buffer; seen: boolean | undefined; changeKey?: string }> {
    const root = await this.call(name, '<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:IncludeMimeContent>true</t:IncludeMimeContent><t:AdditionalProperties>'
      + field('message:IsRead') + '</t:AdditionalProperties></m:ItemShape><m:ItemIds><t:ItemId Id="' + esc(this.id(uid)) + '"/></m:ItemIds></m:GetItem>', signal,
    { limit: MESSAGE_RESPONSE_LIMIT, timeoutMs: 120000 })
    let found: XmlElement | undefined
    try { found = children(child(singleResponse(root, 'GetItem'), 'Items'))[0] } catch (error) { throw friendly(error) }
    const mime = child(found, 'MimeContent')
    if (!found || !mime) throw new Error('Exchange 未返回邮件内容 / Exchange returned no message content')
    const raw = Buffer.from(text(mime).replace(/\s+/g, ''), 'base64')
    const read = child(found, 'IsRead')
    return { raw, seen: read ? isTrue(read) : undefined, ...(attr(child(found, 'ItemId'), 'ChangeKey') ? { changeKey: attr(child(found, 'ItemId'), 'ChangeKey') } : {}) }
  }

  /** Keep one message's MIME for a minute; a page often asks for each inline image right after opening it. */
  private remember(name: string, uid: MessageRef, raw: Promise<Buffer>): void {
    const key = name + '\0' + String(uid)
    const entry = { at: Date.now(), raw, size: 0 }
    this.mimeCache.delete(key)
    this.mimeCache.set(key, entry)
    raw.then(buffer => { entry.size = buffer.length; this.trimMime() }, () => { if (this.mimeCache.get(key) === entry) this.mimeCache.delete(key) })
    this.trimMime()
  }

  /** Drop expired entries, then the oldest ones beyond the entry and byte budgets. */
  private trimMime(): void {
    const now = Date.now()
    for (const [key, entry] of this.mimeCache) if (now - entry.at > MIME_CACHE_MS) this.mimeCache.delete(key)
    while (this.mimeCache.size > MIME_CACHE_ENTRIES) this.mimeCache.delete(this.mimeCache.keys().next().value!)
    let bytes = 0
    for (const entry of this.mimeCache.values()) bytes += entry.size
    for (const [key, entry] of this.mimeCache) {
      if (bytes <= MIME_CACHE_BYTES) break
      bytes -= entry.size
      this.mimeCache.delete(key)
    }
  }

  /** The MIME of a message, reused for a minute after it was fetched. */
  private async mime(name: string, uid: MessageRef, signal?: AbortSignal): Promise<Buffer> {
    const key = name + '\0' + String(uid)
    const cached = this.mimeCache.get(key)
    if (cached && Date.now() - cached.at <= MIME_CACHE_MS) return cached.raw
    const raw = this.item(name, uid, signal).then(message => message.raw)
    this.remember(name, uid, raw)
    return raw
  }

  async read(name: string, uid: MessageRef, folder: string, signal?: AbortSignal, options: { markRead?: boolean } = {}): Promise<EmailReadResult> {
    const message = await this.item(name, uid, signal)
    this.remember(name, uid, Promise.resolve(message.raw))
    const body = await parseRawMessage(message.raw, this.settings.maxBodyChars)
    signal?.throwIfAborted()
    const result: EmailReadResult = { account: name, uid, folder: folder || this.account(name).inboxFolder, ...body, ...(message.seen !== undefined ? { seen: message.seen } : {}) }
    if (options.markRead === true && message.seen === false) {
      // Opening marks the message read, like any mail client. A failed flag update keeps the body.
      try {
        await this.update(name, uid, field('message:IsRead'), '<t:IsRead>true</t:IsRead>', signal)
        this.folderCache.delete(name)
        result.seen = true
        result.markedRead = true
      } catch {
        signal?.throwIfAborted()
      }
    }
    return result
  }

  async original(name: string, uid: MessageRef, folder: string, signal?: AbortSignal): Promise<OriginalDigest> {
    const message = await this.item(name, uid, signal)
    const body = await parseRawMessage(message.raw, this.settings.maxBodyChars)
    void folder
    return { ...body, ...extractMessageIds(message.raw) }
  }

  private async update(name: string, uid: MessageRef, fieldXml: string, valueXml: string, signal?: AbortSignal): Promise<void> {
    const root = await this.call(name, '<m:UpdateItem MessageDisposition="SaveOnly" ConflictResolution="AlwaysOverwrite" SuppressReadReceipts="true"><m:ItemChanges><t:ItemChange>'
      + '<t:ItemId Id="' + esc(this.id(uid)) + '"/><t:Updates><t:SetItemField>' + fieldXml + '<t:Message>' + valueXml + '</t:Message></t:SetItemField></t:Updates>'
      + '</t:ItemChange></m:ItemChanges></m:UpdateItem>', signal)
    try { singleResponse(root, 'UpdateItem') } catch (error) { throw friendly(error) }
  }

  private async flags(name: string, uid: MessageRef, signal?: AbortSignal): Promise<{ seen: boolean; flagged: boolean }> {
    const root = await this.call(name, '<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>' + field('message:IsRead') + field('item:Flag')
      + '</t:AdditionalProperties></m:ItemShape><m:ItemIds><t:ItemId Id="' + esc(this.id(uid)) + '"/></m:ItemIds></m:GetItem>', signal)
    let item: XmlElement | undefined
    try { item = children(child(singleResponse(root, 'GetItem'), 'Items'))[0] } catch (error) { throw friendly(error) }
    const read = child(item, 'IsRead')
    return { seen: read ? isTrue(read) : true, flagged: text(path(item, 'Flag', 'FlagStatus')).trim() === 'Flagged' }
  }

  async mark(name: string, folder: string, uid: MessageRef, action: EmailMarkAction, target?: string, signal?: AbortSignal): Promise<EmailMarkResult> {
    if (action === 'move') {
      if (!target?.trim()) throw new Error('请指定目标文件夹 / Choose a destination folder')
      const destination = await this.locate(name, target, signal)
      const current = (folder || this.account(name).inboxFolder).trim()
      if (destination.path === current || (current.toUpperCase() === 'INBOX' && destination.path === 'INBOX')) {
        throw new Error('邮件已在文件夹 "' + destination.path + '" 中，无需移动 / The message is already in that folder')
      }
      // Like IMAP: report the flags the message had when it was moved.
      const before = await this.flags(name, uid, signal)
      const root = await this.call(name, '<m:MoveItem><m:ToFolderId>' + destination.xml + '</m:ToFolderId><m:ItemIds><t:ItemId Id="' + esc(this.id(uid))
        + '"/></m:ItemIds><m:ReturnNewItemIds>true</m:ReturnNewItemIds></m:MoveItem>', signal)
      let message: XmlElement
      try { message = singleResponse(root, 'MoveItem') } catch (error) { throw friendly(error) }
      this.folderCache.delete(name)
      // Exchange gives a moved message a new id; the old uid no longer works.
      const movedUid = attr(child(children(child(message, 'Items'))[0], 'ItemId'), 'Id')
      return { account: name, folder, uid, action, ...before, movedTo: destination.path, ...(movedUid ? { movedUid } : {}) }
    }
    if (action === 'read' || action === 'unread') await this.update(name, uid, field('message:IsRead'), '<t:IsRead>' + (action === 'read') + '</t:IsRead>', signal)
    else await this.update(name, uid, field('item:Flag'), '<t:Flag><t:FlagStatus>' + (action === 'star' ? 'Flagged' : 'NotFlagged') + '</t:FlagStatus></t:Flag>', signal)
    this.folderCache.delete(name)
    return { account: name, folder, uid, action, ...await this.flags(name, uid, signal) }
  }

  private async attachment(name: string, uid: MessageRef, index: number, byteLimit: number | undefined, signal?: AbortSignal) {
    const raw = await this.mime(name, uid, signal)
    let parsed
    try { parsed = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, keepCidLinks: true }) } catch { throw new Error('Exchange 邮件内容无法解析 / Could not parse the Exchange message') }
    signal?.throwIfAborted()
    const found = parsed.attachments?.[index]
    if (!Number.isInteger(index) || index < 0 || !found) throw new Error('附件序号无效，请重新读取邮件查看附件列表 / Invalid attachment index; read the message again')
    const cap = Math.min(this.settings.maxAttachmentBytes, byteLimit ?? this.settings.maxAttachmentBytes)
    if (!Buffer.isBuffer(found.content) || found.content.length > cap) throw new Error('附件超过下载上限 / The attachment exceeds the download limit')
    return found
  }

  async readInlineAttachment(name: string, folder: string, uid: MessageRef, index: number, expectedCid: string | undefined, byteLimit: number, signal?: AbortSignal): Promise<Buffer> {
    void folder
    const cid = mailContentId(expectedCid)
    if (!cid) throw new Error('无法定位内嵌图片，请重新打开邮件 / Could not locate the inline image; reopen the message')
    const found = await this.attachment(name, uid, index, byteLimit, signal)
    if (mailContentId(found.contentId) !== cid) throw new Error('内嵌图片已改变，请重新打开邮件 / The inline image changed; reopen the message')
    return found.content
  }

  async downloadAttachment(name: string, folder: string, uid: MessageRef, index: number, workspace?: string, signal?: AbortSignal, byteLimit?: number): Promise<EmailAttachmentResult> {
    void folder
    const found = await this.attachment(name, uid, index, byteLimit, signal)
    const filename = sanitizeFilename(found.filename)
    const dir = this.settings.downloadDirExplicit ? this.settings.downloadDir : workspace ? join(workspace, '.dsh-email-downloads') : this.settings.downloadDir
    signal?.throwIfAborted()
    await mkdir(dir, { recursive: true })
    const target = join(dir, randomUUID() + '-' + filename)
    const handle = await open(target, 'wx', 0o600)
    try {
      signal?.throwIfAborted()
      await handle.writeFile(found.content)
      signal?.throwIfAborted()
    } catch (error) {
      await handle.close()
      await unlink(target).catch(() => {})
      throw error
    } finally {
      await handle.close().catch(() => {})
    }
    return { account: name, uid, filename, contentType: found.contentType, size: found.content.length, path: target }
  }

  /** New unread mail since the previous call for this scope; the first call only records a baseline. */
  async watch(name: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult> {
    const located = await this.locate(name, folder, signal)
    const key = JSON.stringify([name, located.path, scope])
    const page = await this.findItems(name, located.xml, 50, 0, [], signal)
    // The folder's own counter: cheaper for the store than a restricted view, and this runs every poll.
    const [counters] = await this.getFolders(name, [located.xml], signal)
    signal?.throwIfAborted()
    const totalUnread = Number(text(child(counters, 'UnreadCount'))) || 0
    const previous = this.watches.get(key)
    const ids = page.rows.map(row => String(row.uid))
    const result: EmailWatchResult = { account: name, folder: located.path, firstRun: !previous, newCount: 0, messages: [], totalUnread, totalUnreadExact: true }
    if (!previous) {
      this.watches.set(key, { known: new Set(ids), pending: [] })
      while (this.watches.size > 16) this.watches.delete(this.watches.keys().next().value!)
      return result
    }
    const fresh = page.rows.filter(row => !previous.known.has(String(row.uid)) && !row.seen).reverse()
    const pending = [...previous.pending, ...fresh]
    const batch = pending.splice(0, Math.max(1, limit))
    const known = new Set([...previous.known, ...ids])
    while (known.size > 1000) known.delete(known.values().next().value!)
    this.watches.set(key, { known, pending })
    return { ...result, newCount: batch.length, messages: batch }
  }

  /** Submit a composed MIME message; Exchange sends it and files a copy in Sent Items. */
  /**
   * The organization's message size limit from the MailTips configuration, in bytes, or null when Exchange does
   * not say. Asked once per account; any failure means "unknown" and never blocks sending.
   */
  private async sizeLimit(name: string, signal?: AbortSignal): Promise<number | null> {
    if (this.sizeLimits.has(name)) return this.sizeLimits.get(name)!
    let limit: number | null = null
    try {
      const root = await this.call(name, '<m:GetServiceConfiguration><m:ActingAs><t:EmailAddress>' + esc(this.account(name).user)
        + '</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType></m:ActingAs><m:RequestedConfiguration><m:ConfigurationName>MailTips</m:ConfigurationName>'
        + '</m:RequestedConfiguration></m:GetServiceConfiguration>', signal)
      const value = Number(text(path(singleResponse(root, 'GetServiceConfiguration'), 'MailTipsConfiguration', 'MaxMessageSize')).trim())
      if (Number.isSafeInteger(value) && value > 0) limit = value
    } catch (error) {
      signal?.throwIfAborted()
      // A refused sign-in or a missing endpoint is the real problem; report it instead of trying to send.
      if (error instanceof EwsHttpError) throw error
      // Only an answer from Exchange (an EWS error code) says the limit is unavailable; a network error may pass.
      const answered = error instanceof EwsResponseError || typeof (error as { code?: unknown } | undefined)?.code === 'string'
      if (!answered) return null
    }
    this.sizeLimits.set(name, limit)
    return limit
  }

  async sendMime(name: string, raw: Buffer, recheck: () => Promise<void>, signal?: AbortSignal): Promise<{ response: string }> {
    if (typeof recheck !== 'function') throw Object.assign(new Error('A current outgoing invocation is required'), { code: 'AUTHORIZATION_REQUIRED' })
    // Exchange's transport enforces the organization limit after accepting the message, so an oversized one would
    // be "sent" and then bounce. Refuse it here instead; Base64 attachments count at their encoded size.
    const limit = await this.sizeLimit(name, signal)
    if (limit !== null && raw.length > limit) {
      const mb = (bytes: number): string => bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
      throw new Error('邮件编码后约 ' + mb(raw.length) + '，超过 Exchange 允许的 ' + mb(limit) + '；请减小附件。邮件没有发出 / The encoded message is about '
        + mb(raw.length) + ', over the ' + mb(limit) + ' Exchange allows; reduce the attachments. Nothing was sent.')
    }
    // Revalidate after size discovery and queue waits. A reply guard may read its
    // original over this same session, so it must run outside the SOAP queue.
    do {
      signal?.throwIfAborted()
      await this.queues.get(name)?.catch(() => {})
      await recheck()
    } while (this.queues.has(name))
    const root = await this.call(name, '<m:CreateItem MessageDisposition="SendAndSaveCopy"><m:SavedItemFolderId>' + this.distinguished(name, 'sentitems')
      + '</m:SavedItemFolderId><m:Items><t:Message><t:MimeContent CharacterSet="UTF-8">' + raw.toString('base64')
      + '</t:MimeContent></t:Message></m:Items></m:CreateItem>', signal, { timeoutMs: 180000 })
    try { singleResponse(root, 'CreateItem') } catch (error) { throw friendly(error) }
    this.folderCache.delete(name)
    return { response: 'Exchange 已接受发送，副本存入「已发送邮件」 / Exchange accepted the message and saved it in Sent Items' }
  }

  /** The folder messages leave: the workbench sends a path, or nothing for the account's inbox. */
  private sourcePath(name: string, folder: string): string {
    const source = (folder || this.account(name).inboxFolder).trim()
    return source.toUpperCase() === 'INBOX' ? 'INBOX' : source
  }

  /** Workbench delete, step 1: check the messages still exist and name the Deleted Items folder. Moves nothing. */
  async previewTrash(name: string, folder: string, ids: string[], requested?: string, signal?: AbortSignal): Promise<EmailMovePreview> {
    const source = this.sourcePath(name, folder)
    let target: Located
    if (requested?.trim()) target = await this.locate(name, requested, signal)
    else {
      const trash = (await this.folderTree(name, signal)).find(row => row.specialUse === '\\Trash')
      target = trash ? { xml: '<t:FolderId Id="' + esc(trash.id) + '"/>', path: trash.path } : await this.locate(name, 'deleteditems', signal)
    }
    if (target.path === source) throw new Error('邮件已经在此文件夹中 / Messages are already in this folder')
    const root = await this.call(name, '<m:GetItem><m:ItemShape><t:BaseShape>IdOnly</t:BaseShape><t:AdditionalProperties>' + field('item:Subject')
      + '</t:AdditionalProperties></m:ItemShape><m:ItemIds>' + ids.map(id => '<t:ItemId Id="' + esc(this.id(id)) + '"/>').join('') + '</m:ItemIds></m:GetItem>', signal)
    let messages: XmlElement[]
    try { messages = responseMessages(root, 'GetItem') } catch (error) { throw friendly(error) }
    if (messages.length !== ids.length || messages.some(message => responseError(message))) {
      throw new Error('部分邮件已不存在，请刷新列表 / Some messages no longer exist; refresh')
    }
    return {
      account: name, folder: source, target: target.path, uidValidity: 0,
      messages: ids.map((uid, index) => ({ uid, subject: text(child(children(child(messages[index], 'Items'))[0], 'Subject')).slice(0, 500) })),
    }
  }

  /** Workbench delete, step 2 (and its undo): move the messages and report their new ids. */
  async moveMessages(name: string, folder: string, ids: string[], target: string, signal?: AbortSignal): Promise<EmailMoveResult> {
    const destination = await this.locate(name, target, signal)
    if (destination.path === this.sourcePath(name, folder)) throw new Error('邮件已经在此文件夹中 / Messages are already in this folder')
    const root = await this.call(name, '<m:MoveItem><m:ToFolderId>' + destination.xml + '</m:ToFolderId><m:ItemIds>'
      + ids.map(id => '<t:ItemId Id="' + esc(this.id(id)) + '"/>').join('') + '</m:ItemIds><m:ReturnNewItemIds>true</m:ReturnNewItemIds></m:MoveItem>', signal)
    let messages: XmlElement[]
    try { messages = responseMessages(root, 'MoveItem') } catch (error) { throw friendly(error) }
    this.folderCache.delete(name)
    const failures = messages.map(message => responseError(message)).filter((error): error is EwsResponseError => error !== undefined)
    if (failures.length > 0 || messages.length !== ids.length) {
      const moved = messages.length - failures.length
      throw new Error(moved + ' 封已移到「' + destination.path + '」，' + (ids.length - moved) + ' 封没有移动（' + friendly(failures[0] ?? new Error('?')).message + '），请刷新列表 / '
        + moved + ' moved, ' + (ids.length - moved) + ' not moved; refresh the list')
    }
    const moved = messages.map(message => attr(child(children(child(message, 'Items'))[0], 'ItemId'), 'Id'))
    const known = moved.every((id): id is string => typeof id === 'string' && id !== '')
    return { count: ids.length, ...(known ? { destinationUids: moved as string[], destinationValidity: 0 } : {}) }
  }

  clear(): void {
    this.closed = true
    for (const controller of this.active) controller.abort(new Error('Exchange 账号已更新或关闭 / The Exchange account changed or closed'))
    for (const { session } of this.sessions.values()) session.close()
    this.sessions.clear()
    this.folderCache.clear()
    this.watches.clear()
    this.mimeCache.clear()
    this.sizeLimits.clear()
    this.busyUntil.clear()
  }
}

/** The Exchange item ids of one workbench selection: 1 to 20 distinct ids, as email_list returned them. */
export function ewsMessageIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0 || input.length > 20) throw new Error('每次请选择 1–20 封邮件 / Select 1–20 messages')
  if (input.some(id => typeof id !== 'string' || !/^[A-Za-z0-9+/=_-]{8,1024}$/.test(id)) || new Set(input).size !== input.length) {
    throw new Error('邮件标识无效，请刷新列表 / Invalid message ids; refresh the list')
  }
  return input as string[]
}
