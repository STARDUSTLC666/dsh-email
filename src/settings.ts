import z from 'schemastery'
import { normalizeGraphLoginUser, ENDPOINT_DEFAULTS, MAX_ATTACHMENT_BYTES, MAX_DRAFTS, normalizeDraftLimit, mailHostProblem, MIN_ATTACHMENT_BYTES, normalizeAttachmentLimit, normalizeSettingsEndpoint, PROVIDER_NAMES, splitMailHost, type EmailConfig } from './config.js'
import { posix, win32 } from 'node:path'
import type { NetworkPreference } from './network.js'
import type { AgentSendPolicy } from './types.js'
import { parseAgentSendPolicy, parseRecipientPolicies } from './recipient-policy.js'
import { normalizeMailConsumers } from './mail-consumers.js'

/** Optional collections must not materialize schema's built-in empty default. */
const optional = (schema: z): z => { delete schema.meta.default; return schema }

export const UI_LOCALES = ['auto', 'zh', 'en'] as const

/** A workbench interface language choice: `auto` follows host locale or the legacy Chinese fallback. */
export type UiLocale = (typeof UI_LOCALES)[number]

/** Settings-document namespace this plugin owns (editable from the Web settings page). */
export const SETTINGS_NAMESPACE = 'dsh-email'

/**
 * The settings-page shape: the single default account plus shared policy.
 * The form edits the default/shorthand account; its advanced YAML area
 * edits named accounts through accountsYaml.
 */
export const EmailSettingsSchema: z = z.object({
  receiveProtocol: z.union(['imap', 'pop3']).default('imap'),
  pop3: z.object({ host: z.string().default(''), port: z.number().default(995), secure: z.boolean().default(true) }),
  provider: z.string().default(''),
  user: z.string().default(''),
  password: z.string().role('secret').default(''),
  inboxFolder: z.string().default('INBOX'),
  saveSent: z.boolean(),
  sentFolder: z.string(),
  sendApproval: z.boolean().default(true),
  allowTrustedReply: z.boolean().default(false),
  replyLocale: z.string().default('auto'),
  // `auto` follows the host locale; if no usable host locale exists, the client
  // keeps the legacy Chinese fallback.
  uiLocale: z.union(['auto', 'zh', 'en']).default('auto'),
  replyTimeZone: z.string().default(''),
  newMailPopup: z.boolean().default(true),
  markReadOnOpen: z.boolean().default(true),
  trustedRecipientsYaml: z.string().default(''),
  maxBodyChars: z.number().default(20000),
  maxAttachmentBytes: z.number(),
  maxDrafts: z.number().min(1).max(MAX_DRAFTS).step(1),
  downloadDir: z.string().default(''),
  accountsYaml: z.string().role('secret').default(''),
  consumers: z.array(z.object({
    id: z.string(), account: z.string(), folder: z.string().default('INBOX'),
    senders: z.array(z.string()).default([]), subject: z.string().default(''), enabled: z.boolean().default(true),
  })),
  consumerPollSeconds: z.number().min(30).max(3600),
  // Reusable IMAP/SMTP endpoints for the account cards. No credentials, so no
  // role('secret') — and deliberately not projected into EmailConfig, or
  // editing a preset would change the pool fingerprint and drop live sessions.
  serverPresets: z.string().default(''),
  imap: z.object({
    host: z.string().default(''),
    port: z.number().default(ENDPOINT_DEFAULTS.imap.port),
    secure: z.boolean().default(ENDPOINT_DEFAULTS.imap.secure),
  }),
  smtp: z.object({
    host: z.string().default(''),
    port: z.number().default(ENDPOINT_DEFAULTS.smtp.port),
    secure: z.boolean().default(ENDPOINT_DEFAULTS.smtp.secure),
  }),
  // One proxy for both endpoints: a machine either routes its traffic or not.
  // Empty means「直连」, with the conventional HTTPS_PROXY / ALL_PROXY variables
  // still honoured as a fallback.
  proxy: z.string().role('secret').default(''),
  network: optional(z.object({ mode: z.union(['direct', 'proxy', 'auto']), proxyUrl: z.string().role('secret') })),
  agentSendPolicy: optional(z.object({ mode: z.union(['approval', 'exact-address', 'self-only']).required(), addresses: optional(z.array(z.string())) })),
  mailMode: z.union(['send-receive', 'receive-only']),
  sendTransport: z.union(['smtp','graph']),
  graphLoginUser: z.string(),
  graphWrite: z.boolean(),
  allowedDirectories: optional(z.array(z.string())),
})

