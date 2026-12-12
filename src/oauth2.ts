/**
 * Outlook / Microsoft 365 and Gmail OAuth2 authentication.
 *
 * Microsoft retired basic (password) authentication for IMAP/SMTP on Exchange
 * Online, so an OAuth2 account authenticates with an access token instead of a
 * password. This module is the one entry point for that:
 *
 *  1. the logins the settings page drives — `startOAuthLogin` /
 *     `pollOAuthLogin` / `submitOAuthCallback` dispatch to the Microsoft
 *     device-code flow (implemented here), the registered-app
 *     Microsoft browser login (`microsoft-browser-oauth.ts`) or the Google browser
 *     login (`google-oauth.ts`); both browser logins share `loopback-oauth.ts`;
 *  2. the on-disk token store (`~/.dsh/data/dsh-email/oauth2-tokens.json`,
 *     i.e. `$DSH_HOME/data/dsh-email/oauth2-tokens.json` when DSH_HOME is set);
 *  3. `getFreshAccessToken`, which hands the connection code a usable access
 *     token: reuse while it is comfortably fresh, refresh otherwise, single
 *     flight per account so concurrent callers share one token request.
 *
 * Tokens deliberately never touch the settings YAML, never enter the pool
 * fingerprint and are never logged. Every message that leaves this module is
 * the text the user reads in Chinese, without any token material in it.
 */
import { homedir } from 'node:os'
import { graphOAuth } from './microsoft-graph.js'
import { join } from 'node:path'
import { clampInt, OUTLOOK_OAUTH2_CLIENT_ID, type OAuthFlow, type ResolvedEmailConfig } from './config.js'
import { OAuth2StorageError, readOAuth2Document, writeOAuth2Document } from './oauth2-storage.js'
import { GoogleOAuth } from './google-oauth.js'
import { MicrosoftBrowserOAuth } from './microsoft-browser-oauth.js'
import { OAUTH2_SCOPE_TEXT, verifyMicrosoftMailbox } from './microsoft-mailbox.js'
export { OAUTH2_SCOPES, OAUTH2_SCOPE_TEXT } from './microsoft-mailbox.js'
import { redactCredentials } from './credential-redaction.js'
import { createOAuthFetcher, oauthNetworkContext, type NetworkContext, type NetworkInput, type OAuthHttpDependencies } from './network.js'

/** The authority that serves both endpoints. `common` accepts any work/school/personal tenant. */
export const OAUTH2_TENANT = 'common'

export const DEVICE_CODE_URL = 'https://login.microsoftonline.com/' + OAUTH2_TENANT + '/oauth2/v2.0/devicecode'
export const TOKEN_URL = 'https://login.microsoftonline.com/' + OAUTH2_TENANT + '/oauth2/v2.0/token'

/** Reuse an access token only while this much of its life is left. */
export const ACCESS_TOKEN_MARGIN_MS = 2 * 60 * 1000

/** Every request to the authority is bounded: a hung login must not hang a mail tool. */
export const OAUTH2_REQUEST_TIMEOUT_MS = 15000

/** The one message every「no token yet」path reports, so the fix is always the same. */
export const NOT_LOGGED_IN_MESSAGE = '尚未登录：请先在设置页完成设备码登录'

/**
 * Reported when an OAuth2 account has nothing to log in through. The packaged
 * build carries a community registration (OUTLOOK_OAUTH2_CLIENT_ID), so this
 * only surfaces in a build that blanks it, or on an account whose own id was
 * cleared while the built-in one is gone — it still says what to type.
 */
export const NO_CLIENT_ID_MESSAGE = '尚未配置 OAuth2 应用：当前构建没有内置公共客户端 ID，请在设置页该账号的「应用（客户端）ID」里填入一个（免费注册，步骤见 README 的「Outlook OAuth2」一节），否则无法开始设备码登录'

/** Where the refresh/access tokens live. Kept out of the settings namespace on purpose. */
export function oauth2TokenFile(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'data', 'dsh-email', 'oauth2-tokens.json')
}

export interface OAuth2TokenEntry {
  /** Absent on legacy Microsoft records. Never mix issuers. */
  provider?: 'google' | 'microsoft'
  mailboxVerified?: true
  /** The mailbox address the token was issued for. */
  user: string
  clientId: string
  refreshToken: string
  accessToken: string
  /** Absolute ms timestamp; 0 means「unknown, treat as expired」. */
  expiresAt: number
}

