import { GraphMailService } from './graph-mail-service.js'
import { graphAuth, graphLogin } from './exchange-online-login.js'
import { oauthStorageMode } from './token-protection.js'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { mkdir, open } from 'node:fs/promises'
import lockfile from 'proper-lockfile'
import { fileURLToPath } from 'node:url'
import { Readable } from 'node:stream'
import { isMap, parseDocument, type Document, type YAMLMap } from 'yaml'
import { SETTINGS_NAMESPACE, normalizeSettingsNetwork, toEmailConfig, validateSettingsValue, type EmailSettingsValue } from './settings.js'
import { openSettingsText, openSettingsValue, publicSettingsValue, sealSettingsText } from './settings-secrets.js'
import {
  EXCHANGE_PROVIDER,
  isOAuth2Account,
  mailHostProblem,
  OUTLOOK_OAUTH2_CLIENT_ID,
  parseAccountsYaml,
  parseServerPresets,
  presetNamesIn,
  PROVIDER_PRESETS,
  POP3_PRESETS,
  resolveEmailSettings,
  serializeAccountsYaml,
  splitMailHost,
  accountOAuthFlow,
  normalizeGraphLoginUser,
  type OAuthFlow,
  type EmailConfig,
  type EndpointPreset,
  type ProviderPreset,
  type ServerPreset,
} from './config.js'
import {
  clearTokenFor,
  getFreshAccessToken,
  oauth2StateOf,
  oauthLoginFlowOf,
  pollOAuthLogin,
  startOAuthLogin,
  submitOAuthCallback,
  cancelOAuthFlow,
  type OAuth2State,
} from './oauth2.js'
import { EmailPool, messageOf, redactCredentials } from './mail-client.js'
import { graphOAuth } from './microsoft-graph.js'
import type { EmailRuntime } from './runtime.js'
import { AgentMailClient } from './agentmail.js'
import { Pop3Client } from './pop3.js'
import { EwsClient } from './ews.js'
import {
  autodiscoverEmailServer,
  extractDiscoveryDomain,
  type AutodiscoverDependencies,
  type AutodiscoverResult,
} from './autodiscover.js'
import type { ResolvedEmailConfig } from './config.js'
import type { AccountCapability, AgentSendPolicy, EmailWatchResult } from './types.js'
import type { NetworkPreference, NetworkRecord } from './network.js'
import { parseAgentSendPolicy, parseRecipientPolicies } from './recipient-policy.js'

/** Same-origin route the browser settings section talks to. */
export const SETTINGS_ROUTE = '/_dsh/dsh-email/settings'
export const SETTINGS_API_ROUTE = '/api/dsh-email/settings'
export const WHALE_API_ROUTE = '/api/dsh-email/whale'
const AUTHENTICATED_CARRIER = Symbol('DSH authenticated connection')

/** Parser diagnostics can quote nearby YAML, including multiline passwords. */
function safeSettingsMessage(error: unknown, fallback: string): string {
  const message = messageOf(error, fallback)
  if (/accountsYaml.*(?:YAML|解析)|(?:YAML|yaml).*(?:parse|syntax|错误)/i.test(message)) return 'accountsYaml 不是合法的 YAML，请检查账号配置。 / Invalid account YAML.'
  return redactCredentials(message)
}

/** The connection carrier supplies authentication; a header alone never does. */
function carrierVerdict(request: Request): { status: number; message: string } | undefined {
  if (!['GET', 'POST'].includes(request.method)) return { status: 405, message: 'Use GET or POST' }
  if (request.headers.get('x-dsh-email-settings') !== '1') return { status: 403, message: 'Open settings from DSH' }
  const site = request.headers.get('sec-fetch-site')
  const origin = request.headers.get('origin')
  const desktop = origin === 'dsh-app://app'
  if (site && !['same-origin', 'none'].includes(site) && !desktop) return { status: 403, message: 'Open settings from the same DSH session' }
  if (origin && !desktop) {
    try {
      const source = new URL(origin)
      if (!['http:', 'https:'].includes(source.protocol) || source.host !== (request.headers.get('host') || new URL(request.url).host)) throw new Error('origin mismatch')
    } catch { return { status: 403, message: 'Open settings from the same DSH origin' } }
  }
  if (request.method === 'POST' && request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return { status: 415, message: 'Settings require application/json' }
}

/** Same-origin route serving the whale-girl courier image to the widget. */
export const WHALE_ASSET_ROUTE = '/_dsh/dsh-email/assets/whale'

const SKIN_PACKAGES = [
  '@dsh-external/dsh-client-ui-skin-orca-link',
  '@dsh-external/dsh-client-ui-skin-maid-atelier',
]

const WHALE_CREDIT = '鲸鱼娘：一创 上善（pixiv 62155430）· 二创 Small-tailqwq / dsh-deep-whale · CC BY-NC-SA 4.0（非商业）'

/** Built-in original whale-maid courier artwork needs no third-party credit line. */
const FALLBACK_CREDIT = ''

export type WhaleMood = 'deliver' | 'happy' | 'check'

const WHALE_MOOD_FILES: Record<WhaleMood, string> = {
  deliver: 'whale-fallback.png',
  happy: 'whale-happy.png',
  check: 'whale-check.png',
}

export function parseWhaleMood(rawUrl?: unknown): WhaleMood {
  if (typeof rawUrl !== 'string' || !rawUrl) return 'deliver'
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    const mood = parsed.searchParams.get('mood')
    if (mood === 'happy' || mood === 'check') return mood
  } catch {
    const match = /[?&]mood=(happy|check)\b/.exec(rawUrl)
    if (match?.[1] === 'happy' || match?.[1] === 'check') return match[1]
  }
  return 'deliver'
}

/**
 * One account as the settings page renders it: resolved connection parameters
 * plus whether a password exists. Passwords themselves never cross this
 * boundary — the card only needs to know if the field is filled.
 */
export interface AccountCardData {
  capability?: AccountCapability
  networkStatus?: NetworkRecord
  graphLoginUser?: string
  network?: NetworkPreference
  agentSendPolicy?: AgentSendPolicy
  mailMode?: 'send-receive' | 'receive-only'
  proxyMode?: 'inherit' | 'direct' | 'custom'
  hasProxy?: boolean
  receiveProtocol?: 'imap' | 'pop3'
  pop3?: Endpoint
  name: string
  /** undefined = 自定义服务器（无 provider 预设） */
  provider?: string
  /** 预设自带的显示名；没有 label 时省略，前端回退显示 provider 名 */
  providerLabel?: string
  user: string
  hasPassword: boolean
  sendTransport?: 'smtp' | 'graph'
  graphState?: 'none' | 'pending' | 'logged-in'
  /**
   * How this account authenticates. An `oauth2` card shows the device-code
   * login button instead of a 授权码, because Microsoft no longer accepts one.
   */
  authKind: 'oauth2' | 'password'
  /**
   * The `authKind` the account itself pins, when it pins one. `authKind` above
   * is the effective verdict (which pane the editor shows); this is whether the
   * user chose it, which is what the three-way selector has to render back —
   * without it「自动」and「显式密码」look identical and the escape hatch is
   * unreachable from the panel.
   */
  authKindDeclared?: 'oauth2' | 'password'
  /**
   * The application (client) id this account logs in through. Unlike a password
   * this is not a secret — a public-client id travels in every device-code
   * request — so the card carries the value itself and the editor can prefill
   * it. Omitted when the account names none, which means the built-in
   * registration below is the application that will be used.
   */
  clientId?: string
  graphWrite?: boolean
  legacyServerPreset?: boolean
  oauthProvider?: 'google' | 'microsoft'
  /**
   * Effective Outlook method, its account-level choice, and the inherited default shown in the editor.
   */
  oauthFlow?: OAuthFlow
  oauthFlowSetting?: OAuthFlow
  oauthDefaultFlow?: OAuthFlow
  oauthSharedClientId?: string
  hasClientSecret?: boolean
  /**
   * The application the login falls back to when the account names none: the
   * community registration the plugin ships. Carried on the card so the editor
   * can show which app the consent screen is about to name, instead of leaving
   * the user to guess — and so「no id of its own」stops looking like an error
   * that has to be fixed before a login can even start.
   */
  oauthDefaultClientId?: string
  /** Display name for the From header, when the account sets one. */
  senderName?: string
  /** Login user when it differs from the visible address (`user`). */
  authUser?: string
  /** Whether a login password separate from `password` is stored. */
  hasAuthPassword?: boolean
  /** Login state of an OAuth2 account: none / a device code in flight / logged in. */
  oauthState: OAuth2State
  oauthStorage?: ReturnType<typeof oauthStorageMode>
  /** The mailbox address the stored token belongs to (OAuth2 accounts only). */
  oauthUser?: string
  imap: { host: string; port: number; secure: boolean }
  smtp: { host: string; port: number; secure: boolean }
  inboxFolder: string
  saveSent?: boolean
  sentFolder?: string
  /** Exchange (EWS) accounts: the server address as stored and the pinned sign-in scheme. */
  ewsUrl?: string
  ewsAuth?: 'ntlm' | 'basic'
  isDefault: boolean
}

interface WhaleAsset {
  file: string
  contentType: string
  /** true = 用户本地安装的 dsh-deep-whale 皮肤（CC BY-NC-SA 4.0，需署名）；false = 内置回退图 */
  skin: boolean
  credit: string
}

/** Endpoint defaults for a card whose account (and preset) names no host yet. */
const IMAP_FALLBACK = { host: '', port: 993, secure: true }
const SMTP_FALLBACK = { host: '', port: 465, secure: true }

interface Endpoint {
  host: string
  port: number
  secure: boolean
}

interface CardEndpointInput {
  host?: string
  /** Null selects an embedded port or the protocol default. Omission leaves a stored port alone. */
  port?: number | null
  secure?: boolean
}

/** One account card as the editor sends it back; every field is optional. */
export interface AccountCardInput {
  graphLoginUser?: string
  network?: NetworkPreference
  agentSendPolicy?: AgentSendPolicy
  mailMode?: 'send-receive' | 'receive-only'
  /** Empty clears the override; direct disables environment proxies; absent preserves it. */
  proxy?: string
  receiveProtocol?: 'imap' | 'pop3'
  pop3?: CardEndpointInput
  name?: string
  /** Persisted account key before a UI rename. */
  originalName?: string
  provider?: string
  user?: string
  /**
   * 授权码，三态契约：undefined = 本卡片没提供（保留 YAML 里已存的 password 键），
   * '' = 明确清除（用户在 UI 里清空了密码框），非空 = 写入（数字/布尔先转字符串）。
   * 卡片永远拿不到明文（snapshot 只给 hasPassword），所以「没提供」绝不能当成
   * 「删除」：那会让每一次无关的卡片保存都静默清掉用户已存的授权码。
   */
  password?: string | number | boolean
  /**
   * OAuth2 应用（客户端）ID，三态契约与 password 相同：undefined = 本卡片没提供
   * （保留 YAML 里已存的 clientId 键），'' = 明确清除（回到内置的社区应用），非空 =
   * 写入。留空不等于不能用：内置注册就是默认值，这一栏是把默认值换成自己的应用。
   */
  clientId?: string
  graphWrite?: boolean
  clientSecret?: string
  oauthProvider?: 'google' | 'microsoft'
  /**
   * Sign-in method, three states: undefined = this card says nothing (the
   * stored key is kept), an empty string inherits, and an explicit method overrides the global choice.
   */
  oauthFlow?: string
  sendTransport?: 'smtp' | 'graph'
  /**
   * 发件显示名，三态契约同 clientId：undefined = 本卡片没提供（保留已存的
   * senderName 键），'' = 明确清除，非空 = 写入。只改收件人看到的名称，发件地址
   * 始终是 user。
   */
  senderName?: string
  /**
   * 登录账号（IMAP/SMTP 认证用），三态契约同上：undefined = 保留，'' = 清除（回到
   * 用 user 登录），非空 = 写入。别名/中继场景下 user 是发件地址，它才是登录名。
   */
  authUser?: string
  /**
   * 登录账号自己的密码，三态契约与 password 完全相同（undefined = 保留已存的值，
   * '' = 明确清除，非空 = 写入）。只有 authUser 与 user 不同、且密码也不一样时
   * 才需要。
   */
  authPassword?: string
  /**
   * 认证方式覆盖，三态契约同上：undefined = 本卡片没提供（保留已存的 authKind 键），
   * '' = 明确恢复「自动」（删掉该键，回到按 provider/主机派生），非空 = 钉住。
   * 这是给仍能用应用密码连 Exchange Online 的租户（混合/本地部署、SMTP AUTH 未关）
   * 留的退路，没有它，这类账号升级后只会看到「尚未登录」且无处可改。
   */
  authKind?: string
  inboxFolder?: string
  saveSent?: boolean
  sentFolder?: string
  imap?: CardEndpointInput
  smtp?: CardEndpointInput
  /** Exchange (EWS) server address; three states like senderName. */
  ewsUrl?: string
  /** Exchange sign-in scheme: '' or auto = automatic, ntlm, basic. */
  ewsAuth?: string
}

/**
 * One endpoint for the card, resolved from the provider preset: a preset value
 * wins where it has one, and a placeholder closes whatever is still missing.
 * Empty is a legitimate value — the card is the draft, not a validated config.
 */
function endpointOf(
  preset: { host?: string; port?: number; secure?: boolean } | undefined,
  fallback: Endpoint,
): Endpoint {
  const host = typeof preset?.host === 'string' ? preset.host : fallback.host
  const port = typeof preset?.port === 'number' ? preset.port : fallback.port
  const secure = typeof preset?.secure === 'boolean' ? preset.secure : fallback.secure
  return { host, port, secure }
}

/**
 * The endpoints a card shows, merged the way config resolution merges them: the
 * account's own `host`/`port`/`secure` win over the preset's, because those are
 * what the pool actually dials. A card that showed only the preset would name a
 * host the plugin never connects to.
 *
 * The account mapping comes straight from user YAML, so every value is narrowed
 * by type before it is merged — spreading a stray string or array would produce
 * index keys rather than endpoints. A field of the wrong type is ignored here
 * exactly as `endpointOf` ignores one in a preset.
 */
