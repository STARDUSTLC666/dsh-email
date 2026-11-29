/**
 * Microsoft browser sign-in exactly as Thunderbird performs it: authorization
 * code + PKCE through a loopback redirect on 127.0.0.1, with Mozilla's public
 * client id and no client secret.
 *
 * Exchange Online tenants that only admit allow-listed mail applications judge
 * by application id; Thunderbird's registration is on that list, the plugin's
 * own community registration is not. This module only obtains the first token
 * pair — persisting it (and every later refresh) stays with `oauth2.ts`, which
 * hands its writer in as `persist`. Nothing here imports `oauth2.ts`, so the
 * two modules never form a runtime import cycle.
 *
 * Neither the authorization code nor any token is ever logged, echoed into a
 * callback page or put into an error message.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { fetchWithProxy } from './proxy.js'

export const THUNDERBIRD_OAUTH2_CLIENT_ID = '9e5f94bc-e8a4-4e73-b8be-63364c29d753'
export const TB_AUTHORIZE_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
export const TB_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
export const TB_FLOW_TIMEOUT_MS = 600_000

/** Same delegated permissions as the device-code flow (see OAUTH2_SCOPE_TEXT). */
const TB_SCOPE = 'offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send'
const TOKEN_TIMEOUT_MS = 15000
const MAX_RESPONSE_BYTES = 65536

export interface ThunderbirdAccount {
  user: string
  clientId?: string
  proxy?: string
  oauthFlow?: 'thunderbird'
}

export class ThunderbirdOAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ThunderbirdOAuthError'
  }
}

interface Dependencies {
  /** Persist the token response; throws a user-facing message on failure. */
  persist(name: string, cfg: ThunderbirdAccount, doc: Record<string, unknown>): string
  /** Base user-facing text for a failed token response (AADSTS mapping). */
  mapTokenFailure?: (payload: unknown, status: number) => string
  proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>
  now?: () => number
}

interface Flow {
  binding: string
  server: Server
  timer: ReturnType<typeof setTimeout>
  state: string
  verifier: string
  redirect: string
  url: string
  expires: number
  status: 'pending' | 'processing' | 'ok' | 'failed'
  message?: string
  cfg: ThunderbirdAccount
  current?: () => ThunderbirdAccount | undefined
  generation: number
}

/** An explicit application id wins; otherwise Thunderbird's own public client. */
export function thunderbirdClientId(cfg: { clientId?: string }): string {
  return (cfg.clientId ?? '').trim() || THUNDERBIRD_OAUTH2_CLIENT_ID
}

const bindingOf = (cfg: ThunderbirdAccount) => JSON.stringify([cfg.user.trim().toLowerCase(), thunderbirdClientId(cfg)])

/** Every callback page: plain text, uncached, unframeable, no referrer. */
function page(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'text/plain;charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  })
  res.end(message)
}