export interface EmailSettingsValue {
  receiveProtocol?: 'imap' | 'pop3'
  pop3?: { host: string; port: number; secure: boolean }
  provider: string
  user: string
  password: string
  inboxFolder: string
  saveSent?: boolean
  sentFolder?: string
  sendApproval: boolean
  allowTrustedReply?: boolean
  replyLocale?: string
  uiLocale?: UiLocale
  replyTimeZone?: string
  newMailPopup?: boolean
  markReadOnOpen?: boolean
  trustedRecipientsYaml?: string
  maxBodyChars: number
  maxAttachmentBytes?: number
  maxDrafts?: number
  downloadDir: string
  accountsYaml: string
  consumers?: Array<{ id: string; account: string; folder?: string; senders?: string[]; subject?: string; enabled?: boolean }>
  consumerPollSeconds?: number
  serverPresets?: string
  imap: { host: string; port: number; secure: boolean }
  smtp: { host: string; port: number; secure: boolean }
  proxy?: string
  network?: NetworkPreference
  agentSendPolicy?: AgentSendPolicy
  mailMode?: 'send-receive' | 'receive-only'
  sendTransport?: 'smtp' | 'graph'
  graphLoginUser?: string
  graphWrite?: boolean
  allowedDirectories?: string[]
}

/** Project the row config (cordis.patch.yml) into the settings-schema base shape. */
export function toSettingsBase(config: EmailConfig): Partial<EmailSettingsValue> {
  return {
    ...(config.receiveProtocol !== undefined ? { receiveProtocol: config.receiveProtocol } : {}),
    ...(config.pop3 !== undefined ? { pop3: { host: config.pop3.host ?? '', port: config.pop3.port ?? 995, secure: config.pop3.secure ?? true } } : {}),
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.user !== undefined && config.user !== '' ? { user: config.user } : {}),
    ...(config.password !== undefined && config.password !== '' ? { password: config.password } : {}),
    ...(config.inboxFolder !== undefined && config.inboxFolder !== '' ? { inboxFolder: config.inboxFolder } : {}),
    ...(config.saveSent !== undefined ? { saveSent: config.saveSent } : {}),
    ...(config.sentFolder !== undefined ? { sentFolder: config.sentFolder } : {}),
    ...(config.sendApproval !== undefined ? { sendApproval: config.sendApproval } : {}),
    ...(config.allowTrustedReply !== undefined ? { allowTrustedReply: config.allowTrustedReply } : {}),
    ...(config.replyLocale !== undefined ? { replyLocale: config.replyLocale } : {}),
    ...(config.uiLocale !== undefined ? { uiLocale: config.uiLocale } : {}),
    ...(config.replyTimeZone !== undefined ? { replyTimeZone: config.replyTimeZone } : {}),
    ...(config.newMailPopup !== undefined ? { newMailPopup: config.newMailPopup } : {}),
    ...(config.markReadOnOpen !== undefined ? { markReadOnOpen: config.markReadOnOpen } : {}),
    ...(config.trustedRecipientsYaml !== undefined ? { trustedRecipientsYaml: config.trustedRecipientsYaml } : {}),
    ...(config.maxBodyChars !== undefined ? { maxBodyChars: config.maxBodyChars } : {}),
    ...(config.maxDrafts !== undefined ? { maxDrafts: normalizeDraftLimit(config.maxDrafts) } : {}),
    ...(config.maxAttachmentBytes !== undefined ? { maxAttachmentBytes: normalizeAttachmentLimit(config.maxAttachmentBytes) } : {}),
    ...(config.consumers !== undefined ? { consumers: config.consumers.map(consumer => ({ ...consumer })) } : {}),
    ...(config.consumerPollSeconds !== undefined ? { consumerPollSeconds: config.consumerPollSeconds } : {}),
    ...(config.downloadDir !== undefined && config.downloadDir !== '' ? { downloadDir: config.downloadDir } : {}),
    ...(config.serverPresets !== undefined && config.serverPresets !== '' ? { serverPresets: config.serverPresets } : {}),
    ...(config.imap !== undefined ? {
      imap: {
        host: config.imap.host ?? '',
        port: config.imap.port ?? ENDPOINT_DEFAULTS.imap.port,
        secure: config.imap.secure ?? ENDPOINT_DEFAULTS.imap.secure,
      },
    } : {}),
    ...(config.smtp !== undefined ? {
      smtp: {
        host: config.smtp.host ?? '',
        port: config.smtp.port ?? ENDPOINT_DEFAULTS.smtp.port,
        secure: config.smtp.secure ?? ENDPOINT_DEFAULTS.smtp.secure,
      },
    } : {}),
    ...(config.proxy !== undefined ? { proxy: config.proxy } : {}),
    ...(config.network !== undefined ? { network: { ...config.network } } : {}),
    ...(config.agentSendPolicy !== undefined ? { agentSendPolicy: parseAgentSendPolicy(config.agentSendPolicy) } : {}),
    ...(config.mailMode !== undefined ? { mailMode: config.mailMode } : {}),
    ...(config.sendTransport !== undefined ? { sendTransport: config.sendTransport } : {}),
    ...(config.graphWrite !== undefined ? { graphWrite: config.graphWrite } : {}),
    ...(config.graphLoginUser !== undefined ? { graphLoginUser: config.graphLoginUser } : {}),
    ...(config.allowedDirectories !== undefined ? { allowedDirectories: [...config.allowedDirectories] } : {}),
  }
}

