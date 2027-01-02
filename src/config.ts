import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { join } from 'node:path'
import type { AgentSendPolicy } from './types.js'
import { parseAgentSendPolicy, parseRecipientPolicies, type RecipientPolicy } from './recipient-policy.js'
import { PROVIDER_PRESETS, PROVIDER_NAMES, POP3_PRESETS, OUTLOOK_PROVIDER, OUTLOOK_IMAP_HOST, type ProviderName, type ProviderPreset } from './providers.js'
import type { NetworkInput, NetworkPreference } from './network.js'
export { PROVIDER_PRESETS, PROVIDER_NAMES, POP3_PRESETS, OUTLOOK_PROVIDER, OUTLOOK_IMAP_HOST } from './providers.js'
export type { ProviderName, ProviderPreset } from './providers.js'

/** The 9 built-in provider ids. A `provider` may also name a custom preset. */
// ProviderName is shared with discovery through providers.ts.

/**
 * A provider id as an account stores it: one of the built-in names, or the name
 * of a custom `serverPresets` entry. The union keeps autocomplete for the
 * built-ins while admitting a preset name the schema cannot know in advance.
 */
export type ProviderRef = ProviderName | (string & {})

/**
 * The provider that authenticates with OAuth2 instead of a password.
 *
 * Microsoft retired basic authentication for Exchange Online, so `outlook` is
 * not a password provider with different endpoints — it is the same endpoints
 * (imap/smtp.office365.com, straight out of PROVIDER_PRESETS) behind a
 * completely different authentication scheme. `authKind` below is that fact.
 */
// OUTLOOK_PROVIDER is re-exported from providers.ts.

/** The Exchange Online IMAP host. Any account dialling it is an OAuth2 account. */
// OUTLOOK_IMAP_HOST is re-exported from providers.ts.

/**
 * The built-in client id for the device-code flow: a community registration.
 *
 * Requiring every Outlook user to register an application of their own puts a
 * setup wall in front of the one provider where OAuth2 cannot be avoided, so
 * the plugin ships one. The id below is the public-client registration
 * contributed by gurio-wine (PR #13) and used with their permission; the README
 * credits them and states the two things that follow from using somebody
 * else's application: the consent screen names *their* app, and the sign-in
 * logs land in *their* tenant along with the user's UPN.
 *
 * An account that wants neither — an enterprise that refuses third-party apps,
 * or a day when this registration is gone — sets its own `clientId` (a free
 * Entra public-client registration) and that value wins over this constant.
 * The settings card shows which application is in effect either way, so nobody
 * consents to an app they were not told about.
 *
 * Replacing this constant is the whole change a maintainer makes to ship the
 * project's own application instead. Tokens are bound to the id that issued
 * them, so such a release asks every built-in account to log in one more time.
 */
export const OUTLOOK_OAUTH2_CLIENT_ID = '15dcd5aa-00dd-487f-82d7-1d2b2c299e14'

/**
 * How an account proves who it is. `password` covers every existing provider
 * (an app password / 授权码) and is the default, so nothing about them changes.
 */
export type AuthKind = 'oauth2' | 'password'

/** Outlook supports a device code or a browser login with an explicitly configured desktop app. */
export type OAuthFlow = 'device' | 'browser'

/** Preview configurations used a different name for browser login. They still require an explicit app. */
export function accountOAuthFlow(value: unknown): OAuthFlow | undefined {
  const method = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (method === 'browser' || method === 'thunderbird') return 'browser'
  if (method === 'device') return 'device'
  return undefined
}

export interface ImapConfig {
  host?: string
  port?: number
  secure?: boolean
  connectionTimeoutMs?: number
  socketTimeoutMs?: number
}

export interface SmtpConfig {
  host?: string
  port?: number
  secure?: boolean
}

/** Legacy form placeholders; an untouched blank-host endpoint delegates to its provider. */
export const ENDPOINT_DEFAULTS = {
  imap: { port: 993, secure: true }, smtp: { port: 465, secure: true },
} as const

export function normalizeSettingsEndpoint<T extends SmtpConfig>(value: T, kind: keyof typeof ENDPOINT_DEFAULTS): Omit<T, 'host' | 'port' | 'secure'> & SmtpConfig {
  if (typeof value.host !== 'string' || value.host.trim() !== '') return value
  const normalized = { ...value }
  delete normalized.host
  const defaults = ENDPOINT_DEFAULTS[kind]
  // A changed port or TLS choice is intentional; preserve that whole combination.
  if ((value.port === undefined || value.port === defaults.port)
    && (value.secure === undefined || value.secure === defaults.secure)) {
    delete normalized.port
    delete normalized.secure
  }
  return normalized
}

/**
 * Split one endpoint's host field into the hostname a socket can dial and an
 * optional port, tolerating a pasted URL.
 *
 * Provider help pages document their servers as URLs (`https://mail.corp.example/imap`),
 * so users paste exactly that into「服务器」. None of it is a hostname: passed to
 * the socket as-is it becomes one DNS lookup for the whole string and fails with
 * `getaddrinfo ENOTFOUND https://mail.corp.example`, which reports the symptom
 * without naming the fix. Strip the URL wrapper here; the embedded port is only
 * a fallback, because an explicit port field always wins in resolution.
 */
