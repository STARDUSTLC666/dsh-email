import { fetchWithProxy } from './proxy.js'
import { readBoundedText } from './loopback-oauth.js'

const ROOT = 'https://graph.microsoft.com/v1.0'
const ENTRY = ['User.Read', 'Mail.Read'] as const
const WRITE = ['User.Read', 'Mail.ReadWrite', 'Mail.Send'] as const
const MAX_RESPONSE = 2 * 1024 * 1024
const MAX_MIME = 3 * 1024 * 1024

export const graphScopes = (write: boolean) => ['offline_access', ...(write ? WRITE : ENTRY).map(s => 'https://graph.microsoft.com/' + s)].join(' ')

export function assertGraphScopes(value: unknown, write: boolean) {
  const scopes = new Set(typeof value === 'string' ? value.toLowerCase().split(/\s+/).map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//, '')) : [])
  if (!(write ? WRITE : ENTRY).every(s => scopes.has(s.toLowerCase()))) {
    throw new Error('Microsoft Graph authorization is missing required permissions. Sign in again.')
  }
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Microsoft Graph response.')
  return value as Record<string, unknown>
}

function segment(value: string): string {
  if (!value || value === '.' || value === '..' || value.length > 1024 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid Microsoft Graph identifier.')
  return encodeURIComponent(value)
}

export class GraphRequestError extends Error {
  constructor(readonly status: number, readonly uncertain = false) {
    super(uncertain ? 'Microsoft Graph did not confirm the change. Check the mailbox before trying again.'
      : status === 401 ? 'Microsoft Graph authorization expired. Sign in again.'
      : status === 403 ? 'Microsoft Graph denied mailbox access. Check organizational permissions.'
      : status === 429 ? 'Microsoft Graph is limiting requests. Try again later.'
      : status === 0 ? 'Could not reach Microsoft Graph.' : 'Microsoft Graph request failed (HTTP ' + status + ').')
  }
}

export type GraphFetch = (input: URL, init: RequestInit, proxy?: string) => Promise<Response>
type Operation = { method?: 'GET' | 'PATCH' | 'POST'; body?: string; contentType?: string; accepted?: readonly number[]; max?: number; signal?: AbortSignal }
const fixedFields = 'id,parentFolderId,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,flag,bodyPreview'
export class ExchangeOnlineGraph {
  constructor(
    private readonly token: () => Promise<string>,
    private readonly writeEnabled: boolean,
    private readonly proxy?: string,
    private readonly fetcher: GraphFetch = fetchWithProxy,
  ) {}

  private async request(path: string, params: Record<string, string> = {}, options: Operation = {}): Promise<Record<string, unknown>> {
    const method = options.method ?? 'GET'
    if (method !== 'GET' && !this.writeEnabled) throw new Error('Microsoft Graph is in read-only mode.')
    const url = new URL(ROOT + path)
    if (url.origin !== 'https://graph.microsoft.com' || (url.pathname !== '/v1.0/me' && !url.pathname.startsWith('/v1.0/me/'))) throw new Error('Invalid Microsoft Graph endpoint.')
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const token = await this.token()
    const timeout = AbortSignal.timeout(15000)
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
    signal.throwIfAborted()
    let response: Response
    try {
      response = await this.fetcher(url, {
        method, redirect: 'error', signal,
        headers: {
          Authorization: 'Bearer ' + token,
          Prefer: 'IdType="ImmutableId", outlook.body-content-type="text"',
          ...(options.body !== undefined ? { 'Content-Type': options.contentType ?? 'application/json' } : {}),
        },
        ...(options.body !== undefined ? { body: options.body } : {}),
      }, this.proxy)
    } catch {
      throw new GraphRequestError(0, method !== 'GET')
    }
    const accepted = options.accepted ?? [200]
    if (!accepted.includes(response.status)) {
      void response.body?.cancel().catch(() => {})
      throw new GraphRequestError(response.status, method !== 'GET' && response.status >= 500)
    }
    if (response.status === 202 || response.status === 204) {
      void response.body?.cancel().catch(() => {})
      return {}
    }
    try {
      return object(JSON.parse(await readBoundedText(response, options.max ?? MAX_RESPONSE)))
    } catch {
      throw new GraphRequestError(response.status, method !== 'GET')
    }
  }

  async verify(mailbox: string, signal?: AbortSignal) {
    const account = await this.request('/me', { $select: 'mail,userPrincipalName' }, { signal })
    const address = typeof account.mail === 'string' && account.mail ? account.mail : account.userPrincipalName
    const matches = typeof address === 'string' && address.toLowerCase() === mailbox.trim().toLowerCase()
    if (!matches) throw new Error('The signed-in Microsoft Graph mailbox does not match the configured mailbox.')
    const inbox = await this.request('/me/mailFolders/inbox', { $select: 'id' }, { signal })
    if (typeof inbox.id !== 'string' || !inbox.id) throw new Error('The Microsoft Graph Inbox could not be verified.')
  }

  async folders(signal?: AbortSignal) {
    return this.request('/me/mailFolders', { $top: '100', $select: 'id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount' }, { signal })
  }

  async list(folder: string, limit: number, offset = 0, unread = false, signal?: AbortSignal, since?: Date, until?: Date) {
    const top = Math.min(100, Math.max(1, Math.trunc(limit) || 1))
    const skip = Math.min(10000, Math.max(0, Math.trunc(offset) || 0))
    const terms = [
      ...(since ? ['receivedDateTime ge ' + since.toISOString()] : []),
      ...(until ? ['receivedDateTime lt ' + until.toISOString()] : []),
      ...(unread ? ['isRead eq false'] : []),
    ]
    return this.request('/me/mailFolders/' + segment(folder) + '/messages', {
      $select: fixedFields, $orderby: 'receivedDateTime desc', $top: String(top), $skip: String(skip),
      ...(terms.length ? { $filter: terms.join(' and ') } : {}),
    }, { signal })
  }

  async read(id: string, signal?: AbortSignal) {
    return this.request('/me/messages/' + segment(id), { $select: fixedFields + ',body,internetMessageId' }, { signal })
  }

  async attachments(id: string, signal?: AbortSignal) {
    return this.request('/me/messages/' + segment(id) + '/attachments', { $top: '100', $select: 'id,name,contentType,size,isInline' }, { signal })
  }

  async download(id: string, attachment: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer> {
    const cap = Math.min(MAX_MIME, maxBytes)
    if (!Number.isSafeInteger(cap) || cap < 1) throw new Error('Invalid Microsoft Graph attachment limit.')
    const doc = await this.request('/me/messages/' + segment(id) + '/attachments/' + segment(attachment), {}, { max: 4 * Math.ceil(cap / 3) + 8192, signal })
    if (doc['@odata.type'] !== '#microsoft.graph.fileAttachment' || typeof doc.contentBytes !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(doc.contentBytes)) {
      throw new Error('Only standard Microsoft Graph file attachments are supported.')
    }
    const bytes = Buffer.from(doc.contentBytes, 'base64')
    if (bytes.length > cap) throw new Error('Microsoft Graph attachment exceeds the preview size limit.')
    return bytes
  }

  async mark(id: string, key: 'read' | 'unread' | 'star' | 'unstar', signal?: AbortSignal) {
    const update = key === 'read' || key === 'unread' ? { isRead: key === 'read' } : { flag: { flagStatus: key === 'star' ? 'flagged' : 'notFlagged' } }
    await this.request('/me/messages/' + segment(id), {}, { method: 'PATCH', body: JSON.stringify(update), accepted: [200, 204], signal })
  }

  async move(id: string, folder: string, signal?: AbortSignal) {
    return this.request('/me/messages/' + segment(id) + '/move', {}, { method: 'POST', body: JSON.stringify({ destinationId: folder }), accepted: [201], signal })
  }

  async sendMime(message: Buffer, signal?: AbortSignal) {
    if (message.length < 1 || 4 * Math.ceil(message.length / 3) > MAX_MIME) throw new Error('Message exceeds the Microsoft Graph preview size limit.')
    await this.request('/me/sendMail', {}, { method: 'POST', body: message.toString('base64'), contentType: 'text/plain', accepted: [202], signal })
    return { accepted: true as const }
  }
}
