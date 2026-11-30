/**
 * Thunderbird-compatible Microsoft browser sign-in: authorization code + PKCE
 * through a loopback redirect, with Mozilla's public client id and no client
 * secret. Like Thunderbird, the redirect is `http://localhost:<random port>`:
 * Mozilla's registration lists `http://localhost`, and Microsoft ignores the
 * port when matching a localhost redirect, so this is the form that strictly
 * matches the registration. The loopback skeleton listens on 127.0.0.1 and ::1
 * with the same port (::1 only when available) because a browser may resolve
 * `localhost` to either; it never binds a wildcard address.
 *
 * `TB_REDIRECT_HOST` is the single internal switch back to the
 * `http://127.0.0.1:<port>` form (which Microsoft also accepted for this
 * registration in an earlier live test), should a tenant turn out to reject
 * localhost; it is deliberately not a user setting.
 *
 * Some tenants only let users consent to applications from verified publishers
 * or ones an administrator approved in advance; Thunderbird's registration is
 * often already approved there, the plugin's own community registration is
 * not. The loopback mechanics live in `loopback-oauth.ts`; this module only
 * supplies the Microsoft hooks. Persisting the token (and every later refresh)
 * stays with `oauth2.ts`, which hands its writer in as `persist`. Nothing here
 * imports `oauth2.ts`, so the two modules never form a runtime import cycle.
 *
 * Neither the authorization code nor any token is ever logged, echoed into a
 * callback page or put into an error message.
 */
import { fetchWithProxy } from './proxy.js'
import { redactCredentials } from './credential-redaction.js'
import { BoundedReadError, LOOPBACK_FLOW_TIMEOUT_MS, LoopbackOAuth, readBoundedText, type LoopbackRedirectHost, type PastedCallbackResult } from './loopback-oauth.js'

export const THUNDERBIRD_OAUTH2_CLIENT_ID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753'
export const TB_AUTHORIZE_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
export const TB_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
export const TB_FLOW_TIMEOUT_MS = LOOPBACK_FLOW_TIMEOUT_MS
/** Redirect host of the browser sign-in; see the header for the fallback. */
export const TB_REDIRECT_HOST: LoopbackRedirectHost = 'localhost'

/** Same delegated permissions as the device-code flow (see OAUTH2_SCOPE_TEXT). */
const TB_SCOPE = 'offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send'
const TOKEN_TIMEOUT_MS = 15000
const MAX_RESPONSE_BYTES = 65536
const UNREACHABLE = '无法连接微软登录服务（login.microsoftonline.com）'
const RETRY_NETWORK = '，请检查网络或代理后重新登录'

export interface ThunderbirdAccount {
  user: string
  clientId?: string
  proxy?: string
  /** Carried by resolved configurations; this module never sets it. */
  oauthFlow?: string
  oauthProvider?: string
}

/** The identity a minted token is stored under. */
export interface ThunderbirdLogin {
  user: string
  clientId: string
}

export class ThunderbirdOAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ThunderbirdOAuthError'
  }
}

interface Dependencies {
  /** Persist the token response; throws a user-facing message on failure. */
  persist(name: string, login: ThunderbirdLogin, doc: Record<string, unknown>): string
  /** Base user-facing text for a failed token response (AADSTS mapping). */
  mapTokenFailure?: (payload: unknown, status: number) => string
  proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>
  now?: () => number
  /** Override of TB_REDIRECT_HOST (tests, or a code-level fallback). */
  redirectHost?: LoopbackRedirectHost
}

/** An explicit application id wins; otherwise Thunderbird's own public client. */
export function thunderbirdClientId(cfg: { clientId?: string }): string {
  return (cfg.clientId ?? '').trim() || THUNDERBIRD_OAUTH2_CLIENT_ID
}

const bindingOf = (cfg: ThunderbirdAccount) => JSON.stringify([cfg.user.trim().toLowerCase(), thunderbirdClientId(cfg)])