/** Specialise the failures this login can hit beyond the shared AADSTS mapping. */
function exchangeFailure(payload: unknown, status: number, base: string | undefined): string {
  const doc = (payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>
  const description = typeof doc.error_description === 'string' ? doc.error_description : ''
  const codes = (Array.isArray(doc.error_codes) ? doc.error_codes : []).map(code => String(code))
  const has = (code: string) => codes.includes(code) || description.includes('AADSTS' + code)
  if (doc.error === 'invalid_grant') return '授权码已过期或已被使用，请重新登录'
  if (has('50011')) return '重定向地址未被接受（AADSTS50011）：该应用的注册回调与 127.0.0.1 回环不兼容，请改用设备码模式或自备应用 ID'
  if (has('7000218') || has('7000215')) return '该应用要求客户端密钥，无法使用浏览器回环登录，请改用设备码模式'
  return base !== undefined && base !== '' ? base : '登录失败：HTTP ' + status
}

export class ThunderbirdOAuth {
  private readonly flows = new Map<string, Flow>()
  private readonly starts = new Map<string, { binding: string; task: Promise<{ url: string; expiresIn: number }> }>()
  private readonly generations = new Map<string, number>()
  private readonly fetcher: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>
  private readonly now: () => number

  constructor(private readonly deps: Dependencies) {
    this.fetcher = deps.proxyFetch ?? ((input, init, proxy) => fetchWithProxy(input, init, proxy))
    this.now = deps.now ?? Date.now
  }

  private close(flow: Flow): void {
    clearTimeout(flow.timer)
    flow.server.close()
    flow.server.closeIdleConnections?.()
  }

  cancel(name: string): void {
    this.generations.set(name, (this.generations.get(name) ?? 0) + 1)
    const flow = this.flows.get(name)
    if (flow !== undefined) this.close(flow)
    this.flows.delete(name)
  }

  dispose(): void {
    for (const name of [...this.flows.keys()]) this.cancel(name)
  }

  flowState(name: string, cfg: ThunderbirdAccount): 'none' | 'pending' {
    const flow = this.flows.get(name)
    if (flow === undefined) return 'none'
    if (flow.expires <= this.now()) {
      this.cancel(name)
      return 'none'
    }
    return flow.binding === bindingOf(cfg) && (flow.status === 'pending' || flow.status === 'processing') ? 'pending' : 'none'
  }

  async start(name: string, cfg: ThunderbirdAccount, current?: () => ThunderbirdAccount | undefined): Promise<{ url: string; expiresIn: number }> {
    const stamp = bindingOf(cfg)
    // Two clicks in a row share one loopback listener instead of racing two.
    const starting = this.starts.get(name)
    if (starting !== undefined) {
      if (starting.binding === stamp) return starting.task
      await starting.task.catch(() => {})
      return this.start(name, cfg, current)
    }
    const old = this.flows.get(name)
    if (old !== undefined && old.binding === stamp && old.expires > this.now() && old.status === 'pending') {
      old.cfg = { ...cfg, oauthFlow: 'thunderbird' }
      old.current = current
      return { url: old.url, expiresIn: Math.ceil((old.expires - this.now()) / 1000) }
    }
    this.cancel(name)
    const generation = this.generations.get(name) ?? 0
    const task = this.open(name, cfg, stamp, generation, current)
    this.starts.set(name, { binding: stamp, task })
    try {
      return await task
    } finally {
      if (this.starts.get(name)?.task === task) this.starts.delete(name)
    }
  }

  private async open(name: string, cfg: ThunderbirdAccount, stamp: string, generation: number, current?: () => ThunderbirdAccount | undefined): Promise<{ url: string; expiresIn: number }> {
    let flow: Flow | undefined
    const server = createServer((req, res) => {
      this.complete(name, flow, req, res).catch(() => page(res, 400, '登录未完成，请返回 DSH 重试'))
    })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
      })
    } catch {
      server.close()
      throw new ThunderbirdOAuthError('无法在本机 127.0.0.1 开启登录回调端口，请检查防火墙或占用后重试')
    }
    server.on('error', () => {})
    server.unref()
    const address = server.address()
    if (address === null || typeof address === 'string') {
      server.close()
      throw new ThunderbirdOAuthError('无法在本机 127.0.0.1 开启登录回调端口，请检查防火墙或占用后重试')
    }
    if ((this.generations.get(name) ?? 0) !== generation) {
      server.close()
      throw new ThunderbirdOAuthError('登录已取消，请重新发起登录')
    }
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    // No trailing slash: the redirect_uri must match the token request byte for byte.
    const redirect = 'http://127.0.0.1:' + address.port
    const url = new URL(TB_AUTHORIZE_URL)
    for (const [key, value] of Object.entries({
      response_type: 'code',
      client_id: thunderbirdClientId(cfg),
      scope: TB_SCOPE,
      state,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      login_hint: cfg.user.trim(),
      redirect_uri: redirect,
    })) url.searchParams.set(key, value)
    const timer = setTimeout(() => {
      if (flow === undefined) return
      flow.status = 'failed'
      flow.message = '登录已超时（10 分钟），请重新发起登录'
      flow.state = ''
      flow.verifier = ''
      this.close(flow)
    }, TB_FLOW_TIMEOUT_MS)
    timer.unref?.()
    flow = {
      binding: stamp, server, timer, state, verifier, redirect, url: url.href,
      expires: this.now() + TB_FLOW_TIMEOUT_MS, status: 'pending',
      cfg: { ...cfg, oauthFlow: 'thunderbird' }, current, generation,
    }
    this.flows.set(name, flow)
    return { url: flow.url, expiresIn: TB_FLOW_TIMEOUT_MS / 1000 }
  }

  /** The loopback callback. Never throws; never echoes the code or a token. */
  private async complete(name: string, flow: Flow | undefined, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (flow === undefined) {
      page(res, 409, '登录已使用或已过期')
      return
    }
    const authority = new URL(flow.redirect)
    let url: URL | undefined
    try {
      if (req.method === 'GET' && (req.url?.length ?? 0) <= 8192) url = new URL(req.url ?? '/', flow.redirect)
    } catch {
      url = undefined
    }
    const supplied = url?.searchParams.getAll('state') ?? []
    const expected = Buffer.from(flow.state)
    const given = Buffer.from(supplied[0] ?? '')
    // A failed check consumes nothing: a stray request (favicon, a scanner)
    // must not be able to end the user's sign-in.
    if (url === undefined || req.headers.host !== authority.host || supplied.length !== 1 || flow.state === ''
      || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      page(res, 403, '登录回调校验失败，请返回 DSH 重试')
      return
    }
    if (this.flows.get(name) !== flow || flow.status !== 'pending' || flow.expires <= this.now()) {
      page(res, 409, '登录已使用或已过期')
      return
    }
    const error = url.searchParams.get('error')
    if (error !== null) {
      const description = (url.searchParams.get('error_description') ?? '').slice(0, 300)
      flow.status = 'failed'
      flow.message = error === 'access_denied' ? '你在授权页拒绝了授权，请重新发起登录' : '授权失败：' + (description || error.slice(0, 100))
      flow.state = ''
      flow.verifier = ''
      page(res, 400, flow.message)
      this.close(flow)
      return
    }
    const codes = url.searchParams.getAll('code')
    if (codes.length !== 1 || codes[0] === '' || codes[0].length > 4096) {
      page(res, 400, '授权页没有返回授权码，请重新发起登录')
      return
    }
    flow.status = 'processing'
    try {
      const latest = flow.current?.() ?? flow.cfg
      const { status, doc } = await this.exchange(codes[0], flow, latest.proxy)
      if (status !== 200 || typeof doc.access_token !== 'string' || doc.access_token === '') {
        throw new ThunderbirdOAuthError(exchangeFailure(doc, status, this.deps.mapTokenFailure?.(doc, status)))
      }
      const after = flow.current?.()
      if (this.flows.get(name) !== flow || (this.generations.get(name) ?? 0) !== flow.generation
        || (flow.current !== undefined && (after === undefined || bindingOf(after) !== flow.binding))) {
        throw new ThunderbirdOAuthError('登录期间账号配置已改变，未保存令牌，请重新发起登录')
      }
      try {
        this.deps.persist(name, flow.cfg, doc)
      } catch (caught) {
        throw new ThunderbirdOAuthError(caught instanceof Error && caught.message !== '' ? caught.message : '无法保存登录数据，请重新发起登录')
      }
      flow.status = 'ok'
      page(res, 200, '登录完成，请返回 DSH')
    } catch (caught) {
      flow.status = 'failed'
      flow.message = caught instanceof ThunderbirdOAuthError ? caught.message : '登录失败，请重新发起登录'
      page(res, 400, flow.message)
    } finally {
      flow.verifier = ''
      flow.state = ''
      this.close(flow)
    }
  }

  /** POST the authorization code; the body is size-capped and must be a JSON object. */
  private async exchange(code: string, flow: Flow, proxy?: string): Promise<{ status: number; doc: Record<string, unknown> }> {
    let response: Response
    try {
      response = await this.fetcher(TB_TOKEN_URL, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: flow.redirect,
          client_id: thunderbirdClientId(flow.cfg),
          code_verifier: flow.verifier,
        }).toString(),
        signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
      }, proxy)
    } catch {
      throw new ThunderbirdOAuthError('无法连接微软登录服务（login.microsoftonline.com），请检查网络或代理后重新登录')
    }
    let text: string
    try {
      text = await response.text()
    } catch {
      throw new ThunderbirdOAuthError('无法连接微软登录服务（login.microsoftonline.com），请检查网络或代理后重新登录')
    }
    if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) throw new ThunderbirdOAuthError('微软登录服务响应过大，请重新登录')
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

  poll(name: string, cfg: ThunderbirdAccount): { status: 'pending' | 'ok'; user?: string } {
    const flow = this.flows.get(name)
    if (flow === undefined || flow.binding !== bindingOf(cfg)) {
      throw new ThunderbirdOAuthError('请先开始 Thunderbird 登录 / Start the Thunderbird sign-in first')
    }
    if (flow.status === 'failed') throw new ThunderbirdOAuthError(flow.message ?? '登录失败，请重新发起登录')
    if (flow.status === 'ok') return { status: 'ok', user: cfg.user }
    if (flow.status === 'pending' && flow.expires <= this.now()) {
      flow.status = 'failed'
      flow.message = '登录已超时（10 分钟），请重新发起登录'
      this.close(flow)
      throw new ThunderbirdOAuthError(flow.message)
    }
    return { status: 'pending' }
  }

  /**
   * Finish the login from a callback URL the user pasted back by hand.
   *
   * When the browser runs on another machine, `127.0.0.1` points at that
   * machine and the redirect never reaches this process — but the address bar
   * still holds the code. Replaying it against the loopback listener reuses
   * the exact same state check, exchange and persistence path as a real
   * callback, so the manual route cannot skip a verification.
   */
  async submitCallback(name: string, cfg: ThunderbirdAccount, text: string): Promise<{ ok: true; message: string }> {
    const flow = this.flows.get(name)
    if (flow === undefined || flow.binding !== bindingOf(cfg)) {
      throw new ThunderbirdOAuthError('请先开始 Thunderbird 登录')
    }
    if (flow.status !== 'pending') throw new ThunderbirdOAuthError('登录已使用或已过期，请重新发起登录')
    let pasted: URL
    try {
      pasted = new URL(String(text ?? '').trim())
    } catch {
      throw new ThunderbirdOAuthError('请粘贴浏览器地址栏里的完整地址')
    }
    const code = pasted.searchParams.get('code') ?? ''
    const state = pasted.searchParams.get('state') ?? ''
    if (code === '' || state === '') throw new ThunderbirdOAuthError('地址里没有授权码，请确认复制的是完整回调地址')
    const target = flow.redirect + '/?' + new URLSearchParams({ code, state }).toString()
    let response: Response
    try {
      // Loopback on purpose: this must not be routed through the account proxy.
      response = await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(30_000) })
    } catch {
      throw new ThunderbirdOAuthError('提交回调失败，请重新发起登录')
    }
    const message = (await response.text()).slice(0, 300)
    if (response.status !== 200) throw new ThunderbirdOAuthError(message !== '' ? message : '登录失败，请重新发起登录')
    return { ok: true, message }
  }
}