export interface OAuth2TokenStore {
  version: 1
  accounts: Record<string, OAuth2TokenEntry>
}

/** The part of a resolved account this module needs. */
export type OAuth2AccountConfig = Pick<ResolvedEmailConfig, 'user' | 'clientId' | 'clientSecret' | 'oauthProvider' | 'oauthFlow' | 'proxy'> & { network?: NetworkInput }
/** Explicit backend HTTP injection; an omitted fetch always uses account-owned sockets. */
export const oauth2Http: OAuthHttpDependencies = {}
/** The native fetch, captured before any host or test replaces it. */
const nativeFetch = globalThis.fetch
/**
 * The wiring layer's dependencies. It keeps the contract this module always had:
 * a host (or a test) that replaces `globalThis.fetch` is treated as an injected
 * transport, and the exchange is then marked route-unverified. With the native
 * fetch untouched nothing is injected and every request keeps its account-owned
 * socket and network policy.
 */
const wiring: OAuthHttpDependencies = {
  get fetch() { return oauth2Http.fetch ?? (globalThis.fetch === nativeFetch ? undefined : globalThis.fetch) },
  get proxyFetch() { return oauth2Http.proxyFetch },
}
const google = new GoogleOAuth({ read: readTokenStore, write: writeTokenStore }, wiring)
const browser = new MicrosoftBrowserOAuth({
  get fetch() { return wiring.fetch },
  persist: (name, login, doc) => storeToken(name, login, doc, '', true),
  mapTokenFailure: (payload, status) => classifyOAuthFailure(payload, status).message,
})
export function disposeOAuthFlows(): void {
  graphOAuth.dispose()
  google.dispose()
  browser.dispose()
  starting.clear()
  pending.clear()
}
export function cancelOAuthFlow(name: string): void {
  graphOAuth.cancel(name)
  google.cancel(name)
  browser.cancel(name)
  starting.delete(name)
  pending.delete(name)
}

/** Raised for every expected OAuth2 failure; the message is already user-facing Chinese. */
export class OAuth2Error extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OAuth2Error'
  }
}

/** One in-memory device-code login, per account. Never persisted. */
interface PendingFlow {
  deviceCode: string
  userCode: string
  verificationUri: string
  interval: number
  expiresAt: number
  clientId: string
  user: string
  proxy?: string
  network: NetworkContext
  fetcher: ReturnType<typeof createOAuthFetcher>
}

const pending = new Map<string, PendingFlow>()
const starting = new Map<string, { identity: { user: string; clientId: string }; task: Promise<DeviceFlowStart> }>()
const refreshing = new Map<string, Promise<string>>()

export interface DeviceFlowStart {
  /** verification_uri: the page the user opens. */
  url: string
  /** user_code: what the user types there. */
  code: string
  /** Seconds between two polls, as the authority asked. */
  interval: number
  /** Seconds until the device code itself expires. */
  expiresIn: number
}

// --- AADSTS / OAuth error mapping -------------------------------------------

/**
 * Actionable Chinese for the AADSTS codes a device-code login actually runs
 * into. Anything not listed falls back to the authority's own description.
 */
const AADSTS_MESSAGES: Record<string, string> = {
  '7000218': '应用注册需开启「允许公共客户端流」（Entra → 应用注册 → 身份验证 → 高级设置 → 允许公共客户端流 = 是）',
  '65001': '权限未授予：请在 Entra → 应用注册 → API 权限 中为 IMAP.AccessAsUser.All 与 SMTP.Send 授予管理员同意',
  '700016': '找不到该应用注册：clientId 可能填错了',
  '700011': '应用注册的标识符无效：请在 Entra 确认该应用仍存在且允许多租户/个人账号',
  '700022': '设备码无效或已被使用，请重新发起登录',
  '70008': '刷新令牌已过期，请到设置页重新登录',
  '700082': '登录会话已过期，请到设置页重新登录',
  '700003': '登录会话已失效，请重新发起登录',
  '7000215': 'client secret 无效：本插件使用公共客户端 + 设备码，应用注册里不要填写客户端密码',
  '50034': '该用户不存在：请检查账号里填写的邮箱地址',
  '53003': '条件访问策略拦下了登录：需在 Entra 中调整该用户的访问策略',
  '50076': '需要多重身份验证：请在浏览器登录页完成 MFA 后再试',
  '90002': '该账号在此租户没有邮箱，或用户未分配 Exchange 邮箱',
}