/** Specialise the failures this login can hit beyond the shared AADSTS mapping. */
function exchangeFailure(payload: unknown, status: number, base: string | undefined): string {
  const doc = (payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>
  const description = typeof doc.error_description === 'string' ? doc.error_description : ''
  const codes = (Array.isArray(doc.error_codes) ? doc.error_codes : []).map(code => String(code))
  const has = (code: string) => codes.includes(code) || description.includes('AADSTS' + code)
  if (has('50011')) {
    return '重定向地址未被接受（AADSTS50011）：请在该应用注册的「身份验证」里为「移动和桌面应用程序」平台登记重定向 URI http://localhost，或改用设备码模式'
  }
  if (has('7000218')) {
    return '该应用注册未开启公共客户端流（AADSTS7000218）：请在应用注册里开启「允许公共客户端流」，或改用自带的设备码应用'
  }
  if (doc.error === 'invalid_grant') return '授权码已过期或已被使用，请重新登录'
  return base !== undefined && base !== '' ? base : '登录失败：HTTP ' + status
}

export class ThunderbirdOAuth {
  private readonly loop: LoopbackOAuth<ThunderbirdAccount>
  private readonly fetcher: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>

  constructor(private readonly deps: Dependencies) {
    this.fetcher = deps.proxyFetch ?? ((input, init, proxy) => fetchWithProxy(input, init, proxy))
    this.loop = new LoopbackOAuth<ThunderbirdAccount>({
      callbackPath: '',
      redirectHost: deps.redirectHost ?? TB_REDIRECT_HOST,
      binding: bindingOf,
      authorizeUrl: (cfg, { state, challenge, redirect }) => {
        const url = new URL(TB_AUTHORIZE_URL)
        for (const [key, value] of Object.entries({
          response_type: 'code',
          client_id: thunderbirdClientId(cfg),
          scope: TB_SCOPE,
          state,
          code_challenge_method: 'S256',
          code_challenge: challenge,
          login_hint: cfg.user.trim(),
          redirect_uri: redirect,
        })) url.searchParams.set(key, value)
        return url.href
      },
      redeem: input => this.redeem(input),
      narrow: cfg => ({ user: cfg.user, ...(cfg.clientId !== undefined ? { clientId: cfg.clientId } : {}) }),
      error: message => new ThunderbirdOAuthError(message),
      isError: caught => caught instanceof ThunderbirdOAuthError,
      fallback: '登录失败，请重新发起登录',
      doneText: '登录完成，请返回 DSH',
    }, { ...(deps.now !== undefined ? { now: deps.now } : {}) })
  }

  cancel(name: string): void {
    this.loop.cancel(name)
  }

  dispose(): void {
    this.loop.dispose()
  }

  flowState(name: string, cfg: ThunderbirdAccount): 'none' | 'pending' {
    const view = this.loop.peek(name)
    if (view === undefined) return 'none'
    if (view.expired) {
      this.loop.cancel(name)
      return 'none'
    }
    return this.loop.isPending(name, cfg) ? 'pending' : 'none'
  }

  start(name: string, cfg: ThunderbirdAccount, current?: () => ThunderbirdAccount | undefined): Promise<{ url: string; expiresIn: number }> {
    return this.loop.start(name, cfg, current)
  }

  poll(name: string, cfg: ThunderbirdAccount): { status: 'pending' | 'ok'; user?: string } {
    const view = this.loop.peek(name)
    if (view === undefined || view.binding !== bindingOf(cfg)) throw new ThunderbirdOAuthError('请先开始 Thunderbird 登录')
    if (view.status === 'pending' && view.expired) {
      this.loop.expire(name)
      return this.poll(name, cfg)
    }
    if (view.status === 'failed') throw new ThunderbirdOAuthError(view.message ?? '登录失败，请重新发起登录')
    if (view.status === 'ok') return { status: 'ok', user: cfg.user }
    return { status: 'pending' }
  }

  submitCallback(name: string, cfg: ThunderbirdAccount, text: unknown): Promise<PastedCallbackResult> {
    return this.loop.submitCallback(name, cfg, text)
  }

  /** POST the authorization code; returns the persistence step once the answer is a usable token. */
  private async redeem(input: { name: string; code: string; redirect: string; verifier: string; cfg: ThunderbirdAccount; proxy?: string }): Promise<() => void> {
    const clientId = thunderbirdClientId(input.cfg)
    const { status, doc } = await this.exchange(input, clientId)
    if (status !== 200 || typeof doc.access_token !== 'string' || doc.access_token === '') {
      throw new ThunderbirdOAuthError(exchangeFailure(doc, status, this.deps.mapTokenFailure?.(doc, status)))
    }
    const login: ThunderbirdLogin = { user: input.cfg.user.trim(), clientId }
    return () => {
      try {
        this.deps.persist(input.name, login, doc)
      } catch (caught) {
        throw new ThunderbirdOAuthError(caught instanceof Error && caught.message !== '' ? caught.message : '无法保存登录数据，请重新发起登录')
      }
    }
  }

  /** The body is streamed, size-capped and must be a JSON object. */
  private async exchange(input: { code: string; redirect: string; verifier: string; proxy?: string }, clientId: string): Promise<{ status: number; doc: Record<string, unknown> }> {
    let response: Response
    try {
      response = await this.fetcher(TB_TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: input.code,
          redirect_uri: input.redirect,
          client_id: clientId,
          code_verifier: input.verifier,
        }).toString(),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      }, input.proxy)
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      throw new ThunderbirdOAuthError(UNREACHABLE + '：' + redactCredentials(raw) + RETRY_NETWORK)
    }
    let text: string
    try {
      text = await readBoundedText(response, MAX_RESPONSE_BYTES)
    } catch (error) {
      if (error instanceof BoundedReadError && error.reason === 'too-large') throw new ThunderbirdOAuthError('微软登录服务响应过大，请重新登录')
      const raw = error instanceof BoundedReadError ? error.detail : ''
      throw new ThunderbirdOAuthError(UNREACHABLE + (raw !== '' ? '：' + redactCredentials(raw) : '') + RETRY_NETWORK)
    }
    let doc: unknown
    try {
      doc = JSON.parse(text)
    } catch {
      doc = undefined
    }
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      if (response.ok) throw new ThunderbirdOAuthError('微软登录服务返回了无效响应，请重新登录')
      doc = {}
    }
    return { status: response.status, doc: doc as Record<string, unknown> }
  }
}