function accountEndpoint(
  preset: ProviderPreset['imap'] | ServerPreset['imap'] | undefined,
  own: unknown,
  fallback: Endpoint,
): Endpoint {
  const declared = own !== null && typeof own === 'object' && !Array.isArray(own) ? own as Record<string, unknown> : {}
  return endpointOf({
    host: typeof declared.host === 'string' && declared.host !== '' ? declared.host : preset?.host,
    port: typeof declared.port === 'number' ? declared.port : preset?.port,
    secure: typeof declared.secure === 'boolean' ? declared.secure : preset?.secure,
  }, fallback)
}

/**
 * Build the account cards for an accounts mapping. Parse-only by contract: a
 * half-filled account is exactly what the user is typing, so it must still
 * render as a card. Nothing here resolves, validates or touches the network —
 * an unknown provider degrades that one card's endpoints, never the list.
 *
 * Explicit account endpoints override the preset, exactly as in connection
 * resolution. The card reports them for display without writing them back.
 *
 * `tokens` is the OAuth2 login state, looked up once per snapshot rather than
 * per card: the token file is read from disk, and a card is rendered on every
 * keystroke of the settings editor.
 */
function buildAccountCards(
  raw: Record<string, unknown>,
  defaultAccount: string | undefined,
  presets: Record<string, ServerPreset>,
  tokens: (name: string, user: string,clientId?:string,provider?:'google'|'microsoft',secret?:string,flow?:string) => { state: OAuth2State; user?: string } = () => ({ state: 'none' }),
  defaults: Pick<EmailConfig, 'provider' | 'saveSent' | 'sentFolder' | 'oauthFlow' | 'oauthProvider' | 'clientId' | 'clientSecret' | 'authKind' | 'graphLoginUser'> = {},
): AccountCardData[] {
  const list: AccountCardData[] = []
  for (const [name, value] of Object.entries(raw)) {
    const account = value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {}
    const providerName = typeof account.provider === 'string' && account.provider !== '' ? account.provider : undefined
    const preset = providerName === undefined ? undefined : providerOf(providerName, presets)
    const imap = accountEndpoint(preset?.imap, account.imap, IMAP_FALLBACK)
    const pop3 = accountEndpoint({ host: POP3_PRESETS[providerName ?? ''] ?? '', port: 995, secure: true }, account.pop3, { host: '', port: 995, secure: true })
    pop3.host = pop3.host.trim() || POP3_PRESETS[providerName ?? ''] || ''
    // The same verdict resolution reaches: the provider, or the Exchange Online
    // host a custom preset or a hand-written endpoint points at. An account that
    // pins `authKind` in its YAML outranks the derivation, exactly as it does in
    // config resolution — a card that disagreed with the pool would offer an
    // OAuth2 login for a mailbox that authenticates with a password.
    const pinned = typeof account.authKind === 'string' ? account.authKind.trim().toLowerCase() : ''
    const legacyServerPreset = !!preset && ((providerName === EXCHANGE_PROVIDER && account.ewsUrl === undefined)
      || (providerName === 'exchange-graph' && account.graphWrite === undefined))
    const graph = !legacyServerPreset && providerName === 'exchange-graph'
    const method = graph ? 'oauth2' : pinned || defaults.authKind
    const authKind: 'oauth2' | 'password' = !legacyServerPreset && providerName === EXCHANGE_PROVIDER ? 'password' : method === 'oauth2' || method === 'password'
      ? method
      : isOAuth2Account(legacyServerPreset ? undefined : providerName, imap.host) ? 'oauth2' : 'password'
    const user = typeof account.user === 'string' ? account.user : ''
    // A public-client id is not a secret, so unlike the password it is handed
    // back for the editor to prefill: an account that names no application logs
    // in with the built-in one, and the card has to say which that is.
    const clientId = typeof account.clientId === 'string' ? account.clientId.trim() : ''
    const oauthProvider = graph ? 'microsoft' : account.oauthProvider === 'google' || account.oauthProvider === 'microsoft' ? account.oauthProvider
      : defaults.oauthProvider ?? (providerName === 'gmail' || imap.host.toLowerCase() === 'imap.gmail.com' ? 'google' : 'microsoft')
    const outlook = !graph && authKind === 'oauth2' && oauthProvider === 'microsoft'
    const oauthFlowSetting = accountOAuthFlow(account.oauthFlow)
    const defaultFlow = accountOAuthFlow(defaults.oauthFlow) ?? 'device'
    const oauthFlow = graph ? 'browser' : outlook ? oauthFlowSetting ?? defaultFlow : undefined
    const sharedClientId = graph && defaults.provider !== 'exchange-graph' ? '' : defaults.clientId?.trim() ?? ''
    const effectiveClient = typeof account.clientId === 'string' ? clientId : sharedClientId
    const secret = typeof account.clientSecret === 'string' ? account.clientSecret :
      (effectiveClient === sharedClientId ? defaults.clientSecret : undefined)
    const oauthDefaultClientId = outlook && !effectiveClient && oauthFlow === 'device' ? OUTLOOK_OAUTH2_CLIENT_ID : ''
    // The display name and the login user are not secrets, so — like clientId —
    // the card hands them back for the editor to prefill. A separate login
    // password is a secret and only ever reported as a boolean.
    const senderName = typeof account.senderName === 'string' ? account.senderName.trim() : ''
    const authUser = typeof account.authUser === 'string' ? account.authUser.trim() : ''
    // These options can be shared above an accountsYaml document. Reflect the
    // effective value without rewriting that document merely to display cards.
    const saveSent = account.saveSent ?? defaults.saveSent
    const sentFolder = account.sentFolder ?? defaults.sentFolder
    const oauth = graph
      ? { state: graphLogin.state(name, { user, clientId: effectiveClient, write: account.graphWrite === true }), user }
      : authKind === 'oauth2' ? tokens(name, user, effectiveClient, oauthProvider, secret, oauthFlow) : { state: 'none' as OAuth2State }
    const features = accountFeatures(account)
    const graphLoginUser = graph ? undefined : features.graphLoginUser ?? normalizeGraphLoginUser(defaults.graphLoginUser)
    list.push({
      ...features,
      ...(graphLoginUser !== undefined ? { graphLoginUser } : {}),
      ...(features.network ? { network: publicSettingsValue({ network: features.network }).network } : {}),
      proxyMode: account.proxy === 'direct' ? 'direct' : typeof account.proxy === 'string' && account.proxy.trim() !== '' ? 'custom' : 'inherit',
      hasProxy: typeof features.network?.proxyUrl === 'string' && features.network.proxyUrl !== '' || typeof account.proxy === 'string' && account.proxy.trim() !== '' && account.proxy !== 'direct',
      ...(account.receiveProtocol === 'pop3' ? { receiveProtocol: 'pop3' as const } : {}),
      pop3,
      name,
      provider: providerName,
      ...(legacyServerPreset ? { legacyServerPreset: true } : {}),
      ...(graph ? { graphWrite: account.graphWrite === true } : {}),
      ...(preset?.label !== undefined && preset.label !== '' ? { providerLabel: preset.label } : {}),
      user,
      hasPassword: typeof account.password === 'string' && account.password !== '' || typeof account.apiKey === 'string' && account.apiKey !== '',
      authKind,
      oauthProvider,
      ...(outlook ? { sendTransport: account.sendTransport === 'graph' ? 'graph' as const : 'smtp' as const } : {}),
      ...(outlook ? { graphState: graphOAuth.state(name,{user,clientId:effectiveClient,graphLoginUser:features.graphLoginUser ?? defaults.graphLoginUser}) } : {}),
      ...(oauthFlow ? { oauthFlow, oauthDefaultFlow: defaultFlow, ...(oauthFlowSetting ? { oauthFlowSetting } : {}) } : {}),
      ...(authKind === 'oauth2' && sharedClientId && typeof account.clientId !== 'string' ? { oauthSharedClientId: sharedClientId } : {}),
      hasClientSecret: typeof account.clientSecret === 'string' && account.clientSecret !== '',
      ...(pinned === 'oauth2' || pinned === 'password' ? { authKindDeclared: pinned } : {}),
      ...(clientId !== '' ? { clientId } : {}),
      ...(oauthDefaultClientId !== '' ? { oauthDefaultClientId } : {}),
      ...(senderName !== '' ? { senderName } : {}),
      ...(authUser !== '' ? { authUser } : {}),
      ...(typeof account.authPassword === 'string' && account.authPassword !== '' ? { hasAuthPassword: true } : {}),
      oauthState: oauth.state,
      ...(authKind === 'oauth2' ? { oauthStorage: oauthStorageMode() } : {}),
      ...(oauth.user !== undefined ? { oauthUser: oauth.user } : {}),
      imap,
      smtp: accountEndpoint(preset?.smtp, account.smtp, SMTP_FALLBACK),
      inboxFolder: typeof account.inboxFolder === 'string' && account.inboxFolder !== '' ? account.inboxFolder : 'INBOX',
      ...(typeof saveSent === 'boolean' ? { saveSent } : {}),
      ...(typeof sentFolder === 'string' ? { sentFolder } : {}),
      ...(providerName === EXCHANGE_PROVIDER && typeof account.ewsUrl === 'string' ? { ewsUrl: account.ewsUrl.trim() } : {}),
      ...(providerName === EXCHANGE_PROVIDER && (account.ewsAuth === 'ntlm' || account.ewsAuth === 'basic') ? { ewsAuth: account.ewsAuth } : {}),
      isDefault: name === defaultAccount,
    })
  }
  return list
}

/**
 * Parse the custom preset table. A broken text degrades to "no custom presets"
 * and reports why: the account cards must keep rendering so the user can fix
 * the YAML, and the writer must reach the same verdict as the reader — a name
 * that exists only in an unparseable table is not a name.
 */
function customPresetsOf(serverPresets: string | undefined): { custom: Record<string, ServerPreset>; error?: string } {
  try {
    return { custom: parseServerPresets(serverPresets ?? '') as Record<string, ServerPreset> }
  } catch (error) {
    return { custom: {}, error: messageOf(error, 'serverPresets 解析失败') }
  }
}

/** The 8 built-in presets plus whatever the user defined in serverPresets. */
function presetsSnapshot(serverPresets: string | undefined) {
  const builtin: Record<string, ProviderPreset> = {}
  for (const [name, preset] of Object.entries(PROVIDER_PRESETS)) {
    builtin[name] = { imap: { ...preset.imap }, smtp: { ...preset.smtp } }
  }
  return { builtin, ...customPresetsOf(serverPresets) }
}

/**
 * Resolve a provider name to its preset, in the same order resolveAccount()
 * uses: the 8 built-ins first, then the custom serverPresets. A name that
 * matches neither (or an inherited Object member) has no preset.
 */
function providerOf(name: string, custom: Record<string, ServerPreset>): EndpointPreset | undefined {
  if (Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, name)) return PROVIDER_PRESETS[name]
  return Object.prototype.hasOwnProperty.call(custom, name) ? custom[name] : undefined
}

/**
 * Decide which account is the default, mirroring resolveEmailSettings' order
 * (explicit default, then a lone account, then the YAML's own defaultAccount,
 * then an account literally named "default"). Returns the overall error for a
 * mapping that cannot be adjudicated at all.
 */
function adjudicateAccounts(
  raw: Record<string, unknown>,
  yamlDefault: string | undefined,
  rowDefault: string | undefined,
): { defaultAccount?: string; error?: string } {
  const names = Object.keys(raw)
  if (names.length === 0) {
    // No accounts in the YAML: nothing to adjudicate, but a row-level default
    // is still worth reporting.
    const row = (rowDefault ?? '').trim()
    return row === '' ? {} : { defaultAccount: row }
  }
  const explicit = (rowDefault ?? '').trim()
  if (explicit !== '') {
    if (!names.includes(explicit)) {
      return { error: `defaultAccount "${explicit}" 不存在，可用账号：${names.join('、')}` }
    }
    return { defaultAccount: explicit }
  }
  if (names.length === 1) return { defaultAccount: names[0] }
  if (yamlDefault !== undefined && names.includes(yamlDefault)) return { defaultAccount: yamlDefault }
  if (names.includes('default')) return { defaultAccount: 'default' }
  return { error: `配置了多个账号（${names.join('、')}），请设置 defaultAccount 指定默认账号` }
}

/**
 * True for a document that carries no mapping at all: blank text, or nothing
 * but comments. parseAccountsYaml rejects both, but for the editor "empty" is
 * a legitimate state ("no accounts yet"), not a syntax error.
 */
function isBlankAccountsText(text: string): boolean {
  return text.split('\n').every(line => {
    const trimmed = line.trim()
    return trimmed === '' || trimmed.startsWith('#')
  })
}

interface AccountsDraft {
  defaultAccount?: string
  error?: string
  list: AccountCardData[]
}

/**
 * Parse accountsYaml text into cards. Never throws: the editor calls this on
 * every keystroke, so a half-typed document is the normal case and comes back
 * as an error field rather than as an HTTP failure.
 *
 * The parsed mapping stays inside this function. It carries plaintext
 * passwords, and the editor only ever consumes the cards — which project
 * `hasPassword` instead of the secret — so no raw account leaves here.
 */
