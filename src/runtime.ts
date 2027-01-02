/** Live settings, account-pool ownership, and independent tool/web watch cursors. */
import { clampInt, mergeAccountDefaults, presetNamesIn, resolveEmailSettings, serializeAccountsYaml, type EmailConfig, type ResolvedEmailSettings } from './config.js'
import { messageOf } from './mail-client.js'
import { EmailService } from './mail-service.js'
import { EmailSettingsSchema, SETTINGS_NAMESPACE, toEmailConfig, toSettingsBase, validateSettingsValue, type EmailSettingsValue } from './settings.js'
import type { EmailWatchResult } from './types.js'
import { liveConfig } from './host-config.js'
import { createHash } from 'node:crypto'
import { DraftStore } from './draft-store.js'
import { OutgoingCoordinator, type OutgoingInput } from './outgoing-coordinator.js'
import { createMailInvocationBroker, readPreparedMail, type SendPermit } from './approval.js'
import { recentNetworkRecords, type NetworkRecord } from './network.js'
import type { AccountCapability, EmailReplyArgs, EmailSendResult } from './types.js'

export type EmailClient = Pick<EmailService,
  'list' | 'read' | 'mark' | 'search' | 'send' | 'sendPrepared' | 'reply' | 'prepareReply' | 'replyOptions' | 'folders' | 'downloadAttachment' | 'readInlineAttachment' | 'unseenUids' | 'fetchByUids' | 'startIdleSweep' | 'dispose' | 'watchApi' | 'previewTrash' | 'moveMessages' | 'createFolder' | 'deleteFolder' | 'renameFolder' | 'purgeFolder' | 'previewFolderMutation'> & Partial<Pick<EmailService, 'bindOutgoing' | 'dispatchOutgoing'>>

export interface EmailSettingsScope {
  get(): unknown
  namespace?: string
  config?: EmailConfig
}

export interface EmailRuntimeContext {
  settings: {
    register?(namespace: string, schema: unknown, options: {
      base: Partial<EmailSettingsValue>
      applies: 'live'
      validate(value: unknown): void
    }): EmailSettingsScope
    describe?(): Array<{ ns: string; user?: Partial<EmailSettingsValue> }>
  }
  fiber?: { entry?: { options: { id: string } } }
  effect(effect: () => () => void): unknown
  logger?: { warn?(message: string): void }
  get?: Parameters<typeof createMailInvocationBroker>[0]['get']
}

