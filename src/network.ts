/** Source-aware routing, bounded anonymous readiness, and redacted process-local diagnostics. */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { connect as connectTcp, isIP, type Socket } from 'node:net'
import { connect as connectTls, type ConnectionOptions } from 'node:tls'
import { providerNetworkMode } from './providers.js'
import { isLoopbackTarget, noProxyBypassed, openProxiedSocket, parseProxyUrl } from './proxy.js'
import { mailTlsOptions } from './mail-tls.js'
import { requestWithSocket } from './proxy.js'

export type NetworkMode = 'direct' | 'proxy' | 'auto'
export type NetworkRoute = 'direct' | 'proxy'
export type NetworkSource = 'account' | 'legacy-account' | 'provider' | 'global-fallback' | 'auto-default'
export interface NetworkPreference { mode?: NetworkMode; proxyUrl?: string }
export interface NetworkTarget { protocol: 'imap' | 'smtp' | 'pop3' | 'oauth' | 'agentmail' | 'ews'; host: string; port: number; secure: boolean }
export interface NetworkInput { account?: NetworkPreference; legacyAccountProxy?: string; providerId?: string; global?: NetworkPreference; legacyGlobalProxy?: string }
export interface NetworkContext { accountId: string; input: NetworkInput }
export interface ResolvedNetwork { mode: NetworkMode; source: NetworkSource; proxyUrl?: string; proxySource?: 'account' | 'legacy-account' | 'global' | 'legacy-global' | 'env'; reason: string }
export interface NetworkAttempt { route: NetworkRoute; stage: 'health' | 'ready' | 'connect'; ms: number; status: 'ok' | 'failed' | 'skipped'; code?: string }
export interface NetworkRecord {
  at: number; operationId: string; accountRef: string; protocol: NetworkTarget['protocol']; host: string; port: number
  policy: NetworkMode; source: NetworkSource; proxySource?: ResolvedNetwork['proxySource']; actualRoute?: NetworkRoute
  proxyEndpoint?: string; fallbackReason?: string; attempts: readonly NetworkAttempt[]; totalMs: number; committed: boolean
  routeVerification?: 'route-unverified'
}

export class NetworkError extends Error {
  constructor(public readonly code: string, message: string = code, public readonly diagnostics?: NetworkRecord) { super(message); this.name = 'NetworkError' }
}
const ENV_NAMES = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'] as const
function checkedMode(value: unknown): NetworkMode | undefined {
  if (value === undefined) return undefined
  if (value !== 'direct' && value !== 'proxy' && value !== 'auto') throw new NetworkError('NETWORK_CONFIG', 'network.mode must be direct, proxy or auto')
  return value
}
function legacyMode(value: string | undefined): NetworkMode | undefined {
  const text = value?.trim(); return !text ? undefined : text.toLowerCase() === 'direct' ? 'direct' : 'proxy'
}
export function resolveNetwork(input: NetworkInput, target: NetworkTarget, env: NodeJS.ProcessEnv): ResolvedNetwork {
  const account = checkedMode(input.account?.mode), legacy = legacyMode(input.legacyAccountProxy)
  const provider = providerNetworkMode(input.providerId, target)
  const shielded = input.legacyAccountProxy !== undefined && input.legacyAccountProxy.trim() === ''
  const global = checkedMode(input.global?.mode), oldGlobal = shielded ? undefined : legacyMode(input.legacyGlobalProxy)
  const mode = account ?? legacy ?? provider ?? global ?? oldGlobal ?? 'auto'
  const source: NetworkSource = account ? 'account' : legacy ? 'legacy-account' : provider ? 'provider' : global || oldGlobal ? 'global-fallback' : 'auto-default'
  const reason = account && legacy ? 'legacy-shadowed' : source
  const result: ResolvedNetwork = { mode, source, reason }
  // A direct policy must not even parse an unused URL or consult proxy environment getters.
  if (mode === 'direct') return result
  if (mode === 'auto') {
    if (isLoopbackTarget(target.host)) return { ...result, reason: 'loopback-bypass' }
    if (noProxyBypassed(target.host, env)) return { ...result, reason: 'no-proxy-bypass' }
  }
  const candidates: Array<[string | undefined, ResolvedNetwork['proxySource']]> = [
    [input.account?.proxyUrl, 'account'], [input.legacyAccountProxy, 'legacy-account'],
    [input.global?.proxyUrl, 'global'], [shielded ? undefined : input.legacyGlobalProxy, 'legacy-global'],
  ]
  const select = (value: string | undefined, proxySource: ResolvedNetwork['proxySource']): ResolvedNetwork | undefined => {
    try { const url = parseProxyUrl(value); return url ? { ...result, proxyUrl: url.href, proxySource } : undefined }
    catch { throw new NetworkError('NETWORK_CONFIG', 'Invalid proxy address; credentials are hidden') }
  }
  for (const [value, proxySource] of candidates) { const selected = select(value, proxySource); if (selected) return selected }
  for (const key of ENV_NAMES) { const selected = select(env[key], 'env'); if (selected) return selected }
  if (mode === 'proxy') throw new NetworkError('PROXY_REQUIRED', 'Proxy policy requires a configured proxy address')
  return result
}