function readAccountsDraft(
  text: string,
  presets: Record<string, ServerPreset>,
  rowDefault?: string,
  tokens: (name: string, user: string,clientId?:string,provider?:'google'|'microsoft',secret?:string,flow?:string) => { state: OAuth2State; user?: string } = () => ({ state: 'none' }),
  defaults: Pick<EmailConfig, 'provider' | 'saveSent' | 'sentFolder' | 'oauthFlow' | 'oauthProvider' | 'clientId' | 'clientSecret' | 'authKind' | 'graphLoginUser'> = {},
): AccountsDraft {
  if (isBlankAccountsText(text)) {
    const { defaultAccount, error } = adjudicateAccounts({}, undefined, rowDefault)
    return { ...(defaultAccount !== undefined ? { defaultAccount } : {}), list: [], ...(error !== undefined ? { error } : {}) }
  }
  let raw: Record<string, unknown> = {}
  let yamlDefault: string | undefined
  try {
    const parsed = parseAccountsYaml(text)
    raw = parsed.map as unknown as Record<string, unknown>
    yamlDefault = parsed.defaultAccount
  } catch (caught) {
    // No mapping could be read: report it and hand back an empty draft.
    const message = messageOf(caught, 'accountsYaml 解析失败')
    return { list: [], error: message.includes('对象映射') ? 'accountsYaml 必须是一个对象映射（账号名 -> 账号配置）' : safeSettingsMessage(caught, 'accountsYaml 解析失败') }
  }
  const verdict = adjudicateAccounts(raw, yamlDefault, rowDefault)
  return {
    ...(verdict.defaultAccount !== undefined ? { defaultAccount: verdict.defaultAccount } : {}),
    list: buildAccountCards(raw, verdict.defaultAccount, presets, tokens, defaults),
    ...(verdict.error !== undefined ? { error: verdict.error } : {}),
  }
}

/**
 * The OAuth2 login state lookup for a card list. The token file is read once
 * and answered from memory afterwards: the editor calls parseAccounts on every
 * keystroke, and one disk read per card would be paid on each of them.
 */
function tokenLookup() {
  const cache = new Map<string, { state: OAuth2State; user?: string }>()
  return (name:string, user:string,clientId?:string,provider?:'google'|'microsoft',secret?:string,flow?:string) => {
    const key = JSON.stringify([name,user,clientId,provider,secret,flow])
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    const fresh = oauth2StateOf(name, user,clientId,provider,secret,flow as any)
    cache.set(key, fresh)
    return fresh
  }
}

/** The raw key a Pair is stored under (an unquoted `163:` parses as a number). */
function rawKeyOf(pair: { key: unknown }): unknown {
  const key = pair.key
  return key !== null && typeof key === 'object' && 'value' in key ? (key as { value: unknown }).value : key
}

/** A Pair's key as text, so lookups match `163:` and `"163":` alike. */
function keyTextOf(pair: { key: unknown }): string {
  return String(rawKeyOf(pair))
}

/**
 * Write one known account field: an empty or absent value deletes the key
 * instead of storing '' (a stored provider: '' resolves as 「provider "" 未知」).
 */
function writeField(node: YAMLMap, key: string, value: unknown): void {
  if (value === undefined || value === '') {
    node.delete(key)
    return
  }
  node.set(key, value)
}

/** A scalar/sequence value cannot carry account fields; swap in a map. */
function ensureMap(doc: Document, node: YAMLMap, key: unknown): YAMLMap {
  const existing = node.get(key, true)
  if (isMap(existing)) return existing
  const fresh = doc.createNode({}) as unknown as YAMLMap
  // Set under the *stored* key, not its text form: `163:` parses as the number
  // 163, and set('163', …) would add a second, quoted key beside it.
  node.set(key, fresh)
  return fresh
}

/**
 * Wash the endpoint fields out of one stored imap/smtp node.
 *
 * An account stores a provider id; host/port/secure are expanded from the
 * preset at resolution time, so a hand-written copy is stale by definition and
 * must not survive an edit. Only those three keys go: an advanced key the card
 * does not model (socketTimeoutMs, connectionTimeoutMs) is not an endpoint and
 * stays exactly where it was. An endpoint map left with nothing in it is
 * removed, so the account keeps only the fields that still mean something.
 */
function washEndpoint(account: YAMLMap, key: 'imap' | 'smtp'): void {
  const target = account.get(key, true)
  if (!isMap(target)) return
  for (const field of ['host', 'port', 'secure']) target.delete(field)
  if (target.items.length === 0) account.delete(key)
}

/**
 * Write one card endpoint into the account's own `imap`/`smtp`/`pop3` map.
 *
 * Only a custom-server account (no provider) and a POP3 account store their
 * endpoints on the account; a provider-backed IMAP account gets them from the
 * preset at resolution time. An empty host means "the card has nothing to say
 * about this endpoint", so the key is removed rather than left behind pointing
 * at the server the user just cleared.
 */
function normalizeCardEndpoint(key: 'imap' | 'smtp' | 'pop3', endpoint: CardEndpointInput): { host: string; port?: number; secure?: boolean } | undefined {
  const { port: explicitPort } = endpoint
  if (explicitPort != null && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)) {
    throw new Error(key.toUpperCase() + ' 端口必须在 1-65535 之间')
  }
  if (endpoint.secure !== undefined && typeof endpoint.secure !== 'boolean') throw new Error('TLS 开关必须为布尔值')
  if (endpoint.host !== undefined && typeof endpoint.host !== 'string') throw new Error(key.toUpperCase() + ' 主机地址无效')
  const { host, port: embeddedPort } = splitMailHost(endpoint.host)
  if (host === '') return undefined
  const problem = mailHostProblem(host)
  if (problem !== undefined) throw new Error(key.toUpperCase() + ' 主机地址无效（' + problem + '）；只填服务器地址，例如 mail.example.com')
  const defaultPort = key === 'imap' ? IMAP_FALLBACK.port : key === 'smtp' ? SMTP_FALLBACK.port : 995
  const port = explicitPort ?? embeddedPort ?? (explicitPort === null ? defaultPort : undefined)
  return { host, ...(port !== undefined ? { port } : {}), ...(endpoint.secure !== undefined ? { secure: endpoint.secure } : {}) }
}

function writeEndpoint(doc: Document, account: YAMLMap, key: 'imap' | 'smtp' | 'pop3', endpoint: CardEndpointInput): void {
  const normalized = normalizeCardEndpoint(key, endpoint)
  if (!normalized) {
    account.delete(key)
    return
  }
  const target = ensureMap(doc, account, key)
  for (const [field, value] of Object.entries(normalized)) target.set(field, value)
}

/**
 * The `provider` value that may be written back to accountsYaml.
 *
 * The account stores a provider *id* and nothing else, so a name the provider
 * table can resolve is exactly what belongs in the document: a built-in preset,
 * or a custom `serverPresets` entry (resolveAccount() consults built-ins first
 * and then the custom table). Anything else — a name the user typed that no
 * preset defines, '' — is dropped, because persisting it would only produce
 * 「账号 "work" 的 provider "corp" 未知」 on the very next connection.
 *
 * `customNames` is the set of preset names in effect for this request. The card
 * editor posts its own control bundle, and an older front end sends no
 * serverPresets at all: the empty set then reproduces the previous
 * "built-ins only" behaviour rather than inventing names.
 *
 * hasOwnProperty, not a plain lookup: `constructor`/`toString` must not be
 * mistaken for preset names through the prototype chain.
 */
function persistedProvider(provider: unknown, customNames: ReadonlySet<string>): string | undefined {
  if (typeof provider !== 'string' || provider === '') return undefined
  if (provider === 'agentmail' || provider === 'agentmail-eu' || provider === EXCHANGE_PROVIDER || provider === 'exchange-graph') return provider
  if (Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, provider)) return provider
  return customNames.has(provider) ? provider : undefined
}

/**
 * Mirror of config.ts' normalizeAccountForYaml for the card shape: provider ''
 * disappears (writing it back resolves as 「provider "" 未知」) and a numeric
 * password becomes a string (YAML would otherwise read back a number).
 *
 * A provider-backed card's `imap`/`smtp` are deliberately *not* written: an
 * account stores a provider id, and the endpoints are expanded from the preset
 * table at resolution time. Writing them back would freeze a stale copy of a
 * preset the user may later edit. A custom-server card (no provider) is the
 * exception — its endpoints exist nowhere else, so they are written.
 *
 * `inheritedPassword` is the value stored in the source YAML for this account.
 * It is used only when the card carries no password at all — see the three-state
 * contract on AccountCardInput: the card omits the field whenever the editor has
 * nothing to say about it, which must leave the stored secret untouched.
 */
/** Only declared account options are projected; inherited choices stay inherited. */
function validateAccountFeaturesYaml(text: string): void {
  if (!text.trim()) return
  const raw = parseAccountsYaml(text).map as Record<string, unknown>
  for (const account of Object.values(raw)) {
    if (account !== null && typeof account === 'object' && !Array.isArray(account)) accountFeatures(account as Record<string, unknown>)
  }
}

function accountFeatures(raw: Record<string, unknown>): Pick<AccountCardInput, 'network' | 'agentSendPolicy' | 'mailMode' | 'sendTransport' | 'graphLoginUser'> {
  const out: Pick<AccountCardInput, 'network' | 'agentSendPolicy' | 'mailMode' | 'sendTransport' | 'graphLoginUser'> = {}
  if(raw.sendTransport !== undefined) {
    if(!['smtp','graph'].includes(raw.sendTransport as string)) throw new Error('Invalid sendTransport')
    out.sendTransport=raw.sendTransport as 'smtp'|'graph'
  }
  if (raw.graphLoginUser !== undefined) out.graphLoginUser = normalizeGraphLoginUser(raw.graphLoginUser) ?? ''
  if (raw.network !== undefined) out.network = editedNetwork(raw.network, undefined)
  if (raw.agentSendPolicy !== undefined) out.agentSendPolicy = parseAgentSendPolicy(raw.agentSendPolicy)
  if (raw.mailMode !== undefined) {
    if (raw.mailMode !== 'send-receive' && raw.mailMode !== 'receive-only') throw new Error('Invalid mailMode')
    out.mailMode = raw.mailMode
  }
  return out
}

function editedNetwork(value: unknown, previous: unknown): NetworkPreference {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const network = { ...value } as Record<string, unknown>
    const prior = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as NetworkPreference : undefined
    if (network.proxyUrl === undefined && prior?.proxyUrl !== undefined) network.proxyUrl = prior.proxyUrl
    if (typeof network.proxyUrl === 'string') network.proxyUrl = openSettingsText('network.proxyUrl', network.proxyUrl)
    value = network
  }
  return normalizeSettingsNetwork(value)
}

function normalizeCardForYaml(
  card: AccountCardInput,
  customNames: ReadonlySet<string>,
  inheritedPassword?: unknown,
  inheritedAuthPassword?: unknown,
  inheritedProxy?: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (card.proxy === undefined) { if (inheritedProxy !== undefined) out.proxy = inheritedProxy }
  else {
    if (typeof card.proxy !== 'string') throw new Error('Invalid proxy address; credentials are hidden')
    if (card.proxy.trim() !== '') out.proxy = card.proxy.trim()
  }
  if (card.receiveProtocol !== undefined) out.receiveProtocol = card.receiveProtocol
  if (card.pop3 !== undefined) {
    const pop3 = normalizeCardEndpoint('pop3', card.pop3)
    if (pop3) out.pop3 = pop3
  }
  if (card.receiveProtocol === 'pop3' && card.smtp !== undefined) {
    const smtp = normalizeCardEndpoint('smtp', card.smtp)
    if (smtp) out.smtp = smtp
  }
  const provider = persistedProvider(card.provider, customNames)
  if (provider !== undefined) out.provider = provider
  // A custom-server account (no provider) carries its endpoints itself: there is
  // no preset to expand them from. A provider-backed account's endpoints stay
  // out of the document so they cannot freeze a stale copy of its preset. Only a
  // card that explicitly names no provider counts — an unknown provider name is
  // not a server choice.
  if (typeof card.provider !== 'string' || card.provider.trim() === '') {
    if (provider === undefined && card.receiveProtocol !== 'pop3') {
      for (const key of ['imap', 'smtp'] as const) {
        const endpoint = card[key]
        if (endpoint === undefined) continue
        const normalized = normalizeCardEndpoint(key, endpoint)
        if (normalized) out[key] = normalized
      }
    }
  }
  if (card.provider === 'exchange-graph' && card.graphWrite !== undefined) out.graphWrite = card.graphWrite === true
  if (card.user !== undefined) out.user = card.user
  if (card.password === undefined) {
    // 未提供 = 保持原样，且原样包括「原来是什么类型」：数字密码原样留下数字。
    if (inheritedPassword !== undefined) out.password = inheritedPassword
  } else if (card.password === '') {
    // '' = 明确清除：不写 password 键。
  } else {
    out.password = typeof card.password === 'number' || typeof card.password === 'boolean'
      ? String(card.password)
      : card.password
  }
  // Same three-state contract as the in-place writer: a card that does not
  // model the field says nothing about it, '' clears it, a value is written
  // trimmed. Losing this on the degraded path would silently log the account
  // out of its application.
  if (card.clientId !== undefined) {
    const clientId = String(card.clientId).trim()
    if (clientId !== '') out.clientId = clientId
  }
  // '' means「back to automatic」, which is the absence of the key.
  if (card.authKind !== undefined) {
    const authKind = String(card.authKind).trim().toLowerCase()
    if (authKind !== '') out.authKind = authKind
  }
  // An explicit device choice can override a global browser default.
  if (card.oauthFlow !== undefined) {
    const flow = String(card.oauthFlow).trim().toLowerCase()
    if (flow !== '' && flow !== 'device' && flow !== 'browser') throw new Error('登录方式只能是 device 或 browser')
    if (flow === 'device' || flow === 'browser') out.oauthFlow = flow
  }
  if (card.sendTransport !== undefined) {
    if (!['smtp','graph'].includes(card.sendTransport)) throw new Error('sendTransport must be smtp or graph')
    out.sendTransport = card.sendTransport
  }
  if (card.graphLoginUser !== undefined) {
    const login = normalizeGraphLoginUser(card.graphLoginUser)
    out.graphLoginUser = login ?? ''
  }
  if (card.inboxFolder !== undefined) out.inboxFolder = card.inboxFolder
  if (provider === EXCHANGE_PROVIDER) {
    if (card.ewsUrl !== undefined && String(card.ewsUrl).trim() !== '') out.ewsUrl = String(card.ewsUrl).trim()
    const auth = cardEwsAuth(card.ewsAuth)
    if (auth) out.ewsAuth = auth
  }
  if (card.saveSent !== undefined) {
    if (typeof card.saveSent !== 'boolean') throw new Error('saveSent must be a boolean')
    out.saveSent = card.saveSent
  }
  if (card.sentFolder !== undefined) {
    if (typeof card.sentFolder !== 'string' || /[\r\n\0]/.test(card.sentFolder) || card.sentFolder.length > 1024) throw new Error('Invalid sentFolder')
    // Empty explicitly opts out of a shared folder and restores discovery.
    out.sentFolder = card.sentFolder.trim()
  }
  if (card.senderName !== undefined) {
    const senderName = String(card.senderName).trim()
    if (senderName !== '') out.senderName = senderName
  }
  if (card.authUser !== undefined) {
    const authUser = String(card.authUser).trim()
    if (authUser !== '') out.authUser = authUser
  }
  if (card.authPassword === undefined) {
    // Same contract as password: a card that says nothing must not delete it.
    if (inheritedAuthPassword !== undefined) out.authPassword = inheritedAuthPassword
  } else if (card.authPassword !== '') {
    out.authPassword = String(card.authPassword)
  }
  return out
}

