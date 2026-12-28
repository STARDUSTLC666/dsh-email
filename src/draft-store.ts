import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import lockfile from 'proper-lockfile'
import type { EmailSendResult, GraphSubmissionReceipt } from './types.js'
import { MAX_DRAFTS, normalizeDraftLimit } from './config.js'
import { scheduledTime } from './scheduled-time.js'
import { canonicalAddress } from './recipient-policy.js'

export type DraftState = 'draft' | 'scheduled' | 'sending' | 'sent' | 'uncertain'
export interface DraftAttachment { id: string; path: string; filename: string; owned: boolean }
export interface EmailDraft {
  id: string; revision: number; account: string; to: string; cc: string; subject: string; text: string
  bcc?: string
  requestId?: string
  html?: string
  sendAt?: string
  scheduleKey?: string
  scheduledAttachments?: Record<string, string>
  attachments: DraftAttachment[]; state: DraftState; createdAt: string; updatedAt: string
  attemptAt?: string; receipt?: EmailSendResult; error?: string
  reply?: { uid: number | string; folder: string; uidValidity?: number; mode?: 'reply' | 'reply-all' | 'forward' }
}
export interface DraftFields { account: string; to: string; cc: string; bcc?: string; subject: string; text: string; html?: string; sendAt?: string }
export type OutgoingKey = Readonly<{ accountIdentity: string; requestId: string }>
export interface OutgoingReceipt {
  readonly messageId: string
  readonly submission?: Readonly<GraphSubmissionReceipt>
  readonly sentCopy?: Readonly<{ status: 'saved' | 'exists' | 'failed' }>
}
export type OutgoingCompletion =
  | Readonly<{ state: 'submitted'; accepted: readonly string[]; rejected: readonly string[]; receipt: OutgoingReceipt; reason?: string }>
  | Readonly<{ state: 'blocked' | 'failed'; precommit: true; rejected?: readonly string[]; reason?: string }>
  | Readonly<{ state: 'uncertain'; accepted?: readonly string[]; rejected?: readonly string[]; receipt?: OutgoingReceipt; reason?: string }>
export interface OutgoingRecord extends OutgoingKey {
  readonly intentHash: string
  readonly state: 'submitting' | 'blocked' | 'failed' | 'submitted' | 'uncertain'
  readonly createdAt: string
  readonly updatedAt: string
  readonly terminalAt?: string
  readonly accepted: readonly string[]
  readonly rejected: readonly string[]
  readonly receipt?: OutgoingReceipt
  readonly reason?: string
}
interface Document { version: 1; drafts: EmailDraft[]; outgoing?: OutgoingRecord[] }
interface StoreLock { signal: AbortSignal; release: () => Promise<void> }
export type DraftBatchSkipReason = 'missing' | 'conflict' | 'busy'
export interface DraftBatchSkip { id: string; reason: DraftBatchSkipReason }
export interface DraftBatchRemoveResult { removed: string[]; skipped: DraftBatchSkip[]; removedScheduled: boolean }

export class DraftError extends Error { constructor(message: string, readonly code = 'draft-invalid') { super(message) } }
const isId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)

const OUTGOING_LIMIT = 10000, OUTGOING_RETENTION = 30 * 24 * 60 * 60 * 1000
const outgoingStates = ['submitting', 'blocked', 'failed', 'submitted', 'uncertain'] as const
const terminalOutgoing = (state: string): boolean => ['blocked', 'failed', 'submitted'].includes(state)
const plainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const outgoingCode = (value: unknown): value is string => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)
const outgoingTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
// A clock correction must not make a new ledger entry fail validation on the next load.
const outgoingUpdateTime = (record: OutgoingRecord): string => new Date(Math.max(Date.now(), Date.parse(record.updatedAt))).toISOString()