const salt = randomBytes(32)
const ring: NetworkRecord[] = []
const accountRef = (id: string): string => createHmac('sha256', salt).update(id).digest('hex').slice(0, 24)
export function recentNetworkRecords(accountId?: string): readonly NetworkRecord[] {
  const ref = accountId === undefined ? undefined : accountRef(accountId)
  return Object.freeze(ring.filter(record => ref === undefined || record.accountRef === ref))
}
function safeHost(host: string): string {
  const bare = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  return bare.length <= 253 && /^[a-z0-9.:-]+$/.test(bare) ? bare : '[invalid-host]'
}
function proxyEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined
  const url = new URL(value)
  return url.protocol + '//' + url.host
}
const FALLBACK_CODES = new Set(['NETWORK_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE', 'PROXY_TIMEOUT', 'PROXY_UNREACHABLE', 'PROXY_CLOSED', 'PROXY_CONNECT_REFUSED'])
const KNOWN_CODES = new Set([...FALLBACK_CODES, 'NETWORK_CONFIG', 'PROXY_REQUIRED', 'NETWORK_CANCELLED', 'PROTOCOL_REJECTED', 'GREETING_TOO_LARGE', 'PROXY_INVALID', 'PROXY_BAD_RESPONSE', 'NETWORK_FAILED'])
function errorCode(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return 'NETWORK_CANCELLED'
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined
  if (code === 'EAUTH' || code === 'AUTH_FAILED') return 'AUTH_FAILED'
  if (code && (/CERT|SELF_SIGNED|ISSUER|VERIFY|^ERR_TLS|^ERR_SSL/.test(code))) return 'TLS_CERTIFICATE'
  if (code && KNOWN_CODES.has(code)) return code
  if (error instanceof Error && error.name === 'AbortError') return 'NETWORK_CANCELLED'
  return 'NETWORK_FAILED'
}
function destroy(socket: Socket): void { socket.on('error', ignoreError); socket.destroy() }
function ignoreError(): void {}

/** Inject the environment and connection primitives, never caller credentials or business callbacks. */
export interface NetworkDependencies {
  env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv)
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
  tcp?: (host: string, port: number, signal: AbortSignal) => Promise<Socket>
  tunnel?: (proxy: string, target: NetworkTarget, signal: AbortSignal) => Promise<Socket>
  tls?: (socket: Socket, target: NetworkTarget, signal: AbortSignal, options?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>) => Promise<Socket>
  ready?: (socket: Socket, target: NetworkTarget, signal: AbortSignal) => Promise<void>
}
function dialTcp(host: string, port: number, signal: AbortSignal): Promise<Socket> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const socket = connectTcp({ host: host.replace(/^\[(.*)\]$/, '$1'), port })
    const cleanup = (): void => { socket.removeListener('connect', connected); socket.removeListener('error', failed); socket.removeListener('close', closed); signal.removeEventListener('abort', aborted) }
    const failed = (error: unknown): void => { cleanup(); destroy(socket); reject(error) }
    const connected = (): void => { cleanup(); socket.pause(); socket.on('error', ignoreError); resolve(socket) }
    const closed = (): void => failed(new NetworkError('ECONNRESET'))
    const aborted = (): void => failed(signal.reason)
    socket.once('connect', connected); socket.once('error', failed); socket.once('close', closed); signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}