/** The pinned Exchange sign-in scheme of a card; '' means automatic. */
function cardEwsAuth(value: unknown): '' | 'ntlm' | 'basic' {
  if (value === undefined) return ''
  const auth = String(value).trim().toLowerCase()
  if (auth !== '' && auth !== 'auto' && auth !== 'ntlm' && auth !== 'basic') throw new Error('Exchange 登录方式只能是自动、NTLM 或 Basic / The Exchange sign-in method must be automatic, NTLM or Basic')
  return auth === 'ntlm' || auth === 'basic' ? auth : ''
}

/** One secret key stored in the source YAML for one account, if it is there. */
function storedSecretOf(raw: Record<string, unknown>, name: string, key: string): { present: boolean; value: unknown } {
  const account = raw[name]
  if (account === null || typeof account !== 'object' || Array.isArray(account)) return { present: false, value: undefined }
  if (!Object.prototype.hasOwnProperty.call(account, key)) return { present: false, value: undefined }
  return { present: true, value: (account as Record<string, unknown>)[key] }
}

function storedPasswordOf(raw: Record<string, unknown>, name: string): { present: boolean; value: unknown } {
  return storedSecretOf(raw, name, 'password')
}

function storedAuthPasswordOf(raw: Record<string, unknown>, name: string): { present: boolean; value: unknown } {
  return storedSecretOf(raw, name, 'authPassword')
}

/**
 * Fallback writer: loses comments but keeps the semantics the cards describe.
 *
 * `source` is the draft being replaced, re-read only to recover passwords the
 * cards do not carry — a card never holds a plaintext password, so without this
 * every degraded save would silently drop the stored secrets. The read is
 * best-effort by nature: this path is reached precisely when the document could
 * not be edited in place, and an unparseable document cannot lend its passwords
 * back. When that happens and a card has nothing to say about its password, the
 * secret is gone and `passwordsDropped` says so.
 */
function fallbackSerialize(
  cards: AccountCardInput[],
  defaultAccount: string,
  source: string,
  customNames: ReadonlySet<string>,
): { accountsYaml: string; passwordsDropped?: boolean } {
  let stored: Record<string, unknown> | undefined
  try {
    stored = parseAccountsYaml(source).map as unknown as Record<string, unknown>
  } catch {
    stored = undefined
  }
  let passwordsDropped = false
  const raw: Record<string, unknown> = {}
  for (const card of cards) {
    const name = card.name as string
    let inherited: unknown
    let inheritedAuthPassword: unknown
    let inheritedProxy: unknown
    if (stored === undefined) {
      // Nothing could be read back: a silent card may be losing a real secret.
      if (card.password === undefined) passwordsDropped = true
    } else {
      const { present, value } = storedPasswordOf(stored, name)
      if (present) inherited = value
      const auth = storedAuthPasswordOf(stored, name)
      if (auth.present) inheritedAuthPassword = auth.value
      const proxy = storedSecretOf(stored, name, 'proxy')
      if (proxy.present) inheritedProxy = proxy.value
    }
    const normalized = normalizeCardForYaml(card, customNames, inherited, inheritedAuthPassword, inheritedProxy)
    raw[name] = normalized
    const previous = stored?.[card.originalName || name] as Record<string,unknown>|undefined
    const features = accountFeatures({ ...previous, ...Object.fromEntries(Object.entries(card).filter(([, value]) => value !== undefined)) })
    if (card.network !== undefined) features.network = editedNetwork(card.network, previous?.network)
    Object.assign(normalized, features)
    const sameClient = card.clientId === undefined || card.clientId === previous?.clientId
    const sameIssuer = normalized.provider === previous?.provider
    const secret = card.clientSecret ?? (sameClient && sameIssuer ? previous?.clientSecret : undefined)
    if (typeof secret === 'string' && secret) normalized.clientSecret = secret
    if (card.oauthProvider) normalized.oauthProvider = card.oauthProvider
  }
  return {
    accountsYaml: serializeAccountsYaml(raw, defaultAccount),
    ...(passwordsDropped ? { passwordsDropped: true } : {}),
  }
}

/**
 * Rewrite the accountsYaml draft from the card list.
 *
 * The card list is the complete desired set: an account key the cards do not
 * name is removed, a name the document does not have is created, and a renamed
 * card therefore deletes the old key and adds the new one. Editing happens on
 * the parsed Document so comments survive and unknown keys (socketTimeoutMs,
 * …) stay exactly where they were.
 */
function serializeAccountsDraft(
  source: string,
  cards: AccountCardInput[],
  defaultAccount: string,
  customNames: ReadonlySet<string>,
): { accountsYaml: string; commentsDropped?: boolean; passwordsDropped?: boolean } {
  const doc = parseDocument(source)
  // parseDocument never throws — a broken document surfaces as doc.errors, and
  // String(doc) then refuses to run at all. Degrade to the stringify path.
  if (doc.errors.length > 0) return { ...fallbackSerialize(cards, defaultAccount, source, customNames), commentsDropped: true }
  let root: YAMLMap
  if (doc.contents === null) {
    root = doc.createNode({}) as unknown as YAMLMap
    doc.contents = root as any
  } else if (isMap(doc.contents)) {
    root = doc.contents as YAMLMap
  } else {
    // A sequence or scalar document cannot carry accounts at all.
    return { ...fallbackSerialize(cards, defaultAccount, source, customNames), commentsDropped: true }
  }

  const desired = new Set(cards.map(card => card.name as string))
  if (desired.size !== cards.length) throw new Error('账号名重复，不能覆盖已有账号')
  // Rename the YAML node before filtering, retaining secrets and advanced keys.
  // originalName may already have been renamed by a preceding auto-save.
  const renameTargets = new Set<string>()
  for (const card of cards) {
    const from = card.originalName
    const to = card.name as string
    if (!from || from === to || !root.has(from)) continue
    if (root.has(to) || renameTargets.has(from)) throw new Error('账号名已存在，不能覆盖已有账号')
    const pair = root.items.find(item => keyTextOf(item) === from)
    if (pair !== undefined) {
      pair.key = doc.createNode(to)
      renameTargets.add(from)
    }
  }
  const seen = new Set<string>()
  for (const pair of [...root.items]) {
    const name = keyTextOf(pair)
    if (name === 'defaultAccount') continue
    // Remove accounts the cards dropped, and collapse a duplicate spelling
    // (`163:` and `"163":`) onto a single key.
    if (!desired.has(name) || seen.has(name)) {
      root.delete(rawKeyOf(pair))
      continue
    }
    seen.add(name)
  }

  for (const card of cards) {
    const name = card.name as string
    const pair = root.items.find(item => keyTextOf(item) === name)
    let account: YAMLMap
    if (pair === undefined) {
      account = doc.createNode({}) as unknown as YAMLMap
      root.set(name, account)
    } else {
      // Reuse the stored key node (163 vs "163") so the name keeps its spelling.
      account = ensureMap(doc, root, rawKeyOf(pair))
    }
    // The provider is the account's whole connection identity: a resolvable
    // preset name is written, anything else deletes the key. Endpoints are
    // never written — a stored copy is washed out below instead.
    const previousProvider = account.get('provider')
    const nextProvider = persistedProvider(card.provider, customNames)
    if (nextProvider !== previousProvider || card.clientId !== undefined && String(card.clientId).trim() !== String(account.get('clientId') || '').trim()) account.delete('clientSecret')
    if (nextProvider !== previousProvider) account.delete('oauthProvider')
    if (card.clientSecret !== undefined) writeField(account,'clientSecret',String(card.clientSecret))
    if (card.oauthProvider !== undefined) {
      if (!['google','microsoft'].includes(card.oauthProvider)) throw new Error('Invalid OAuth provider')
      writeField(account,'oauthProvider',card.oauthProvider)
    }
    const apiProvider = (value: unknown) => value === 'agentmail' || value === 'agentmail-eu'
    // An Exchange password is the Windows sign-in, not a mail app password: never carry one across.
    const credentialKind = (value: unknown, ewsUrl: unknown, graphWrite: unknown) => {
      if (value === EXCHANGE_PROVIDER && (!customNames.has(value) || ewsUrl !== undefined)) return 'exchange'
      if (value === 'exchange-graph' && (!customNames.has(value) || graphWrite !== undefined)) return 'graph'
      return apiProvider(value) ? 'api' : 'mail'
    }
    const before = credentialKind(previousProvider, account.get('ewsUrl'), account.get('graphWrite'))
    const after = credentialKind(nextProvider, card.ewsUrl, card.graphWrite)
    const switchingToManual = typeof previousProvider === 'string' && nextProvider === undefined
      && !card.provider && (card.imap !== undefined || card.pop3 !== undefined)
    if (switchingToManual || before !== after || after === 'graph') {
      account.delete('password'); account.delete('apiKey'); account.delete('authPassword'); account.delete('authKind')
      // An Exchange sign-in name is a Windows login; a card that sends one writes it back below.
      if (before === 'exchange' || after === 'exchange' || after === 'graph') account.delete('authUser')
    }
    if (switchingToManual) account.delete('clientId')
    if (card.password !== undefined && apiProvider(nextProvider)) account.delete('apiKey')
    if (after === 'graph') {
      if (card.graphWrite !== undefined) writeField(account, 'graphWrite', card.graphWrite === true)
    } else account.delete('graphWrite')
    writeField(account, 'provider', nextProvider)
    writeField(account, 'user', card.user)
    // senderName / authUser are plain three-state fields (undefined = 保持原样,
    // '' = 清除, 非空 = 写入) — writeField already implements exactly that.
    // An undefined field means "this card says nothing" — writeField would read
    // that as「delete」, so the guard has to live here, not inside it.
    if (card.senderName !== undefined) writeField(account, 'senderName', String(card.senderName).trim())
    if (card.authUser !== undefined) writeField(account, 'authUser', String(card.authUser).trim())
    if (card.proxy !== undefined) {
      if (typeof card.proxy !== 'string') throw new Error('代理地址必须是文本')
      writeField(account, 'proxy', card.proxy.trim())
    }
    if (card.network !== undefined) account.set('network', editedNetwork(card.network, account.get('network', true)?.toJSON?.() ?? account.get('network')))
    if (card.agentSendPolicy !== undefined) account.set('agentSendPolicy', parseAgentSendPolicy(card.agentSendPolicy))
    if (card.mailMode !== undefined) {
      if (card.mailMode !== 'send-receive' && card.mailMode !== 'receive-only') throw new Error('Invalid mailMode')
      account.set('mailMode', card.mailMode)
    }
    // authPassword is a secret and follows the password contract verbatim: the
    // card never carries the plaintext, so an omitted field must leave the
    // stored key — value, position and comment — untouched.
    if (card.authPassword === undefined) {
      // 未提供 = 保持原样：什么都不写。
    } else if (card.authPassword === '') {
      account.delete('authPassword')
    } else {
      account.set('authPassword', String(card.authPassword))
    }
    // Password is three-state, unlike every other field: the card is never given
    // the plaintext (snapshot exposes hasPassword only), so an omitted password
    // means "the editor has nothing to say" and the stored key must survive
    // untouched — value, position and comment. Only an explicit '' clears it.
    if (card.password === undefined) {
      // 未提供 = 保持原样：什么都不写。
    } else if (card.password === '') {
      account.delete('password')
    } else {
      // Same coercion as normalizeAccountForYaml: a numeric password must be
      // written as a string, or YAML reads it back as a number.
      account.set('password', typeof card.password === 'number' || typeof card.password === 'boolean'
        ? String(card.password)
        : card.password)
    }
    // clientId is three-state for the same reason: a card that does not model
    // the field — a password account, an older editor — has nothing to say about
    // it, and a value the user typed into the YAML must survive an unrelated
    // save. Only an explicit '' clears it.
    if (card.clientId === undefined) {
      // 未提供 = 保持原样：什么都不写。
    } else {
      writeField(account, 'clientId', String(card.clientId).trim())
    }
    // Same three states, and here '' is meaningful rather than merely empty: it
    // takes the pin back off, returning the account to the derivation.
    if (card.authKind !== undefined) {
      writeField(account, 'authKind', String(card.authKind).trim().toLowerCase())
    }
    // Three states again: '' and `device` both take the key off (the default).
    if (card.oauthFlow !== undefined) {
      const flow = String(card.oauthFlow).trim().toLowerCase()
      if (flow !== '' && flow !== 'device' && flow !== 'browser') throw new Error('登录方式只能是 device 或 browser')
      writeField(account, 'oauthFlow', flow)
    }
    if(card.sendTransport !== undefined) {
      if(!['smtp','graph'].includes(card.sendTransport)) throw new Error('sendTransport must be smtp or graph')
      account.set('sendTransport',card.sendTransport)
    }
    if (card.graphLoginUser !== undefined) account.set('graphLoginUser', normalizeGraphLoginUser(card.graphLoginUser) ?? '')
    if (after === 'graph') {
      for (const key of ['password', 'authPassword', 'authUser', 'apiKey', 'authKind', 'clientSecret', 'graphLoginUser', 'sendTransport', 'oauthFlow']) account.delete(key)
    }
    writeField(account, 'inboxFolder', card.inboxFolder)
    if (after === 'exchange') {
      if (card.ewsUrl !== undefined) writeField(account, 'ewsUrl', String(card.ewsUrl).trim())
      if (card.ewsAuth !== undefined) writeField(account, 'ewsAuth', cardEwsAuth(card.ewsAuth))
    } else if (previousProvider === EXCHANGE_PROVIDER) {
      account.delete('ewsUrl')
      account.delete('ewsAuth')
    }
    if (card.saveSent !== undefined) {
      if (typeof card.saveSent !== 'boolean') throw new Error('saveSent must be a boolean')
      account.set('saveSent', card.saveSent)
    }
    if (card.sentFolder !== undefined) {
      if (typeof card.sentFolder !== 'string' || /[\r\n\0]/.test(card.sentFolder) || card.sentFolder.length > 1024) throw new Error('Invalid sentFolder')
      account.set('sentFolder', card.sentFolder.trim())
    }
    if (card.receiveProtocol !== undefined) {
      if (!['imap', 'pop3'].includes(card.receiveProtocol)) throw new Error('收信协议只能是 IMAP 或 POP3')
      account.set('receiveProtocol', card.receiveProtocol)
    }
    // Endpoints are never written for a provider-backed account: they come from
    // the preset, or from what the account already stores. They are washed only
    // when the provider actually changed, because that is the one case where the
    // stored copy is stale by definition — it belongs to the previous provider.
    // Washing on every save would repoint a self-hosted account at the preset
    // merely because the user opened this panel.
    if (nextProvider !== undefined && nextProvider !== previousProvider) {
      washEndpoint(account, 'imap')
      washEndpoint(account, 'smtp')
      account.delete('pop3')
    }
    // A POP3 account stores its own endpoints regardless of provider: the
    // protocol is an account-level choice, not something a preset can supply.
    if (card.receiveProtocol === 'pop3') {
      for (const key of ['pop3', 'smtp'] as const) {
        const endpoint = card[key]
        if (endpoint) writeEndpoint(doc, account, key, endpoint)
      }
    }
    // A custom-server account (no provider) has no preset to expand from, so its
    // endpoints live on the account itself. A provider-backed IMAP account never
    // writes them, and the wash above removed any stale copy when it changed.
    // Only a card that explicitly names no provider counts: an unknown provider
    // name is not a server choice, and must not be reinterpreted as one.
    const customServer = typeof card.provider !== 'string' || card.provider.trim() === ''
    if (customServer && nextProvider === undefined && card.receiveProtocol !== 'pop3') {
      for (const key of ['imap', 'smtp'] as const) {
        const endpoint = card[key]
        if (endpoint) writeEndpoint(doc, account, key, endpoint)
      }
    }
  }

  if (defaultAccount !== '') root.set('defaultAccount', defaultAccount)
  else root.delete('defaultAccount')

  // No accounts left: '' (never '{}'). resolveEmailSettings decides "is the
  // YAML authoritative" with .trim(), so an empty mapping must stay empty.
  const accountKeys = root.items.filter(pair => keyTextOf(pair) !== 'defaultAccount').length
  if (accountKeys === 0) return { accountsYaml: '' }
  return { accountsYaml: String(doc) }
}

