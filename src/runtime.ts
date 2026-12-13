/** Live settings, account-pool ownership, and independent tool/web watch cursors. */
import { clampInt, mergeAccountDefaults, presetNamesIn, resolveEmailSettings, serializeAccountsYaml, type EmailConfig, type ResolvedEmailSettings } from './config.js'
import { messageOf } from './mail-client.js'
import { EmailService } from './mail-service.js'
import { EmailSettingsSchema, SETTINGS_NAMESPACE, toEmailConfig, toSettingsBase, validateSettingsValue, type EmailSettingsValue } from './settings.js'
import type { EmailWatchResult } from './types.js'
import { liveConfig } from './host-config.js'

export type EmailClient = Pick<EmailService,
  'list' | 'read' | 'mark' | 'search' | 'send' | 'sendPrepared' | 'reply' | 'prepareReply' | 'replyOptions' | 'folders' | 'downloadAttachment' | 'readInlineAttachment' | 'unseenUids' | 'fetchByUids' | 'startIdleSweep' | 'dispose' | 'watchApi' | 'previewTrash' | 'moveMessages' | 'createFolder' | 'deleteFolder' | 'renameFolder' | 'purgeFolder' | 'previewFolderMutation'>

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
}

export interface EmailRuntime {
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
      const shared = Object.fromEntries(['provider', 'user', 'password', 'apiKey', 'senderName', 'authUser', 'authPassword', 'clientId', 'clientSecret', 'oauthProvider', 'oauthFlow', 'authKind', 'imap', 'smtp', 'inboxFolder', 'saveSent', 'sentFolder']
        .filter(key => (config as any)[key] !== undefined).map(key => [key, (config as any)[key]]))
      const cards = config.accounts && Object.keys(config.accounts).length > 0
        ? Object.fromEntries(Object.entries(config.accounts).map(([key, account]) => {
            const projected = mergeAccountDefaults(shared, account)
            // Inherited OAuth settings must stay inherited when the form serializes the projected account.
            for (const field of ['oauthFlow', 'clientId', 'clientSecret'] as const) {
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
  const getPool = (): EmailClient => {
    if (disposed) throw new Error('dsh-email 已卸载，不能继续使用邮箱连接池。')
    const effective = getEffectiveSettings()
    const fingerprint = fingerprintSettings(effective)
    if (pool === null || fingerprint !== poolFingerprint) {
      pool?.dispose()
      pool = createPool(effective)
      poolSettings = effective
      pool.startIdleSweep()
      poolFingerprint = fingerprint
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

  // Tool and browser watches share the implementation but never consume each
  // other's cursor. The first call per scope/account/folder seeds a baseline.
  const watchCursors = new Map<string, { uid: number; uidValidity: number }>()
  const watch = async (account: string, folder: string, limit: number, scope: string, signal?: AbortSignal): Promise<EmailWatchResult> => {
    const capped = clampInt(limit, 20, 1, 100)
    const pool = getPool()
    // 先只 SEARCH UNSEEN 拿 uid 列表与 totalUnread，再只为本轮要报告的最旧
    // limit 封取信封：网页弹窗每 30 秒轮询一次，不能因为未读多就整批 FETCH。
    const apiWatch = await pool.watchApi?.(account, folder, capped, scope, signal)
    if (apiWatch) return apiWatch
    const index = await pool.unseenUids(account, folder, signal)
    const key = scope + '\u0000' + index.account + '\u0000' + index.folder
    const stored = watchCursors.get(key)
    const uidValidity = typeof index.uidValidity === 'number' ? index.uidValidity : 0
    // A UIDVALIDITY change renumbers every message in the mailbox: keeping the
    // old cursor would either report the whole folder as new or miss everything
    // that renumbered below it. Re-seed the baseline instead and say so.
    const reset = stored !== undefined && stored.uidValidity !== 0 && uidValidity !== 0 && stored.uidValidity !== uidValidity
    const isFirst = stored === undefined || reset
    const cursor = stored === undefined || reset ? 0 : stored.uid
    const fresh = isFirst ? [] : index.uids.filter(uid => uid > cursor)
    // 后续每次只返回 fresh 中最旧的 limit 条，游标也只推进到这批的最大 uid：
    // 窗口里更旧的新邮件留给下一轮，不能因为本次只返回 limit 条就被永久跳过。
    const batch = fresh.slice(Math.max(0, fresh.length - capped))
    const messages = batch.length > 0 ? await pool.fetchByUids(account, folder, batch, signal) : []
    if (isFirst) {
      // 首次调用（或 UIDVALIDITY 重建）只落基线：游标取窗口最新一封，旧邮件不算新邮件。
      watchCursors.set(key, {
        uid: index.uids.length > 0 ? index.uids[0] : 0,
        uidValidity,
      })
    } else if (batch.length > 0) {
      watchCursors.set(key, { uid: Math.max(...batch), uidValidity })
    }
    return {
      account: index.account,
      folder: index.folder,
      firstRun: stored === undefined,
      ...(reset ? { reset: true } : {}),
      newCount: messages.length,
      messages,
      totalUnread: index.count,
    }
  }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    pool?.dispose()
    pool = null
    poolFingerprint = ''
    watchCursors.clear()
  }

  // Missing credentials never prevent plugin registration. Account tools and
  // email_health provide the configuration details when invoked.
  try {
    getPool()
  } catch (error) {
    ctx.logger?.warn?.('[dsh-email] ' + messageOf(error, '未配置邮箱账号'))
  }
  ctx.effect(() => dispose)
  return { settingsScope, getSettingsValue, getEffectiveSettings, getMailboxSettings, getPool, watch, dispose }
}