/** The Chinese guidance for an AADSTS code, or undefined when it is not mapped. */
export function mapAadstsMessage(code: string | number): string | undefined {
  return AADSTS_MESSAGES[String(code).trim()]
}

interface OAuthFailure {
  /** authorization_pending / slow_down: keep polling. */
  pending: boolean
  /** slow_down: the poll interval must grow. */
  slowDown: boolean
  /** invalid_grant: the stored refresh token is dead and must be dropped. */
  clearToken: boolean
  message: string
  code: string
}

/** Extract `error`, `error_description` and the AADSTS number from an error payload. */
function aadstsOf(doc: Record<string, unknown>, description: string): string {
  const codes = Array.isArray(doc.error_codes) ? doc.error_codes : []
  for (const candidate of codes) {
    if (typeof candidate === 'number' || (typeof candidate === 'string' && candidate !== '')) return String(candidate)
  }
  const match = description.match(/AADSTS(\d+)/)
  return match === null ? '' : match[1]
}

/**
 * Turn one failed token/device-code response into a verdict. `pending` is a
 * normal state, not an error: the user simply has not finished in the browser.
 */
export function classifyOAuthFailure(payload: unknown, httpStatus = 0): OAuthFailure {
  const doc = (payload !== null && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const code = typeof doc.error === 'string' ? doc.error : ''
  const description = typeof doc.error_description === 'string' ? doc.error_description : ''
  const aadsts = aadstsOf(doc, description)
  const base: OAuthFailure = { pending: false, slowDown: false, clearToken: false, message: '', code }
  if (code === 'authorization_pending') return { ...base, pending: true }
  if (code === 'slow_down') return { ...base, pending: true, slowDown: true }
  if (code === 'expired_token') return { ...base, message: '设备码超时，请重新发起登录' }
  if (code === 'authorization_declined') return { ...base, message: '你在登录页拒绝了授权，请重新发起登录' }
  if (code === 'bad_verification_code') return { ...base, message: '设备码无效或已被使用，请重新发起登录' }
  if (code === 'invalid_grant') {
    const mapped = mapAadstsMessage(aadsts)
    return {
      ...base,
      clearToken: true,
      message: mapped !== undefined ? mapped + '（AADSTS' + aadsts + '）' : '登录已失效（刷新令牌过期或被撤销），请到设置页重新登录',
    }
  }
  if (code === 'invalid_client' || code === 'unauthorized_client') {
    const mapped = mapAadstsMessage(aadsts)
    return {
      ...base,
      message: mapped !== undefined
        ? mapped + '（AADSTS' + aadsts + '）'
        : 'clientId 无效，或该应用注册不允许设备码流（需开启公共客户端流）',
    }
  }
  const mapped = mapAadstsMessage(aadsts)
  if (mapped !== undefined) return { ...base, message: mapped + '（AADSTS' + aadsts + '）' }
  const detail = description !== '' ? description : (code !== '' ? code : 'HTTP ' + httpStatus)
  return { ...base, message: redactCredentials('登录失败：' + detail + (aadsts !== '' ? '（AADSTS' + aadsts + '）' : '')) }
}

// --- token store -------------------------------------------------------------

/** Missing/legacy malformed entries mean no tokens; unreadable or corrupt files fail closed. */
export function readTokenStore(): OAuth2TokenStore {
  let doc: unknown
  try {
    doc = readOAuth2Document(oauth2TokenFile())
  } catch (error) {
    if (error instanceof OAuth2StorageError) throw new OAuth2Error(error.message)
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, accounts: {} }
    throw new OAuth2Error('无法读取 OAuth2 登录数据，请检查文件访问权限。原文件未被覆盖。')
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { version: 1, accounts: {} }
  const raw = (doc as { accounts?: unknown }).accounts
  const accounts: Record<string, OAuth2TokenEntry> = {}
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
      const entry = tokenEntryOf(value)
      if (entry !== undefined) accounts[name] = entry
    }
  }
  const store: OAuth2TokenStore = { version: 1, accounts }
  return store
}