const whaleCache = new Map<WhaleMood, WhaleAsset | null>()

function pickFromDir(dir: string): string | null {
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return null
  }
  const images = names.filter(name => /\.(webp|png|jpe?g)$/i.test(name))
  if (images.length === 0) return null
  const preferred = images.find(name => /^light-hero/i.test(name)) ?? images.find(name => /^light-active/i.test(name))
  return join(dir, preferred ?? images[0])
}

function contentTypeOf(file: string): string {
  if (/\.webp$/i.test(file)) return 'image/webp'
  if (/\.jpe?g$/i.test(file)) return 'image/jpeg'
  return 'image/png'
}

/**
 * Locate the whale-girl artwork at runtime. Skin art is never bundled: it is
 * CC BY-NC-SA 4.0, so dsh-email only serves it from the user's own installed
 * dsh-deep-whale skin package (with the attribution chain shown in the
 * widget). Without the skin, the built-in original whale-maid courier sprite
 * for the requested mood (`deliver` | `happy` | `check`) is served.
 */
function findWhaleAsset(mood: WhaleMood = 'deliver'): WhaleAsset | null {
  if (whaleCache.has(mood)) return whaleCache.get(mood) ?? null
  const packageDir = dirname(dirname(fileURLToPath(import.meta.url)))
  const roots = [process.cwd(), dirname(packageDir)]
  for (const root of roots) {
    for (const pkg of SKIN_PACKAGES) {
      for (const base of [join(root, 'node_modules', pkg, 'assets'), join(root, pkg, 'assets')]) {
        const file = pickFromDir(base)
        if (file !== null) {
          const asset: WhaleAsset = { file, contentType: contentTypeOf(file), skin: true, credit: WHALE_CREDIT }
          whaleCache.set(mood, asset)
          return asset
        }
      }
    }
  }
  const assetsDir = join(packageDir, 'assets')
  const preferred = join(assetsDir, WHALE_MOOD_FILES[mood])
  const fallback = join(assetsDir, WHALE_MOOD_FILES.deliver)
  const file = existsSync(preferred) ? preferred : (existsSync(fallback) ? fallback : null)
  const asset: WhaleAsset | null = file ? { file, contentType: 'image/png', skin: false, credit: FALLBACK_CREDIT } : null
  whaleCache.set(mood, asset)
  return asset
}

function whaleInfo() {
  const whale = findWhaleAsset()
  return whale === null
    ? { url: '', skin: false, credit: '' }
    : { url: WHALE_API_ROUTE, skin: whale.skin, credit: whale.credit }
}

/**
 * The account names a settings value carries, or `undefined` when the document
 * could not be read.
 *
 * Three states on purpose. An empty text really does mean "no accounts", but an
 * unparseable one means "no idea" — and a caller that confused the two would
 * treat every account as deleted and wipe their stored OAuth2 tokens.
 */
function accountNamesOf(value: Pick<EmailSettingsValue, 'accountsYaml'> | undefined): Set<string> | undefined {
  const text = typeof value?.accountsYaml === 'string' ? value.accountsYaml : ''
  if (text.trim() === '') return new Set()
  try {
    return new Set(Object.keys(parseAccountsYaml(text).map))
  } catch {
    return undefined
  }
}

/** Hostnames a browser may legitimately reach this route through. */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Verdict on the `Host` header: `undefined` to proceed, otherwise the reason to
 * refuse.
 *
 * The localhost gate on `socket.remoteAddress` proves where the packets came
 * from, not which name the browser believes it is talking to. A page the user
 * visits can point a domain at 127.0.0.1 (DNS rebinding); that request looks
 * same-origin to the browser, carries no `Origin`, and would make the snapshot
 * readable — and the snapshot carries `accountsYaml`, plaintext 授权码 included.
 * Requiring a localhost `Host` closes it.
 *
 * A request with no `Host` at all did not come from a browser (HTTP/1.0, curl,
 * the test harness), and the remote-address gate still applies to it.
 */
export function hostVerdict(host: unknown): string | undefined {
  if (typeof host !== 'string' || host.trim() === '') return undefined
  const text = host.trim().toLowerCase()
  // An IPv6 literal arrives bracketed — `[::1]:3080` — where splitting on the
  // colon would leave「[」and refuse a legitimate way to reach the panel.
  const name = text.startsWith('[') ? text.slice(0, text.indexOf(']') + 1) : text.split(':')[0]!
  return LOCAL_HOSTNAMES.has(name) ? undefined : `host "${host}" is not a localhost name`
}

/**
 * Verdict on a state-changing POST: `undefined` to proceed, otherwise the status
 * and reason to refuse.
 *
 * Cross-origin writes are the hole the remote-address gate cannot see: a browser
 * page may POST here as a「simple request」(text/plain, no preflight) and change
 * settings or trigger a dial. Three independent checks close it:
 *
 * - `application/json` is not a simple-request content type, so a cross-origin
 *   caller is forced into a preflight, which this route never answers with
 *   `Access-Control-Allow-Origin`.
 * - `Origin`, when it names an http(s) page, must be a localhost origin. Other
 *   schemes are left to the next check: the host may load its UI through a
 *   custom protocol, and a hostile page cannot produce one.
 * - `Sec-Fetch-Site`, when present, must be `same-origin` (or `none`, a
 *   user-initiated navigation with no referrer). This is what catches an opaque
 *   `Origin: null` from a sandboxed iframe.
 *
 * Headers a non-browser client omits are not fabricatable by page script, so
 * their absence is allowed rather than treated as a rejection.
 */
export function postVerdict(headers: Record<string, unknown>): { status: number; message: string } | undefined {
  const contentType = String(headers['content-type'] ?? '')
  if (!contentType.toLowerCase().includes('application/json')) {
    return { status: 415, message: 'dsh-email settings route accepts application/json only' }
  }
  const origin = headers.origin
  if (typeof origin === 'string' && origin.trim() !== '') {
    let url: URL | undefined
    try {
      url = new URL(origin)
    } catch {
      url = undefined
    }
    if (url !== undefined && (url.protocol === 'http:' || url.protocol === 'https:')
      && !LOCAL_HOSTNAMES.has(url.hostname.toLowerCase())) {
      return { status: 403, message: `origin "${origin}" is not allowed to write dsh-email settings` }
    }
  }
  const site = headers['sec-fetch-site']
  if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') {
    return { status: 403, message: `a ${site} request may not write dsh-email settings` }
  }
  return undefined
}

/**
 * Browser-facing backend: snapshot the settings namespace, save it with
 * optimistic concurrency, and test a draft account over a live IMAP login.
 */
/** Configuration-owned accounts must never be rewritten by the card editor's defaults. */
function withoutMappedAccountStorage(value: EmailSettingsValue): Record<string, unknown> {
  const section: Record<string, unknown> = { ...value }
  for (const key of ['accounts', 'accountsYaml', 'defaultAccount', 'provider', 'user', 'password',
    'authUser', 'authPassword', 'apiKey', 'senderName', 'clientId', 'clientSecret', 'oauthProvider',
    'oauthFlow', 'sendTransport', 'graphLoginUser', 'graphWrite', 'authKind', 'receiveProtocol', 'pop3', 'imap', 'smtp', 'inboxFolder', 'saveSent', 'sentFolder']) delete section[key]
  return section
}

export interface PolicyAuditEntry {
  readonly time: string
  readonly actorKind: 'web'
  readonly accountId: string | null
  readonly fromRevision: number
  readonly toRevision: number | null
  readonly changedFieldNames: readonly string[]
  readonly ruleCounts: Readonly<Record<string, number>>
  readonly result: 'pending' | 'applied' | 'failed'
}
/** Resolving means the append is durable; fixtures may inject memory persistence. */
export type PolicyAuditWriter = (entry: Readonly<PolicyAuditEntry>) => Promise<void>
const auditQueues = new Map<string | PolicyAuditWriter, Promise<void>>()
const auditFields = ['network', 'agentSendPolicy', 'mailMode', 'allowedDirectories', 'proxy', 'sendApproval',
  'allowTrustedReply', 'trustedRecipientsYaml', 'accountsYaml', 'accounts', 'defaultAccount', 'provider', 'user',
  'password', 'authUser', 'authPassword', 'apiKey', 'clientId', 'clientSecret', 'oauthProvider', 'oauthFlow', 'sendTransport', 'graphLoginUser', 'graphWrite',
  'authKind', 'receiveProtocol', 'pop3', 'imap', 'smtp', 'inboxFolder', 'saveSent', 'sentFolder', 'senderName',
  'replyLocale', 'uiLocale', 'replyTimeZone', 'newMailPopup', 'markReadOnOpen', 'downloadDir', 'maxBodyChars',
  'maxAttachmentBytes', 'maxDrafts', 'serverPresets', 'consumers', 'consumerPollSeconds'] as const