function upgradeTls(tunnel: Socket, target: NetworkTarget, signal: AbortSignal, options?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>): Promise<Socket> {
  if (signal.aborted) { destroy(tunnel); return Promise.reject(signal.reason) }
  return new Promise((resolve, reject) => {
    const host = target.host.replace(/^\[(.*)\]$/, '$1')
    const socket = connectTls({ socket: tunnel, host, servername: isIP(host) === 0 ? host : undefined, minVersion: 'TLSv1.2', ...mailTlsOptions(), ...options })
    const cleanup = (): void => { socket.removeListener('secureConnect', connected); socket.removeListener('error', failed); socket.removeListener('close', closed); signal.removeEventListener('abort', aborted) }
    const failed = (error: unknown): void => { cleanup(); destroy(socket); reject(error) }
    const connected = (): void => { cleanup(); socket.pause(); socket.on('error', ignoreError); resolve(socket) }
    const closed = (): void => failed(new NetworkError('ECONNRESET'))
    const aborted = (): void => failed(signal.reason)
    socket.once('secureConnect', connected); socket.once('error', failed); socket.once('close', closed); signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted()
  })
}
/** Read the greeting without sending anything; restore all bytes for the transport parser. */
function readGreeting(socket: Socket, target: NetworkTarget, signal: AbortSignal): Promise<void> {
  if (target.protocol === 'oauth' || target.protocol === 'agentmail') return Promise.resolve()
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0), settled = false
    const cleanup = (): void => { socket.removeListener('readable', readable); socket.removeListener('error', failed); socket.removeListener('end', closed); socket.removeListener('close', closed); signal.removeEventListener('abort', aborted) }
    const finish = (error?: unknown): void => {
      if (settled) return; settled = true; cleanup()
      if (error) { destroy(socket); reject(error) } else { socket.pause(); if (buffered.length) socket.unshift(buffered); resolve() }
    }
    const failed = (error: unknown): void => finish(error)
    const closed = (): void => finish(new NetworkError('ECONNRESET'))
    const aborted = (): void => finish(signal.reason ?? new NetworkError('NETWORK_CANCELLED'))
    const readable = (): void => {
      let chunk: Buffer | null
      while (!settled && (chunk = socket.read() as Buffer | null) !== null) {
        buffered = Buffer.concat([buffered, chunk])
        if (buffered.length > 16 * 1024) { finish(new NetworkError('GREETING_TOO_LARGE')); return }
        const text = buffered.toString('latin1'), end = text.indexOf('\r\n')
        if (end < 0) continue
        const lines = text.slice(0, text.lastIndexOf('\r\n')).split('\r\n')
        if (target.protocol === 'smtp') {
          for (const line of lines) {
            if (!/^220[ -]/.test(line)) { finish(new NetworkError('PROTOCOL_REJECTED')); return }
            if (line.startsWith('220 ')) { finish(); return }
          }
        } else if (target.protocol === 'imap') {
          finish(/^\* (?:OK|PREAUTH)(?: |$)/i.test(text.slice(0, end)) ? undefined : new NetworkError('PROTOCOL_REJECTED')); return
        } else { finish(/^\+OK(?: |$)/i.test(text.slice(0, end)) ? undefined : new NetworkError('PROTOCOL_REJECTED')); return }
      }
    }
    socket.on('readable', readable); socket.once('error', failed); socket.once('end', closed); socket.once('close', closed); signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted(); else readable()
  })
}

