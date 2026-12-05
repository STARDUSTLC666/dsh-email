import { GraphMailService } from './graph-mail-service.js'
import {
  EmailPool,
  buildReplyMessage,
  replyCc,
  validateAttachmentPaths,
} from './mail-client.js'
import { AgentMailClient, type MessageRef } from './agentmail.js'
import { Pop3Client } from './pop3.js'
import { EwsClient } from './ews.js'
import type { EwsHttpOptions } from './ews-http.js'
import type { Pop3WireOptions } from './pop3-wire.js'
import type { ResolvedEmailSettings } from './config.js'
import type {
  EmailFoldersResult,
  EmailReplyMode,
  EmailReplyResult,
  EmailMarkAction,
  EmailSearchOptions,
  InlineAttachmentRef,
} from './types.js'
import type { downloadPublicBytes } from './public-download.js'
import type { ReplyOptions } from './reply-locale.js'
import { prepareMailBody } from './outgoing-body.js'
import type { FolderMutationSnapshot } from './imap-folders.js'

export interface ReplyReference {
  uid: MessageRef
  folder: string
  uidValidity?: number
  mode?: EmailReplyMode
}
export interface MailDependencies {
  replyLocale?: () => string | undefined
  pop3?: Pop3WireOptions
  fetch?: typeof fetch
  download?: typeof downloadPublicBytes
  /** Exchange (EWS) connection options; protocol fixtures supply trust anchors here. */
  ews?: EwsHttpOptions
}
/** Route accounts independently. IMAP's numeric UIDs retain their original meaning. */
export class EmailService {
  private readonly locale: () => string | undefined
  private imap: EmailPool
  private api: AgentMailClient
  private pop3: Pop3Client
  private ews: EwsClient
  constructor(
    private settings: ResolvedEmailSettings,
    dependencies: MailDependencies = {},
  ) {
    this.locale = dependencies.replyLocale ?? (() => undefined)
    this.imap = new EmailPool(settings)
    this.pop3 = new Pop3Client(settings, dependencies.pop3)
    this.ews = new EwsClient(settings, dependencies.ews)
    this.imap.ewsSender = (name, raw, signal) => this.ews.sendMime(name, raw, signal)
    this.api = new AgentMailClient(
      settings,
      dependencies.fetch,
      dependencies.download,
    )
  }
  get withImap(): EmailPool['withImap'] {
    return this.imap.withImap.bind(this.imap)
  }
  previewTrash(account: string, folder: string, uids: Array<number | string>, target?: string, signal?: AbortSignal) {
    const transport = this.settings.accounts.get(account)?.transport
    if (transport === 'ews') return this.ews.previewTrash(account, folder, uids.map(String), target, signal)
    if (transport) throw new Error('移入废纸篓仅支持 IMAP 与 Exchange 账号 / Trash is available for IMAP and Exchange accounts')
    return this.imap.previewTrash(account, folder, uids as number[], target, signal)
  }
  moveMessages(account: string, folder: string, uids: Array<number | string>, target: string, uidValidity: number, signal?: AbortSignal) {
    const transport = this.settings.accounts.get(account)?.transport
    if (transport === 'ews') return this.ews.moveMessages(account, folder, uids.map(String), target, signal)
    if (transport) throw new Error('移入废纸篓仅支持 IMAP 与 Exchange 账号 / Trash is available for IMAP and Exchange accounts')
    return this.imap.moveMessages(account, folder, uids as number[], target, uidValidity, signal)
  }
  createFolder(account: string, path: string, signal?: AbortSignal) {
    account = this.name(account)
    if (this.settings.accounts.get(account)?.transport) throw new Error('新建文件夹仅支持 IMAP 账号 / Folders are only available for IMAP accounts')
    return this.imap.createFolder(account, path, signal)
  }
  previewFolderMutation(account: string, path: string, action: 'delete' | 'purge', signal?: AbortSignal) {
    account = this.name(account)
    if (this.settings.accounts.get(account)?.transport) throw new Error('文件夹管理仅支持 IMAP 账号 / Folders are only available for IMAP accounts')
    return this.imap.previewFolderMutation(account, path, action, signal)
  }
  deleteFolder(account: string, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal) {
    account = this.name(account)
    if (this.settings.accounts.get(account)?.transport) throw new Error('删除文件夹仅支持 IMAP 账号 / Folders are only available for IMAP accounts')
    return this.imap.deleteFolder(account, path, expected, signal)
  }
  renameFolder(account: string, path: string, newPath: string, signal?: AbortSignal) {
    account = this.name(account)
    if (this.settings.accounts.get(account)?.transport) throw new Error('重命名文件夹仅支持 IMAP 账号 / Folders are only available for IMAP accounts')
    return this.imap.renameFolder(account, path, newPath, signal)
  }
  purgeFolder(account: string, path: string, expected: FolderMutationSnapshot, signal?: AbortSignal) {
    account = this.name(account)
    if (this.settings.accounts.get(account)?.transport) throw new Error('清空文件夹仅支持 IMAP 账号 / Folders are only available for IMAP accounts')
    return this.imap.purgeFolder(account, path, expected, signal)
  }
  set withImap(run: EmailPool['withImap']) {
    this.imap.withImap = run
  }
  private name(account?: string) {
    const name = account || this.settings.defaultAccount
    if (!this.settings.accounts.has(name)) throw new Error('未知邮件账号')
    return name
  }
  private usesApi(account?: string) {
    return (
      this.settings.accounts.get(this.name(account))?.transport === 'agentmail'
    )
  }
  private graph(account?: string) {
    return this.settings.accounts.get(this.name(account))?.transport === 'graph' ? new GraphMailService(this.settings) : undefined
  }
  private usesPop3(account?: string) { return this.settings.accounts.get(this.name(account))?.transport === 'pop3' }
  private usesEws(account?: string) { return this.settings.accounts.get(this.name(account))?.transport === 'ews' }
  private number(uid: MessageRef) {
    // Tool/JSON callers can preserve an IMAP UID as a decimal string. Normalize
    // only after selecting IMAP, so AgentMail IDs remain opaque (including 001).
    const value = typeof uid === 'string' && /^[0-9]+$/.test(uid) ? Number(uid) : uid
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
      throw new Error('IMAP uid 必须是正整数或纯数字字符串；AgentMail 字符串邮件标识仅适用于 AgentMail 账号')
    return value
  }
  private folder(account: string | undefined, folder: string) {
    return folder || this.settings.accounts.get(this.name(account))!.inboxFolder
  }
  replyOptions(account?: string, options: ReplyOptions = {}): ReplyOptions {
    const cfg = this.settings.accounts.get(this.name(account))!
    const configured = cfg.replyLocale && cfg.replyLocale !== 'auto' ? cfg.replyLocale : undefined
    return { ...options, locale: options.locale || configured || this.locale() || 'zh', timeZone: options.timeZone || cfg.replyTimeZone || undefined }
  }
  async prepareReply(account: string | undefined, folder: string, uid: MessageRef, mode: EmailReplyMode, text: string, to: string, cc?: string, signal?: AbortSignal, options: ReplyOptions = {}) {
    // 组一封回复草稿不是「用户打开了邮件」：审批预览（approval）会在用户按下
    // 同意之前就先准备这一封，用户还能拒绝；拒绝后原邮件仍是未读。所以这里必须
    // 显式 markRead:false，否则未读数、email_watch 与弹窗都会先被清掉。
    const name = this.name(account), cfg = this.settings.accounts.get(name)!, original = await this.read(name, uid, folder, signal, { markRead: false })
    const built = buildReplyMessage({ ...original, messageId: '', references: '' }, mode, [cfg.user, cfg.authUser], text, to, this.replyOptions(name, options))
    return { ...built, account: name, cc: replyCc(built, cc), reply: { uid, folder: original.folder, ...(original.uidValidity ? { uidValidity: original.uidValidity } : {}), mode } }
  }
  list(
    account: string | undefined,
    folder: string,
    limit: number,
    offset: number,
    unread: boolean,
    since?: Date,
    until?: Date,
    signal?: AbortSignal,
  ) {
    const graph = this.graph(account)
    if (graph) return graph.list(this.name(account), this.folder(account, folder), limit, offset, unread, since, until, signal)
    if (this.usesPop3(account)) return this.pop3.list(this.name(account), this.folder(account, folder), limit, offset, unread, since, until, signal)
    if (this.usesEws(account)) return this.ews.list(this.name(account), this.folder(account, folder), limit, offset, unread, since, until, signal)
    return this.usesApi(account)
      ? this.api.list(
          this.name(account),
          this.folder(account, folder),
          limit,
          offset,
          unread,
          since,
          until,
          signal,
        )
      : this.imap.list(
          account,
          folder,
          limit,
          offset,
          unread,
          since,
          until,
          signal,
        )
  }
  read(
    account: string | undefined,
    uid: MessageRef,
    folder: string,
    signal?: AbortSignal,
    options: { markRead?: boolean } = {},
  ) {
    // 打开即已读默认开启（普通客户端行为）；POP3 没有服务器标志位，客户端的
    // read 也不接受这个选项，所以只在 IMAP/AgentMail 分支传递。
    // 后台自动任务（mail-tasks）显式传 markRead:false：它们只是处理邮件，
    // 不能替用户把未读清掉。
    const markRead = options.markRead ?? this.settings.markReadOnOpen !== false
    const graph = this.graph(account)
    if (graph) return graph.read(this.name(account), this.folder(account, folder), uid, signal)
    if (this.usesPop3(account)) return this.pop3.read(this.name(account), uid, this.folder(account, folder), signal)
    if (this.usesEws(account)) return this.ews.read(this.name(account), uid, this.folder(account, folder), signal, { markRead })
    return this.usesApi(account)
      ? this.api.read(
          this.name(account),
          uid,
          this.folder(account, folder),
          signal,
          { markRead },
        )
      : this.imap.read(account, this.number(uid), folder, signal, { markRead })
  }
  search(
    account: string | undefined,
    query: string,
    folder: string,
    limit: number,
    offset: number,
    since?: Date,
    until?: Date,
    signal?: AbortSignal,
    options: EmailSearchOptions = {},
  ) {
    const graph = this.graph(account)
    if (graph) return graph.search(this.name(account), this.folder(account, folder), query, limit, offset, since, until, signal)
    if (this.usesPop3(account)) return this.pop3.search(this.name(account), query, this.folder(account, folder), limit, offset, since, until, signal, options)
    if (this.usesEws(account)) {
      if (options.headerScanOffset) throw new Error('Exchange 搜索由服务器完成，使用 offset 分页，不使用 headerScanOffset / Exchange searches on the server; page with offset')
      return this.ews.search(this.name(account), query, this.folder(account, folder), limit, offset, since, until, signal)
    }
    if (this.usesApi(account) && options.headerScanOffset)
      throw new Error(
        'AgentMail 搜索使用 offset 分页，不使用 IMAP headerScanOffset',
      )
    return this.usesApi(account)
      ? this.api.search(
          this.name(account),
          query,
          this.folder(account, folder),
          limit,
          offset,
          since,
          until,
          signal,
        )
      : this.imap.search(
          account,
          query,
          folder,
          limit,
          offset,
          since,
          until,
          signal,
          options,
        )
  }
  mark(
    account: string | undefined,
    folder: string,
    uid: MessageRef,
    action: EmailMarkAction,
    target?: string,
    signal?: AbortSignal,
  ) {
    const graph = this.graph(account)
    if (graph) return graph.mark(this.name(account), this.folder(account, folder), uid, action, target, signal)
    if (this.usesPop3(account)) throw new Error('POP3 不提供服务器已读、星标或移动状态；请使用 IMAP 进行这些操作')
    if (this.usesEws(account)) return this.ews.mark(this.name(account), this.folder(account, folder), uid, action, target, signal)
    return this.usesApi(account)
      ? this.api.mark(
          this.name(account),
          this.folder(account, folder),
          uid,
          action,
          target,
          signal,
        )
      : this.imap.mark(
          account,
          folder,
          this.number(uid),
          action,
          target,
          signal,
        )
  }
  async folders(
    account: string | undefined,
    subscribed: boolean,
    signal?: AbortSignal,
    options: { refresh?: boolean } = {},
  ): Promise<EmailFoldersResult> {
    const graph = this.graph(account)
    if (graph) return graph.folders(this.name(account), signal)
    if (this.usesPop3(account)) { signal?.throwIfAborted(); return { account: this.name(account), folders: [{ name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox', subscribed: true, delimiter: '/', parentPath: '' }] } }
    if (this.usesEws(account)) return this.ews.folders(this.name(account), signal, options)
    if (!this.usesApi(account))
      return this.imap.folders(account, subscribed, signal, options)
    signal?.throwIfAborted()
    return {
      account: this.name(account),
      folders: [
        ['INBOX', '\\Inbox'],
        ['Sent', '\\Sent'],
        ['Starred', '\\Flagged'],
        ['Archive', '\\Archive'],
        ['All', '\\All'],
      ].map(([path, specialUse]) => ({
        name: path,
        path,
        specialUse,
        subscribed: true,
        delimiter: '/',
        parentPath: '',
      })),
    }
  }
  readInlineAttachment(ref: InlineAttachmentRef, byteLimit: number, signal?: AbortSignal): Promise<Buffer> {
    const { account, folder, uid, uidValidity, index, attachment } = ref
    if (this.graph(account)) throw new Error('Inline rendering is not available in the Graph preview.')
    if (this.usesPop3(account)) return this.pop3.readInlineAttachment(account, folder, uid, index, attachment.contentId, byteLimit, signal)
    if (this.usesEws(account)) return this.ews.readInlineAttachment(account, folder, uid, index, attachment.contentId, byteLimit, signal)
    if (this.usesApi(account)) throw new Error('此邮箱服务未提供内嵌附件的 Content-ID')
    return this.imap.readInlineAttachment(account, folder, this.number(uid), attachment, uidValidity, byteLimit, signal)
  }
  downloadAttachment(
    account: string | undefined,
    folder: string,
    uid: MessageRef,
    index: number,
    workspace?: string,
    signal?: AbortSignal,
    byteLimit?: number,
    expectedValidity?: number,
  ) {
    const graph = this.graph(account)
    if (graph) return graph.download(this.name(account), uid, index, workspace, signal, byteLimit)
    if (this.usesPop3(account)) return this.pop3.downloadAttachment(this.name(account), this.folder(account, folder), uid, index, workspace, signal, byteLimit)
    if (this.usesEws(account)) return this.ews.downloadAttachment(this.name(account), this.folder(account, folder), uid, index, workspace, signal, byteLimit)
    return this.usesApi(account)
      ? this.api.downloadAttachment(
          this.name(account),
          folder,
          uid,
          index,
          workspace,
          signal,
          byteLimit,
        )
      : this.imap.downloadAttachment(
          account,
          folder,
          this.number(uid),
          index,
          workspace,
          signal,
          byteLimit,
          expectedValidity,
        )
  }
  async send(
    account: string | undefined,
    to: string,
    subject: string,
    text: string | undefined,
    cc: string | undefined,
    paths: string[] | undefined,
    signal?: AbortSignal,
    html?: string,
  ) {
    const graph = this.graph(account)
    if (graph) {
      const body = prepareMailBody(text, html)
      if (paths?.length) throw new Error('Send prepared attachments through the Graph draft workflow.')
      return graph.send(this.name(account), to, cc ?? '', subject, body.text, body.html, [], signal)
    }
    if (!this.usesApi(account))
      return this.imap.send(account, to, subject, text, cc, paths, signal, html)
    const body = prepareMailBody(text, html)
    await validateAttachmentPaths(
      paths ?? [],
      Math.min(this.settings.maxAttachmentBytes, 4 * 1024 * 1024),
      signal,
    )
    return this.api.sendPaths(
      this.name(account),
      to,
      subject,
      body.text,
      cc ?? '',
      paths ?? [],
      signal,
      body.html,
    )
  }
  async sendPrepared(
    account: string,
    to: string,
    subject: string,
    text: string,
    cc: string,
    attachments: Array<{ filename: string; content: Buffer }>,
    signal?: AbortSignal,
    reply?: ReplyReference,
    html?: string,
  ) {
    const body = prepareMailBody(text, html)
    const graph = this.graph(account)
    if (graph) {
      if (reply) throw new Error('Threaded replies are not yet available on the Graph preview.')
      return graph.send(this.name(account), to, cc, subject, body.text, body.html, attachments, signal)
    }
    if ((this.usesPop3(account) || this.usesEws(account)) && reply) {
      const original = this.usesEws(account)
        ? await this.ews.original(this.name(account), reply.uid, this.folder(account, reply.folder), signal)
        : await this.pop3.original(this.name(account), reply.uid, this.folder(account, reply.folder), signal)
      if (!original.messageId) throw new Error('原邮件缺少 Message-ID，无法关联回复草稿；请新建草稿发送')
      return this.imap.sendPrepared(account, to, subject, text, cc, attachments, signal, undefined, {
        ...(reply.mode === 'forward' ? {} : { inReplyTo: original.messageId }), references: [original.references, original.messageId].filter(Boolean).join(' '),
      }, html)
    }
    return this.usesApi(account)
      ? this.api.send(
          this.name(account),
          to,
          subject,
          body.text,
          cc,
          attachments,
          signal,
          reply?.mode === 'forward' ? undefined : reply,
          body.html,
        )
      : this.imap.sendPrepared(
          account,
          to,
          subject,
          text,
          cc,
          attachments,
          signal,
          reply ? { ...reply, uid: this.number(reply.uid) } : undefined,
          undefined,
          html,
        )
  }
  async reply(
    account: string | undefined,
    folder: string,
    uid: MessageRef,
    mode: EmailReplyMode,
    text: string,
    to: string,
    cc: string | undefined,
    signal?: AbortSignal,
    options: ReplyOptions = {},
  ): Promise<EmailReplyResult> {
    if (this.graph(account)) throw new Error('Threaded replies are not yet available on the Graph preview.')
    if (this.usesPop3(account) || this.usesEws(account)) {
      const name = this.name(account), cfg = this.settings.accounts.get(name)!
      const original = this.usesEws(account)
        ? await this.ews.original(name, uid, this.folder(account, folder), signal)
        : await this.pop3.original(name, uid, this.folder(account, folder), signal)
      const built = buildReplyMessage(original, mode, [cfg.user, cfg.authUser], text, to, this.replyOptions(account, options))
      const copy = replyCc(built, cc)
      const sent = await this.imap.sendPrepared(name, built.to, built.subject, built.text, copy, [], signal, undefined, built, built.html)
      return { ...sent, mode, originalUid: uid, to: built.to.split(','), ...(copy ? { cc: copy } : {}), subject: built.subject }
    }
    if (!this.usesApi(account))
      return this.imap.reply(
        account,
        folder,
        this.number(uid),
        mode,
        text,
        to,
        cc,
        signal,
        this.replyOptions(account, options),
      )
    const name = this.name(account),
      cfg = this.settings.accounts.get(name)!,
      original = await this.api.read(
        name,
        uid,
        this.folder(account, folder),
        signal,
      ),
      built = buildReplyMessage(
        { ...original, messageId: String(uid), references: '' },
        mode,
        [cfg.user, cfg.authUser],
        text,
        to,
        this.replyOptions(account, options),
      ),
      copy = replyCc(built, cc),
      sent = await this.api.send(
        name,
        built.to,
        built.subject,
        built.text,
        copy,
        [],
        signal,
        mode === 'forward' ? undefined : { uid, folder },
        built.html,
      )
    return {
      ...sent,
      mode,
      originalUid: uid,
      to: built.to.split(','),
      ...(copy ? { cc: copy } : {}),
      subject: built.subject,
    }
  }
  unseenUids(...args: Parameters<EmailPool['unseenUids']>) {
    if (this.usesPop3(args[0])) throw new Error('POP3 使用独立 UIDL 新邮件游标，不提供服务器未读状态')
    if (this.usesApi(args[0])) throw new Error('AgentMail 使用独立的新邮件游标')
    if (this.usesEws(args[0])) throw new Error('Exchange 使用独立的新邮件游标 / Exchange uses its own new-mail cursor')
    return this.imap.unseenUids(...args)
  }
  fetchByUids(...args: Parameters<EmailPool['fetchByUids']>) {
    if (this.usesPop3(args[0])) throw new Error('POP3 请使用列表中的完整 uid，不使用 IMAP 数字 UID')
    if (this.usesEws(args[0])) throw new Error('Exchange 请使用列表中的 uid，不使用 IMAP 数字 UID / Use the uid from the Exchange list')
    if (this.usesApi(args[0]))
      throw new Error(
        'AgentMail 不支持 IMAP 数字 UID 批量读取，请使用列表中的 message_id',
      )
    return this.imap.fetchByUids(...args)
  }
  async watchApi(
    account: string,
    folder: string,
    limit: number,
    scope: string,
    signal?: AbortSignal,
  ) {
    if (this.graph(account)) throw new Error('Background watch is not available in the Graph preview.')
    if (this.usesPop3(account)) return this.pop3.watch(this.name(account), this.folder(account, folder), limit, scope, signal)
    if (this.usesEws(account)) return this.ews.watch(this.name(account), this.folder(account, folder), limit, scope, signal)
    return this.usesApi(account)
      ? this.api.watch(
          this.name(account),
          this.folder(account, folder),
          limit,
          scope,
          signal,
        )
      : undefined
  }
  startIdleSweep() {
    this.imap.startIdleSweep()
  }
  dispose() {
    this.imap.dispose()
    this.api.clear()
    this.pop3.clear()
    this.ews.clear()
  }
}