const accountAuditFields = ['network', 'agentSendPolicy', 'mailMode', 'proxy', 'sendTransport', 'graphLoginUser', 'graphWrite'] as const
const auditChangedFields = new Set<string>([...auditFields, ...accountAuditFields.map(field => 'accountsYaml.' + field)])
const auditCountFields = ['accounts', 'addresses', 'domains', 'denyAddresses', 'denyDomains', 'agentAddresses', 'allowedDirectories'] as const
const auditStorageError = (): Error => Object.assign(new Error('邮件设置审计存储暂不可用，配置发布已停止。 / Settings audit storage unavailable before publication.'), { code: 'SETTINGS_AUDIT_STORAGE' })
const auditUnresolved = (): Error => Object.assign(new Error('配置可能已保存，审计结果尚未持久化；请重新加载核对，勿自动重试。 / Settings may be saved; audit result remains unresolved. Reload before retrying.'), { code: 'SETTINGS_AUDIT_UNRESOLVED' })
async function queuedAudit<T>(key: string | PolicyAuditWriter, action: () => Promise<T>): Promise<T> {
  const previous = auditQueues.get(key) ?? Promise.resolve()
  const run = previous.then(action, action)
  const settled = run.then(() => {}, () => {})
  auditQueues.set(key, settled)
  try { return await run } finally { if (auditQueues.get(key) === settled) auditQueues.delete(key) }
}
function auditRecord(value: unknown): PolicyAuditEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw auditStorageError()
  const row = value as PolicyAuditEntry
  const keys = ['time', 'actorKind', 'accountId', 'fromRevision', 'toRevision', 'changedFieldNames', 'ruleCounts', 'result']
  if (Object.keys(row).length !== keys.length || Object.keys(row).some(key => !keys.includes(key))
    || typeof row.time !== 'string' || !Number.isFinite(Date.parse(row.time)) || row.actorKind !== 'web'
    || row.accountId !== null && (typeof row.accountId !== 'string' || row.accountId.length > 200 || /[\u0000-\u001f\u007f]/.test(row.accountId))
    || !Number.isSafeInteger(row.fromRevision) || row.fromRevision < 0
    || row.toRevision !== null && (!Number.isSafeInteger(row.toRevision) || row.toRevision < 0)
    || !Array.isArray(row.changedFieldNames) || row.changedFieldNames.length > auditChangedFields.size || row.changedFieldNames.some(field => !auditChangedFields.has(field))
    || !row.ruleCounts || typeof row.ruleCounts !== 'object' || Array.isArray(row.ruleCounts)
    || Object.entries(row.ruleCounts).some(([key, count]) => !auditCountFields.includes(key as typeof auditCountFields[number]) || !Number.isSafeInteger(count) || count < 0 || count > 100000)
    || !['pending', 'applied', 'failed'].includes(row.result)) throw auditStorageError()
  return row
}
function auditIdentity(row: PolicyAuditEntry): string {
  return JSON.stringify([row.time, row.accountId, row.fromRevision, row.changedFieldNames, row.ruleCounts])
}
async function pendingAudit(file: string): Promise<number> {
  let handle
  try { handle = await open(file, 'r') } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw auditStorageError() }
  const pending: string[] = []
  try {
    for await (const line of handle.readLines()) {
      if (!line || Buffer.byteLength(line) > 16384) throw auditStorageError()
      const row = auditRecord(JSON.parse(line)), identity = auditIdentity(row)
      if (row.result === 'pending') pending.push(identity)
      else { const index = pending.lastIndexOf(identity); if (index >= 0) pending.splice(index, 1) }
    }
    return pending.length
  } catch { throw auditStorageError() } finally { await handle.close() }
}
function auditMetadata(previous: Record<string, unknown>, section: Record<string, unknown>, fromRevision: number): PolicyAuditEntry {
  const next = { ...previous, ...section }, changedFieldNames: string[] = []
  for (const field of auditFields) if (Object.hasOwn(section, field) && JSON.stringify(previous[field]) !== JSON.stringify(section[field])) changedFieldNames.push(field)
  const oldAccounts = typeof previous.accountsYaml === 'string' ? previous.accountsYaml : ''
  const newAccounts = typeof next.accountsYaml === 'string' ? next.accountsYaml : ''
  if (oldAccounts !== newAccounts) {
    try {
      const before = parseAccountsYaml(oldAccounts).map as Record<string, Record<string, unknown>>
      const after = parseAccountsYaml(newAccounts).map as Record<string, Record<string, unknown>>
      for (const field of accountAuditFields) if ([...new Set([...Object.keys(before), ...Object.keys(after)])].some(name => JSON.stringify(before[name]?.[field]) !== JSON.stringify(after[name]?.[field]))) changedFieldNames.push('accountsYaml.' + field)
    } catch { /* The document field name already describes an unreadable draft without recording its content. */ }
  }
  const ruleCounts: Record<string, number> = {}
  try {
    const rules = parseRecipientPolicies(typeof next.trustedRecipientsYaml === 'string' ? next.trustedRecipientsYaml : '')
    ruleCounts.accounts = rules.size
    for (const field of ['addresses', 'domains', 'denyAddresses', 'denyDomains'] as const) ruleCounts[field] = [...rules.values()].reduce((count, policy) => count + (policy[field]?.length ?? 0), 0)
  } catch { /* Validation is performed before this function. */ }
  ruleCounts.agentAddresses = (next.agentSendPolicy as AgentSendPolicy | undefined)?.addresses?.length ?? 0
  ruleCounts.allowedDirectories = Array.isArray(next.allowedDirectories) ? next.allowedDirectories.length : 0
  return auditRecord({ time: new Date().toISOString(), actorKind: 'web', accountId: null, fromRevision, toRevision: null, changedFieldNames, ruleCounts, result: 'pending' })
}