export interface EmailRuntime {
  readonly store: DraftStore
  readonly outgoing: OutgoingCoordinator
  readonly broker: ReturnType<typeof createMailInvocationBroker>
  identity(account: string): { accountIdentity: string; identityRevision: string }
  policyRevision(account: string): string
  capability(account: string): AccountCapability
  capabilities?(): ReadonlyMap<string, AccountCapability>
  observeCapability(account: string, identityRevision: string, direction: 'send' | 'receive', state: 'ready' | 'unavailable', reason?: string): void
  resetCapability(account: string): void
  networkFacts(account?: string): readonly NetworkRecord[]
  readonly settingsScope: EmailSettingsScope
  getSettingsValue(): EmailSettingsValue
  getEffectiveSettings(): ResolvedEmailSettings
  /** Listing is the sole operation where an unconfigured profile is valid. */
  getMailboxSettings?(): ResolvedEmailSettings | undefined
  getPool(): EmailClient
  watch(account: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult>
  dispose(): void
}

function fingerprintSettings(settings: ResolvedEmailSettings): string {
  return JSON.stringify({
    accounts: [...settings.accounts.entries()].map(([name, account]) => [name, account]),
    defaultAccount: settings.defaultAccount,
    sendApproval: settings.sendApproval,
    maxBodyChars: settings.maxBodyChars,
    downloadDir: settings.downloadDir,
    downloadDirExplicit: settings.downloadDirExplicit,
    maxAttachmentBytes: settings.maxAttachmentBytes,
    bodySearchFallback: settings.bodySearchFallback,
    bodySearchLimit: settings.bodySearchLimit,
    idleTimeoutMs: settings.idleTimeoutMs,
  })
}

/** Register live settings and own exactly one pool for their effective value. */
export function createEmailRuntime(
  ctx: EmailRuntimeContext,
  config: EmailConfig,
  createPool: (settings: ResolvedEmailSettings) => EmailClient = settings => new EmailService(settings),
  options: { store?: DraftStore } = {},
): EmailRuntime {
  config = liveConfig(config)
  const legacy = typeof ctx.settings.register === 'function'
  const namespace = legacy ? SETTINGS_NAMESPACE : ctx.fiber?.entry?.options.id ?? 'tool-email'
  const settingsScope: EmailSettingsScope = legacy ? ctx.settings.register!(SETTINGS_NAMESPACE, EmailSettingsSchema, {
    base: toSettingsBase(config),
    applies: 'live',
    // The provider dropdown offers the custom preset names beside the built-ins,
    // so validation must accept whatever the table in effect defines.
    validate: value => validateSettingsValue(value as EmailSettingsValue, presetNamesIn((value as EmailSettingsValue | undefined)?.serverPresets ?? config.serverPresets)),
  }) : {
    namespace,
    config,
    get: () => {
      let endpointDefaults = {}
      try {
        const settings = resolveEmailSettings({ ...config })
        const account = settings.accounts.get(settings.defaultAccount)
        if (account) endpointDefaults = { imap: account.imap, smtp: account.smtp }
      } catch { /* A fresh installation remains editable before credentials exist. */ }
      const shared = Object.fromEntries(['provider', 'user', 'password', 'apiKey', 'senderName', 'authUser', 'authPassword', 'clientId', 'clientSecret', 'oauthProvider', 'oauthFlow', 'sendTransport', 'graphLoginUser', 'graphWrite', 'authKind', 'imap', 'smtp', 'inboxFolder', 'saveSent', 'sentFolder']
        .filter(key => (config as any)[key] !== undefined).map(key => [key, (config as any)[key]]))
      const cards = config.accounts && Object.keys(config.accounts).length > 0
        ? Object.fromEntries(Object.entries(config.accounts).map(([key, account]) => {
            const projected = mergeAccountDefaults(shared, account)
            // Inherited OAuth settings must stay inherited when the form serializes the projected account.
            for (const field of ['oauthFlow', 'clientId', 'clientSecret', 'graphWrite'] as const) {
              if (!Object.hasOwn(account, field)) delete projected[field]
            }
            return [key, projected]
          }))
        : typeof config.user === 'string' && config.user !== '' ? { default: shared } : {}
      return EmailSettingsSchema({ ...toSettingsBase(config), ...endpointDefaults,
        accountsYaml: config.accountsYaml ?? serializeAccountsYaml(cards, config.defaultAccount),
        serverPresets: config.serverPresets ?? '',
      })
    },
  }
  const getSettingsValue = (): EmailSettingsValue => settingsScope.get() as EmailSettingsValue
  const effectiveConfig = (): EmailConfig => {
    // Form defaults must not overwrite row settings or provider presets.
    if (!legacy) return { ...config }
    const descriptor = (ctx.settings.describe?.() ?? []).find(row => row.ns === namespace)
    const value = getSettingsValue()
    // serverPresets is a *lookup source* for provider ids, not part of the
    // resolved config: it is handed to resolution here and never stored on the
    // result, so editing a preset no account references cannot change the pool
    // fingerprint. toEmailConfig deliberately drops the field, so it is re-added
    // from the scope value — which already merges the row's text with the user's.
    const presets = value.serverPresets
    return {
      ...config,
      ...toEmailConfig(value, descriptor?.user),
      // Preserve the explicit global network source until the settings projection is extended.
      ...((descriptor?.user as EmailConfig | undefined)?.network !== undefined ? { network: (descriptor!.user as EmailConfig).network } : {}),
      ...(typeof presets === 'string' ? { serverPresets: presets } : {}),
    }
  }
  const getEffectiveSettings = () => resolveEmailSettings(effectiveConfig())
  const getMailboxSettings = () => {
    const raw = effectiveConfig()
    // An untouched profile has no identities, named rows or connection data.
    // Keep partial credentials and malformed YAML on the normal validation path.
    const configured = Object.keys(raw.accounts ?? {}).length > 0 ||
      raw.accountsYaml?.split('\n').some(line => line.trim() && !line.trim().startsWith('#')) ||
      [raw.user, raw.provider, raw.defaultAccount, raw.password, raw.authUser, raw.authPassword,
        raw.apiKey, raw.clientId, raw.clientSecret, raw.imap?.host, raw.smtp?.host, raw.pop3?.host]
        .some(value => String(value ?? '').trim() !== '')
    return configured ? resolveEmailSettings(raw) : undefined
  }

  let pool: EmailClient | null = null
  let poolSettings: ResolvedEmailSettings | null = null
  let poolFingerprint = ''
  let disposed = false
  // Credential rotation can preserve a cursor, reassigning the alias cannot.
  const watchCursors = new Map<string, { account: string; uid: number; uidValidity: number }>()
  const watchQueues = new Map<string, Promise<EmailWatchResult>>()
  const mailboxIdentity = (settings: ResolvedEmailSettings | null, account: string) => {
    const cfg = settings?.accounts.get(account)
    return cfg && JSON.stringify([cfg.transport, cfg.user, cfg.authUser, cfg.imap.host, cfg.imap.port, cfg.imap.secure, cfg.ews?.url])
  }
  const getPool = (): EmailClient => {
    if (disposed) throw new Error('dsh-email 已卸载，不能继续使用邮箱连接池。')
    const effective = getEffectiveSettings()
    const fingerprint = fingerprintSettings(effective)
    if (pool === null || fingerprint !== poolFingerprint) {
      // Reuse this snapshot instead of reparsing the entire profile per account.
      const revisions = new Map([...effective.accounts.keys()].map(account =>
        [account, identityFor(account, effective).identityRevision]))
      const next = createPool(effective)
      try {
        next.bindOutgoing?.(outgoing, (account, direction, state, reason) => {
          const revision = revisions.get(account)
          if (revision && pool === next) observeCapability(account, revision, direction, state, reason)
        })
        next.startIdleSweep()
      } catch (error) {
        next.dispose()
        throw error
      }
      for (const [key, { account }] of watchCursors) {
        if (mailboxIdentity(poolSettings, account) !== mailboxIdentity(effective, account)) watchCursors.delete(key)
      }
      watchQueues.clear()
      const previous = pool
      pool = next
      poolSettings = effective
      poolFingerprint = fingerprint
      previous?.dispose()
    }
    // Rules change without disrupting an IMAP connection or watch cursor. The
    // pool reads this shared settings object at its SMTP submission boundary.
    if (poolSettings) {
      poolSettings.recipientPolicies = effective.recipientPolicies
      // Read-on-open is a per-read policy, so flipping the switch must not tear
      // down live connections: hand the new value to the pool in place.
      poolSettings.markReadOnOpen = effective.markReadOnOpen
    }
    return pool
  }

  const store = options.store ?? new DraftStore(undefined, () => effectiveConfig().maxDrafts)
  const observed = new Map<string, AccountCapability>()
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const identityFor = (account: string, settings: ResolvedEmailSettings) => {
    const cfg = settings.accounts.get(account)
    if (!cfg) throw new Error('Unknown email account')
    const principal = { account, transport: cfg.transport ?? 'imap', user: cfg.user, authUser: cfg.authUser, authKind: cfg.authKind,
      imap: cfg.imap, smtp: cfg.smtp, ews: cfg.ews, sendTransport: cfg.sendTransport ?? 'smtp', graphWrite: cfg.graphWrite, graphLoginUser: cfg.graphLoginUser?.trim().toLowerCase() || undefined, apiBase: cfg.apiBase, clientId: cfg.clientId, oauthProvider: cfg.oauthProvider }
    return { accountIdentity: digest(principal), identityRevision: digest({ principal, password: cfg.password, authPassword: cfg.authPassword, clientSecret: cfg.clientSecret, network: cfg.network }) }
  }
  const identity = (account: string) => identityFor(account, getEffectiveSettings())
  const policyRevision = (account: string, settings = getEffectiveSettings()) => digest({ account, config: settings.accounts.get(account)?.agentSendPolicy,
    mailMode: settings.accounts.get(account)?.mailMode, policy: settings.recipientPolicies?.get(account), sendApproval: settings.sendApproval,
    allowTrustedReply: settings.allowTrustedReply, roots: settings.allowedDirectories, max: settings.maxAttachmentBytes,
    self: [...settings.accounts].map(([name,cfg]) => [name,cfg.user]) })
  const capabilityFor = (account: string, settings: ResolvedEmailSettings): AccountCapability => {
    const current = identityFor(account, settings), cfg = settings.accounts.get(account)!, previous = observed.get(account)
    const value: AccountCapability = previous?.identityRevision === current.identityRevision ? previous : {
      identityRevision: current.identityRevision, receive: {state:'unknown'},
      send: { state: cfg.mailMode === 'receive-only' || !cfg.smtp.host && cfg.transport !== 'agentmail' && cfg.transport !== 'ews' && cfg.transport !== 'graph' ? 'receive-only' : 'unknown', source:'config' },
      bcc: cfg.transport === 'ews' ? 'unsupported' : cfg.transport === 'agentmail' ? 'unknown' : 'supported' }
    return { ...value, receive:{...value.receive}, send:{...value.send} }
  }
  const capability = (account: string) => capabilityFor(account, getEffectiveSettings())
  const capabilities = () => {
    const settings = getEffectiveSettings()
    return new Map([...settings.accounts.keys()].map(name => [name, capabilityFor(name, settings)]))
  }
  const observeCapability: EmailRuntime['observeCapability'] = (account, revision, direction, state, reason) => {
    const settings = getEffectiveSettings()
    if (!settings.accounts.has(account)) return
    const value = capabilityFor(account, settings), checkedAt = new Date().toISOString()
    if (revision !== value.identityRevision) return
    if (direction === 'send') value.send = {state, source:'observed', checkedAt, ...(reason ? {reason} : {})}
    else value.receive = {state, checkedAt, ...(reason ? {reason} : {})}
    observed.set(account,value)
  }
  const invocationSignals = new WeakMap<object,AbortSignal>()
  const permits = new WeakMap<SendPermit,string>()
  const freshReceipts = new WeakMap<SendPermit,EmailSendResult & {requestId:string}>()
  class ApplicationCoordinator extends OutgoingCoordinator {
    override async authorize(...args: Parameters<OutgoingCoordinator['authorize']>) {
      const permit = await super.authorize(...args)
      permits.set(permit,readPreparedMail(args[0]).snapshot.account)
      return permit
    }
    override async submit(...args: Parameters<OutgoingCoordinator['submit']>) {
      try {
        const outcome=await super.submit(...args), fresh=freshReceipts.get(args[1])
        if(!fresh || !outcome.receipt || fresh.requestId!==outcome.requestId || fresh.account!==outcome.account || fresh.messageId!==outcome.receipt.messageId) return outcome
        return {...outcome,receipt:{...outcome.receipt,response:fresh.response,...(fresh.sentCopy ? {sentCopy:{...fresh.sentCopy}} : {})}}
      } finally { freshReceipts.delete(args[1]);permits.delete(args[1]) }
    }
  }
  const outgoing = new ApplicationCoordinator({ store, settings:getEffectiveSettings, identity:(account) => identity(account),
    policyRevision, capability:(account,revision) => {const value=capability(account); if(value.identityRevision !== revision) throw Object.assign(new Error('Account changed'),{code:'AUTHORIZATION_REQUIRED'}); return value},
    resolveIntent:async raw => {
      const args = raw as EmailReplyArgs & Partial<OutgoingInput>
      if (args.uid === undefined) return args as OutgoingInput
      const built = await getPool().prepareReply(args.account,args.folder || '',args.uid,args.mode || 'reply',args.text || '',args.to || '',args.cc,invocationSignals.get(raw),{html:args.html,locale:args.locale,timeZone:args.timeZone})
      return { ...args, ...built, bcc:args.bcc, attachments:args.attachments } as OutgoingInput
    },
    dispatch:async (dispatch,permit,signal) => {
      const account=permits.get(permit)
      permits.delete(permit)
      const pool=getPool()
      if (!account || !pool.dispatchOutgoing) throw Object.assign(new Error('A current outgoing invocation is required'),{code:'AUTHORIZATION_REQUIRED'})
      return pool.dispatchOutgoing(account,dispatch,permit,signal,receipt=>{
        freshReceipts.set(permit,Object.freeze({...receipt,accepted:[...receipt.accepted],rejected:[...receipt.rejected],...(receipt.sentCopy?{sentCopy:Object.freeze({...receipt.sentCopy})}:{})}))
      })
    } })
  const broker = createMailInvocationBroker({get:name => ctx.get?.(name)},exec => {
    exec.signal?.throwIfAborted()
    if(exec.signal && exec.arguments && typeof exec.arguments==='object') invocationSignals.set(exec.arguments as object,exec.signal)
    const cwd=(exec.agent as {session?:{header?:{cwd?:string}}})?.session?.header?.cwd
    return outgoing.plan(exec.arguments as object,typeof cwd === 'string' && cwd.trim() ? cwd : undefined)
  })

  // Tool and browser watches share the implementation but never consume each
  // other's cursor. The first call per scope/account/folder seeds a baseline.
  const watch = async (account: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult> => {
    signal?.throwIfAborted()
    const capped = clampInt(limit, 20, 1, 100)
    const client = getPool()
    const checkCurrent = (delivering = false) => {
      signal?.throwIfAborted()
      // Settings can change without another caller having used getPool yet.
      // Revalidate before disclosing new messages, not on empty polls.
      if (disposed || client !== pool || (delivering && getPool() !== client)) throw new Error('邮箱配置已改变或关闭，请重试 / Mailbox changed or closed')
    }
    const apiWatch = await client.watchApi?.(account, folder, capped, scope, signal)
    checkCurrent(!!apiWatch?.newCount)
    if (apiWatch) return apiWatch

    const settings = poolSettings!
    const name = account?.trim() || settings.defaultAccount
    const path = folder || settings.accounts.get(name)?.inboxFolder || 'INBOX'
    const key = JSON.stringify([scope, name, path.toUpperCase() === 'INBOX' ? 'INBOX' : path])
    // Serialize the whole SEARCH → FETCH → commit. Individual IMAP commands
    // are already serialized, but can interleave between tabs.
    const poll = async (): Promise<EmailWatchResult> => {
      checkCurrent()
      const index = await client.unseenUids(account, folder, signal)
      checkCurrent()
      const stored = watchCursors.get(key)
      const uidValidity = index.uidValidity || 0
      const reset = !!stored?.uidValidity && !!uidValidity && stored.uidValidity !== uidValidity
      const isFirst = !stored || reset
      let batch: number[] = []
      if (!isFirst) {
        // The index is newest first. Find the oldest fresh UID without
        // allocating another full unread list, then take at most 'capped'.
        let lo = 0, hi = index.uids.length
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2)
          if (index.uids[mid] > stored.uid) lo = mid + 1
          else hi = mid
        }
        batch = index.uids.slice(Math.max(0, lo - capped), lo)
      }
      const messages = batch.length
        ? await client.fetchByUids(account, folder, batch, signal, uidValidity)
        : []
      checkCurrent(messages.length > 0)
      if (isFirst || batch.length) {
        watchCursors.set(key, { account: name, uid: isFirst ? (index.uids[0] ?? 0) : batch[0], uidValidity })
      }
      return {
        account: index.account, folder: index.folder, firstRun: !stored,
        ...(reset ? { reset: true } : {}),
        newCount: messages.length, messages, totalUnread: index.count,
      }
    }
    const previous = watchQueues.get(key)
    const task = previous ? previous.then(poll, poll) : poll()
    watchQueues.set(key, task)
    const cleanup = () => { if (watchQueues.get(key) === task) watchQueues.delete(key) }
    void task.then(cleanup, cleanup)
    if (!signal) return task
    // Reject a cancelled caller immediately while preserving FIFO order.
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      task.then(
        result => { signal.removeEventListener('abort', abort); resolve(result) },
        error => { signal.removeEventListener('abort', abort); reject(error) },
      )
      if (signal.aborted) abort()
    })
  }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pool?.dispose()
    pool = null
    poolFingerprint = ''
    poolSettings = null
    watchCursors.clear()
    watchQueues.clear()
    observed.clear()
  }

  // Missing credentials never prevent plugin registration. Account tools and
  // email_health provide the configuration details when invoked.
  try {
    getPool()
  } catch (error) {
    ctx.logger?.warn?.('[dsh-email] ' + messageOf(error, '未配置邮箱账号'))
  }
  ctx.effect(() => dispose)
  return { store, outgoing, broker, identity, policyRevision, capability, capabilities, observeCapability, resetCapability:account => { observed.delete(account) }, networkFacts:recentNetworkRecords, settingsScope, getSettingsValue, getEffectiveSettings, getMailboxSettings, getPool, watch, dispose }
}