/** True for a field the draft really carries: absent, undefined and null all mean 「未设置」. */
function isSet<T>(field: T | null | undefined): field is T {
  return field !== undefined && field !== null
}

/**
 * The port an endpoint object carries, or undefined when the endpoint is absent
 * or carries no port key.
 */
function endpointPort(endpoint: unknown): unknown {
  if (endpoint === null || typeof endpoint !== 'object' || Array.isArray(endpoint)) return undefined
  return (endpoint as { port?: unknown }).port
}

/**
 * Is this port outside 1-65535? A missing port is not a violation (「未设置」),
 * but anything present is compared loosely — exactly the `<`/`>` coercion the
 * previous `value.imap.port < 1` used, so a numeric string is still judged
 * rather than waved through.
 */
function portOutOfRange(port: unknown): boolean {
  if (!isSet(port)) return false
  const n = port as number
  return n < 1 || n > 65535
}

/**
 * Project a settings value back into EmailConfig shape.
 *
 * `user` is the raw stored user section: only fields the user actually set
 * are projected, so schema defaults never shadow the row config or the
 * provider presets (choosing outlook must NOT force smtp port 465 over the
 * preset's 587). Pass `null` to project every field (draft paths).
 *
 * The value may also be *partial*: the settings page posts a draft, and the card
 * editor posts its own control bundle, from which JSON.stringify drops every key
 * it does not model — `provider` above all. A field the draft does not carry
 * means 「未设置」 and must be left out entirely: assigning `out.provider =
 * undefined` is NOT the same as omitting it, because an own key holding undefined
 * still wins in `{ ...rowConfig, ...toEmailConfig(value, null) }` and would erase
 * the row's provider (that produced 「未知的邮件服务商 undefined」 on a card whose
 * provider was plainly selected). Same normalization as toSettingsBase.
 */