export function splitMailHost(value: unknown): { host: string; port?: number } {
  let text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { host: '' }
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^\/\//, '')
  const at = text.lastIndexOf('@')
  if (at >= 0) text = text.slice(at + 1)
  text = text.split(/[/?#]/, 1)[0] ?? ''
  let port: number | undefined
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text)
  if (bracketed) {
    text = '[' + bracketed[1] + ']'
    if (bracketed[2] !== undefined) port = Number(bracketed[2])
  } else {
    const withPort = /^([^:]+):(\d+)$/.exec(text)
    if (withPort) {
      text = withPort[1]!
      port = Number(withPort[2])
    }
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) port = undefined
  return port === undefined ? { host: text } : { host: text, port }
}

/**
 * Why a normalized host still cannot be dialled, or undefined when it looks
 * usable. This is what turns a silent `ENOTFOUND` from the socket into a
 * settings error that says which account and field are wrong.
 */
export function mailHostProblem(host: string): string | undefined {
  if (host === '') return '未填写'
  if (/\s/.test(host)) return '包含空格'
  if (host.includes('://') || host.includes('/')) return '仍包含协议或路径'
  if (host.length > 253) return '过长'
  if (host.startsWith('[')) {
    if (!host.endsWith(']')) return 'IPv6 地址缺少右括号'
    const inner = host.slice(1, -1)
    if (isIP(inner) !== 6) return 'IPv6 地址无效'
    return undefined
  }
  // Keep valid pre-existing unbracketed IPv6 literals working. `isIP`
  // rejects malformed colon-separated strings without weakening hostname
  // validation for other inputs.
  if (host.includes(':')) return isIP(host) === 6 ? undefined : 'IPv6 地址无效'
  if (!/^[a-z0-9._-]+$/i.test(host)) return '包含主机名不允许的字符'
  return undefined
}

/** One mailbox account. Top-level shorthand fields act as shared defaults. */
export interface AccountConfig {
  /** Graph identity address; user remains the mailbox and From address. */
  graphLoginUser?: string
  agentSendPolicy?: AgentSendPolicy
  mailMode?: 'send-receive' | 'receive-only'
  /** Incoming protocol only; outgoing messages still use SMTP. */
  receiveProtocol?: 'imap' | 'pop3'
  pop3?: ImapConfig
  graphWrite?: boolean
  /** AgentMail credential; the account editor also accepts it through its secret field. */
  apiKey?: string
  /** Built-in provider name, or a custom serverPresets name. */
  provider?: ProviderRef
  user?: string
  password?: string
  /**
   * Display name for the From header. The address stays `user` — recipients
   * must see the mailbox that owns the mail, not the login.
   */
  senderName?: string
  /**
   * Login handed to IMAP/SMTP when it differs from `user`: the alias case,
   * where `user` is the address mail is sent *from* and the server only
   * authenticates the real account, or a relay whose login is not a mailbox
   * at all. Defaults to `user`.
   */
  authUser?: string
  /** Password that goes with `authUser`. Defaults to `password`. */
  authPassword?: string
  /**
   * Public-client id used by the OAuth2 device-code flow. Only read for an
   * OAuth2 account, where it overrides OUTLOOK_OAUTH2_CLIENT_ID.
   */
  clientId?: string
  clientSecret?: string
  oauthProvider?: 'google' | 'microsoft'
  /** Individual Outlook accounts can inherit this choice or explicitly override it. */
  oauthFlow?: OAuthFlow
  sendTransport?: 'smtp' | 'graph'
  /**
   * Escape hatch over the derived authentication scheme. Left unset, an account
   * pointed at the `outlook` provider or the Exchange Online IMAP host is an
   * OAuth2 account and its password is dropped. Set `password` to keep using an
   * app password there — a tenant that still accepts basic auth (hybrid or
   * on-prem, SMTP AUTH left enabled), or a mailbox that worked before this
   * derivation existed, must not be told「尚未登录」after an upgrade. Set
   * `oauth2` to opt in from a custom host.
   */
  authKind?: AuthKind
  imap?: ImapConfig
  smtp?: SmtpConfig
  /** Save a copy through IMAP after SMTP succeeds. Off by default; many servers already save it. */
  saveSent?: boolean
  /** Existing Sent mailbox path. Empty discovers the server's \\Sent special-use mailbox. */
  sentFolder?: string
  /**
   * Proxy every IMAP/SMTP connection of this account goes through, e.g.
   * `http://127.0.0.1:7897` or `socks5://127.0.0.1:1080`. Left empty, the
   * conventional `HTTPS_PROXY` / `ALL_PROXY` variables are consulted, so a
   * machine whose traffic is already routed needs no per-account setup.
   */
  proxy?: string
  /** New policy; absent values preserve source-aware provider/global inheritance. */
  network?: NetworkPreference
  inboxFolder?: string
  replyLocale?: string
  replyTimeZone?: string
  /**
   * Exchange (EWS) account endpoint: a server name, an Outlook on the web
   * address, or the full `https://…/EWS/Exchange.asmx` URL. Only read for
   * `provider: exchange`.
   */
  ewsUrl?: string
  /** EWS sign-in scheme. `auto` (default) uses NTLM when the server offers it, otherwise Basic over HTTPS. */
  ewsAuth?: EwsAuthMode
}

/** How an Exchange (EWS) account signs in. */
export type EwsAuthMode = 'auto' | 'ntlm' | 'basic'

/** The provider id of an on-premises Exchange Server account reached through EWS. */
export const EXCHANGE_PROVIDER = 'exchange'

/** Exchange Online hosts. Microsoft is switching EWS off there for third-party apps; Outlook (IMAP/SMTP OAuth) is the path. */
const EXCHANGE_ONLINE_HOST = /(^|\.)(office365\.com|outlook\.com|office\.com|office\.net)$/i

/**
 * The EWS URL for what a user pastes: `mail.corp.example`, an OWA address
 * (`https://mail.corp.example/owa/`), or the full EWS URL. Any path that is
 * not an `.asmx` endpoint becomes the standard `/EWS/Exchange.asmx`.
 */
export function normalizeEwsUrl(value: unknown): { url: string } | { problem: string } {
  let raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return { problem: '未填写 / missing' }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw
  let url: URL
  try { url = new URL(raw) } catch { return { problem: '不是有效网址 / not a valid address' } }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { problem: '只支持 https 地址 / use an https address' }
  if (url.username !== '' || url.password !== '') return { problem: '地址里不能带用户名或密码 / the address must not contain credentials' }
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
  if (host === '' || mailHostProblem(isIP(host) === 6 ? '[' + host + ']' : host) !== undefined) return { problem: '服务器名无效 / invalid server name' }
  const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host)
  if (url.protocol === 'http:' && !loopback) return { problem: '必须使用 https，只有本机地址可用 http / use https; plain http is only allowed for this computer' }
  if (EXCHANGE_ONLINE_HOST.test(host)) return { problem: 'Microsoft 365（Exchange Online）请改选 Outlook 账号；微软已对第三方应用关闭这里的 EWS / for Microsoft 365 choose Outlook instead; Microsoft is turning off EWS there for third-party apps' }
  const endpoint = /\.asmx$/i.test(url.pathname) ? url.pathname : '/EWS/Exchange.asmx'
  return { url: url.protocol + '//' + url.host + endpoint }
}

export interface EmailConfig extends AccountConfig {
  allowedDirectories?: string[]
  /** Workbench language preference; UI-only and never part of a mail account. */
  uiLocale?: 'auto' | 'zh' | 'en'
  /** Show browser new-mail notifications. UI policy only; default true. */
  newMailPopup?: boolean
  /**
   * Mark a message as read once it has been opened (email_read or the mailbox
   * reader). Default true: every ordinary mail client does this. POP3 cannot
   * store flags, so it is ignored there.
   */
  markReadOnOpen?: boolean
  /** Per-account recipient rules, independent of IMAP/SMTP connection settings. */
  trustedRecipientsYaml?: string
  /** Ask the user for approval before email_send. Default true. */
  sendApproval?: boolean
  allowTrustedReply?: boolean
  /** Plain-text body cap for email_read. Default 20000. */
  maxBodyChars?: number
  /** Named accounts. Account-level fields override the top-level shorthand. */
  accounts?: Record<string, AccountConfig>
  /** YAML text of the accounts map, editable from the settings page. Wins over accounts when non-empty. */
  accountsYaml?: string
  /**
   * YAML text of the reusable server presets (connection endpoints only).
   * Deliberately never part of ResolvedEmailSettings: editing a preset must not
   * change the pool fingerprint and tear down live IMAP connections.
   */
  serverPresets?: string
  /** Which account tools use when the call omits account. Required with 2+ accounts. */
  defaultAccount?: string
  /** Directory email_attachment writes into. Default: the session workspace's .dsh-email-downloads (falls back to $DSH_HOME/email-downloads). */
  downloadDir?: string
  /** Client-side body scan when server search finds nothing. Default true. */
  bodySearchFallback?: boolean
  /** How many recent messages the body-search fallback parses. Default 30. */
  bodySearchLimit?: number
  /** Opt-in local email arrival consumers; empty by default. */
  consumers?: Array<{ id: string; account: string; folder?: string; senders?: string[]; subject?: string; enabled?: boolean }>
  /** Consumer scan interval in seconds. Default 60. */
  consumerPollSeconds?: number
  /** Per-attachment and total-attachment byte cap. Default 20 MiB. */
  maxAttachmentBytes?: number
  /** Shared local draft capacity across accounts. Default 50. */
  maxDrafts?: number
  /** Unused IMAP connections close after this many ms. Default 60000. */
  idleTimeoutMs?: number
}