/** Keep only well-formed entries: a half-written file must not poison a login. */
function tokenEntryOf(value: unknown): OAuth2TokenEntry | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const doc = value as Record<string, unknown>
  if (doc.provider !== undefined && doc.provider !== 'google' && doc.provider !== 'microsoft') return undefined
  if (typeof doc.refreshToken !== 'string' || doc.refreshToken === '') return undefined
  return {
    ...(doc.provider === 'google' || doc.provider === 'microsoft' ? { provider: doc.provider } : {}),
    ...(doc.mailboxVerified === true ? { mailboxVerified: true } : {}),
    user: typeof doc.user === 'string' ? doc.user : '',
    clientId: typeof doc.clientId === 'string' ? doc.clientId : '',
    refreshToken: doc.refreshToken,
    accessToken: typeof doc.accessToken === 'string' ? doc.accessToken : '',
    expiresAt: typeof doc.expiresAt === 'number' && Number.isFinite(doc.expiresAt) ? doc.expiresAt : 0,
  }
}

/** Windows: current-user DPAPI. POSIX: private atomic file with optional authenticated encryption. Never write plaintext on Windows. */
export function writeTokenStore(store: OAuth2TokenStore): void {
  try { writeOAuth2Document(oauth2TokenFile(), store) } catch (error) {
    if (error instanceof OAuth2StorageError) throw new OAuth2Error(error.message)
    throw error
  }
}

/** Drop one account's tokens (a dead refresh token, or a mailbox that moved). */
export function clearTokenFor(name: string): boolean {
  cancelOAuthFlow(name)
  const store = readTokenStore()
  if (!Object.prototype.hasOwnProperty.call(store.accounts, name)) return false
  delete store.accounts[name]
  writeTokenStore(store)
  return true
}

export type OAuth2State = 'none' | 'pending' | 'logged-in'

/**
 * What the settings card shows for one account: logged-in wins over a flow
 * that is merely in progress, and an expired flow is not「pending」any more.
 *
 * `configuredUser` is the address the account is configured with right now.
 * A token issued for a *different* mailbox is not a login for this account —
 * reporting it as one would show 「已登录」 on a card whose tools all fail, so
 * the verdict is「none」and the user is sent through the flow again. An empty
 * configured address cannot disagree with anything and keeps the token.
 */
export function oauth2StateOf(name: string, configuredUser?: string, configuredClientId?: string, provider:'google'|'microsoft'='microsoft',clientSecret?:string,flow?:OAuthFlow): { state: OAuth2State; user?: string } {
  if (provider === 'google') return google.state(name, { user: configuredUser ?? '', clientId: configuredClientId, clientSecret })
  const entry = readTokenStore().accounts[name]
  const mailbox = configuredUser?.trim().toLowerCase()
  const expectedClient = clientIdOf({ user: mailbox ?? '', clientId: configuredClientId, oauthFlow: flow })
  // An unscoped store inspection is part of the original API. Settings cards supply an app.
  const inspectOnly = configuredClientId === undefined && flow === undefined
  if (entry && entry.provider !== 'google' && (!mailbox || !entry.user || entry.user.toLowerCase() === mailbox)
      && (inspectOnly || (expectedClient !== '' && entry.clientId === expectedClient))
      && (flow !== 'browser' || entry.mailboxVerified === true)) {
    return { state: 'logged-in', ...(entry.user ? { user: entry.user } : {}) }
  }
  if (flow === 'browser') return { state: browser.flowState(name, { user: configuredUser ?? '', clientId: configuredClientId }) }
  const device = pending.get(name)
  if (device !== undefined) {
    if (Date.now() < device.expiresAt) return { state: 'pending' }
    pending.delete(name)
  }
  return { state: 'none' }
}

export function isDeviceFlowPending(name: string): boolean {
  return pending.get(name) !== undefined
}

export function clientIdOf(cfg: OAuth2AccountConfig): string {
  const explicit = (cfg.clientId ?? '').trim()
  if (explicit !== '') return explicit
  return cfg.oauthProvider === 'google' || cfg.oauthFlow === 'browser' ? '' : OUTLOOK_OAUTH2_CLIENT_ID
}

// --- HTTP --------------------------------------------------------------------

interface TokenResponse {
  status: number
  payload: unknown
}

/** POST one form body to the authority, always with a timeout and account/env proxy. */
async function postForm(ctx: NetworkContext, fetcher: ReturnType<typeof createOAuthFetcher>, url: string, params: Record<string, string>, proxy?: string): Promise<TokenResponse> {
  let response: Response
  try {
    response = await fetcher(ctx, url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(OAUTH2_REQUEST_TIMEOUT_MS),
    }, proxy)
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    throw new OAuth2Error('无法连接微软登录服务（login.microsoftonline.com）：' + redactCredentials(raw))
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = undefined
  }
  return { status: response.status, payload }
}