export function toEmailConfig(value: EmailSettingsValue, user?: Partial<EmailSettingsValue> | null): EmailConfig {
  const draft = (value ?? {}) as Partial<EmailSettingsValue>
  const has = (key: keyof EmailSettingsValue): boolean => user === null || user?.[key] !== undefined
  const out: EmailConfig = {}
  const set = <K extends keyof EmailConfig>(key: K, field: EmailConfig[K] | null | undefined): void => {
    if (isSet(field)) out[key] = field
  }
  // provider is the one field where '' is a *value* rather than an absence: the
  // settings page uses it for 「自定义服务器」, so it must still clear the row
  // provider even though every other unset field is now omitted.
  if (has('provider') && isSet(draft.provider)) {
    out.provider = draft.provider === '' ? undefined : draft.provider as EmailConfig['provider']
  }
  if (has('user')) set('user', draft.user)
  if (has('receiveProtocol')) set('receiveProtocol', draft.receiveProtocol)
  if (has('pop3') && draft.pop3) out.pop3 = { ...draft.pop3 }
  if (has('password')) set('password', draft.password)
  if (has('inboxFolder')) set('inboxFolder', draft.inboxFolder)
  if (has('saveSent')) set('saveSent', draft.saveSent)
  if (has('sentFolder')) set('sentFolder', draft.sentFolder)
  if (has('sendApproval')) set('sendApproval', draft.sendApproval)
  if (has('allowTrustedReply')) set('allowTrustedReply', draft.allowTrustedReply)
  if (has('replyLocale')) set('replyLocale', draft.replyLocale)
  // uiLocale is global UI state; do not project it into a resolved mail account.
  if (has('replyTimeZone')) set('replyTimeZone', draft.replyTimeZone)
  if (has('markReadOnOpen')) set('markReadOnOpen', draft.markReadOnOpen)
  if (has('trustedRecipientsYaml')) set('trustedRecipientsYaml', draft.trustedRecipientsYaml)
  if (has('maxBodyChars')) set('maxBodyChars', draft.maxBodyChars)
  if (has('maxDrafts')) set('maxDrafts', draft.maxDrafts)
  if (has('maxAttachmentBytes')) set('maxAttachmentBytes', draft.maxAttachmentBytes)
  if (has('consumers')) set('consumers', draft.consumers)
  if (has('consumerPollSeconds')) set('consumerPollSeconds', draft.consumerPollSeconds)
  if (has('downloadDir')) set('downloadDir', draft.downloadDir)
  if (has('accountsYaml')) set('accountsYaml', draft.accountsYaml)
  if (has('proxy')) set('proxy', draft.proxy)
  if (has('network') && draft.network !== undefined) out.network = normalizeSettingsNetwork(draft.network)
  if (has('agentSendPolicy') && draft.agentSendPolicy !== undefined) out.agentSendPolicy = parseAgentSendPolicy(draft.agentSendPolicy)
  if (has('mailMode')) set('mailMode', draft.mailMode)
  if (has('sendTransport')) set('sendTransport', draft.sendTransport)
  if (has('graphWrite')) set('graphWrite', draft.graphWrite)
  if (has('graphLoginUser')) set('graphLoginUser', draft.graphLoginUser)
  if (has('allowedDirectories') && draft.allowedDirectories !== undefined) out.allowedDirectories = normalizeAllowedDirectories(draft.allowedDirectories)
  // serverPresets is intentionally NOT projected: it is UI-side metadata that
  // resolution never reads, and projecting it would put it into the resolved
  // fingerprint, so saving a preset would dispose every live IMAP connection.
  // Only a persisted blank host signals a placeholder. A schema-added blank
  // host must not erase an explicit port-only override from the raw document.
  const imapValue = user?.imap?.host !== undefined && draft.imap ? normalizeSettingsEndpoint(draft.imap, 'imap') : draft.imap
  const imapKeys = user === null ? imapValue : user?.imap
  if (isSet(imapKeys) && isSet(imapValue)) {
    const imap: NonNullable<EmailConfig['imap']> = {}
    // Empty host means "use the provider preset" — never project it, or the
    // preset gets shadowed by '' (issues #3 / #6).
    if (isSet(imapKeys.host) && isSet(imapValue.host) && imapValue.host !== '') imap.host = imapValue.host
    if (isSet(imapKeys.port) && isSet(imapValue.port)) imap.port = imapValue.port
    if (isSet(imapKeys.secure) && isSet(imapValue.secure)) imap.secure = imapValue.secure
    // An empty endpoint must not erase the row's configured server during merge.
    if (Object.keys(imap).length > 0) out.imap = imap
  }
  const smtpValue = user?.smtp?.host !== undefined && draft.smtp ? normalizeSettingsEndpoint(draft.smtp, 'smtp') : draft.smtp
  const smtpKeys = user === null ? smtpValue : user?.smtp
  if (isSet(smtpKeys) && isSet(smtpValue)) {
    const smtp: NonNullable<EmailConfig['smtp']> = {}
    if (isSet(smtpKeys.host) && isSet(smtpValue.host) && smtpValue.host !== '') smtp.host = smtpValue.host
    if (isSet(smtpKeys.port) && isSet(smtpValue.port)) smtp.port = smtpValue.port
    if (isSet(smtpKeys.secure) && isSet(smtpValue.secure)) smtp.secure = smtpValue.secure
    if (Object.keys(smtp).length > 0) out.smtp = smtp
  }
  return out
}

