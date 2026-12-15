import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ResolvedEmailConfig, ResolvedEmailSettings } from './config.js'
import { createScopedFileReader, type FileSnapshot } from './file-access.js'
import { assertRecipientsAllowed, canonicalAddress, evaluateAgentSendPolicy, normalizeEnvelope } from './recipient-policy.js'
import { prepareMailBody } from './outgoing-body.js'
import { describeMailApproval, armOutgoingSendPermit, bindPreparedMail, bindPreparedSendPermit, claimOutgoingSendPermit, inspectMailInvocation, inspectPreparedMail, isMailPrecommitError, readPreparedMail, takeOutgoingSendPermit,
  type ConfirmedReview, type MailInvocation, type MailInvocationPlan, type OutgoingDispatch, type OutgoingMailSnapshot, type PreparedMail, type SendPermit } from './approval.js'
import type { DraftStore, OutgoingCompletion, OutgoingRecord } from './draft-store.js'
import type { AccountCapability, NormalizedRecipient, SendIntent, SendOutcome } from './types.js'

export type { ConfirmedReview, MailInvocation, OutgoingDispatch, OutgoingMailSnapshot, PreparedMail, SendPermit }
export type OutgoingInput = Omit<SendIntent, 'requestId'> & { requestId?: string }
export interface OutgoingIdentity { readonly accountIdentity: string; readonly identityRevision: string }
export type OutgoingTransport = (dispatch: OutgoingDispatch, permit: SendPermit, signal?: AbortSignal) => Promise<OutgoingCompletion>
export interface OutgoingDependencies {
  store: Pick<DraftStore, 'withOutgoingReservation' | 'getOutgoing'>
  settings(): ResolvedEmailSettings
  identity(account: string, config: ResolvedEmailConfig): OutgoingIdentity
  policyRevision(account: string, settings: ResolvedEmailSettings): string
  capability(account: string, identityRevision: string): AccountCapability
  /** Reply adapters resolve the actual final envelope without replacing the original raw argument object. File roles stay raw-bound. */
  resolveIntent?(raw: object): OutgoingInput | Promise<OutgoingInput>
  reader?: ReturnType<typeof createScopedFileReader>
  dispatch: OutgoingTransport
}
function error(code: string, message: string): Error & { code: string } { return Object.assign(new Error(message), { code }) }
const auth = () => error('AUTHORIZATION_REQUIRED', 'A current identity-bound mail authorization is required')
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function reason(value: unknown): string {
  const code = (value as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : code === 'recipient-denied' ? 'RECIPIENT_DENIED' : 'OUTGOING_GUARD_FAILED'
}
export function assertAccountCanSend(account: string, capability: AccountCapability): void {
  const retryableObservation = capability?.send?.state === 'unavailable' && capability.send.source === 'observed'
  if (!capability || !retryableObservation && !['ready', 'unknown'].includes(capability.send?.state)) throw error('ACCOUNT_CANNOT_SEND', 'The sending account is receive-only or unavailable: ' + account)
}
function fileRoles(input: OutgoingInput): { attachments: readonly string[]; textFile?: string; htmlFile?: string; paths: string[] } {
  const attachments = input.attachments ?? []
  if (!Array.isArray(attachments) || attachments.length > 10 || attachments.some(path => typeof path !== 'string' || !path.trim())) throw error('FILE_COUNT_LIMIT', 'At most ten attachment uses are supported')
  const active = (inline: unknown, path: unknown): string | undefined => {
    if (typeof inline === 'string' && inline.trim()) return undefined
    if (path === undefined || path === '') return undefined
    if (typeof path !== 'string' || !path.trim()) throw error('FILE_ACCESS_DENIED', 'Invalid body-file path')
    return path
  }
  const textFile = active(input.text, input.textFile), htmlFile = active(input.html, input.htmlFile)
  return { attachments, textFile, htmlFile, paths: [...attachments, ...(textFile ? [textFile] : []), ...(htmlFile ? [htmlFile] : [])] }
}
function selfAddresses(settings: ResolvedEmailSettings): string[] {
  return [...new Set([...settings.accounts.values()].flatMap(config => {
    try { return [canonicalAddress(config.user)] } catch { return [] }
  }))]
}
function outcome(record: OutgoingRecord, account: string): SendOutcome {
  return { requestId: record.requestId, account, state: record.state, accepted: [...record.accepted], rejected: [...record.rejected],
    ...(record.receipt ? { receipt: { account, messageId: record.receipt.messageId, accepted: [...record.accepted], rejected: [...record.rejected], response: record.receipt.submission ? 'Microsoft Graph: 202 Accepted (submission only)' : '', ...(record.receipt.submission ? {submission:{...record.receipt.submission}} : {}), ...(record.receipt.sentCopy ? { sentCopy: { ...record.receipt.sentCopy } } : {}) } } : {}),
    ...(record.reason ? { reason: record.reason } : {}) }
}

/** Trusted sink adapter. Service layers forward opaque dispatch + permit; only the final sink obtains bytes. */
export function createOutgoingTransport(send: (message: OutgoingMailSnapshot, signal?: AbortSignal) => Promise<OutgoingCompletion>): OutgoingTransport {
  return async (dispatch, permit, signal) => send(await takeOutgoingSendPermit(permit, dispatch, signal), signal)
}

export class OutgoingCoordinator {
  private readonly reader: ReturnType<typeof createScopedFileReader>
  constructor(private readonly dependencies: OutgoingDependencies) { this.reader = dependencies.reader ?? createScopedFileReader() }

  private async current(raw: object) {
    const resolved = this.dependencies.resolveIntent ? await this.dependencies.resolveIntent(raw) : raw as OutgoingInput
    const input = resolved && typeof resolved === 'object' ? { ...resolved, subject: typeof resolved.subject === 'string' ? resolved.subject.trim() : resolved.subject } : resolved
    if (!input || typeof input !== 'object') throw auth()
    const settings = this.dependencies.settings()
    const account = typeof input.account === 'string' && input.account.trim() ? input.account.trim() : settings.defaultAccount
    const config = settings.accounts.get(account)
    if (!config) throw error('ACCOUNT_NOT_FOUND', 'The sending account is not configured')
    const identity = this.dependencies.identity(account, config)
    if (!identity || !identity.accountIdentity || !identity.identityRevision) throw auth()
    const envelope = await normalizeEnvelope(input.to, input.cc, input.bcc)
    const policy = settings.recipientPolicies?.get(account)
    // Deny is evaluated before consulting capabilities or reading any path.
    assertRecipientsAllowed(envelope, policy)
    const capability = this.dependencies.capability(account, identity.identityRevision)
    if (capability.identityRevision !== identity.identityRevision) throw auth()
    if (config.mailMode === 'receive-only') throw error('ACCOUNT_CANNOT_SEND', 'The sending account is configured receive-only')
    assertAccountCanSend(account, capability)
    if (envelope.some(row => row.field === 'bcc') && capability.bcc !== 'supported') throw error('BCC_UNSUPPORTED', 'This transport has no proven hidden Bcc support')
    const roles = fileRoles(input)
    const names = input.attachmentNames
    if (names !== undefined) {
      if (!Array.isArray(names) || names.length !== roles.attachments.length) throw error('FILE_COUNT_LIMIT', 'Attachment names must match the attachment list')
      for (const name of names) if (typeof name !== 'string' || !name.trim() || name.length > 160 || /[\u0000-\u001f\u007f<>:"/\\|?*]/.test(name)) throw error('INVALID_MAIL', 'Invalid attachment name')
    }
    // The reader interprets these roles on the original frozen object, so an adapter may enrich reply contents only.
    if (this.dependencies.resolveIntent && hash(fileRoles(raw as OutgoingInput)) !== hash(roles)) throw auth()
    if (typeof input.subject !== 'string' || input.subject.length > 998 || /[\r\n\u0000]/.test(input.subject)) throw error('INVALID_MAIL', 'Invalid outgoing subject')
    const policyRevision = this.dependencies.policyRevision(account, settings)
    if (typeof policyRevision !== 'string' || !policyRevision) throw auth()
    const mode = evaluateAgentSendPolicy(envelope, { explicit: config.agentSendPolicy, legacySendApproval: settings.sendApproval,
      legacyPolicy: policy, reply: !!input.reply, allowTrustedReply: settings.allowTrustedReply, selfAddresses: selfAddresses(settings) })
    const planContent = { account, envelope, subject: input.subject, text: input.text, html: input.html, textFile: roles.textFile, htmlFile: roles.htmlFile, attachments: roles.attachments, attachmentNames: names, reply: input.reply }
    return { input, settings, account, config, identity, envelope, roles, policyRevision, mode, contentRevision: hash(planContent) }
  }

  /** Gate-time metadata only; no file bytes are read here. */
  async plan(raw: object, workspace?: string): Promise<MailInvocationPlan> {
    const value = await this.current(raw)
    return { intent: raw, requestId: (raw as { requestId?: string }).requestId, account: value.account, identityRevision: value.identity.identityRevision,
      policyRevision: value.policyRevision, contentRevision: value.contentRevision, workspace, allowedDirectories: [...(value.settings.allowedDirectories ?? [])],
      approvalReason: describeMailApproval(value.account, { subject: value.input.subject, reply: value.input.reply,
        to: value.envelope.filter(row => row.field === 'to').map(row => row.address).join(', '),
        cc: value.envelope.filter(row => row.field === 'cc').map(row => row.address).join(', '),
        bcc: value.envelope.filter(row => row.field === 'bcc').map(row => row.address).join(', '), ...value.roles }, workspace),
      paths: value.roles.paths.map(path => workspace ? resolve(workspace, path) : path), transport: value.config.transport,
      autonomous: value.mode.autonomous, strategy: value.mode.effectiveSource + ':' + value.mode.mode }
  }

  async prepare(raw: object, context: MailInvocation, signal?: AbortSignal): Promise<PreparedMail> {
    signal?.throwIfAborted()
    const binding = await inspectMailInvocation(context)
    if (binding.intent !== raw) throw auth()
    const value = await this.current(raw)
    if (binding.account !== value.account || binding.identityRevision !== value.identity.identityRevision || binding.policyRevision !== value.policyRevision
      || binding.contentRevision !== value.contentRevision) throw auth()
    const files = await this.reader.snapshot(value.roles.paths, { workspace: binding.workspace, allowedDirectories: binding.allowedDirectories,
      maxBytes: Math.min(value.settings.maxAttachmentBytes, value.config.transport === 'agentmail' ? 4 * 1024 * 1024 : Infinity), maxFiles: 10,
      ...(value.input.attachmentNames ? { attachmentNames: value.input.attachmentNames } : {}) }, context, signal)
    const count = value.roles.attachments.length
    let index = count
    const decodeBody = (file: FileSnapshot): string => {
      try {
        const value = new TextDecoder('utf-8', { fatal: true }).decode(file.content)
        if (value.includes('\0')) throw new Error('NUL')
        return value
      } catch { throw error('INVALID_BODY_ENCODING', '正文文件必须是有效的 UTF-8 文本且不含 NUL') }
    }
    const text = value.roles.textFile ? decodeBody(files[index++]) : value.input.text
    const html = value.roles.htmlFile ? decodeBody(files[index++]) : value.input.html
    if (!(typeof text === 'string' && text.trim()) && !(typeof html === 'string' && html.trim())) {
      throw error('EMPTY_BODY', '请填写 text/html 正文，或用 textFile/htmlFile 指向正文文件')
    }
    const attachments = files.slice(0, count)
    const body = prepareMailBody(text, html, { cids: attachments.map(file => file.filename) })
    const immutable = { account: value.account, accountIdentity: value.identity.accountIdentity, requestId: binding.requestId,
      identityRevision: value.identity.identityRevision, policyRevision: value.policyRevision, envelope: value.envelope,
      subject: value.input.subject, text: body.text, ...(body.html ? { html: body.html } : {}), ...(value.input.reply ? { reply: { ...value.input.reply } } : {}) }
    const intentHash = hash({ ...immutable, attachments: attachments.map((file: FileSnapshot) => ({ filename: file.filename, size: file.size, sha256: file.sha256 })) })
    signal?.throwIfAborted()
    return bindPreparedMail(context, { ...immutable, intentHash }, files, count)
  }

  async authorize(mail: PreparedMail, context: MailInvocation, review?: ConfirmedReview): Promise<SendPermit> {
    await this.finalGuard(mail, context)
    return bindPreparedSendPermit(mail, context, review)
  }

  private async finalGuard(mail: PreparedMail, context?: MailInvocation, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const data = await inspectPreparedMail(mail, context), binding = await inspectMailInvocation(data.context)
    const current = await this.current(binding.intent), snapshot = data.snapshot
    if (current.account !== snapshot.account || current.identity.accountIdentity !== snapshot.accountIdentity || current.identity.identityRevision !== snapshot.identityRevision
      || current.policyRevision !== snapshot.policyRevision || current.contentRevision !== binding.contentRevision) throw auth()
    signal?.throwIfAborted()
  }

  async submit(mail: PreparedMail, permit: SendPermit, signal?: AbortSignal): Promise<SendOutcome> {
    // Do not run mutable account/capability checks before creating the durable submitting record.
    const data = readPreparedMail(mail), snapshot = data.snapshot
    const revoke = claimOutgoingSendPermit(mail, permit)
    try {
      const record = await this.dependencies.store.withOutgoingReservation({ accountIdentity: snapshot.accountIdentity, requestId: snapshot.requestId }, snapshot.intentHash, async current => {
        let armed: Awaited<ReturnType<typeof armOutgoingSendPermit>>
        try {
          await this.finalGuard(mail, data.context, current)
          armed = await armOutgoingSendPermit(mail, permit, signal => this.finalGuard(mail, data.context, signal))
        } catch (failure) { return current.aborted ? { state: 'uncertain', reason: 'OUTGOING_CANCELLED' } : { state: 'blocked', precommit: true, reason: reason(failure) } }
        try {
          const completion = await this.dependencies.dispatch(armed.dispatch, permit, current)
          if (!armed.consumed()) return { state: 'uncertain', reason: 'OUTGOING_PERMIT_NOT_CONSUMED' }
          return completion
        } catch (failure) {
          if (isMailPrecommitError(failure) && !current.aborted) return { state: 'blocked', precommit: true, reason: reason(failure) }
          return { state: 'uncertain', reason: current.aborted ? 'OUTGOING_CANCELLED' : 'OUTGOING_RESULT_UNKNOWN' }
        } finally { armed.revoke() }
      }, signal)
      return outcome(record, snapshot.account)
    } finally { revoke() }
  }

  async status(requestId: string, context: MailInvocation): Promise<SendOutcome | undefined> {
    const binding = await inspectMailInvocation(context)
    const current = await this.current(binding.intent)
    if (current.account !== binding.account || current.identity.identityRevision !== binding.identityRevision) throw auth()
    const record = await this.dependencies.store.getOutgoing({ accountIdentity: current.identity.accountIdentity, requestId })
    return record ? outcome(record, current.account) : undefined
  }
}