// ProviderPreset is re-exported from providers.ts.

/**
 * Anything that can stand in for a provider: a built-in preset, or a custom
 * `serverPresets` entry (whose port/secure are optional and whose label is
 * editor-facing only). Both are looked up the same way.
 */
export interface EndpointPreset {
  imap: { host: string; port?: number; secure?: boolean }
  smtp: { host: string; port?: number; secure?: boolean }
  label?: string
}

// Built-in endpoints and names come from providers.ts.

export const EMAIL_PASSWORD_ENV = 'DSH_EMAIL_PASSWORD'

export const DEFAULT_MAX_DRAFTS = 50
export const MAX_DRAFTS = 300
export function normalizeDraftLimit(value: unknown): number {
  return clampInt(value, DEFAULT_MAX_DRAFTS, 1, MAX_DRAFTS)
}

export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MIN_ATTACHMENT_BYTES = 1024
export const MAX_ATTACHMENT_BYTES = 512 * 1024 * 1024
// Draft reviews retain immutable attachment bytes until confirmation.
export const MAX_DRAFT_ATTACHMENT_BYTES = 40 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 60000

export function normalizeAttachmentLimit(value: unknown): number {
  return clampInt(value, DEFAULT_MAX_ATTACHMENT_BYTES, MIN_ATTACHMENT_BYTES, MAX_ATTACHMENT_BYTES)
}

export function draftAttachmentLimit(configuredBytes: number, transport?: ResolvedEmailConfig['transport']): number {
  return Math.min(configuredBytes, transport === 'graph' ? 1024 * 1024 : transport === 'agentmail' ? 4 * 1024 * 1024 : MAX_DRAFT_ATTACHMENT_BYTES)
}

/** Fully resolved, validated configuration for one account. */
export interface ResolvedEmailConfig {
  graphLoginUser?: string
  agentSendPolicy?: AgentSendPolicy
  mailMode?: 'send-receive' | 'receive-only'
  providerId?: string
  network: NetworkInput
  saveSent: boolean
  sentFolder?: string
  replyLocale?: string
  replyTimeZone?: string
  graphWrite?: boolean
  transport?: 'agentmail' | 'pop3' | 'graph' | 'ews'
  pop3?: ImapConfig & { host: string; port: number; secure: boolean }
  apiBase?: 'https://api.agentmail.to' | 'https://api.agentmail.eu'
  /** Exchange (EWS) accounts only: the normalized endpoint and sign-in scheme. */
  ews?: { url: string; auth: EwsAuthMode }
  user: string
  /** Display name for the From header, '' when the account does not set one. */
  senderName: string
  /** Login actually handed to IMAP/SMTP (== user unless authUser is set). */
  authUser: string
  /** Password for authUser (== password unless authPassword is set). */
  authPassword: string
  /**
   * The app password / 授权码. Empty for an OAuth2 account — that is the point:
   * nothing is stored, the token store holds the credential instead.
   */
  password: string
  /**
   * How this account authenticates. Derived from `provider` / the IMAP host
   * unless the account pins it with an explicit `authKind`.
   */
  authKind: AuthKind
  /** Public-client id for the device-code flow (OAuth2 accounts only). */
  clientId?: string
  clientSecret?: string
  oauthProvider?: 'google' | 'microsoft'
  /** The default Outlook device-code flow stays implicit. */
  oauthFlow?: OAuthFlow
  sendTransport?: 'smtp' | 'graph'
  imap: ImapConfig & { host: string; port: number; secure: boolean }
  smtp: SmtpConfig & { host: string; port: number; secure: boolean }
  /**
   * Resolved proxy URL for this account's IMAP/SMTP connections, or undefined
   * for a direct connection. Already validated here so the transports can hand
   * it straight to their dialers.
   */
  proxy?: string
  inboxFolder: string
}

/**
 * True when an account authenticates with OAuth2 rather than a password.
 *
 * Two ways in, and only these two: the built-in `outlook` provider, or an
 * account pointed at the Exchange Online IMAP host by hand (a custom preset or
 * an explicit `imap.host`). The host test is what keeps a custom preset to
 * outlook.office365.com from silently demanding a password Microsoft no longer
 * accepts — the endpoints are identical, only the credentials are not.
 */
export function isOAuth2Account(provider: string | undefined, imapHost: string | undefined): boolean {
  if (provider === OUTLOOK_PROVIDER || provider === 'exchange-graph') return true
  return (imapHost ?? '').trim().toLowerCase() === OUTLOOK_IMAP_HOST
}

/** Fully resolved plugin settings: the account map plus shared policy. */
export interface ResolvedEmailSettings {
  allowedDirectories?: readonly string[]
  allowTrustedReply?: boolean
  recipientPolicies?: Map<string, RecipientPolicy>
  accounts: Map<string, ResolvedEmailConfig>
  defaultAccount: string
  sendApproval: boolean
  markReadOnOpen: boolean
  maxBodyChars: number
  downloadDir: string
  /** Whether downloadDir was set explicitly (vs. the default). */
  downloadDirExplicit: boolean
  maxAttachmentBytes: number
  maxDrafts: number
  idleTimeoutMs: number
  bodySearchFallback: boolean
  bodySearchLimit: number
}

export function defaultDownloadDir(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'email-downloads')
}

/**
 * Parse the settings-page accounts YAML: an object map (name -> account),
 * optionally with a reserved string key defaultAccount that is extracted.
 */