/**
 * Render a rejected value for an error message. The old code concatenated the
 * raw value into the sentence, which turned an absent field into the baffling
 * 「未知的邮件服务商undefined」 — a JSON form at least admits that no value was
 * there.
 */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return '"' + value + '"'
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Gentle write-path validation: structural mistakes fail loudly, but an
 * incomplete account is allowed (tools report the actionable hint at call
 * time, so an unconfigured install never breaks boot).
 *
 * The value may be partial — the web route validates whatever the page posted,
 * and the card editor's own POST never carries the form fields. 「Missing」 is
 * 「未设置」 for every one of them, exactly as toEmailConfig projects them, so a
 * partial draft is validated only for the fields it actually has.
 *
 * `extraProviders` are the custom preset names in effect: the settings page's
 * provider dropdown offers them beside the 8 built-ins, so a value naming one
 * is a legal choice, not an unknown provider.
 */
/** Shape validation deliberately leaves unused proxy URLs unparsed. */
export function normalizeSettingsNetwork(value: unknown): NetworkPreference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('network must be an object')
  const raw = value as Record<string, unknown>
  if (Object.keys(raw).some(key => !['mode', 'proxyUrl'].includes(key)) || raw.mode !== undefined && !['direct', 'proxy', 'auto'].includes(raw.mode as string)) throw new Error('Invalid network mode')
  if (raw.proxyUrl !== undefined && (typeof raw.proxyUrl !== 'string' || raw.proxyUrl.length > 4096 || /[\u0000-\u001f\u007f]/.test(raw.proxyUrl))) throw new Error('Invalid proxy address; credentials are hidden')
  return { ...(raw.mode !== undefined ? { mode: raw.mode as NetworkPreference['mode'] } : {}), ...(typeof raw.proxyUrl === 'string' ? { proxyUrl: raw.proxyUrl.trim() } : {}) }
}