export class EmailSettingsBackend {
  private readonly auditFile: string
  private readonly auditWriter: PolicyAuditWriter
  private readonly injectedAudit: boolean
  constructor(private readonly ctx: any, private readonly scope: any, private readonly rowConfig: EmailConfig, private readonly apiFetch?: typeof fetch, audit?: PolicyAuditWriter) {
    const root = resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'data/dsh-email')
    this.auditFile = join(root, 'policy-audit-' + encodeURIComponent(this.namespace) + '.jsonl')
    this.injectedAudit = audit !== undefined
    this.auditWriter = audit ?? (async entry => {
      const handle = await open(this.auditFile, 'a', 0o600)
      try { await handle.writeFile(JSON.stringify(auditRecord(entry)) + '\n'); await handle.sync() } finally { await handle.close() }
    })
  }
  private async serializedSave<T>(action: () => Promise<T>): Promise<T> {
    const key = this.injectedAudit ? this.auditWriter : this.auditFile
    return queuedAudit(key, async () => {
      if (this.injectedAudit) return action()
      let release: (() => Promise<void>) | undefined
      const compromised = new AbortController()
      try {
        await mkdir(dirname(this.auditFile), { recursive: true, mode: 0o700 })
        release = await lockfile.lock(this.auditFile, { realpath: false, stale: 120000, update: 10000, retries: { retries: 20, factor: 1, minTimeout: 50, maxTimeout: 50 }, onCompromised: error => compromised.abort(error) })
        compromised.signal.throwIfAborted()
      } catch { throw auditStorageError() }
      try { return await action() } finally { await release() }
    })
  }
  private async publishSettings(section: Record<string, unknown>, expectedRevision: number): Promise<Error | undefined> {
    const pending = auditMetadata(this.scope.get() ?? {}, section, expectedRevision)
    try { await this.auditWriter(pending) } catch { throw auditStorageError() }
    try {
      // The host contract does not define an attributable revision receipt. Never infer +1 or trust a snapshot.
      if (this.scope.config) await this.ctx.settings.update(this.namespace, section, expectedRevision)
      else await this.ctx.settings.replace(this.namespace, section, expectedRevision)
    } catch (error) {
      if ((error as { code?: string })?.code === 'SETTINGS_CONFLICT') {
        try { await this.auditWriter({ ...pending, result: 'failed' }) } catch { /* Pending remains unresolved if the terminal append failed. */ }
      }
      throw error
    }
    try { await this.auditWriter({ ...pending, result: 'applied' }) } catch { return auditUnresolved() }
  }


  /** Wired by apply(): the email_watch core; 'web' keeps its own cursor scope. */
  runtime?: Pick<EmailRuntime, 'capabilities' | 'capability' | 'resetCapability' | 'networkFacts'>
  watchImpl?: (account: string, folder: string, limit: number, scope: string, signal?: AbortSignal) => Promise<EmailWatchResult>

  /** Test/embedder seam for deterministic autodiscover fixtures; never settable by HTTP callers. */
  autodiscoverDeps?: AutodiscoverDependencies

  private get namespace(): string { return this.scope.namespace ?? SETTINGS_NAMESPACE }

  private get currentConfig(): EmailConfig { return this.scope.config ?? this.rowConfig }

  private userSection(): Partial<EmailSettingsValue> | undefined {
    const descriptor = (this.ctx.settings.describe?.() ?? []).find((row: any) => row.ns === this.namespace)
    return descriptor?.user as Partial<EmailSettingsValue> | undefined
  }

  /** Effective config for the stored value (row + user-set fields only). */
  private effectiveStored(snapshot?: { value: EmailSettingsValue; user?: Partial<EmailSettingsValue> }): EmailConfig {
    if (this.scope.config) return { ...this.currentConfig }
    const stored = snapshot ? snapshot.value : this.scope.get() as EmailSettingsValue
    const merged = { ...this.rowConfig, ...toEmailConfig(stored, snapshot ? snapshot.user : this.userSection()) }
    // toEmailConfig drops serverPresets — it must never enter the fingerprint —
    // but resolution needs it as a provider lookup source. The scope value
    // already resolves row-vs-user precedence for it, so it is re-added as-is.
    return { ...merged, ...(typeof stored?.serverPresets === 'string' ? { serverPresets: stored.serverPresets } : {}) }
  }

  private configurationManagedAccounts(config = this.effectiveStored(), value?: EmailSettingsValue): string[] {
    if (config.accountsYaml?.trim() || (value ?? this.scope.get() as EmailSettingsValue | undefined)?.accountsYaml?.trim()) return []
    const accounts = config.accounts
    return accounts && typeof accounts === 'object' && !Array.isArray(accounts) ? Object.keys(accounts) : []
  }

  /** Keep polling independent of the editor, policy audit and global settings tree. */
  private notificationState() {
    const config = this.scope.config as EmailConfig | undefined
    if (config) {
      // Native configuration is live. Only this plugin's accounts are resolved.
      return { newMailPopup: config.newMailPopup !== false, hasAccounts: this.effectiveAccounts().size > 0, whale: whaleInfo() }
    }
    // On register-based hosts effectiveStored() needs a global descriptor to
    // distinguish form defaults. Check presence here and let watch validate.
    const value = this.scope.get() as EmailSettingsValue
    const yaml = value.accountsYaml || this.rowConfig.accountsYaml
    const hasAccounts = yaml?.trim()
      ? Boolean(accountNamesOf({ accountsYaml: yaml })?.size)
      : Object.keys(this.rowConfig.accounts ?? {}).length > 0 || Boolean((value.user ?? this.rowConfig.user)?.trim())
    return { newMailPopup: (value.newMailPopup ?? this.rowConfig.newMailPopup) !== false, hasAccounts, whale: whaleInfo() }
  }

  async snapshot() {
    const unresolved = this.injectedAudit ? 0 : await this.serializedSave(() => pendingAudit(this.auditFile))
    const descriptor = (this.ctx.settings.describe?.() ?? []).find((row: any) => row.ns === this.namespace)
    const value = this.scope.get() as EmailSettingsValue
    const presets = presetsSnapshot(value.serverPresets)
    // Cards describe the effective YAML; the browser only retains an opaque
    // reference to that document as its serialization/save baseline.
    const effective = this.effectiveStored({ value, user: descriptor?.user })
    const draft = readAccountsDraft(this.scope.config ? value.accountsYaml : effective.accountsYaml ?? '', presets.custom, effective.defaultAccount, tokenLookup(), effective)
    const configurationManagedAccounts = this.configurationManagedAccounts(effective, value)
    // A live snapshot is shared only for this response. Never cache account
    // capabilities across revisions or resolve the entire profile per card.
    const runtime = this.runtime
    let capabilities: ReadonlyMap<string, AccountCapability> | undefined
    if (draft.list.length && runtime?.capabilities) {
      try { capabilities = runtime.capabilities() } catch { /* Incomplete settings remain editable. */ }
    }
    return {
      settings: {
        // Native hosts may project a map into YAML for the old card editor.
        // It is not a migration request and must not ride along with general edits.
        value: publicSettingsValue(configurationManagedAccounts.length ? { ...value, accountsYaml: '' } : value),
        revision: descriptor?.revision ?? 0,
        applies: descriptor?.applies ?? 'live',
      },
      ...(unresolved ? { policyAudit: { pending: unresolved, observedRevision: Number.isSafeInteger(descriptor?.revision) && descriptor.revision >= 0 ? descriptor.revision : null } } : {}),
      writable: this.ctx.settings.writable !== false,
      configurationManagedAccounts,
      accounts: [...this.effectiveAccounts(effective).keys()],
      accountsDetail: {
        ...(draft.defaultAccount !== undefined ? { defaultAccount: draft.defaultAccount } : {}),
        list: draft.list.map<AccountCardData>(card => {
          if (!runtime) return card
          try {
            const capability = runtime.capabilities ? capabilities?.get(card.name) : runtime.capability(card.name)
            return capability ? { ...card, capability, networkStatus: runtime.networkFacts(card.name).at(-1) } : card
          } catch { return card }
        }),
        ...(draft.error !== undefined ? { error: draft.error } : {}),
      },
      presets,
      whale: whaleInfo(),
    }
  }

  private effectiveAccounts(config?: EmailConfig): Map<string, unknown> {
    try {
      return resolveEmailSettings(config ?? this.effectiveStored()).accounts
    } catch {
      return new Map()
    }
  }

  async save(value: EmailSettingsValue, expectedRevision: number) {
    await this.serializedSave(() => this.saveValue(value, expectedRevision))
    return this.snapshot()
  }
  private async saveValue(value: EmailSettingsValue, expectedRevision: number): Promise<void> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('expectedRevision must be a non-negative integer')
    const previous = this.scope.get() as EmailSettingsValue
    // Native updates also need the stored nested proxy when only its mode changes.
    const retained = this.scope.config ? Object.fromEntries(['network', 'agentSendPolicy', 'mailMode', 'allowedDirectories'].filter(field => (previous as any)[field] !== undefined).map(field => [field, (previous as any)[field]])) : previous
    value = openSettingsValue(value, retained)
    // Rules have an explicit, separate save action. A stale account autosave
    // must never restore an older trust policy after another tab changed it.
    value = { ...value, trustedRecipientsYaml: (this.scope.get() as EmailSettingsValue).trustedRecipientsYaml ?? '' }
    if (this.ctx.settings.writable === false) throw new Error('settings provider is read-only')
    // The provider dropdown offers the custom preset names, so a value naming
    // one of them is a legal choice rather than an unknown provider.
    validateSettingsValue(value, presetNamesIn(value?.serverPresets ?? this.scope.get()?.serverPresets))
    if (typeof value.accountsYaml === 'string') validateAccountFeaturesYaml(value.accountsYaml)
    const before = accountNamesOf(this.scope.get() as EmailSettingsValue)
    const graphBefore = new Map<string, ResolvedEmailConfig>()
    const signInBefore = this.signInIdentities(graphBefore)
    let auditError: Error | undefined
    if (this.scope.config) {
      // The card editor takes ownership of legacy shorthand/maps. Clear only
      // the superseded account storage, so removing the last card cannot
      // resurrect a hidden old account on the next read.
      const incomingYaml = typeof value.accountsYaml === 'string' ? value.accountsYaml.trim() : undefined
      const protectedNames = this.configurationManagedAccounts()
      const keepsMappedAccounts = incomingYaml === '' && protectedNames.length > 0
      if (protectedNames.length && incomingYaml) {
        let submitted: string[] = []
        try { submitted = Object.keys(parseAccountsYaml(value.accountsYaml).map) } catch { /* invalid input cannot prove preservation */ }
        if (protectedNames.some(name => !submitted.includes(name))) throw new Error('现有账号由配置文件的 accounts 管理；本次表单缺少原账号，未覆盖任何账号。 / Existing accounts are managed by the configuration accounts map; the submitted list omits existing accounts. No accounts were replaced.')
      }
      const section: Record<string, unknown> = Object.hasOwn(value, 'accountsYaml')
        ? keepsMappedAccounts ? withoutMappedAccountStorage(value) : { ...value, accounts: {}, user: '', password: '', authUser: '', authPassword: '' }
        : protectedNames.length ? withoutMappedAccountStorage(value) : { ...value }
      if (Object.hasOwn(value, 'accountsYaml')) {
        // The form displays the default card's resolved endpoints; those are not shared edits.
        delete section.imap
        delete section.smtp
      }
      auditError = await this.publishSettings(section, expectedRevision)
    }
    else {
      const saved = this.userSection()
      const section = { ...value }
      for (const field of ['maxAttachmentBytes', 'maxDrafts'] as const) {
        if (section[field] === undefined && saved?.[field] !== undefined) section[field] = saved[field] as number
      }
      auditError = await this.publishSettings(section as unknown as Record<string, unknown>, expectedRevision)
    }
    // A deleted account must not leave its refresh token behind: the store is
    // keyed by account name, so the credential of a mailbox that is no longer
    // configured would sit on disk, and a later account reusing that name would
    // inherit it. Only once the write has committed — a draft, or a 409, must
    // not cost anybody their login. And never on an unreadable document: not
    // knowing the new account list is not the same as knowing it is empty.
    const after = this.configurationManagedAccounts().length > 0 ? undefined : accountNamesOf(value)
    if (before !== undefined && after !== undefined) {
      for (const name of before) {
        if (!after.has(name)) { graphOAuth.clear(name); clearTokenFor(name) }
      }
    }
    // A login started under one sign-in method, application or issuer must not
    // land after the account moved to another: its token would overwrite the
    // credential of the method the account now uses.
    const signInAfter = this.signInIdentities()
    for (const [name, identity] of signInBefore) {
      if (signInAfter.get(name) !== identity) {
        cancelOAuthFlow(name)
        graphOAuth.cancel(name)
        graphLogin.cancel(name)
        const oldGraph = graphBefore.get(name)
        if (oldGraph) graphLogin.logout(name, graphAuth(oldGraph))
      }
    }
    if (auditError) throw auditError
  }

  /**
   * What each stored account signs in with (auth kind, issuer, method, client
   * id, mailbox). An account that does not resolve gets a marker of its own,
   * so becoming unresolvable also counts as a change.
   */
  private signInIdentities(graphAccounts?: Map<string, ResolvedEmailConfig>): Map<string, string> {
    const identities = new Map<string, string>()
    const config = this.effectiveStored()
    let names: string[]
    try {
      names = [...resolveEmailSettings(config).accounts.keys()]
    } catch {
      names = [...(accountNamesOf(this.scope.get() as EmailSettingsValue) ?? [])]
    }
    for (const name of names) {
      try {
        const cfg = resolveEmailSettings(config, name).accounts.get(name)
        if (cfg?.transport === 'graph') graphAccounts?.set(name, cfg)
        identities.set(name, cfg === undefined
          ? 'missing'
          : JSON.stringify([cfg.authKind, cfg.oauthProvider ?? '', cfg.oauthFlow ?? 'device', cfg.clientId ?? '', cfg.user.trim().toLowerCase(), cfg.transport ?? '', cfg.graphWrite === true, cfg.sendTransport ?? 'smtp', cfg.graphLoginUser?.trim().toLowerCase() || cfg.user.trim().toLowerCase()]))
      } catch {
        identities.set(name, 'unresolved')
      }
    }
    return identities
  }

  async saveRecipientRules(text: string, expectedRevision: number) {
    await this.serializedSave(async () => {
    if (this.ctx.settings.writable === false) throw new Error('settings provider is read-only')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('请重新加载规则后保存')
    validateSettingsValue({ trustedRecipientsYaml: text } as EmailSettingsValue)
    const section = this.scope.config ? { trustedRecipientsYaml: text } : { ...this.scope.get(), trustedRecipientsYaml: text }
    const auditError = await this.publishSettings(section, expectedRevision)
    if (auditError) throw auditError
    })
    return this.snapshot()
  }

  /**
   * Test one account (by name, defaulting to the draft's default account) over
   * a live IMAP login. Returns the endpoint it dialled so the panel can show
   * what was actually tried — including on failure.
   */
  async test(value: EmailSettingsValue, accountName?: string) {
    value = openSettingsValue(value)
    validateSettingsValue(value, presetNamesIn(value?.serverPresets ?? this.scope.get()?.serverPresets))
    // null projects the complete draft: test the form as the user typed it.
    // serverPresets rides along as the provider lookup source, exactly as it
    // does for the stored settings (it never enters the resolved fingerprint).
    const draft = toEmailConfig(value, null)
    const presets = value?.serverPresets ?? this.scope.get()?.serverPresets
    const requested = typeof accountName === 'string' && accountName.trim() !== '' ? accountName.trim() : ''
    const settings = resolveEmailSettings({
      ...this.currentConfig,
      ...draft,
      ...(typeof presets === 'string' ? { serverPresets: presets } : {}),
    }, requested || undefined)
    const available = [...settings.accounts.keys()]
    const name = requested !== '' ? requested : settings.defaultAccount
    const cfg = settings.accounts.get(name)
    if (cfg === undefined) {
      throw new Error(`未知账号 "${name}"，可用：${available.join('、')}`)
    }
    if (cfg.transport === 'graph') {
      await new GraphMailService(settings).client(name).verify(cfg.user)
      return { ok: true, account: name, apiHost: 'https://graph.microsoft.com', message: 'Microsoft Graph mailbox verified' }
    }
    if (cfg.transport === 'agentmail') {
      await new AgentMailClient(settings,this.apiFetch).test(name)
      return { ok: true, account: name, apiHost: cfg.apiBase, message: 'AgentMail API 连接成功 / AgentMail API connection successful' }
    }
    if (cfg.transport === 'ews') {
      const client = new EwsClient(settings), started = Date.now()
      try {
        const result = await client.test(name)
        return { ok: true, account: name, protocol: 'EWS', ewsUrl: cfg.ews!.url, ms: Date.now() - started, messages: result.total, unread: result.unread,
          message: 'Exchange 连接成功：收件箱共 ' + result.total + ' 封，未读 ' + result.unread + ' 封；收发都通过 EWS / Exchange connected: ' + result.total + ' messages, ' + result.unread + ' unread; mail is received and sent through EWS' }
      } catch (error) {
        let raw = messageOf(error, 'unknown error')
        for (const secret of [cfg.password, cfg.authPassword]) if (secret && secret.length >= 4) raw = raw.split(secret).join('[redacted]')
        throw new Error('账号 "' + name + '" · Exchange ' + new URL(cfg.ews!.url).host + '：' + raw)
      } finally { client.clear() }
    }
    if (cfg.transport === 'pop3') {
      const client = new Pop3Client(settings), started = Date.now()
      try { const result = await client.test(name); return { ok: true, account: name, protocol: 'POP3', imapHost: cfg.pop3!.host, imapPort: cfg.pop3!.port, ms: Date.now() - started, messages: result.messages, message: 'POP3 收信连接成功；发送使用单独的 SMTP 配置 / POP3 connected; sending uses separate SMTP settings' } }
      finally { client.clear() }
    }
    const target = { account: name, imapHost: cfg.imap.host, imapPort: cfg.imap.port }
    const targetDescription = '账号 "' + name + '" · IMAP ' + cfg.imap.host + ':' + cfg.imap.port
    // An OAuth2 account has no password to check: without a token there is
    // nothing to dial with, and a failed dial would only say so less clearly.
    if (cfg.authKind === 'oauth2') {
      try {
        await getFreshAccessToken(name, cfg)
      } catch (error) {
        throw new Error(targetDescription + '（OAuth2）：' + redactCredentials(messageOf(error, '尚未登录：请先在设置页完成设备码登录')))
      }
    }
    const pool = new EmailPool(settings)
    try {
      const started = Date.now()
      await pool.withImap(name, null, async () => 'connected')
      return { ok: true, ms: Date.now() - started, ...target }
    } catch (error) {
      // imapflow reports failed LOGIN as a bare "Command failed"; surface an
      // actionable hint instead of the opaque message. The server's own text is
      // redacted first: a refused authentication string is echoed verbatim by
      // many servers, and for XOAUTH2 that blob carries the access token.
      let raw = redactCredentials(messageOf(error, 'unknown error'))
      for (const secret of [cfg.password, cfg.authPassword]) {
        if (secret && secret.length >= 4) raw = raw.split(secret).join('[redacted]')
      }
      const lower = raw.toLowerCase()
      if (lower.includes('command failed') || lower.includes('authentication') || lower.includes('login')) {
        throw new Error(cfg.authKind === 'oauth2'
          ? targetDescription + '（OAuth2）：邮箱登录失败：请在设置页重新完成' + (cfg.oauthFlow === 'browser' ? 'Outlook 浏览器登录' : cfg.oauthProvider === 'google' ? 'Google 登录' : '设备码登录') + '（' + raw + '）'
          : targetDescription + '：邮箱登录失败：请检查邮箱地址与授权码（' + raw + '）')
      }
      throw new Error(targetDescription + '：' + raw)
    } finally {
      pool.dispose()
    }
  }

  /**
   * Resolve one named account of the *stored* settings — the same accounts the
   * tools and the card list see. A login is not a draft operation: the settings
   * page saves the card before it starts one, so the account being logged into
   * is by definition already persisted.
   */
  private oauthAccount(name: unknown, action: string): { name: string; cfg: ResolvedEmailConfig } {
    const wanted = typeof name === 'string' ? name.trim() : ''
    if (wanted === '') throw new Error(action + ' 需要 account 参数（账号名）')
    let settings
    try {
      settings = resolveEmailSettings(this.effectiveStored(),wanted)
    } catch (error) {
      throw new Error(messageOf(error, '邮箱账号未配置'))
    }
    const cfg = settings.accounts.get(wanted)
    if (cfg === undefined) {
      throw new Error('未知账号 "' + wanted + '"，可用：' + [...settings.accounts.keys()].join('、'))
    }
    if (cfg.authKind !== 'oauth2') {
      // The card only offers the login button on an OAuth2 account; reaching
      // here means the page is stale or the provider was just changed.
      throw new Error('账号 "' + wanted + '" 未选择 OAuth2 登录，请先把认证方式切换为 OAuth2')
    }
    return { name: wanted, cfg }
  }

  /** The live configuration of one OAuth2 account, or undefined once it is gone or no longer OAuth2. */
  private oauthCurrent(account: string): () => ResolvedEmailConfig | undefined {
    return () => {
      try {
        return this.oauthAccount(account, 'oauthLogin').cfg
      } catch {
        return undefined
      }
    }
  }

  /**
   * Start (or report) the login of one OAuth2 account: the Microsoft device
   * code, the registered Microsoft browser login or the Google
   * browser login, whichever the account is configured for (`flow`).
   *
   * An account that already holds a token answers `already` — the card shows
   * 「已登录」and there is nothing to hand out. Otherwise `url` is the page to
   * open (the device-code page, or the authorization URL of a browser login),
   * `code` the device code to type there (device code only), and both
   * interval and expires_in are in seconds, the unit the page schedules its
   * polling with.
   */
  async oauthLogin(name: unknown, force = false, purpose?: string): Promise<Record<string, unknown>> {
    try {
      const { name: account, cfg } = this.oauthAccount(name, 'oauthLogin')
      if(purpose==='graph') {
        if(cfg.sendTransport!=='graph'||cfg.oauthProvider==='google') throw new Error('请先选择 Microsoft Graph 发信通道。')
        const start=await graphOAuth.start(account,cfg)
        return {ok:true,status:'pending',...start,expires_in:start.expiresIn}
      }
      if (cfg.transport === 'graph') {
        const graph = graphAuth(cfg)
        if (!force && graphLogin.state(account, graph) === 'logged-in') return { ok: true, status: 'already', flow: 'browser' }
        const current = this.oauthCurrent(account)
        const start = await graphLogin.start(account, graph, () => {
          const fresh = current()
          return fresh?.transport === 'graph' ? graphAuth(fresh) : undefined
        })
        return { ok: true, status: 'pending', flow: 'browser', provider: 'microsoft', url: start.url, interval: 2, expires_in: start.expiresIn }
      }
      // Same verdict the card renders: a token belonging to a different
      // address is not a login for this account, so it starts a fresh flow.
      const state = oauth2StateOf(account, cfg.user, cfg.clientId ?? '', cfg.oauthProvider, cfg.clientSecret, cfg.oauthFlow)
      if (state.state === 'logged-in' && !force) return { ok: true, status: 'already', flow: oauthLoginFlowOf(cfg) }
      const start = await startOAuthLogin(account, cfg, this.oauthCurrent(account))
      return {
        ok: true,
        status: 'pending',
        flow: start.flow,
        // The browser logins also name their issuer; the device-code answer keeps its frozen fields.
        ...(start.flow !== 'device' ? { provider: start.flow === 'google' ? 'google' : 'microsoft' } : {}),
        url: start.url,
        ...(start.code !== undefined ? { code: start.code } : {}),
        interval: start.interval,
        expires_in: start.expiresIn,
      }
    } catch (error) {
      return { ok: false, message: safeSettingsMessage(error, '登录失败：请稍后重试') }
    }
  }

  /**
   * One poll of an in-flight login.
   *
   * `pending` is the ordinary answer for as long as the user has not finished
   * in the browser, so it is reported as a state rather than an error: only a
   * refused or expired flow comes back as ok:false.
   */
  async oauthPoll(name: unknown, purpose?: string): Promise<Record<string, unknown>> {
    try {
      const { name: account, cfg } = this.oauthAccount(name, 'oauthPoll')
      if (purpose === 'graph' && cfg.sendTransport !== 'graph') throw new Error('请先选择 Microsoft Graph 发信通道。')
      const result = purpose==='graph' ? await graphOAuth.poll(account,cfg)
        : cfg.transport === 'graph' ? graphLogin.poll(account, graphAuth(cfg)) : await pollOAuthLogin(account, cfg)
      if (result.status === 'pending') return { ok: true, status: 'pending', ...('interval' in result ? { interval: result.interval } : {}) }
      return { ok: true, status: 'ok', user: result.user }
    } catch (error) {
      // Every failure of a poll is a login failure the user has to see, so it
      // leaves as the flat { ok:false, message } the page renders.
      return { ok: false, message: safeSettingsMessage(error, '登录失败：请稍后重试') }
    }
  }

  /**
   * Finish a browser login (Microsoft or Google) from a callback
   * address the user pasted back. The settings page offers this when the
   * browser runs on another machine, where the loopback redirect (`localhost`
   * for Microsoft, `127.0.0.1` for Google) cannot reach this process.
   * `retryable` marks an input problem (wrong address, wrong state, no code):
   * the login is still waiting and the page keeps it.
   */
  async oauthSubmit(name: unknown, callback: unknown): Promise<Record<string, unknown>> {
    try {
      const { name: account, cfg } = this.oauthAccount(name, 'oauthSubmit')
      if (cfg.transport === 'graph') {
        const result = await graphLogin.submit(account, graphAuth(cfg), callback)
        return result.ok ? { ok: true, status: 'ok', flow: 'browser', user: cfg.user } : { ok: false, message: result.message, retryable: result.retryable }
      }
      const result = await submitOAuthCallback(account, cfg, callback)
      if (result.ok) return { ok: true, status: 'ok', flow: result.flow, user: result.user }
      return { ok: false, message: safeSettingsMessage(new Error(result.message), '登录失败：请稍后重试'), retryable: result.retryable }
    } catch (error) {
      return { ok: false, message: safeSettingsMessage(error, '登录失败：请稍后重试'), retryable: false }
    }
  }

  responseJson(res: any, status: number, body: unknown) {
    const bytes = Buffer.from(JSON.stringify(body))
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Content-Length', String(bytes.length))
    res.setHeader('Cache-Control', 'no-store')
    res.writeHead(status)
    res.end(bytes)
  }

  /** Only registered authenticated connection routes may use this transport. */
  async fetch(request: Request, asset = false): Promise<Response> {
    const verdict = asset ? request.method !== 'GET' ? { status: 405, message: 'Use GET' } : undefined : carrierVerdict(request)
    if (verdict) return new Response(JSON.stringify({ ok: false, error: { code: 'forbidden', message: verdict.message } }), { status: verdict.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    request.signal.throwIfAborted()
    const req: any = request.body ? Readable.fromWeb(request.body as any) : Readable.from([])
    req.method = request.method
    req.url = request.url
    req.headers = Object.fromEntries(request.headers)
    const headers = new Headers()
    let status = 200, bytes: Buffer = Buffer.alloc(0)
    const res = { setHeader: (name: string, value: string) => headers.set(name, value), writeHead: (value: number) => { status = value }, end: (value: Buffer) => { bytes = Buffer.from(value) } }
    if (asset) this.handleAsset(req, res, AUTHENTICATED_CARRIER)
    else await this.handle(req, res, AUTHENTICATED_CARRIER, request.signal)
    headers.delete('Content-Length')
    return new Response(bytes as any, { status, headers })
  }

  /**
   * Discover mail endpoints for an email address or domain without touching
   * any credentials, passwords, or OAuth tokens. Only the extracted domain
   * ever enters DNS or public HTTPS lookups.
   */
  async autodiscover(
    input: unknown,
    allowOnlineLookup = true,
    signal?: AbortSignal,
  ): Promise<{ found: true; result: AutodiscoverResult } | { found: false; domain: string }> {
    if (typeof input !== 'string' || input.trim() === '') {
      throw new Error('请先填写邮箱地址再进行自动识别 / Enter an email address before auto-detecting')
    }
    const domain = extractDiscoveryDomain(input)
    const result = await autodiscoverEmailServer(domain, {
      allowOnlineLookup,
      signal,
      dependencies: this.autodiscoverDeps,
    })
    return result ? { found: true, result } : { found: false, domain }
  }

  async handle(req: any, res: any, transport?: symbol, signal?: AbortSignal) {
    // Loopback addresses and request headers cannot replace the host's
    // connection authentication, including for opaque credential references.
    if (transport !== AUTHENTICATED_CARRIER) {
      this.responseJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Use the authenticated connection route' } })
      return
    }
    if (req.method === 'GET') {
      try {
        this.responseJson(res, 200, { ok: true, value: await this.snapshot() })
      } catch (error) {
        this.responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: '邮件设置暂不可用，请重新加载。 / Email settings are unavailable; reload settings.' } })
      }
      return
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      this.responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET or POST' } })
      return
    }
    let body: any
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        // Sealed YAML is base64-encoded; allow that overhead without admitting
        // a larger decoded document than the existing settings-size limit.
        if (chunks.reduce((n, c) => n + c.length, 0) + part.length > 384 * 1024) throw new RangeError('request body too large')
        chunks.push(part)
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch (error) {
      this.responseJson(res, 400, { ok: false, error: { code: 'invalid-request', message: error instanceof RangeError ? 'request body too large' : 'Invalid JSON request' } })
      return
    }
    try {
      // Keep the original decoded body limit. The wire envelope has extra room
      // solely for authenticated encryption and base64 encoding.
      const decoded = { ...body }
      if (body?.value && typeof body.value === 'object') decoded.value = openSettingsValue(body.value)
      if (typeof body?.accountsYaml === 'string') decoded.accountsYaml = openSettingsText('accountsYaml', body.accountsYaml)
      if (Buffer.byteLength(JSON.stringify(decoded), 'utf8') > 256 * 1024) throw new RangeError('request body too large')
      if (body?.action === 'oauthCancel') {
        if(typeof body.account!=='string'||!body.account.trim())throw new Error('Account required')
        cancelOAuthFlow(body.account);graphOAuth.cancel(body.account);graphLogin.cancel(body.account);this.responseJson(res,200,{ok:true})
      } else if (body?.action === 'oauthLogin' || body?.action === 'oauthPoll' || body?.action === 'oauthSubmit') {
        // The three login actions answer with the flat object itself, not the
        // { ok, value } envelope the other actions use: their whole meaning is
        // { ok, status }, and a failure is a flat { ok:false, message } rather
        // than the error envelope. The page reads them straight off the body.
        const answer = body.action === 'oauthLogin'
          ? await this.oauthLogin(body.account,body.force===true,body.purpose)
          : body.action === 'oauthSubmit'
            ? await this.oauthSubmit(body.account, body.callback)
            : await this.oauthPoll(body.account,body.purpose)
        this.responseJson(res, 200, answer)
      } else if (body?.action === 'save') {
        if (!Number.isSafeInteger(body.expectedRevision)) throw new Error('expectedRevision must be a non-negative integer')
        this.responseJson(res, 200, { ok: true, value: await this.save(body.value, body.expectedRevision) })
      } else if (body?.action === 'resetCapability') {
        if (typeof body.account !== 'string' || !this.effectiveAccounts().has(body.account) || !this.runtime) throw new Error('Unknown email account')
        this.runtime.resetCapability(body.account)
        this.responseJson(res, 200, { ok: true, value: await this.snapshot() })
      } else if (body?.action === 'test') {
        this.responseJson(res, 200, { ok: true, value: await this.test(body.value, body.account) })
      } else if (body?.action === 'autodiscover') {
        const rawTarget = typeof body.domain === 'string' && body.domain.trim() !== ''
          ? body.domain
          : (typeof body.email === 'string' ? body.email : '')
        const allowOnlineLookup = body.allowOnlineLookup !== false
        this.responseJson(res, 200, { ok: true, value: await this.autodiscover(rawTarget, allowOnlineLookup, signal) })
      } else if (body?.action === 'notificationState') {
        this.responseJson(res, 200, { ok: true, value: this.notificationState() })
      } else if (body?.action === 'watch') {
        if (typeof this.watchImpl !== 'function') throw new Error('email_watch 未就绪')
        const account = typeof body.account === 'string' ? body.account : ''
        const folder = typeof body.folder === 'string' ? body.folder : ''
        const limit = Number.isSafeInteger(body.limit) ? (body.limit as number) : 5
        this.responseJson(res, 200, { ok: true, value: await this.watchImpl(account, folder, limit, 'web', signal) })
      } else if (body?.action === 'parseAccounts') {
        // Pure and always 200: the editor calls this on every keystroke, so a
        // half-typed document is the normal case, not an HTTP failure.
        const text = typeof body.value?.accountsYaml === 'string' ? openSettingsText('accountsYaml', body.value.accountsYaml) : ''
        const presets = typeof body.serverPresets === 'string'
          ? customPresetsOf(body.serverPresets).custom
          : customPresetsOf((this.scope.get() as EmailSettingsValue).serverPresets).custom
        const stored = this.effectiveStored()
        const draft = readAccountsDraft(text, presets, this.currentConfig.defaultAccount, tokenLookup(), {
          ...stored,
          saveSent: body.value?.saveSent ?? stored.saveSent,
          sentFolder: body.value?.sentFolder ?? stored.sentFolder,
        })
        this.responseJson(res, 200, {
          ok: true,
          value: {
            ok: draft.error === undefined,
            ...(draft.error !== undefined ? { error: draft.error } : {}),
            ...(draft.defaultAccount !== undefined ? { defaultAccount: draft.defaultAccount } : {}),
            list: draft.list,
          },
        })
      } else if (body?.action === 'serializeAccounts') {
        if (!Array.isArray(body.accounts)) throw new Error('accounts 必须是数组')
        const cards: AccountCardInput[] = []
        for (const entry of body.accounts) {
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('accounts 的每一项都必须是对象')
          const name = typeof entry.name === 'string' ? entry.name.trim() : ''
          if (name === '') throw new Error('accounts 的每一项都需要非空的 name')
          if (name === 'defaultAccount') throw new Error('账号名不能是 defaultAccount（该键保留给默认账号）')
          cards.push({ ...entry, name })
        }
        const source = typeof body.accountsYaml === 'string' ? openSettingsText('accountsYaml', body.accountsYaml) : ''
        const chosen = typeof body.defaultAccount === 'string' ? body.defaultAccount.trim() : ''
        // The body may carry the preset table the page is editing: a custom
        // preset name is only persistable when the table in effect defines it.
        // An older front end sends none, which reproduces "built-ins only".
        const bodyPresets = typeof body.serverPresets === 'string'
          ? customPresetsOf(body.serverPresets).custom
          : customPresetsOf((this.scope.get() as EmailSettingsValue).serverPresets).custom
        const written = serializeAccountsDraft(source, cards, chosen, new Set(Object.keys(bodyPresets)))
        this.responseJson(res, 200, {
          ok: true,
          value: {
            accountsYaml: sealSettingsText('accountsYaml', written.accountsYaml),
            ...(written.commentsDropped === true ? { commentsDropped: true } : {}),
            // A card that says nothing about its password keeps the stored one;
            // this flag is the honest signal that it could not be kept because
            // the source document itself was unreadable.
            ...(written.passwordsDropped === true ? { passwordsDropped: true } : {}),
          },
        })
      } else {
        this.responseJson(res, 400, { ok: false, error: { code: 'invalid-request', message: 'unsupported action' } })
      }
    } catch (error) {
      const conflict = (error as any)?.code === 'SETTINGS_CONFLICT'
      const reload = (error as any)?.code === 'SETTINGS_RELOAD_REQUIRED'
      const audit = (error as any)?.code === 'SETTINGS_AUDIT_UNRESOLVED'
      this.responseJson(res, audit ? 503 : conflict || reload ? 409 : 400, {
        ok: false,
        error: { code: audit ? 'settings-audit-unresolved' : reload ? 'settings-reload-required' : conflict ? 'settings-conflict' : 'rejected', message: safeSettingsMessage(error, 'unknown error') },
      })
    }
  }
  /** GET-only authenticated route serving the whale-girl courier image. */
  handleAsset(req: any, res: any, transport?: symbol) {
    if (transport !== AUTHENTICATED_CARRIER) {
      this.responseJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Use the authenticated connection route' } })
      return
    }
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET')
      this.responseJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'Use GET' } })
      return
    }
    const asset = findWhaleAsset(parseWhaleMood(req.url))
    if (asset === null) {
      this.responseJson(res, 404, { ok: false, error: { code: 'not-found', message: 'no whale asset available' } })
      return
    }
    try {
      const bytes = readFileSync(asset.file)
      res.setHeader('Content-Type', asset.contentType)
      res.setHeader('Content-Length', String(bytes.length))
      res.setHeader('Cache-Control', 'no-store')
      // No credit header: HTTP header values must be latin-1, and the widget
      // already shows the credit from the snapshot JSON.
      res.writeHead(200)
      res.end(bytes)
    } catch (error) {
      this.responseJson(res, 503, { ok: false, error: { code: 'unavailable', message: messageOf(error, 'unknown error') } })
    }
  }
}

/** Mount routes only on the host's authenticated connection service. */
export function installEmailSettingsWeb(ctx: any, backend: EmailSettingsBackend): void {
  ctx.inject?.(['connection'], (host: any) => {
    host.connection?.fetch?.register?.({ path: SETTINGS_API_ROUTE, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: (request: Request) => backend.fetch(request) })
    host.connection?.fetch?.register?.({ path: WHALE_API_ROUTE, methods: ['GET'], requestBody: 'buffered', fetch: (request: Request) => backend.fetch(request, true) })
  })
}