function expiresInMs(payload: Record<string, unknown>): number {
  const seconds = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) ? payload.expires_in : 0
  return Math.max(0, Math.trunc(seconds)) * 1000
}

/** Persist one token response under the exact identity (`user`, `clientId`) it was minted for. */
function storeToken(name: string, login: { user: string; clientId: string }, payload: Record<string, unknown>, fallbackRefresh: string, mailboxVerified = false): string {
  const accessToken = typeof payload.access_token === 'string' ? payload.access_token : ''
  const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token !== ''
    ? payload.refresh_token
    : fallbackRefresh
  if (accessToken === '' || refreshToken === '') {
    throw new OAuth2Error('登录响应里没有可用的令牌，请重新发起登录')
  }
  const store = readTokenStore()
  store.accounts[name] = {
    user: (login.user ?? '').trim(),
    ...(mailboxVerified ? { mailboxVerified: true as const } : {}),
    clientId: login.clientId,
    refreshToken,
    accessToken,
    expiresAt: Date.now() + expiresInMs(payload),
  }
  writeTokenStore(store)
  return accessToken
}

// --- device-code flow ---------------------------------------------------------

/**
 * Step 1: ask for a device code. One flow per account is kept in memory; two
 * concurrent calls share the same request instead of creating two codes.
 */