function outgoingKey(input: OutgoingKey): OutgoingKey {
  if (!input || typeof input.accountIdentity !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,255}$/.test(input.accountIdentity)
    || typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.requestId)) {
    throw new DraftError('Outgoing account identity or UUID is invalid', 'OUTGOING_INVALID')
  }
  return Object.freeze({ accountIdentity: input.accountIdentity, requestId: input.requestId.toLowerCase() })
}
const outgoingTuple = (key: OutgoingKey): string => JSON.stringify([key.accountIdentity, key.requestId])
const sameOutgoing = (a: OutgoingKey, b: OutgoingKey): boolean => a.accountIdentity === b.accountIdentity && a.requestId === b.requestId

function outgoingAddresses(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100) throw new Error('Invalid outgoing recipients')
  return value.map(address => {
    if (typeof address !== 'string' || Buffer.byteLength(address) > 320) throw new Error('Invalid outgoing recipient')
    return canonicalAddress(address)
  })
}
function graphSubmission(value: unknown): GraphSubmissionReceipt | undefined {
  if (!plainObject(value) || value.transport!=='graph' || value.status!==202 || Object.keys(value).some(key=>!['transport','status','recipients','requestId','clientRequestId','date'].includes(key))) return undefined
  const result: GraphSubmissionReceipt={transport:'graph',status:202}
  if(value.recipients!==undefined) {
    try { const recipients=outgoingAddresses(value.recipients); if(!recipients.length)return undefined; result.recipients=Object.freeze(recipients) } catch {return undefined}
  }
  for(const key of ['requestId','clientRequestId'] as const) {
    const id=value[key]
    if(id!==undefined) {if(typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id))return undefined;result[key]=id}
  }
  if(value.date!==undefined) {if(!outgoingTime(value.date))return undefined;result.date=value.date}
  return result
}
function outgoingReceipt(value: unknown): OutgoingReceipt | undefined {
  if (plainObject(value) && value.messageId === '' && value.submission !== undefined) {
    const submission=graphSubmission(value.submission)
    return submission?{messageId:'',submission:Object.freeze(submission)}:undefined
  }
  if (!plainObject(value) || typeof value.messageId !== 'string' || value.messageId.length > 512
    || !/^(?:<[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+>|[A-Za-z0-9_-]+)$/.test(value.messageId)) return undefined
  const status = plainObject(value.sentCopy) ? value.sentCopy.status : undefined
  return { messageId: value.messageId, ...(['saved', 'exists', 'failed'].includes(status as string) ? { sentCopy: { status: status as 'saved' | 'exists' | 'failed' } } : {}) }
}
type OutgoingResult = Pick<OutgoingRecord, 'state' | 'accepted' | 'rejected' | 'receipt' | 'reason'>
function outgoingResult(value: unknown): OutgoingResult {
  if (!plainObject(value)) return { state: 'uncertain', accepted: [], rejected: [], reason: 'OUTGOING_RESULT_UNKNOWN' }
  const accepted = outgoingAddresses(value.accepted), rejected = outgoingAddresses(value.rejected)
  if (accepted.length + rejected.length > 100) throw new Error('Invalid outgoing recipient count')
  const receipt = outgoingReceipt(value.receipt), reason = outgoingCode(value.reason) ? value.reason : undefined
  if ((value.state === 'blocked' || value.state === 'failed') && value.precommit === true && accepted.length === 0 && !value.receipt) {
    return { state: value.state, accepted, rejected, reason: reason ?? 'OUTGOING_PRECOMMIT_FAILED' }
  }
  if (value.state === 'submitted' && receipt && (accepted.length > 0 || receipt.submission?.transport === 'graph')) return { state: 'submitted', accepted, rejected, receipt, ...(reason ? { reason } : {}) }
  return { state: 'uncertain', accepted, rejected, ...(receipt ? { receipt } : {}), reason: reason ?? 'OUTGOING_RESULT_UNKNOWN' }
}
function copyOutgoing(record: OutgoingRecord): OutgoingRecord {
  return Object.freeze({ ...record, accepted: Object.freeze([...record.accepted]), rejected: Object.freeze([...record.rejected]),
    ...(record.receipt ? { receipt: Object.freeze({ ...record.receipt, ...(record.receipt.submission ? {submission:Object.freeze({...record.receipt.submission,...(record.receipt.submission.recipients?{recipients:Object.freeze([...record.receipt.submission.recipients])}:{})})} : {}), ...(record.receipt.sentCopy ? { sentCopy: Object.freeze({ ...record.receipt.sentCopy }) } : {}) }) } : {}) })
}
function validOutgoing(record: OutgoingRecord): boolean {
  try {
    if (!plainObject(record) || Object.keys(record).some(key => !['accountIdentity', 'requestId', 'intentHash', 'state', 'createdAt', 'updatedAt', 'terminalAt', 'accepted', 'rejected', 'receipt', 'reason'].includes(key))) return false
    const key = outgoingKey(record)
    if (key.requestId !== record.requestId || !/^[a-f0-9]{64}$/.test(record.intentHash)
      || !outgoingStates.includes(record.state) || !outgoingTime(record.createdAt) || !outgoingTime(record.updatedAt)
      || record.updatedAt < record.createdAt || !Array.isArray(record.accepted) || !Array.isArray(record.rejected)
      || record.accepted.length + record.rejected.length > 100 || record.reason !== undefined && !outgoingCode(record.reason)) return false
    if (outgoingAddresses(record.accepted).some((value, index) => value !== record.accepted[index])
      || outgoingAddresses(record.rejected).some((value, index) => value !== record.rejected[index])) return false
    if (terminalOutgoing(record.state) ? !outgoingTime(record.terminalAt) || record.terminalAt < record.createdAt || record.terminalAt > record.updatedAt : record.terminalAt !== undefined) return false
    if (record.receipt !== undefined) {
      if (!plainObject(record.receipt) || !outgoingReceipt(record.receipt) || Object.keys(record.receipt).some(key => !['messageId', 'sentCopy', 'submission'].includes(key))) return false
      if(record.receipt.submission !== undefined && (!graphSubmission(record.receipt.submission) || record.receipt.messageId!=='')) return false
      if (record.receipt.sentCopy !== undefined && (!plainObject(record.receipt.sentCopy) || Object.keys(record.receipt.sentCopy).some(key => key !== 'status')
        || !['saved', 'exists', 'failed'].includes(record.receipt.sentCopy.status))) return false
    }
    if (record.state === 'submitted' && (!record.receipt || record.accepted.length === 0 && record.receipt.submission?.transport !== 'graph')) return false
    if (['blocked', 'failed', 'submitting'].includes(record.state) && (record.accepted.length || record.receipt)) return false
    return record.state !== 'submitting' || record.rejected.length === 0 && record.reason === undefined
  } catch { return false }
}
function pruneOutgoing(doc: Document): boolean {
  if (!doc.outgoing) return false
  const cutoff = Date.now() - OUTGOING_RETENTION
  const kept = doc.outgoing.filter(record => !terminalOutgoing(record.state) || Date.parse(record.terminalAt!) >= cutoff)
  if (kept.length === doc.outgoing.length) return false
  doc.outgoing = kept
  return true
}

function validReplyReference(reply: NonNullable<EmailDraft['reply']>): boolean {
  const { uid, folder, uidValidity } = reply
  const validUid = typeof uid === 'number' ? Number.isSafeInteger(uid) && uid > 0
    : typeof uid === 'string' && uid.length > 0 && uid.length <= 998 && !/[\r\n\0]/.test(uid)
  return validUid && typeof folder === 'string' && folder.length <= 1024
    && (uidValidity === undefined || Number.isSafeInteger(uidValidity) && uidValidity > 0)
}

export function draftFields(input: unknown): DraftFields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DraftError('草稿内容必须是对象')
  const raw = input as Record<string, unknown>, fields = {} as DraftFields
  for (const [key, cap] of [['account', 200], ['to', 4096], ['cc', 4096], ['bcc', 4096], ['subject', 500], ['text', 100 * 1024]] as const) {
    const value = raw[key] ?? ''
    if (typeof value !== 'string' || Buffer.byteLength(value) > cap || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || (key !== 'text' && /[\r\n]/.test(value))) throw new DraftError(key === 'text' ? '正文最多 100 KiB，且不能包含非文本控制字符' : key + ' 内容过长或包含换行/控制字符')
    fields[key] = key === 'text' ? value : value.trim()
  }
  if (Object.hasOwn(raw, 'html')) {
    if (raw.html !== undefined && (typeof raw.html !== 'string' || Buffer.byteLength(raw.html) > 256 * 1024 || raw.html.includes('\0'))) throw new DraftError('HTML 正文必须是文本，最多 256 KiB')
    fields.html = typeof raw.html === 'string' && raw.html.trim() ? raw.html : undefined
  }
  if(Object.hasOwn(raw,'sendAt'))fields.sendAt=raw.sendAt?scheduledTime(raw.sendAt):undefined
  return fields
}