function normalizeAllowedDirectories(value: unknown): string[] {
  // Windows roots need a drive or UNC share; POSIX roots remain valid on POSIX.
  const absolute = (path: string) => {
    const filesystemPath = path.replace(/\//g, '\\')
      .replace(/^\\\\\?\\([a-z]:\\)/i, '$1')
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    const root = win32.parse(filesystemPath).root
    const [server, share] = root.slice(2).split(/\\+/)
    return (process.platform !== 'win32' && posix.isAbsolute(path)) || /^[a-z]:\\$/i.test(root)
      || (root.startsWith('\\\\') && Boolean(server && share) && !['.', '..', '?'].includes(server) && !['.', '..'].includes(share))
  }
  if (!Array.isArray(value) || value.length > 100 || value.some(path => typeof path !== 'string' || !path.trim() || path.length > 4096 || /[\u0000-\u001f\u007f]/.test(path) || !absolute(path.trim()))) throw new Error('allowedDirectories must contain at most 100 absolute paths')
  return [...new Set((value as string[]).map(path => path.trim()))]
}

export function validateSettingsValue(value: EmailSettingsValue, extraProviders: readonly string[] = []): void {
  const draft = (value ?? {}) as Partial<EmailSettingsValue>
  normalizeGraphLoginUser(draft.graphLoginUser)
  if (draft.graphWrite !== undefined && typeof draft.graphWrite !== 'boolean') throw new Error('Invalid graphWrite')
  if (draft.network !== undefined) normalizeSettingsNetwork(draft.network)
  if (draft.agentSendPolicy !== undefined) parseAgentSendPolicy(draft.agentSendPolicy)
  if (draft.sendTransport !== undefined && !['smtp','graph'].includes(draft.sendTransport)) throw new Error('Invalid sendTransport')
  if (draft.mailMode !== undefined && !['send-receive', 'receive-only'].includes(draft.mailMode)) throw new Error('Invalid mailMode')
  if (draft.allowedDirectories !== undefined) normalizeAllowedDirectories(draft.allowedDirectories)
  if (draft.saveSent !== undefined && typeof draft.saveSent !== 'boolean') throw new Error('saveSent must be a boolean')
  if (draft.sentFolder !== undefined && (typeof draft.sentFolder !== 'string' || /[\r\n\0]/.test(draft.sentFolder) || draft.sentFolder.length > 1024)) throw new Error('Invalid sentFolder')
  if(draft.allowTrustedReply!==undefined&&typeof draft.allowTrustedReply!=='boolean')throw new Error('可信回复免审开关必须为布尔值')
  if(draft.replyLocale!==undefined&&(typeof draft.replyLocale!=='string'||!/^(?:auto|(?:zh|en|fr)(?:-[a-z0-9]{1,8})*)$/i.test(draft.replyLocale)))throw new Error('回复引用语言请选择 auto、zh、en 或 fr')
  if(draft.uiLocale!==undefined&&(typeof draft.uiLocale!=='string'||!UI_LOCALES.includes(draft.uiLocale as UiLocale)))throw new Error('界面语言请选择 auto、zh 或 en')
  if(draft.replyTimeZone!==undefined){if(typeof draft.replyTimeZone!=='string')throw new Error('时区必须为文本');if(draft.replyTimeZone.trim())try{new Intl.DateTimeFormat('en',{timeZone:draft.replyTimeZone.trim()})}catch{throw new Error('引用日期时区无效，请填写 Asia/Shanghai、Europe/Paris 等 IANA 时区')}}
  if (draft.receiveProtocol !== undefined && !['imap', 'pop3'].includes(draft.receiveProtocol)) throw new Error('收信协议只能是 IMAP 或 POP3')
  if (portOutOfRange(endpointPort(draft.pop3))) throw new Error('POP3 端口必须在 1-65535 之间')
  if (draft.newMailPopup !== undefined && typeof draft.newMailPopup !== 'boolean') {
    throw new Error('新邮件弹窗开关必须为布尔值')
  }
  if (draft.markReadOnOpen !== undefined && typeof draft.markReadOnOpen !== 'boolean') {
    throw new Error('打开邮件标记已读开关必须为布尔值')
  }
  if (draft.trustedRecipientsYaml !== undefined) {
    if (typeof draft.trustedRecipientsYaml !== 'string') throw new Error('可信收件人规则必须为文本')
    parseRecipientPolicies(draft.trustedRecipientsYaml)
  }
  if (draft.consumers !== undefined) normalizeMailConsumers(draft.consumers)
  if (draft.consumerPollSeconds !== undefined && (!Number.isInteger(draft.consumerPollSeconds) || draft.consumerPollSeconds < 30 || draft.consumerPollSeconds > 3600)) {
    throw new Error('consumerPollSeconds must be between 30 and 3600')
  }
  const provider = draft.provider
  // The top-level form has no field for the EWS server address.
  if (provider === 'exchange' && !extraProviders.includes(provider)) throw new Error('Exchange 账号请在账号卡片里添加（需要填写 Exchange 服务器地址） / Add Exchange accounts as an account card; they need the Exchange server address')
  if (isSet(provider) && provider !== '' && !['agentmail', 'agentmail-eu', 'exchange-graph', ...PROVIDER_NAMES].includes(provider) && !extraProviders.includes(provider)) {
    const names = [...PROVIDER_NAMES, ...extraProviders]
    throw new Error('未知的邮箱服务商 ' + describeValue(provider) + '，可选：' + names.join('/') + '（或留空手填 IMAP/SMTP 主机）')
  }
  const imapPort = endpointPort(draft.imap)
  if (portOutOfRange(imapPort)) {
    throw new Error('IMAP 端口必须在 1-65535 之间，收到 ' + describeValue(imapPort))
  }
  const smtpPort = endpointPort(draft.smtp)
  if (portOutOfRange(smtpPort)) {
    throw new Error('SMTP 端口必须在 1-65535 之间，收到 ' + describeValue(smtpPort))
  }
  // A host field may carry a pasted URL (resolution strips the wrapper), but a
  // genuinely unusable value must fail here with the field's name instead of a
  // DNS error at connection time.
  for (const [label, endpoint] of [['IMAP', draft.imap], ['SMTP', draft.smtp], ['POP3', draft.pop3]] as const) {
    if (endpoint === undefined || endpoint === null) continue
    const rawHost = (endpoint as { host?: unknown }).host
    if (rawHost === undefined) continue
    if (typeof rawHost !== 'string') throw new Error(label + ' 主机地址无效')
    const { host } = splitMailHost(rawHost)
    if (host === '') continue
    const problem = mailHostProblem(host)
    if (problem !== undefined) throw new Error(label + ' 主机地址无效（' + problem + '）；只填服务器地址，例如 mail.example.com')
  }
  if (isSet(draft.maxBodyChars) && (draft.maxBodyChars < 1000 || draft.maxBodyChars > 200000)) {
    throw new Error('正文截断上限必须在 1000-200000 之间，收到 ' + describeValue(draft.maxBodyChars))
  }
  const draftLimit = draft.maxDrafts
  if (draftLimit !== undefined && (!Number.isSafeInteger(draftLimit) || draftLimit < 1 || draftLimit > MAX_DRAFTS)) {
    throw new Error('草稿数量上限必须是 1 到 ' + MAX_DRAFTS + ' 之间的整数 / The draft limit must be a whole number from 1 to ' + MAX_DRAFTS + '.')
  }
  const attachmentLimit = draft.maxAttachmentBytes
  if (attachmentLimit !== undefined && (!Number.isSafeInteger(attachmentLimit) || attachmentLimit < MIN_ATTACHMENT_BYTES || attachmentLimit > MAX_ATTACHMENT_BYTES)) {
    throw new Error('附件大小上限必须在 1 KiB 到 512 MiB 之间 / The attachment size limit must be between 1 KiB and 512 MiB.')
  }
}