export function parseAccountsYaml(text: string): { map: Record<string, AccountConfig>; defaultAccount?: string } {
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch (error) {
    throw new Error('dsh-email：accountsYaml 不是合法的 YAML：' + (error instanceof Error ? error.message : String(error)))
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('dsh-email：accountsYaml 必须是一个对象映射（账号名 -> 账号配置），例如 work: { provider: qq, user: a@b.c, password: xxx }')
  }
  const map: Record<string, AccountConfig> = {}
  let defaultAccount: string | undefined
  for (const [key, value] of Object.entries(doc as Record<string, unknown>)) {
    if (key === 'defaultAccount') {
      if (typeof value === 'string' && value !== '') defaultAccount = value
      continue
    }
    map[key] = value as AccountConfig
  }
  return { map, defaultAccount }
}

/** Reusable IMAP/SMTP endpoints. Credentials are never stored in a preset. */
export interface ServerPreset {
  label?: string
  imap: { host: string; port?: number; secure?: boolean }
  smtp: { host: string; port?: number; secure?: boolean }
}

/**
 * The provider value the settings page reserves for its「自定义服务器」entry.
 *
 * Such an account stores no `provider`; its endpoints live on the account
 * itself. A preset with the same name would be shadowed by that dropdown entry
 * (the page skips it), and hand-written YAML could otherwise copy preset
 * endpoints into the account on the next card save. Reject it here, exactly as
 * the presets editor does.
 */
export const CUSTOM_SERVER_PROVIDER = '__custom__'

/**
 * Parse the settings-page server presets: a name -> endpoints map, e.g.
 * `corp: { imap: { host: imap.corp }, smtp: { host: smtp.corp } }`.
 * Blank text means "no presets"; a malformed document fails loud, because a
 * silently dropped preset would only resurface later as an unresolvable
 * account reference.
 */
export function parseServerPresets(text: string): Record<string, ServerPreset> {
  if (text.trim() === '') return {}
  let doc: unknown
  try {
    doc = parseYaml(text)
  } catch (error) {
    throw new Error('dsh-email：serverPresets 不是合法的 YAML：' + (error instanceof Error ? error.message : String(error)))
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('dsh-email：serverPresets 不是合法的对象映射')
  }
  const presets: Record<string, ServerPreset> = {}
  for (const [name, value] of Object.entries(doc as Record<string, unknown>)) {
    if (name === CUSTOM_SERVER_PROVIDER) {
      throw new Error(`dsh-email：serverPresets 不能用保留名 "${CUSTOM_SERVER_PROVIDER}"（这是设置页「自定义服务器」下拉项的值）`)
    }
    presets[name] = parseServerPreset(name, value)
  }
  return presets
}

/** Validate one preset entry. Both endpoints are required; port/secure optional. */
function parseServerPreset(name: string, value: unknown): ServerPreset {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-email：服务器预设 "${name}" 必须是含 imap 与 smtp 的对象`)
  }
  const raw = value as Record<string, unknown>
  if (raw.label !== undefined && typeof raw.label !== 'string') {
    throw new Error(`dsh-email：服务器预设 "${name}" 的 label 必须是字符串`)
  }
  return {
    ...(raw.label !== undefined ? { label: raw.label as string } : {}),
    imap: parseServerPresetEndpoint(name, 'imap', raw.imap),
    smtp: parseServerPresetEndpoint(name, 'smtp', raw.smtp),
  }
}

function parseServerPresetEndpoint(name: string, kind: 'imap' | 'smtp', value: unknown): ServerPreset['imap'] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-email：服务器预设 "${name}" 缺少 ${kind}（需为含 host 的对象）`)
  }
  const raw = value as Record<string, unknown>
  const parsed = splitMailHost(raw.host)
  const host = parsed.host
  if (host === '') throw new Error(`dsh-email：服务器预设 "${name}" 的 ${kind}.host 未填写`)
  const problem = mailHostProblem(host)
  if (problem !== undefined) {
    throw new Error(`dsh-email：服务器预设 "${name}" 的 ${kind}.host 不是有效主机名（${problem}）：只填服务器地址，例如 mail.example.com`)
  }
  if (raw.port !== undefined && (typeof raw.port !== 'number' || !Number.isFinite(raw.port))) {
    throw new Error(`dsh-email：服务器预设 "${name}" 的 ${kind}.port 必须是数字`)
  }
  if (raw.secure !== undefined && typeof raw.secure !== 'boolean') {
    throw new Error(`dsh-email：服务器预设 "${name}" 的 ${kind}.secure 必须是布尔值`)
  }
  const port = raw.port !== undefined ? raw.port as number : parsed.port
  return {
    host,
    ...(port !== undefined ? { port } : {}),
    ...(raw.secure !== undefined ? { secure: raw.secure as boolean } : {}),
  }
}

/**
 * Serialize a raw accounts mapping (account name -> account config, optionally
 * carrying a defaultAccount key) back into accountsYaml text.
 *
 * Returns '' when no account is left: resolveEmailSettings decides "is the YAML
 * authoritative" with `.trim()`, so an empty list must never become '{}'.
 */
export function serializeAccountsYaml(raw: unknown, defaultAccount?: string): string {
  const doc = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const accounts: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(doc)) {
    if (name === 'defaultAccount') continue
    accounts[name] = normalizeAccountForYaml(value)
  }
  if (Object.keys(accounts).length === 0) return ''
  const stored = typeof doc.defaultAccount === 'string' ? doc.defaultAccount.trim() : ''
  const chosen = (defaultAccount ?? '').trim() || stored
  const out: Record<string, unknown> = { ...accounts }
  if (chosen !== '') out.defaultAccount = chosen
  return stringifyYaml(out, { aliasDuplicateObjects: false, lineWidth: 0 })
}

/**
 * Prepare one account entry for the YAML writer.
 *
 * `provider` disappears when unset or '' — the settings page uses '' for
 * "custom server", and writing it back would make resolution throw
 * 「provider "" 未知」 (same normalization as toEmailConfig). A numeric
 * password is coerced to a string so the writer quotes it: YAML would
 * otherwise read `password: 123456` back as a number.
 */
function normalizeAccountForYaml(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value ?? {}
  const account = { ...(value as Record<string, unknown>) }
  if (account.provider === undefined || account.provider === '') delete account.provider
  if (typeof account.password === 'number' || typeof account.password === 'boolean') account.password = String(account.password)
  return account
}

/**
 * Resolve and validate the raw row config. Throws with an actionable message
 * (in Chinese, since it is what the user and the model both read) when the
 * account is not fully specified.
 * An explicit account resolves only that card for connection tests, without
 * making named accounts eligible for the single-account environment password.
 */