type Connect<T> = (route: NetworkRoute, proxyUrl: string | undefined, signal: AbortSignal, readySocket: Socket) => Promise<T>
export interface OpenedMailSocket { socket: Socket; route: NetworkRoute; proxyUrl?: string; alternateProxyUrl?: string }
export function createNetworkConnector(dependencies: NetworkDependencies = {}) {
  const imapAlternates = new WeakMap<Socket, string>()
  const now = dependencies.now ?? Date.now
  const startTimer = dependencies.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const stopTimer = dependencies.clearTimer ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const tcp = dependencies.tcp ?? dialTcp, tls = dependencies.tls ?? upgradeTls, ready = dependencies.ready ?? readGreeting
  async function run<T>(ctx: NetworkContext, target: NetworkTarget, connect: Connect<T>, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>, forcedRoute?: NetworkRoute): Promise<T> {
    const began = now(), attempts: NetworkAttempt[] = []
    let policy: ResolvedNetwork = { mode: 'auto', source: 'auto-default', reason: 'auto-default' }
    let actualRoute: NetworkRoute | undefined, fallbackReason: string | undefined, committed = false
    const owned = new Set<Socket>()
    const own = (socket: Socket, stageSignal?: AbortSignal): Socket => { if (stageSignal?.aborted) { destroy(socket); throw stageSignal.reason } owned.add(socket); return socket }
    const closeOwned = (): void => { for (const socket of owned) destroy(socket); owned.clear() }
    const stage = async <U>(route: NetworkRoute, name: NetworkAttempt['stage'], budget: number, work: (active: AbortSignal) => Promise<U>): Promise<U> => {
      const beganStage = now(), controller = new AbortController()
      let timer: unknown
      const abortParent = (): void => controller.abort(new NetworkError('NETWORK_CANCELLED'))
      signal?.addEventListener('abort', abortParent, { once: true }); if (signal?.aborted) abortParent()
      let onAbort: () => void = ignoreError
      try {
        const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', onAbort, { once: true }); if (controller.signal.aborted) onAbort() })
        timer = startTimer(() => controller.abort(new NetworkError('NETWORK_TIMEOUT')), budget)
        const pending = controller.signal.aborted ? Promise.reject(controller.signal.reason) : work(controller.signal)
        const result = await Promise.race([pending, aborted])
        attempts.push({ route, stage: name, ms: Math.max(0, now() - beganStage), status: 'ok' }); return result
      } catch (error) {
        attempts.push({ route, stage: name, ms: Math.max(0, now() - beganStage), status: 'failed', code: errorCode(error, signal) }); closeOwned(); throw error
      } finally { stopTimer(timer); controller.signal.removeEventListener('abort', onAbort); signal?.removeEventListener('abort', abortParent) }
    }
    const finishRecord = (): NetworkRecord => {
      const record: NetworkRecord = Object.freeze({ at: began, operationId: randomUUID(), accountRef: accountRef(ctx.accountId), protocol: target.protocol, host: safeHost(target.host), port: Number.isInteger(target.port) && target.port >= 1 && target.port <= 65535 ? target.port : 0,
        policy: policy.mode, source: policy.source, ...(policy.proxySource ? { proxySource: policy.proxySource } : {}), ...(actualRoute ? { actualRoute } : {}), ...(policy.proxyUrl ? { proxyEndpoint: proxyEndpoint(policy.proxyUrl) } : {}), ...(fallbackReason ? { fallbackReason } : {}),
        attempts: Object.freeze(attempts.map(attempt => Object.freeze({ ...attempt }))), totalMs: Math.max(0, now() - began), committed })
      ring.push(record); if (ring.length > 100) ring.shift(); return record
    }
    try {
      if (signal?.aborted) throw new NetworkError('NETWORK_CANCELLED')
      if (safeHost(target.host) === '[invalid-host]' || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new NetworkError('NETWORK_CONFIG')
      const env = typeof dependencies.env === 'function' ? dependencies.env() : dependencies.env ?? process.env
      policy = resolveNetwork(ctx.input, target, env)
      if (forcedRoute === 'proxy' && !policy.proxyUrl) throw new NetworkError('PROXY_REQUIRED', 'Pinned proxy route has no configured proxy address')
      const automatic = policy.mode === 'auto', bypass = policy.reason === 'loopback-bypass' || policy.reason === 'no-proxy-bypass'
      let healthy = false
      if (!forcedRoute && automatic && !bypass && policy.proxyUrl) {
        try {
          const url = new URL(policy.proxyUrl), port = Number(url.port || (url.protocol === 'https:' ? 443 : url.protocol === 'http:' ? 80 : 1080))
          const socket = await stage('proxy', 'health', 250, async active => own(await tcp(url.hostname.replace(/^\[(.*)\]$/, '$1'), port, active), active))
          destroy(socket); owned.delete(socket); healthy = true
        } catch (error) { if (signal?.aborted || errorCode(error) === 'NETWORK_CANCELLED') throw error }
      } else if (!forcedRoute && automatic && !bypass) attempts.push({ route: 'proxy', stage: 'health', ms: 0, status: 'skipped', code: 'PROXY_REQUIRED' })
      const routes: NetworkRoute[] = forcedRoute ? [forcedRoute] : policy.mode === 'proxy' ? ['proxy'] : automatic && !bypass && healthy ? ['direct', 'proxy'] : ['direct']
      for (let index = 0; index < routes.length; index++) {
        const route = routes[index]
        try {
          const socket = await stage(route, 'ready', automatic ? 1500 : 30000, async active => {
            let socket = route === 'direct' ? own(await tcp(target.host, target.port, active), active)
              : own(await (dependencies.tunnel ? dependencies.tunnel(policy.proxyUrl!, target, active) : openProxiedSocket(policy.proxyUrl!, target.host, target.port, { timeoutMs: automatic ? 1500 : 30000, signal: active, tls: tlsOptions })), active)
            if (target.secure) socket = own(await tls(socket, target, active, tlsOptions), active)
            await ready(socket, target, active); active.throwIfAborted(); return socket
          })
          actualRoute = route
          if (target.protocol === 'imap' && route === 'direct' && !forcedRoute && automatic && !bypass && healthy && policy.proxyUrl) imapAlternates.set(socket, policy.proxyUrl)
          // The callback may perform authentication or write a request, so no
          // protocol may retry after the anonymous readiness probe succeeds.
          committed = true
          const connectStart = now()
          let result: T
          try { result = await connect(route, route === 'proxy' ? policy.proxyUrl : undefined, signal ?? new AbortController().signal, socket) }
          catch (error) { attempts.push({ route, stage: 'connect', ms: Math.max(0, now() - connectStart), status: 'failed', code: errorCode(error, signal) }); throw error }
          attempts.push({ route, stage: 'connect', ms: Math.max(0, now() - connectStart), status: 'ok' })
          committed = true; owned.clear(); finishRecord(); return result
        } catch (error) {
          closeOwned()
          const code = errorCode(error, signal)
          if (!committed && index + 1 < routes.length && FALLBACK_CODES.has(code)) { fallbackReason = code; continue }
          throw error
        }
      }
      throw new NetworkError('NETWORK_FAILED')
    } catch (error) {
      closeOwned(); const record = finishRecord(), code = errorCode(error, signal)
      throw new NetworkError(code === 'NETWORK_CANCELLED' ? code : code === 'NETWORK_CONFIG' || code === 'PROXY_REQUIRED' ? code : 'NETWORK_FAILED', record.attempts.map(a => a.route + '/' + a.stage + '=' + (a.code ?? a.status)).join('; ') || code, record)
    }
  }
  return {
    runConnection: <T>(ctx: NetworkContext, target: NetworkTarget, connect: Connect<T>, signal?: AbortSignal): Promise<T> => run(ctx, target, connect, signal),
    openMailSocket: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>): Promise<Socket> => run(ctx, target, async (_route, _proxy, _signal, socket) => socket, signal, tlsOptions),
    openMailSocketWithRoute: (ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>): Promise<OpenedMailSocket> => run(ctx, target, async (route, proxyUrl, _signal, socket) => ({ socket, route, ...(route === 'proxy' && proxyUrl ? { proxyUrl } : {}), ...(imapAlternates.has(socket) ? { alternateProxyUrl: imapAlternates.get(socket)! } : {}) }), signal, tlsOptions),
    openMailSocketOnRoute: (ctx: NetworkContext, target: NetworkTarget, route: NetworkRoute, signal?: AbortSignal, tlsOptions?: Pick<ConnectionOptions, 'ca' | 'rejectUnauthorized'>): Promise<OpenedMailSocket> => run(ctx, target, async (actualRoute, proxyUrl, _signal, socket) => ({ socket, route: actualRoute, ...(actualRoute === 'proxy' && proxyUrl ? { proxyUrl } : {}) }), signal, tlsOptions, route),
  }
}
const connector = createNetworkConnector()
export const runConnection = connector.runConnection
export const openMailSocket = connector.openMailSocket
export const openMailSocketWithRoute = connector.openMailSocketWithRoute
export const openMailSocketOnRoute = connector.openMailSocketOnRoute
export interface SelectedMailRoute { route: NetworkRoute; proxyUrl?: string; alternateProxyUrl?: string }
/** IMAP closes anonymous readiness before constructing a fresh native client. */
export const imapNetwork = {
  async selectRoute(ctx: NetworkContext, target: NetworkTarget, signal?: AbortSignal, pinned?: SelectedMailRoute): Promise<SelectedMailRoute> {
    const opened = pinned === undefined ? await openMailSocketWithRoute(ctx, target, signal, mailTlsOptions())
      : await openMailSocketOnRoute({ ...ctx, input: { ...ctx.input, account: { mode: pinned.route, ...(pinned.proxyUrl ? { proxyUrl: pinned.proxyUrl } : {}) } } }, target, pinned.route, signal, mailTlsOptions())
    try { signal?.throwIfAborted(); return { route: opened.route, ...(opened.proxyUrl !== undefined ? { proxyUrl: opened.proxyUrl } : {}), ...(opened.alternateProxyUrl ? { alternateProxyUrl: opened.alternateProxyUrl } : {}) } }
    finally { destroy(opened.socket) }
  },
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
type MailConnector = Pick<ReturnType<typeof createNetworkConnector>, 'runConnection'>
type SocketRequest = typeof requestWithSocket

/** Build a Fetch-compatible transport over account-aware, owned sockets. */
export function createAccountFetcher(network: MailConnector = createNetworkConnector(), request: SocketRequest = requestWithSocket) {
  return async function fetchForAccount(ctx: NetworkContext, input: string | URL, init?: RequestInit): Promise<Response> {
    const redirectMode = init?.redirect ?? 'follow'
    let currentUrl = input instanceof URL ? new URL(input.href) : new URL(input)
    let currentInit = init
    for (let redirects = 0; ; redirects++) {
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') throw new TypeError('Unsupported protocol')
      const target: NetworkTarget = { protocol: 'oauth', host: currentUrl.hostname, port: Number(currentUrl.port || (currentUrl.protocol === 'https:' ? 443 : 80)), secure: currentUrl.protocol === 'https:' }
      const response = await network.runConnection(ctx, target, (_route, _proxy, _signal, socket) => {
        const pending = request(currentUrl, currentInit, socket)
        // requestWithSocket installs its parser before returning; resume then replays the buffered readiness bytes.
        socket.resume()
        return pending
      }, currentInit?.signal ?? undefined)
      if (redirectMode === 'error' && REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {})
        throw new TypeError('Redirect mode is error')
      }
      if (redirectMode !== 'follow' || !REDIRECT_STATUSES.has(response.status)) return response
      const location = response.headers.get('location')
      if (!location) return response
      await response.body?.cancel().catch(() => {})
      if (redirects >= 5) throw new TypeError('Too many redirects')
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') throw new TypeError('Unsupported redirect protocol: ' + nextUrl.protocol)
      const nextHeaders = new Headers(currentInit?.headers)
      if (nextUrl.origin !== currentUrl.origin) {
        nextHeaders.delete('authorization'); nextHeaders.delete('cookie'); nextHeaders.delete('proxy-authorization')
      }
      const method = (currentInit?.method ?? 'GET').toUpperCase()
      const switchToGet = response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')
      if (switchToGet) {
        nextHeaders.delete('content-length'); nextHeaders.delete('content-type'); nextHeaders.delete('content-encoding')
        nextHeaders.delete('content-language'); nextHeaders.delete('content-location')
      }
      currentUrl = nextUrl
      currentInit = { ...currentInit, headers: nextHeaders, ...(switchToGet ? { method: 'GET', body: undefined } : {}) }
    }
  }
}