export async function startDeviceFlow(name: string, cfg: OAuth2AccountConfig, dependencies: OAuthHttpDependencies = wiring): Promise<DeviceFlowStart> {
  const network = oauthNetworkContext(name, cfg), fetcher = createOAuthFetcher(dependencies)
  const clientId = clientIdOf(cfg)
  const identity = { clientId, user: cfg.user.trim().toLowerCase() }
  const running = starting.get(name)
  if (running && running.identity.clientId === clientId && running.identity.user === identity.user) return running.task
  const task = (async (): Promise<DeviceFlowStart> => {
    // Refuse locally rather than letting the authority answer AADSTS700011
    // (「application not found」), which tells the user nothing about the one
    // field they have to fill in.
    if (clientId === '') throw new OAuth2Error(NO_CLIENT_ID_MESSAGE)
    const { status, payload } = await postForm(network, fetcher, DEVICE_CODE_URL, { client_id: clientId, scope: OAUTH2_SCOPE_TEXT }, cfg.proxy)
    if (starting.get(name)?.identity !== identity) throw new OAuth2Error('登录已取消或被替换，请重新登录')
    const doc = (payload !== null && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    if (status !== 200 || typeof doc.device_code !== 'string' || typeof doc.user_code !== 'string') {
      throw new OAuth2Error(classifyOAuthFailure(payload, status).message)
    }
    const url = typeof doc.verification_uri === 'string' && doc.verification_uri !== ''
      ? doc.verification_uri
      : (typeof doc.verification_uri_complete === 'string' ? doc.verification_uri_complete : '')
    if (url === '') throw new OAuth2Error('微软未返回登录网址，请稍后重试')
    const expiresIn = typeof doc.expires_in === 'number' ? Math.max(0, Math.trunc(doc.expires_in)) : 900
    const flow: PendingFlow = {
      network, fetcher,
      deviceCode: doc.device_code,
      userCode: doc.user_code,
      verificationUri: url,
      interval: clampInt(doc.interval, 5, 1, 60),
      expiresAt: Date.now() + expiresIn * 1000,
      clientId,
      user: (cfg.user ?? '').trim(),
      ...(cfg.proxy !== undefined ? { proxy: cfg.proxy } : {}),
    }
    // A fresh code replaces whatever was pending: the old one is dead anyway.
    pending.set(name, flow)
    return { url, code: flow.userCode, interval: flow.interval, expiresIn }
  })()
  starting.set(name, { identity, task })
  try {
    return await task
  } finally {
    if (starting.get(name)?.identity === identity) starting.delete(name)
  }
}

export type OAuth2PollResult = { status: 'ok'; user: string } | { status: 'pending' }

/**
 * Step 2: one poll. `pending` is the ordinary answer until the user finishes in
 * the browser; on success the token is persisted before this returns.
 */
export async function pollDeviceFlow(name: string, cfg?: Pick<OAuth2AccountConfig, 'proxy' | 'network'>, dependencies?: OAuthHttpDependencies): Promise<OAuth2PollResult> {
  const flow = pending.get(name)
  if (flow === undefined) throw new OAuth2Error('尚未发起设备码登录：请先在设置页点击「登录」')
  if (Date.now() >= flow.expiresAt) {
    pending.delete(name)
    throw new OAuth2Error('设备码超时，请重新发起登录')
  }
  const network = cfg === undefined ? flow.network : oauthNetworkContext(name, cfg)
  const { status, payload } = await postForm(network, dependencies === undefined ? flow.fetcher : createOAuthFetcher(dependencies), TOKEN_URL, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: flow.clientId,
    device_code: flow.deviceCode,
  }, cfg !== undefined ? cfg.proxy : flow.proxy)
  const doc = (payload !== null && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  if (pending.get(name) !== flow) throw new OAuth2Error('登录已取消或被替换，请重新登录')
  if (status === 200 && typeof doc.access_token === 'string') {
    try {
      if (typeof doc.refresh_token !== 'string' || !doc.refresh_token) throw new OAuth2Error('登录响应里没有可用的令牌，请重新发起登录')
      await verifyMicrosoftMailbox(flow.user, doc.access_token, cfg?.proxy ?? flow.proxy, doc.scope, network)
      if (pending.get(name) !== flow || Date.now() >= flow.expiresAt) throw new OAuth2Error('登录已取消或过期，请重新登录')
      storeToken(name, { user: flow.user, clientId: flow.clientId }, doc, '', true)
    } finally {
      if (pending.get(name) === flow) pending.delete(name)
    }
    return { status: 'ok', user: flow.user }
  }
  const verdict = classifyOAuthFailure(payload, status)
  if (verdict.pending) {
    if (verdict.slowDown) flow.interval += 5
    return { status: 'pending' }
  }
  pending.delete(name)
  throw new OAuth2Error(verdict.message)
}

// --- login dispatch --------------------------------------------------------------

/** Choose the provider and authorization method from the effective account settings. */
export type OAuthLoginFlow = 'device' | 'browser' | 'google'

export function oauthLoginFlowOf(cfg: Pick<OAuth2AccountConfig, 'oauthProvider' | 'oauthFlow'>): OAuthLoginFlow {
  if (cfg.oauthProvider === 'google') return 'google'
  return cfg.oauthFlow === 'browser' ? 'browser' : 'device'
}

export interface OAuthLoginStart {
  flow: OAuthLoginFlow
  /** The page the user opens: the device-code page or the authorization URL. */
  url: string
  /** Device-code flow only: what the user types on that page. */
  code?: string
  /** Seconds between two polls. */
  interval: number
  /** Seconds until the login expires. */
  expiresIn: number
}

export type OAuthCallbackResult =
  | { ok: true; flow: OAuthLoginFlow; user: string }
  /** `retryable`: an input problem; the login is still waiting for a callback. */
  | { ok: false; message: string; retryable: boolean }

/**
 * Start the login `cfg` asks for. `current` re-reads the account; a browser
 * login stores its token only while that still names the same sign-in
 * method, so switching back to the device code mid-login voids the callback.
 */
export async function startOAuthLogin(
  name: string,
  cfg: OAuth2AccountConfig,
  current?: () => OAuth2AccountConfig | undefined,
): Promise<OAuthLoginStart> {
  const flow = oauthLoginFlowOf(cfg)
  const same = current === undefined
    ? undefined
    : () => {
      const latest = current()
      return latest !== undefined && oauthLoginFlowOf(latest) === flow ? latest : undefined
    }
  if (flow === 'google') return { flow, interval: 2, ...(await google.start(name, cfg, same)) }
  if (flow === 'browser') return { flow, interval: 2, ...(await browser.start(name, cfg, same)) }
  const start = await startDeviceFlow(name, cfg)
  return { flow, url: start.url, code: start.code, interval: start.interval, expiresIn: start.expiresIn }
}

/** One poll of whichever login `cfg` names. */
export async function pollOAuthLogin(name: string, cfg: OAuth2AccountConfig): Promise<OAuth2PollResult> {
  const flow = oauthLoginFlowOf(cfg)
  const result = flow === 'google' ? google.poll(name, cfg) : flow === 'browser' ? browser.poll(name, cfg) : await pollDeviceFlow(name, cfg)
  return result.status === 'ok' ? { status: 'ok', user: result.user ?? cfg.user } : { status: 'pending' }
}

/** Finish a browser login from a callback address the user pasted back. */
export async function submitOAuthCallback(name: string, cfg: OAuth2AccountConfig, text: unknown): Promise<OAuthCallbackResult> {
  const flow = oauthLoginFlowOf(cfg)
  if (flow === 'device') return { ok: false, message: '设备码登录不需要粘贴回调地址，请在微软页面输入代码后等待此处更新', retryable: false }
  const result = flow === 'google' ? await google.submitCallback(name, cfg, text) : await browser.submitCallback(name, cfg, text)
  return result.ok ? { ok: true, flow, user: cfg.user } : result
}

// --- access tokens -------------------------------------------------------------

/**
 * A usable access token for one account: the cached one while more than two
 * minutes of its life are left, otherwise a refresh. Concurrent callers share a
 * single refresh request, so a burst of tool calls never mints several tokens
 * (Microsoft rotates the refresh token, and losing that race logs the user out).
 *
 * `force` re-mints even a token that still looks fresh: the only way to tell a
 * revoked token from a network failure after a server-side rejection.
 */
export async function getFreshAccessToken(
  name: string,
  cfg: OAuth2AccountConfig,
  options: { force?: boolean; transport?: OAuthHttpDependencies } = {},
): Promise<string> {
  if (cfg.oauthProvider === 'google') return google.accessToken(name,cfg,options.force)
  const entry = readTokenStore().accounts[name]
  const notLoggedIn = cfg.oauthFlow === 'browser'
    ? '尚未登录：请先在设置页用浏览器完成 Outlook 登录'
    : NOT_LOGGED_IN_MESSAGE
  if (!entry || entry.provider === 'google' || (cfg.oauthFlow === 'browser' && !entry.mailboxVerified)) throw new OAuth2Error(notLoggedIn)
  const wanted = (cfg.user ?? '').trim()
  const clientId = clientIdOf(cfg)
  if (clientId === '') throw new OAuth2Error(NO_CLIENT_ID_MESSAGE)
  if (entry.clientId !== clientId) {
    throw new OAuth2Error('尚未登录：登录方式或 clientId 已更改，请先在设置页重新登录')
  }
  if (entry.user !== '' && wanted !== '' && entry.user.toLowerCase() !== wanted.toLowerCase()) {
    throw new OAuth2Error('尚未登录：账号地址已改为 ' + wanted + '，请先在设置页重新登录')
  }
  if (options.force !== true && entry.accessToken !== '' && entry.expiresAt - Date.now() > ACCESS_TOKEN_MARGIN_MS) {
    return entry.accessToken
  }
  return await refreshAccessToken(name, cfg, entry, options.transport)
}

/** One refresh request per account at a time. */
function refreshAccessToken(name: string, cfg: OAuth2AccountConfig, entry: OAuth2TokenEntry, dependencies: OAuthHttpDependencies = wiring): Promise<string> {
  const network = oauthNetworkContext(name, cfg), fetcher = createOAuthFetcher(dependencies)
  const running = refreshing.get(name)
  if (running !== undefined) return running
  const task = (async (): Promise<string> => {
    const { status, payload } = await postForm(network, fetcher, TOKEN_URL, {
      grant_type: 'refresh_token',
      client_id: clientIdOf(cfg),
      refresh_token: entry.refreshToken,
      scope: OAUTH2_SCOPE_TEXT,
    }, cfg.proxy)
    const doc = (payload !== null && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
    const current = readTokenStore().accounts[name]
    if (!current || current.provider === 'google' || current.refreshToken !== entry.refreshToken || current.clientId !== entry.clientId || current.user !== entry.user) throw new OAuth2Error('登录数据已改变，请重新操作')
    if (status === 200 && typeof doc.access_token === 'string') {
      return storeToken(name, { user: cfg.user ?? '', clientId: clientIdOf(cfg) }, doc, entry.refreshToken, entry.mailboxVerified === true)
    }
    const verdict = classifyOAuthFailure(payload, status)
    // Only a dead refresh token is dropped. A timeout or a 5xx must leave the
    // stored token alone: it may well still be good, and losing it would force
    // the user through a browser login for nothing.
    if (verdict.clearToken) {
      try { clearTokenFor(name) } catch { /* the message below is what matters */ }
    }
    throw new OAuth2Error(verdict.message)
  })()
  const tracked = task.then(
    token => { refreshing.delete(name); return token },
    error => { refreshing.delete(name); throw error },
  )
  refreshing.set(name, tracked)
  return tracked
}