export function resolveEmailSettings(config: EmailConfig | undefined, onlyAccount?: string): ResolvedEmailSettings {
  const raw = config ?? {}
  const common: AccountConfig = {
    agentSendPolicy: raw.agentSendPolicy,
    mailMode: raw.mailMode,
    receiveProtocol: raw.receiveProtocol,
    pop3: raw.pop3,
    provider: raw.provider,
    user: raw.user,
    password: raw.password, apiKey: raw.apiKey,
    senderName: raw.senderName,
    authUser: raw.authUser,
    authPassword: raw.authPassword,
    clientId: raw.clientId,
    clientSecret: raw.clientSecret,
    oauthProvider: raw.oauthProvider,
    oauthFlow: raw.oauthFlow,
    sendTransport: raw.sendTransport,
    graphLoginUser: raw.graphLoginUser,
    ewsUrl: raw.ewsUrl, ewsAuth: raw.ewsAuth,
    graphWrite: raw.graphWrite,
    authKind: raw.authKind,
    imap: raw.imap,
    smtp: raw.smtp,
    saveSent: raw.saveSent,
    sentFolder: raw.sentFolder,
    proxy: raw.proxy,
    network: raw.network,
    inboxFolder: raw.inboxFolder,
    replyLocale: raw.replyLocale,
    replyTimeZone: raw.replyTimeZone,
  }
  const parsedYaml = raw.accountsYaml?.trim() ? parseAccountsYaml(raw.accountsYaml) : undefined
  const entries = parsedYaml !== undefined
    ? parsedYaml.map
    : (raw.accounts === undefined || Object.keys(raw.accounts).length === 0 ? undefined : raw.accounts)
  const available = entries === undefined ? ['default'] : Object.keys(entries)
  if (onlyAccount !== undefined && !available.includes(onlyAccount)) {
    throw new Error(`未知账号 "${onlyAccount}"，可用：${available.join('、')}`)
  }
  // The custom preset table is read once, here, and never stored on the result:
  // it is a lookup source for provider names, not part of the resolved config.
  // A broken preset text degrades to "no custom presets" — the account-level
  // error below stays explicit about which name could not be resolved.
  let customPresets: Record<string, ServerPreset> = {}
  try {
    customPresets = parseServerPresets(raw.serverPresets ?? '')
  } catch {
    customPresets = {}
  }
  const providers = providerTable(customPresets)
  const known = providerNames(customPresets)
  const accounts = new Map<string, ResolvedEmailConfig>()
  if (entries === undefined) {
    accounts.set('default', resolveAccount('default', common, {}, true, providers, known))
  } else {
    for (const [name, acc] of Object.entries(entries)) {
      if (onlyAccount !== undefined && name !== onlyAccount) continue
      accounts.set(name, resolveAccount(name, common, acc ?? {}, false, providers, known))
    }
  }
  let defaultName: string
  if (onlyAccount !== undefined) {
    defaultName = onlyAccount
  } else if (raw.defaultAccount !== undefined && raw.defaultAccount !== '') {
    if (!accounts.has(raw.defaultAccount)) {
      throw new Error(`dsh-email：defaultAccount "${raw.defaultAccount}" 不存在，可用账号：${[...accounts.keys()].join('、')}`)
    }
    defaultName = raw.defaultAccount
  } else if (accounts.size === 1) {
    defaultName = [...accounts.keys()][0]
  } else if (parsedYaml?.defaultAccount !== undefined && accounts.has(parsedYaml.defaultAccount)) {
    defaultName = parsedYaml.defaultAccount
  } else if (accounts.has('default')) {
    defaultName = 'default'
  } else {
    throw new Error(`dsh-email：配置了多个账号（${[...accounts.keys()].join('、')}），请设置 defaultAccount 指定默认账号`)
  }
  return {
    accounts,
    recipientPolicies: parseRecipientPolicies(raw.trustedRecipientsYaml),
    defaultAccount: defaultName,
    sendApproval: raw.sendApproval !== false,
    allowTrustedReply: raw.allowTrustedReply === true,
    allowedDirectories: allowedDirectories(raw.allowedDirectories),
    markReadOnOpen: raw.markReadOnOpen !== false,
    maxBodyChars: clampInt(raw.maxBodyChars, 20000, 1000, 200000),
    downloadDir: raw.downloadDir?.trim() || defaultDownloadDir(),
    downloadDirExplicit: (raw.downloadDir?.trim() ?? '') !== '',
    maxAttachmentBytes: normalizeAttachmentLimit(raw.maxAttachmentBytes),
    maxDrafts: normalizeDraftLimit(raw.maxDrafts),
    idleTimeoutMs: clampInt(raw.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS, 5000, 600000),
    bodySearchFallback: raw.bodySearchFallback !== false,
    bodySearchLimit: clampInt(raw.bodySearchLimit, 30, 5, 200),
  }
}

/**
 * The provider lookup order: the 9 built-ins first, then the custom presets.
 * A built-in name always wins, so a custom preset cannot shadow `qq` — and an
 * inherited Object member (`constructor`, `toString`) is never a provider.
 *
 * The table has a null prototype on purpose: a plain `{}` answers
 * `table['constructor']` with Object's own constructor through the prototype
 * chain, which would be mistaken for a preset and then blow up on `.imap.host`.
 */
function providerTable(custom: Record<string, ServerPreset>): Record<string, EndpointPreset> {
  const table: Record<string, EndpointPreset> = Object.create(null)
  for (const [name, preset] of Object.entries(PROVIDER_PRESETS)) table[name] = preset
  for (const [name, preset] of Object.entries(custom)) {
    if (table[name] === undefined) table[name] = preset
  }
  return table
}

/** Every name a `provider:` may legally use, built-ins first. */
export function providerNames(custom: Record<string, ServerPreset> = {}): string[] {
  const names: string[] = [...PROVIDER_NAMES, 'agentmail', 'agentmail-eu', EXCHANGE_PROVIDER, 'exchange-graph']
  for (const name of Object.keys(custom)) if (!names.includes(name)) names.push(name)
  return names
}

/**
 * The custom preset names in a serverPresets text, best-effort: a malformed
 * text yields no names instead of throwing. Callers use this to answer "may
 * this provider name be written?", where a broken table can only mean "no".
 */
export function presetNamesIn(text: string | undefined): string[] {
  try {
    return Object.keys(parseServerPresets(text ?? ''))
  } catch {
    return []
  }
}

/** Materialize shared account defaults without replacing a named provider's servers. */
export function mergeAccountDefaults(common: AccountConfig, account: AccountConfig = {}): AccountConfig {
  const acc = account ?? {}
  const ownProvider = acc.provider !== undefined && acc.provider !== ''
  // A named provider selects its own servers; shared connection budgets still apply.
  const sharedImap = ownProvider ? {
    ...(common.imap?.connectionTimeoutMs !== undefined ? { connectionTimeoutMs: common.imap.connectionTimeoutMs } : {}),
    ...(common.imap?.socketTimeoutMs !== undefined ? { socketTimeoutMs: common.imap.socketTimeoutMs } : {}),
  } : common.imap && normalizeSettingsEndpoint(common.imap, 'imap')
  const sharedSmtp = !ownProvider && common.smtp ? normalizeSettingsEndpoint(common.smtp, 'smtp') : undefined
  const imap = { ...sharedImap, ...(acc.imap && normalizeSettingsEndpoint(acc.imap, 'imap')) }
  const smtp = { ...sharedSmtp, ...(acc.smtp && normalizeSettingsEndpoint(acc.smtp, 'smtp')) }
  const pop3 = { ...(!ownProvider ? common.pop3 : undefined), ...acc.pop3 }
  return { ...common, ...acc,
    pop3: Object.keys(pop3).length > 0 ? pop3 : undefined,
    imap: Object.keys(imap).length > 0 ? imap : undefined,
    smtp: Object.keys(smtp).length > 0 ? smtp : undefined,
  }
}