export const fetchForAccount = createAccountFetcher()

/** Adapter-local HTTP injection; production requests always own their selected sockets. */
export interface OAuthHttpDependencies {
  fetch?: typeof fetch
  proxyFetch?: (input: string | URL, init: RequestInit | undefined, proxy?: string) => Promise<Response>
}
export function oauthNetworkContext(accountId: string, cfg: { network?: NetworkInput; proxy?: string; oauthProvider?: string }): NetworkContext {
  return { accountId, input: structuredClone(cfg.network ?? { legacyAccountProxy: cfg.proxy, providerId: cfg.oauthProvider === 'google' ? 'gmail' : 'outlook' }) }
}
export function createOAuthFetcher(dependencies: OAuthHttpDependencies = {}) {
  return async (ctx: NetworkContext, input: string | URL, init?: RequestInit, proxy?: string): Promise<Response> => {
    if (!dependencies.proxyFetch && !dependencies.fetch) return fetchForAccount(ctx, input, init)
    const began = Date.now(), url = new URL(input)
    const target: NetworkTarget = { protocol: 'oauth', host: url.hostname, port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)), secure: url.protocol === 'https:' }
    let policy: ResolvedNetwork = { mode: 'auto', source: 'auto-default', reason: 'injected-fetch' }
    try { policy = resolveNetwork(ctx.input, target, {}) } catch { /* An injected transport cannot prove policy resolution or route. */ }
    try { return await (dependencies.proxyFetch ? dependencies.proxyFetch(input, init, proxy) : dependencies.fetch!(input, init)) }
    finally {
      ring.push(Object.freeze({ at: began, operationId: randomUUID(), accountRef: accountRef(ctx.accountId), protocol: 'oauth', host: safeHost(target.host), port: target.port,
        policy: policy.mode, source: policy.source, attempts: Object.freeze([]), totalMs: Math.max(0, Date.now() - began), committed: true, routeVerification: 'route-unverified' }))
      if (ring.length > 100) ring.shift()
    }
  }
}