/** Private, bounded local drafts. File locks protect separate DSH processes and atomic replacement preserves old data on failure. */
export class DraftStore {
  readonly root: string
  private readonly file: string
  constructor(home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), private readonly getLimit: () => unknown = () => undefined) {
    this.root = resolve(home, 'data/dsh-email'); this.file = join(this.root, 'drafts-v1.json')
  }
  get maxDrafts(): number { return normalizeDraftLimit(this.getLimit()) }
  async list(): Promise<EmailDraft[]> { return (await this.load()).drafts }
  private async load(): Promise<Document> {
    try {
      if ((await stat(this.file)).size > 16 * 1024 * 1024) throw new Error('too large')
      const doc = JSON.parse(await readFile(this.file, 'utf8')) as Document
      // A lower preference blocks creation only. Existing drafts must stay readable and editable.
      if (doc.version !== 1 || !Array.isArray(doc.drafts) || doc.drafts.length > MAX_DRAFTS || new Set(doc.drafts.map(d => d.id)).size !== doc.drafts.length) throw new Error('invalid document')
      for (const draft of doc.drafts) {
        if (!isId(draft.id) || !Number.isSafeInteger(draft.revision) || draft.revision < 1 || !['draft', 'scheduled', 'sending', 'sent', 'uncertain'].includes(draft.state)) throw new Error('invalid draft')
        draftFields(draft)
        if(draft.state==='scheduled'&&(!draft.sendAt||!/^[a-f0-9]{64}$/.test(draft.scheduleKey||'')||!draft.scheduledAttachments||Array.isArray(draft.scheduledAttachments)||Object.values(draft.scheduledAttachments).some(x=>typeof x!=='string'||!/^[a-f0-9]{64}$/.test(x))))throw new Error('invalid scheduled draft')
        if (draft.reply && !validReplyReference(draft.reply)) throw new Error('invalid reply reference')
        if (!Array.isArray(draft.attachments) || draft.attachments.length > 10 || draft.attachments.some(file => !isId(file.id) || !isAbsolute(file.path) || typeof file.filename !== 'string' || typeof file.owned !== 'boolean')) throw new Error('invalid attachments')
        if(draft.state==='scheduled'&&(Object.keys(draft.scheduledAttachments!).length!==draft.attachments.length||draft.attachments.some(file=>!file.owned||!Object.hasOwn(draft.scheduledAttachments!,file.id))))throw new Error('invalid scheduled attachments')
      }
      if (doc.outgoing !== undefined && (!Array.isArray(doc.outgoing) || doc.outgoing.length > OUTGOING_LIMIT
        || doc.outgoing.some(record => !validOutgoing(record)) || new Set(doc.outgoing.map(outgoingTuple)).size !== doc.outgoing.length)) throw new Error('invalid outgoing ledger')
      return doc
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { version: 1, drafts: [] }
      throw new DraftError('本地草稿文件无法读取，已保留原文件；请检查存储位置或从备份恢复', 'draft-storage')
    }
  }
  private async write(doc: Document): Promise<void> {
    const data = JSON.stringify(doc, null, 2)
    if (Buffer.byteLength(data) > 16 * 1024 * 1024) throw new DraftError('草稿总量过大，请先删除不再需要的草稿')
    const temporary = join(this.root, '.drafts-' + randomUUID() + '.json')
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(data); await handle.sync() } finally { await handle.close() }
      await rename(temporary, this.file)
    } finally { await unlink(temporary).catch(() => {}) }
  }
  private async acquireLock(file: string, signal?: AbortSignal, wait = true): Promise<StoreLock> {
    signal?.throwIfAborted(); await mkdir(this.root, { recursive: true, mode: 0o700 })
    const compromised = new AbortController()
    let release: () => Promise<void>
    try {
      release = await lockfile.lock(file, { realpath: false, stale: 120000, update: 10000, retries: wait ? { retries: 10, factor: 1, minTimeout: 50, maxTimeout: 50 } : 0, onCompromised: error => compromised.abort(error) })
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ELOCKED') throw new DraftError('另一处 DSH 正在保存或发送这份草稿，请稍后重试', 'draft-busy')
      throw new DraftError('无法锁定草稿存储，请检查目录权限', 'draft-storage')
    }
    const current = signal ? AbortSignal.any([signal, compromised.signal]) : compromised.signal
    try { current.throwIfAborted(); return { signal: current, release } }
    catch (error) { await release().catch(() => {}); throw error }
  }
  private async withLock<T>(file: string, action: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal, wait = true): Promise<T> {
    const lock = await this.acquireLock(file, signal, wait)
    try { lock.signal.throwIfAborted(); return await action(lock.signal) }
    finally { await lock.release().catch(() => {}) }
  }
  private async mutate<T>(action: (doc: Document) => T, signal?: AbortSignal): Promise<T> {
    return this.withLock(this.file, async current => { const doc = await this.load(); current.throwIfAborted(); const result = action(doc); current.throwIfAborted(); await this.write(doc); return result }, signal)
  }
  private outgoingLock(key: OutgoingKey): string {
    return join(this.root, 'outgoing-' + createHash('sha256').update(outgoingTuple(key)).digest('hex'))
  }
  /** The document lock is held; the activity lock is always attempted without waiting. */
  private async existingOutgoing(doc: Document, record: OutgoingRecord, dirty: boolean, signal: AbortSignal): Promise<OutgoingRecord> {
    if (record.state === 'submitting') {
      try {
        return await this.withLock(this.outgoingLock(record), async current => {
          current.throwIfAborted()
          const recovered: OutgoingRecord = { ...record, state: 'uncertain', updatedAt: outgoingUpdateTime(record), reason: 'OUTGOING_RECOVERED_UNCERTAIN' }
          doc.outgoing![doc.outgoing!.indexOf(record)] = recovered
          await this.write(doc); current.throwIfAborted()
          return copyOutgoing(recovered)
        }, signal, false)
      } catch (error) {
        if (!(error instanceof DraftError) || error.code !== 'draft-busy') throw error
      }
    }
    signal.throwIfAborted()
    if (dirty) await this.write(doc)
    return copyOutgoing(record)
  }
  async getOutgoing(input: OutgoingKey, signal?: AbortSignal): Promise<OutgoingRecord | undefined> {
    const key = outgoingKey(input)
    return this.withLock(this.file, async current => {
      const doc = await this.load(); current.throwIfAborted()
      const dirty = pruneOutgoing(doc), record = doc.outgoing?.find(row => sameOutgoing(row, key))
      if (record) return this.existingOutgoing(doc, record, dirty, current)
      if (dirty) await this.write(doc)
      return undefined
    }, signal)
  }
  /** Persist the reservation before dispatch; hold the per-request activity lock through result persistence. */
  async withOutgoingReservation(input: OutgoingKey, intentHash: string, submit: (signal: AbortSignal) => Promise<OutgoingCompletion>, signal?: AbortSignal): Promise<OutgoingRecord> {
    const key = outgoingKey(input)
    if (typeof intentHash !== 'string' || !/^[a-f0-9]{64}$/.test(intentHash) || typeof submit !== 'function') throw new DraftError('Outgoing hash or callback is invalid', 'OUTGOING_INVALID')
    const active: { lock?: StoreLock } = {}
    try {
      const reservation = await this.withLock(this.file, async current => {
        const doc = await this.load(); current.throwIfAborted()
        const dirty = pruneOutgoing(doc), records = doc.outgoing ?? []
        const existing = records.find(row => sameOutgoing(row, key))
        if (existing) {
          if (existing.intentHash !== intentHash) throw new DraftError('The request UUID is already bound to another intent', 'IDEMPOTENCY_CONFLICT')
          return this.existingOutgoing(doc, existing, dirty, current)
        }
        if (records.length >= OUTGOING_LIMIT) throw new DraftError('Outgoing ledger is full; unresolved requests are retained', 'OUTGOING_LEDGER_FULL')
        active.lock = await this.acquireLock(this.outgoingLock(key), signal, false)
        current.throwIfAborted(); active.lock.signal.throwIfAborted()
        const now = new Date().toISOString()
        const record: OutgoingRecord = { ...key, intentHash, state: 'submitting', createdAt: now, updatedAt: now, accepted: [], rejected: [] }
        doc.outgoing = [...records, record]
        await this.write(doc); current.throwIfAborted()
        return copyOutgoing(record)
      }, signal)
      const lock = active.lock
      if (!lock) return reservation
      let completion: OutgoingResult
      try { lock.signal.throwIfAborted(); completion = outgoingResult(await submit(lock.signal)) }
      catch { completion = { state: 'uncertain', accepted: [], rejected: [], reason: 'OUTGOING_RESULT_UNKNOWN' } }
      const now = outgoingUpdateTime(reservation)
      const settled: OutgoingRecord = { ...reservation, ...completion, updatedAt: now, ...(terminalOutgoing(completion.state) ? { terminalAt: now } : {}) }
      try {
        // Settlement must survive caller cancellation after the possible external commit point.
        return await this.withLock(this.file, async current => {
          const doc = await this.load(); current.throwIfAborted()
          const index = doc.outgoing?.findIndex(row => sameOutgoing(row, key)) ?? -1
          const previous = index >= 0 ? doc.outgoing![index] : undefined
          if (!previous || previous.intentHash !== intentHash || previous.state !== 'submitting') throw new DraftError('Outgoing reservation changed before settlement', 'OUTGOING_RESULT_CONFLICT')
          doc.outgoing![index] = settled
          await this.write(doc); current.throwIfAborted()
          return copyOutgoing(settled)
        })
      } catch {
        const { terminalAt: _terminalAt, ...uncertain } = settled
        return copyOutgoing({ ...uncertain, state: 'uncertain', reason: 'OUTGOING_RESULT_NOT_SAVED' })
      }
    } finally {
      if (active.lock) await active.lock.release().catch(() => {})
    }
  }
  async get(id: string): Promise<EmailDraft> {
    const draft = (await this.list()).find(d => d.id === id)
    if (!draft) throw new DraftError('草稿不存在或已被移除', 'draft-missing')
    return draft
  }
  async create(fields: DraftFields, attachments: DraftAttachment[] = [], signal?: AbortSignal, reply?: EmailDraft['reply']): Promise<EmailDraft> {
    if (attachments.length > 10 || attachments.some(file => !isId(file.id) || !isAbsolute(file.path) || typeof file.filename !== 'string' || typeof file.owned !== 'boolean')) throw new DraftError('草稿最多 10 个有效本地附件')
    if (reply && !validReplyReference(reply)) throw new DraftError('回复草稿的原邮件编号或文件夹无效')
    return this.mutate(doc => {
      const limit = this.maxDrafts
      if (doc.drafts.length >= limit) throw new DraftError('已达到 ' + limit + ' 份草稿的上限，请提高上限或删除不再需要的草稿。 / Draft limit reached (' + limit + '). Raise the limit or delete unused drafts.')
      const now = new Date().toISOString(), draft: EmailDraft = {
        ...draftFields(fields), id: randomUUID(), revision: 1, attachments, state: 'draft', createdAt: now, updatedAt: now,
        ...(reply ? { reply: { ...reply } } : {}),
      }
      doc.drafts.unshift(draft); return draft
    }, signal)
  }
  async change(id: string, expectedRevision: unknown, action: (draft: EmailDraft) => void, signal?: AbortSignal): Promise<EmailDraft> {
    return this.mutate(doc => {
      const draft = doc.drafts.find(d => d.id === id)
      if (!draft) throw new DraftError('草稿不存在或已被移除', 'draft-missing')
      if (draft.revision !== expectedRevision) throw new DraftError('草稿已在另一处修改，请重新打开；当前编辑内容尚未覆盖服务器', 'draft-conflict')
      action(draft); draft.revision++; draft.updatedAt = new Date().toISOString(); return draft
    }, signal)
  }
  async remove(id: string, revision: unknown, signal?: AbortSignal): Promise<void> {
    const removed = await this.mutate(doc => {
      const draft = doc.drafts.find(d => d.id === id)
      if (!draft) throw new DraftError('草稿已被移除', 'draft-missing')
      if (draft.revision !== revision) throw new DraftError('草稿已改变，请重新打开后删除', 'draft-conflict')
      if (draft.state === 'sending') throw new DraftError('邮件正在提交，请结束后再移除草稿', 'draft-busy')
      doc.drafts = doc.drafts.filter(d => d.id !== id); return draft
    }, signal)
    for (const file of removed.attachments) await this.removeOwnedFile(id, file)
  }
  async removeMany(items: ReadonlyArray<{ id: unknown; revision: unknown }>, signal?: AbortSignal): Promise<DraftBatchRemoveResult> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DRAFTS) throw new DraftError('请选择 1 到 ' + MAX_DRAFTS + ' 份要删除的草稿')
    const normalized: Array<{ id: string; revision: number }> = []
    const seen = new Set<string>()
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || !isId(item.id) || !Number.isSafeInteger(item.revision) || (item.revision as number) < 1 || seen.has(item.id)) {
        throw new DraftError('草稿编号或版本号无效，请刷新列表后重试')
      }
      seen.add(item.id)
      normalized.push({ id: item.id, revision: item.revision as number })
    }
    const outcome = await this.withLock(this.file, async current => {
      const doc = await this.load()
      current.throwIfAborted()
      const byId = new Map(doc.drafts.map(draft => [draft.id, draft]))
      const deleted: EmailDraft[] = []
      const deletedIds = new Set<string>()
      const skipped: DraftBatchSkip[] = []
      for (const item of normalized) {
        const draft = byId.get(item.id)
        if (!draft) { skipped.push({ id: item.id, reason: 'missing' }); continue }
        if (draft.state === 'sending') { skipped.push({ id: item.id, reason: 'busy' }); continue }
        if (draft.revision !== item.revision) { skipped.push({ id: item.id, reason: 'conflict' }); continue }
        deleted.push(draft)
        deletedIds.add(draft.id)
      }
      if (deletedIds.size > 0) {
        doc.drafts = doc.drafts.filter(draft => !deletedIds.has(draft.id))
        current.throwIfAborted()
        await this.write(doc)
      }
      return { deleted, skipped }
    }, signal)
    for (const draft of outcome.deleted) {
      for (const file of draft.attachments) await this.removeOwnedFile(draft.id, file)
    }
    return {
      removed: outcome.deleted.map(draft => draft.id),
      skipped: outcome.skipped,
      removedScheduled: outcome.deleted.some(draft => draft.state === 'scheduled'),
    }
  }
  async removeOwnedFile(id: string, file: DraftAttachment): Promise<void> {
    if (!file.owned || !isId(id)) return
    try {
      const root = await realpath(join(this.root, 'draft-uploads', id)), target = await realpath(file.path)
      const comparable = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path
      if (comparable(target).startsWith(comparable(root + sep)) && comparable(dirname(target)) === comparable(root)) {
        await unlink(file.path)
        await rmdir(root).catch(() => {})
      }
    } catch { /* Never remove a referenced original or a path outside this draft's owned upload directory. */ }
  }
  async sendLock<T>(id: string, action: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!isId(id)) throw new DraftError('草稿编号不合法')
    return this.withLock(join(this.root, 'send-' + id), action, signal, false)
  }
  uploadPath(id: string, filename: string): { path: string; filename: string } {
    if (!isId(id)) throw new DraftError('草稿编号不合法')
    const safe = basename(filename).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').slice(0, 160).replace(/[. ]+$/, '') || 'attachment'
    return { path: join(this.root, 'draft-uploads', id, randomUUID() + '-' + safe), filename: safe }
  }
}