/** Validate shape here; candidate URLs are parsed only when their route is selected. */
function networkPreference(value: unknown): NetworkPreference {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('network 必须为对象')
  const raw = value as Record<string, unknown>
  if (raw.mode !== undefined && !['direct', 'proxy', 'auto'].includes(raw.mode as string)) throw new Error('network.mode 只能是 direct、proxy 或 auto')
  if (raw.proxyUrl !== undefined && typeof raw.proxyUrl !== 'string') throw new Error('network.proxyUrl 必须为文本')
  return { ...(raw.mode !== undefined ? { mode: raw.mode as NetworkPreference['mode'] } : {}), ...(raw.proxyUrl !== undefined ? { proxyUrl: raw.proxyUrl as string } : {}) }
}

/** Merge one account over shared defaults and its selected provider, then validate it. */
function resolveAccount(
  name: string,
  common: AccountConfig,
  acc: AccountConfig,
  allowEnvPassword: boolean,
  providers: Record<string, EndpointPreset>,
  known: string[],
): ResolvedEmailConfig {
  // Public settings persist the form's empty custom-server selection directly.
  // Normalize it like the legacy projection and YAML writer before preset lookup.
  const requested = (acc.provider === '' ? undefined : acc.provider) ?? (common.provider === '' ? undefined : common.provider)
  const network: NetworkInput = {
    ...(requested !== undefined ? { providerId: requested } : {}),
    ...(acc.network !== undefined ? { account: networkPreference(acc.network) } : {}),
    ...(acc.proxy != null ? { legacyAccountProxy: String(acc.proxy) } : {}),
    ...(common.network !== undefined ? { global: networkPreference(common.network) } : {}),
    ...(common.proxy != null ? { legacyGlobalProxy: String(common.proxy) } : {}),
  }
  const agentSendPolicy = acc.agentSendPolicy !== undefined ? acc.agentSendPolicy : common.agentSendPolicy
  const graphLoginUser = normalizeGraphLoginUser(acc.graphLoginUser ?? common.graphLoginUser)
  const preset = requested === undefined ? undefined : providers[requested]
  // These two names were valid IMAP presets before native Exchange existed.
  // An explicit EWS address or Graph consent flag selects the native account.
  const nativeGraph = requested === 'exchange-graph' && (!preset || (allowEnvPassword ? common.graphWrite : acc.graphWrite) !== undefined)
  const nativeEws = requested === EXCHANGE_PROVIDER && (!preset || (acc.ewsUrl ?? common.ewsUrl) !== undefined)
  const sendTransport = acc.sendTransport ?? (nativeGraph || nativeEws ? 'smtp' : common.sendTransport ?? 'smtp')
  if (!['smtp','graph'].includes(sendTransport)) throw new Error('sendTransport must be smtp or graph')
  if (sendTransport === 'graph' && requested !== 'outlook') throw new Error('Graph 发信仅支持 Outlook OAuth2 账号')
  const mailMode = acc.mailMode ?? common.mailMode ?? 'send-receive'
  if (!['send-receive', 'receive-only'].includes(mailMode)) throw new Error('mailMode 无效')
  const outgoing = { mailMode, ...(agentSendPolicy !== undefined ? { agentSendPolicy: parseAgentSendPolicy(agentSendPolicy) } : {}) }
  const saveSent = acc.saveSent ?? common.saveSent ?? false
  const rawSentFolder = acc.sentFolder ?? common.sentFolder
  if (typeof saveSent !== 'boolean') throw new Error('saveSent 必须为布尔值')
  if (rawSentFolder !== undefined && typeof rawSentFolder !== 'string') throw new Error('sentFolder 必须为文件夹路径文本')
  const sentFolder = rawSentFolder?.trim() || undefined
  if (sentFolder && (sentFolder.length > 1024 || /[\r\n\0]/.test(sentFolder))) throw new Error('sentFolder 路径无效')
  if (nativeGraph) {
    const user = (acc.user ?? common.user ?? '').trim()
    const clientId = (acc.clientId ?? (common.provider === requested ? common.clientId : '') ?? '').trim()
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(user)) throw new Error('Configure the Microsoft 365 work or school mailbox address.')
    // Consent for a single mailbox must never become a default for named accounts.
    const graphWrite = (allowEnvPassword ? common.graphWrite : acc.graphWrite) === true
    return { ...outgoing, providerId: requested, network, saveSent: false, transport: 'graph', graphWrite,
      mailMode: graphWrite ? mailMode : 'receive-only', authKind: 'oauth2', oauthFlow: 'browser',
      user, authUser: user, senderName: '', authPassword: '', password: '', clientId, oauthProvider: 'microsoft',
      imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true }, inboxFolder: 'INBOX',
    }
  }
  if (requested === 'agentmail' || requested === 'agentmail-eu') {
    if (saveSent) throw new Error('AgentMail 由服务器保存发信记录，不支持 saveSent IMAP 副本')
    const user = String(acc.user ?? common.user ?? '').trim()
    const sharedApi = common.provider === requested
    const key = String(acc.password || acc.apiKey || (sharedApi ? common.password || common.apiKey : '') || (allowEnvPassword ? process.env.DSH_AGENTMAIL_API_KEY ?? '' : '')).trim()
    if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(user) || !key || key.length > 4096 || /[^\x21-\x7e]/.test(key)) throw new Error('AgentMail 账号需要有效邮箱地址和 API Key，请在「设置 → 邮件」补全后测试连接。')
    return { ...outgoing, providerId: requested, network, saveSent: false, transport: 'agentmail', apiBase: requested === 'agentmail-eu' ? 'https://api.agentmail.eu' : 'https://api.agentmail.to', user,
      senderName: '', authUser: user, authPassword: key, password: key, authKind: 'password',
      imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true }, inboxFolder: 'INBOX',
      ...(acc.replyLocale ?? common.replyLocale ? {replyLocale:acc.replyLocale ?? common.replyLocale}:{}),
      ...(acc.replyTimeZone ?? common.replyTimeZone ? {replyTimeZone:acc.replyTimeZone ?? common.replyTimeZone}:{}) }
  }
  // A custom server preset may already be called "exchange". Accounts that use it have no EWS address and keep resolving to it.
  if (nativeEws) return { ...outgoing, ...resolveExchangeAccount(name, common, acc, allowEnvPassword, network) }
  if (requested !== undefined && preset === undefined) {
    throw new Error(`dsh-email：账号 "${name}" 的 provider "${requested}" 未知，可选：${known.join('/')}；或省略 provider 直接填 imap.host 与 smtp.host`)
  }
  const user = (acc.user ?? common.user ?? '').trim()
  // The settings form uses '' for an empty password. In single-account mode
  // that explicitly selects the environment fallback; named accounts stay isolated.
  const password = (acc.password ?? common.password) || (allowEnvPassword ? process.env[EMAIL_PASSWORD_ENV] ?? '' : '')
  // An alias account sends from `user` but authenticates as somebody else, and a
  // relay may use a different password than the mailbox it delivers for. Both
  // default to the single-account pair so nothing changes for existing setups.
  const authUser = (acc.authUser ?? common.authUser ?? '').trim() || user
  const authPassword = (acc.authPassword ?? common.authPassword) || password
  const senderName = (acc.senderName ?? common.senderName ?? '').trim()
  const merged = mergeAccountDefaults(common, acc)
  const accountImap = merged.imap && normalizeSettingsEndpoint(merged.imap, 'imap')
  const accountSmtp = merged.smtp && normalizeSettingsEndpoint(merged.smtp, 'smtp')
  // A host may have been pasted as a URL; only the hostname is dialable. An
  // explicit port field outranks a port embedded in the host, and the provider
  // preset is the last fallback.
  const imapHost = splitMailHost(accountImap?.host ?? preset?.imap.host)
  const smtpHost = splitMailHost(accountSmtp?.host ?? preset?.smtp.host)
  const imap = {
    host: imapHost.host,
    port: accountImap?.port ?? imapHost.port ?? preset?.imap.port,
    secure: accountImap?.secure ?? preset?.imap.secure,
    connectionTimeoutMs: accountImap?.connectionTimeoutMs,
    socketTimeoutMs: accountImap?.socketTimeoutMs,
  }
  const smtp = {
    host: smtpHost.host,
    port: accountSmtp?.port ?? smtpHost.port ?? preset?.smtp.port,
    secure: accountSmtp?.secure ?? preset?.smtp.secure,
  }
  const problems: string[] = []
  const receiveProtocol = acc.receiveProtocol ?? common.receiveProtocol ?? 'imap'
  if (saveSent && receiveProtocol === 'pop3') problems.push('POP3 不支持保存 IMAP 已发送副本；请关闭 saveSent 或切换 IMAP')
  if (!['imap', 'pop3'].includes(receiveProtocol)) problems.push('receiveProtocol 只能是 imap 或 pop3')
  const pop3Host = splitMailHost(merged.pop3?.host?.trim() || POP3_PRESETS[requested ?? ''] || '')
  const pop3 = { host: pop3Host.host,
    port: merged.pop3?.port ?? pop3Host.port ?? 995, secure: merged.pop3?.secure ?? true,
    connectionTimeoutMs: merged.pop3?.connectionTimeoutMs, socketTimeoutMs: merged.pop3?.socketTimeoutMs }
  if (user === '') problems.push(`账号 "${name}" 的邮箱地址未填写`)
  // An explicit `authKind` outranks the derivation: a tenant that still accepts
  // an app password for Exchange Online, or a mailbox that worked before the
  // derivation existed, keeps working instead of being told「尚未登录」.
  const forcedAuthKind = String(acc.authKind ?? common.authKind ?? '').trim().toLowerCase()
  if (forcedAuthKind !== '' && forcedAuthKind !== 'oauth2' && forcedAuthKind !== 'password') {
    problems.push(`账号 "${name}" 的 authKind 只能是 oauth2 或 password，当前是 "${forcedAuthKind}"`)
  }
  const oauth2 = forcedAuthKind === 'password'
    ? false
    : forcedAuthKind === 'oauth2' || isOAuth2Account(requested === 'exchange-graph' ? undefined : requested, imap.host)
  const flowSetting = String(acc.oauthFlow ?? common.oauthFlow ?? '').trim()
  const flow = accountOAuthFlow(flowSetting)
  if (flowSetting && !flow) problems.push(`账号 "${name}" 的 oauthFlow 只能是 device 或 browser`)
  const oauthProvider = acc.oauthProvider ?? common.oauthProvider ?? (requested === 'gmail' || imap.host?.toLowerCase() === 'imap.gmail.com' ? 'google' : 'microsoft')
  if (sendTransport === 'graph' && (!oauth2 || oauthProvider !== 'microsoft')) throw new Error('Graph 发信仅支持 Outlook OAuth2 账号')
  // An OAuth2 account has no password on purpose: its credential is the token
  // in the OAuth2 store, and requiring a password would demand a secret
  // Microsoft no longer accepts for Exchange Online.
  if (!oauth2 && authPassword === '') {
    problems.push(`账号 "${name}" 的${authUser === user ? '授权码 / 应用专用密码' : '登录账号的密码'}未填写`)
  }
  if (receiveProtocol === 'pop3') {
    const pop3Problem = mailHostProblem(pop3.host)
    if (pop3Problem !== undefined) {
      problems.push('POP3 主机' + (pop3Problem === '未填写' ? '未填写' : '无效（' + pop3Problem + '）') + '，请使用服务商提供的 POP3 主机名')
    }
    if (!Number.isInteger(pop3.port) || pop3.port < 1 || pop3.port > 65535) problems.push('POP3 端口必须在 1-65535 之间')
    if (typeof pop3.secure !== 'boolean') problems.push('POP3 secure 必须为布尔值')
    if (oauth2) problems.push('POP3 暂支持授权码 / 应用密码；OAuth2 账号请继续使用 IMAP')
    if (/[\r\n\0]/.test(authUser + authPassword)) problems.push('POP3 登录凭据不能包含换行或空字符')
    if ((acc.inboxFolder ?? common.inboxFolder ?? 'INBOX').trim() !== 'INBOX') problems.push('POP3 只提供 INBOX 收件箱，不支持自定义文件夹')
  } else if (imap.host === '') {
    problems.push(`账号 "${name}" 的 imap.host 未填写（可填 provider 预设：${known.join(', ')}）`)
  } else {
    const problem = mailHostProblem(imap.host)
    if (problem !== undefined) problems.push(`账号 "${name}" 的 imap.host 不是有效主机名（${problem}）：只填服务器地址，例如 mail.example.com，不要带 https://、路径、端口或空格`)
  }
  if (receiveProtocol !== 'pop3') {
    if (smtp.host === '') {
      problems.push(`账号 "${name}" 的 smtp.host 未填写（同上）`)
    } else {
      const problem = mailHostProblem(smtp.host)
      if (problem !== undefined) problems.push(`账号 "${name}" 的 smtp.host 不是有效主机名（${problem}）：只填服务器地址，例如 mail.example.com，不要带 https://、路径、端口或空格`)
    }
  }
  // Preserve the legacy projection; resolveNetwork validates only the selected
  // target route, after provider defaults and auto bypasses have been applied.
  const proxyValue = String(acc.proxy ?? common.proxy ?? '').trim()
  if (problems.length > 0) {
    throw new Error(`邮件账号配置不完整：${problems.join('；')}。请在「设置 → 邮件」补全对应账号，再点击「测试连接」。修改会自动保存并立即生效。`)
  }
  const clientId = (acc.clientId ?? common.clientId ?? '').trim()
  if (!['google','microsoft'].includes(oauthProvider)) throw new Error('oauthProvider 只能是 google 或 microsoft')
  // Application secrets belong to one registration; a different account-level
  // client ID must not silently inherit the shared registration's secret.
  const clientSecret = acc.clientSecret ?? (acc.clientId && acc.clientId.trim() !== (common.clientId ?? '').trim() ? '' : common.clientSecret ?? '')
  return {
    ...(requested !== undefined ? { providerId: requested } : {}),
    network,
    ...outgoing,
    sendTransport,
    ...(graphLoginUser ? { graphLoginUser } : {}),
    ...(receiveProtocol === 'pop3' ? { transport: 'pop3' as const, pop3 } : {}),
    saveSent,
    ...(sentFolder ? { sentFolder } : {}),
    user,
    senderName,
    // OAuth2 logs in with the token's own account, so the alias login pair only
    // exists for password accounts; and an OAuth2 account never carries a
    // password at all — a stale one left in the YAML from before the provider
    // changed must not travel into the pool.
    authUser: oauth2 ? user : authUser,
    authPassword: oauth2 ? '' : authPassword,
    password: oauth2 ? '' : password,
    authKind: oauth2 ? 'oauth2' : 'password',
    ...(clientId !== '' ? { clientId } : {}),
    ...(oauth2 ? { oauthProvider, ...(clientSecret ? { clientSecret } : {}) } : {}),
    ...(oauth2 && oauthProvider === 'microsoft' && flow === 'browser' ? { oauthFlow: flow } : {}),
    ...(proxyValue !== '' ? { proxy: proxyValue } : {}),
    imap: { ...imap, host: imap.host!, port: imap.port!, secure: imap.secure! },
    smtp: { ...smtp, host: smtp.host ?? '', port: smtp.port ?? 465, secure: smtp.secure ?? true },
    inboxFolder: (acc.inboxFolder ?? common.inboxFolder ?? '').trim() || 'INBOX',
    ...(acc.replyLocale ?? common.replyLocale ? { replyLocale: (acc.replyLocale ?? common.replyLocale)!.trim() } : {}),
    ...(acc.replyTimeZone ?? common.replyTimeZone ? { replyTimeZone: (acc.replyTimeZone ?? common.replyTimeZone)!.trim() } : {}),
  }
}

/** Optional Graph identity; never replaces the IMAP or From mailbox. */
export function normalizeGraphLoginUser(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > 254 || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) throw new Error('graphLoginUser 必须是有效的微软登录邮箱')
  const address = value.trim()
  if (address && !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(address)) throw new Error('graphLoginUser 必须是有效的微软登录邮箱')
  return address || undefined
}

/** An on-premises Exchange account: EWS for receiving and sending, signed in with the Windows password. */
function resolveExchangeAccount(name: string, common: AccountConfig, acc: AccountConfig, allowEnvPassword: boolean, network: NetworkInput): ResolvedEmailConfig {
  const problems: string[] = []
  // Exchange files every sent message in Sent Items itself (SendAndSaveCopy), so saveSent and sentFolder do not apply.
  const user = String(acc.user ?? common.user ?? '').trim()
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(user)) problems.push(`账号 "${name}" 的邮箱地址${user === '' ? '未填写' : '无效'}`)
  const password = (acc.password ?? common.password) || (allowEnvPassword ? process.env[EMAIL_PASSWORD_ENV] ?? '' : '')
  const authUser = String(acc.authUser ?? common.authUser ?? '').trim() || user
  const authPassword = (acc.authPassword ?? common.authPassword) || password
  if (authPassword === '') problems.push(`账号 "${name}" 的 Exchange 登录密码未填写`)
  if (/[\r\n\0]/.test(authUser + authPassword)) problems.push('Exchange 登录名和密码不能包含换行或空字符')
  const endpoint = normalizeEwsUrl(acc.ewsUrl ?? common.ewsUrl)
  if ('problem' in endpoint) problems.push(`账号 "${name}" 的 Exchange 服务器地址${endpoint.problem.startsWith('未填写') ? '未填写' : '无效（' + endpoint.problem + '）'}`)
  const auth = String(acc.ewsAuth ?? common.ewsAuth ?? 'auto').trim().toLowerCase() || 'auto'
  if (auth !== 'auto' && auth !== 'ntlm' && auth !== 'basic') problems.push(`账号 "${name}" 的 ewsAuth 只能是 auto、ntlm 或 basic`)
  if ((acc.receiveProtocol ?? 'imap') !== 'imap') problems.push('Exchange 账号通过 EWS 收信，不使用 POP3')
  const inboxFolder = String(acc.inboxFolder ?? common.inboxFolder ?? '').trim() || 'INBOX'
  if (inboxFolder.length > 1024 || /[\r\n\0]/.test(inboxFolder)) problems.push('inboxFolder 路径无效')
  if (problems.length > 0 || 'problem' in endpoint) {
    throw new Error(`邮件账号配置不完整：${problems.join('；')}。请在「设置 → 邮件」补全对应账号，再点击「测试连接」。修改会自动保存并立即生效。`)
  }
  const replyLocale = acc.replyLocale ?? common.replyLocale, replyTimeZone = acc.replyTimeZone ?? common.replyTimeZone
  return {
    transport: 'ews', providerId: EXCHANGE_PROVIDER, network,
    ews: { url: endpoint.url, auth: auth as EwsAuthMode },
    saveSent: false,
    user,
    senderName: String(acc.senderName ?? common.senderName ?? '').trim(),
    authUser,
    authPassword,
    password,
    authKind: 'password',
    imap: { host: '', port: 993, secure: true },
    smtp: { host: '', port: 465, secure: true },
    inboxFolder,
    ...(replyLocale ? { replyLocale: replyLocale.trim() } : {}),
    ...(replyTimeZone ? { replyTimeZone: replyTimeZone.trim() } : {}),
  }
}

/** v0.1-compatible wrapper: resolve the single (or default) account. */
export function resolveEmailConfig(config: EmailConfig | undefined): ResolvedEmailConfig {
  const settings = resolveEmailSettings(config)
  return settings.accounts.get(settings.defaultAccount)!
}

function allowedDirectories(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100 || value.some(x => typeof x !== 'string' || !x.trim() || /[\u0000-\u001f\u007f]/.test(x))) throw new Error('allowedDirectories 必须为明确目录的文本数组')
  return [...new Set(value.map(x => x.trim()))]
}

export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? Math.trunc(value) : fallback
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}
