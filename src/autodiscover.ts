/**
 * Layered email server autodiscovery (offline-first, zero-credential, SSRF-hardened).
 *
 * Discovery order:
 * 1. Built-in provider domains (instant, offline)
 * 2. Curated offline extended provider database (instant, offline)
 * 3. DNS MX reverse-lookup for hosted corporate/custom-domain mailboxes
 * 4. DNS SRV (RFC 6186 / RFC 8314)
 * 5. Domain HTTPS Autoconfig XML (public domains only, via pinned public downloader)
 * 6. Mozilla Thunderbird ISPDB (public domains only, via pinned public downloader)
 *
 * Security boundaries:
 * - Never accepts or touches passwords, authorization codes, or OAuth tokens.
 * - Immediately strips everything before `@`; only the domain ever leaves the function.
 * - Private/internal/reserved domains (`!publicDnsName(domain)`) never trigger
 *   public HTTPS requests (domain autoconfig or Thunderbird ISPDB).
 * - Rejects plaintext (`socketType: plain`) endpoints and POP3 STARTTLS (`dsh-email`
 *   POP3 treats `secure: false` as plaintext, not STLS).
 * - Public discovery sources may only return public hostnames (never IP literals,
 *   loopback, or private/internal names).
 */
import type { MxRecord, SrvRecord } from 'node:dns'
import { resolveMx as dnsResolveMx, resolveSrv as dnsResolveSrv } from 'node:dns/promises'
import { get as httpsGet } from 'node:https'
import { isIP } from 'node:net'
import { parseDocument } from 'htmlparser2'
import { mailHostProblem } from './config.js'
import { PROVIDER_PRESETS, BUILTIN_DOMAINS, OFFLINE_PROVIDERS, MX_RULES, builtinTemplate, type ProviderName, type ProviderTemplate } from './providers.js'
import { publicDnsName, withAbort } from './public-dns.js'
import { downloadPublicBytes } from './public-download.js'

export type AutodiscoverSource =
  | 'builtin-domain'
  | 'offline-db'
  | 'mx'
  | 'srv'
  | 'domain-autoconfig'
  | 'ispdb'

export type DiscoveredProvider = ProviderName | 'agentmail' | 'agentmail-eu'

export interface DiscoveredEndpoint {
  host: string
  port: number
  secure: boolean
}

export interface AutodiscoverResult {
  domain: string
  source: AutodiscoverSource
  /** Built-in provider ID when matched directly, via MX, or via known hostnames. */
  provider?: DiscoveredProvider
  labelZh: string
  labelEn: string
  authKind: 'oauth2' | 'password'
  oauthProvider?: 'google' | 'microsoft'
  imap?: DiscoveredEndpoint
  smtp?: DiscoveredEndpoint
  pop3?: DiscoveredEndpoint
  hintZh?: string
  hintEn?: string
  /** Layers attempted in order (source names only, no secrets or full addresses). */
  checked: AutodiscoverSource[]
}

export interface AutodiscoverDependencies {
  resolveMx?: (domain: string) => Promise<MxRecord[]>
  resolveSrv?: (name: string) => Promise<SrvRecord[]>
  queryPublicDnsJson?: (name: string, type: 15 | 33, signal: AbortSignal) => Promise<unknown>
  fetchPublicXml?: (url: string, signal: AbortSignal) => Promise<string | undefined>
}

export interface AutodiscoverOptions {
  signal?: AbortSignal
  /** Allow HTTPS lookup against domain autoconfig & Thunderbird ISPDB for public domains. Default true. */
  allowOnlineLookup?: boolean
  /** Per-step timeout in ms (clamped to 500–8000, default 4000). */
  stepTimeoutMs?: number
  dependencies?: AutodiscoverDependencies
}

const AUTOCONFIG_MAX_BYTES = 64 * 1024
const DEFAULT_STEP_TIMEOUT_MS = 4000
const OVERALL_TIMEOUT_MS = 12000

const IMAP_HOST_TO_BUILTIN = new Map<string, ProviderName>(
  Object.entries(PROVIDER_PRESETS).map(([name, preset]) => [preset.imap.host.toLowerCase(), name as ProviderName]),
)

/**
 * Extract and validate only the domain part from an email address or bare domain.
 * Everything before `@` is discarded immediately and never leaves this function.
 */
export function extractDiscoveryDomain(input: string): string {
  const trimmed = String(input ?? '').trim()
  if (trimmed === '' || trimmed.length > 320 || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error('请输入有效的邮箱地址或域名 / Enter a valid email address or domain')
  }
  const at = trimmed.lastIndexOf('@')
  const rawDomain = (at >= 0 ? trimmed.slice(at + 1) : trimmed).replace(/\.$/, '').trim()
  if (rawDomain === '' || rawDomain.includes('@') || rawDomain.includes('/') || rawDomain.includes(':')) {
    throw new Error('请输入有效的邮箱地址或域名 / Enter a valid email address or domain')
  }
  // Normalize internationalized domain names to ASCII punycode via URL.
  let normalized: string
  try {
    const url = new URL('https://' + rawDomain)
    if (url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('invalid')
    }
    normalized = url.hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    throw new Error('请输入有效的邮箱地址或域名 / Enter a valid email address or domain')
  }
  if (!normalized || !normalized.includes('.') || isIP(normalized) || mailHostProblem(normalized) !== undefined) {
    throw new Error('请输入有效的邮箱地址或域名（如 user@example.com） / Enter a valid email address or domain (e.g. user@example.com)')
  }
  return normalized
}

function buildResult(
  domain: string,
  source: AutodiscoverSource,
  template: ProviderTemplate,
  checked: AutodiscoverSource[],
): AutodiscoverResult {
  return {
    domain,
    source,
    ...(template.provider ? { provider: template.provider } : {}),
    labelZh: template.labelZh,
    labelEn: template.labelEn,
    authKind: template.authKind ?? 'password',
    ...(template.oauthProvider ? { oauthProvider: template.oauthProvider } : {}),
    ...(template.imap ? { imap: { ...template.imap } } : {}),
    ...(template.smtp ? { smtp: { ...template.smtp } } : {}),
    ...(template.pop3 ? { pop3: { ...template.pop3 } } : {}),
    ...(template.hintZh ? { hintZh: template.hintZh } : {}),
    ...(template.hintEn ? { hintEn: template.hintEn } : {}),
    checked: [...checked],
  }
}

export function matchBuiltInDomain(domain: string): ProviderTemplate | undefined {
  return Object.prototype.hasOwnProperty.call(BUILTIN_DOMAINS, domain) ? BUILTIN_DOMAINS[domain] : undefined
}

export function matchOfflineProvider(domain: string): ProviderTemplate | undefined {
  return Object.prototype.hasOwnProperty.call(OFFLINE_PROVIDERS, domain) ? OFFLINE_PROVIDERS[domain] : undefined
}

function suffixMatches(host: string, suffix: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/, '')
  if (suffix.startsWith('.')) {
    return normalized.endsWith(suffix) || normalized === suffix.slice(1)
  }
  return normalized === suffix || normalized.endsWith('.' + suffix)
}

export function matchMxRecords(records: readonly MxRecord[]): ProviderTemplate | undefined {
  const sorted = [...records]
    .filter(row => row && typeof row.exchange === 'string' && row.exchange.trim() !== '' && row.exchange.trim() !== '.')
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
  for (const row of sorted) {
    const exchange = row.exchange.trim().toLowerCase().replace(/\.$/, '')
    for (const rule of MX_RULES) {
      if (rule.suffixes.some(suffix => suffixMatches(exchange, suffix))) {
        return rule.template
      }
    }
  }
  return undefined
}

function validDiscoveredHost(host: string, requirePublic: boolean): string | undefined {
  const cleaned = host.trim().toLowerCase().replace(/\.$/, '')
  if (!cleaned || cleaned === '.' || isIP(cleaned) || mailHostProblem(cleaned) !== undefined) return undefined
  if (requirePublic && !publicDnsName(cleaned)) return undefined
  return cleaned
}

function validPort(port: unknown): number | undefined {
  const n = typeof port === 'number' ? port : Number.parseInt(String(port ?? '').trim(), 10)
  return Number.isSafeInteger(n) && n >= 1 && n <= 65535 ? n : undefined
}

function bestSrvRecord(records: readonly SrvRecord[], requirePublic: boolean): { host: string; port: number } | undefined {
  const valid = records
    .filter(row => row && typeof row.name === 'string' && row.name.trim() !== '' && row.name.trim() !== '.')
    .sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight))
  for (const row of valid) {
    const host = validDiscoveredHost(row.name, requirePublic)
    const port = validPort(row.port)
    if (host && port) return { host, port }
  }
  return undefined
}

function nodeText(node: any): string {
  if (!node) return ''
  if (node.type === 'text') return String(node.data ?? '')
  if (!Array.isArray(node.children)) return ''
  return node.children.map(nodeText).join('')
}

function childElements(node: any, tagName?: string): any[] {
  if (!node || !Array.isArray(node.children)) return []
  const want = tagName?.toLowerCase()
  return node.children.filter((child: any) => child?.type === 'tag' && (!want || String(child.name || '').toLowerCase() === want))
}

function sanitizeDisplayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
}

/**
 * Parse a Thunderbird Autoconfig v1.1 XML document into safe, TLS-only mail endpoints.
 *
 * Security rules:
 * - Rejects `socketType: plain` and unknown socket types (never recommends cleartext auth).
 * - Rejects `STARTTLS` for POP3 (dsh-email POP3 treats `secure: false` as plaintext).
 * - Rejects IP literals and non-public hostnames (prevents external XML from steering
 *   credentials toward localhost or intranet services).
 * - Prefers implicit TLS (`SSL`) over `STARTTLS`.
 */
export function parseAutoconfigXml(xml: string, domain: string): ProviderTemplate | undefined {
  if (typeof xml !== 'string' || xml.trim() === '' || Buffer.byteLength(xml, 'utf8') > AUTOCONFIG_MAX_BYTES) {
    return undefined
  }
  const doc = parseDocument(xml, { xmlMode: true, decodeEntities: true })
  const clientConfig = childElements(doc, 'clientconfig')[0]
  if (!clientConfig) return undefined
  const emailProvider = childElements(clientConfig, 'emailprovider')[0]
  if (!emailProvider) return undefined

  const rawDisplay = sanitizeDisplayName(
    nodeText(childElements(emailProvider, 'displayname')[0])
    || nodeText(childElements(emailProvider, 'displayshortname')[0])
    || domain,
  )

  type ParsedServer = DiscoveredEndpoint & { oauth2: boolean; passwordAuth: boolean }
  const pickBest = (list: ParsedServer[]): ParsedServer | undefined => {
    if (!list.length) return undefined
    // Prefer implicit SSL/TLS over STARTTLS; preserve provider ordering within same TLS tier.
    return list.find(item => item.secure) ?? list[0]
  }

  const parseServer = (node: any, kind: 'imap' | 'pop3' | 'smtp'): ParsedServer | undefined => {
    const host = validDiscoveredHost(nodeText(childElements(node, 'hostname')[0]), true)
    const port = validPort(nodeText(childElements(node, 'port')[0]))
    if (!host || !port) return undefined
    const socket = nodeText(childElements(node, 'sockettype')[0]).trim().toUpperCase()
    let secure: boolean
    if (socket === 'SSL') {
      secure = true
    } else if (socket === 'STARTTLS' && kind !== 'pop3') {
      // Never accept STARTTLS for POP3: dsh-email POP3 does not implement STLS.
      secure = false
    } else {
      // Reject `plain` and any unrecognized socketType.
      return undefined
    }
    const authModes = childElements(node, 'authentication').map(el => nodeText(el).trim().toLowerCase())
    const oauth2 = authModes.includes('oauth2')
    const passwordAuth = authModes.length === 0 || authModes.some(mode => mode !== 'oauth2' && mode !== 'none')
    return { host, port, secure, oauth2, passwordAuth }
  }

  const imaps: ParsedServer[] = []
  const pop3s: ParsedServer[] = []
  const smtps: ParsedServer[] = []

  for (const node of childElements(emailProvider, 'incomingserver')) {
    const type = String(node.attribs?.type ?? '').trim().toLowerCase()
    if (type === 'imap') {
      const parsed = parseServer(node, 'imap')
      if (parsed) imaps.push(parsed)
    } else if (type === 'pop3') {
      const parsed = parseServer(node, 'pop3')
      if (parsed) pop3s.push(parsed)
    }
  }
  for (const node of childElements(emailProvider, 'outgoingserver')) {
    const type = String(node.attribs?.type ?? '').trim().toLowerCase()
    if (type === 'smtp') {
      const parsed = parseServer(node, 'smtp')
      if (parsed) smtps.push(parsed)
    }
  }

  const bestImap = pickBest(imaps)
  const bestSmtp = pickBest(smtps)
  const bestPop3 = pickBest(pop3s)

  if (!bestImap && !bestPop3) return undefined
  // An IMAP-only XML without SMTP cannot satisfy dsh-email's IMAP account contract.
  if (bestImap && !bestSmtp && !bestPop3) return undefined

  const mappedBuiltin = bestImap ? IMAP_HOST_TO_BUILTIN.get(bestImap.host) : undefined
  if (mappedBuiltin) {
    return builtinTemplate(mappedBuiltin, {
      ...(rawDisplay ? { labelZh: rawDisplay, labelEn: rawDisplay } : {}),
    })
  }

  const onlyOauth = bestImap?.oauth2 === true && bestImap.passwordAuth === false
  return {
    labelZh: rawDisplay || domain,
    labelEn: rawDisplay || domain,
    authKind: 'password',
    ...(bestImap && bestSmtp ? {
      imap: { host: bestImap.host, port: bestImap.port, secure: bestImap.secure },
      smtp: { host: bestSmtp.host, port: bestSmtp.port, secure: bestSmtp.secure },
    } : {}),
    ...(bestPop3 ? { pop3: { host: bestPop3.host, port: bestPop3.port, secure: bestPop3.secure } } : {}),
    ...(bestSmtp && !bestImap ? { smtp: { host: bestSmtp.host, port: bestSmtp.port, secure: bestSmtp.secure } } : {}),
    ...(onlyOauth ? {
      hintZh: '该服务商配置优先推荐 OAuth2；若支持应用专用密码请直接填写，否则请核对服务商认证要求。',
      hintEn: 'This provider prefers OAuth2; use an app password if supported, or check your provider authentication policy.',
    } : {}),
  }
}

const DOH_MAX_BYTES = 32 * 1024

function dohQuestionMatches(value: unknown, name: string, type: 15 | 33): boolean {
  const doc = value as any
  if (!doc || doc.Status !== 0 || doc.TC === true) return false
  if (doc.Answer !== undefined && !Array.isArray(doc.Answer)) return false
  const expected = name.toLowerCase().replace(/\.$/, '')
  // Cloudflare returns Question as an array; AliDNS returns a single object.
  const questions = Array.isArray(doc.Question) ? doc.Question : (doc.Question && typeof doc.Question === 'object' ? [doc.Question] : [])
  if (questions.length !== 1) return false
  const q = questions[0]
  return q?.type === type && String(q?.name ?? '').toLowerCase().replace(/\.$/, '') === expected
}

/** Parse bounded DoH JSON MX (type 15) answers; malformed records are ignored. */
export function parsePublicDnsMxAnswer(value: unknown, domain: string): MxRecord[] {
  if (!dohQuestionMatches(value, domain, 15)) return []
  const answers = ((value as any).Answer ?? []).slice(0, 64)
  const out: MxRecord[] = []
  for (const row of answers) {
    if (row?.type !== 15 || typeof row.data !== 'string') continue
    const match = /^(\d{1,5})\s+([^\s]+)$/.exec(row.data.trim())
    if (!match) continue
    const priority = Number.parseInt(match[1], 10)
    const exchange = match[2].replace(/\.$/, '').toLowerCase()
    if (!Number.isSafeInteger(priority) || priority < 0 || priority > 65535 || !exchange) continue
    out.push({ priority, exchange })
  }
  return out
}

/** Parse bounded DoH JSON SRV (type 33) answers; malformed records are ignored. */
export function parsePublicDnsSrvAnswer(value: unknown, name: string): SrvRecord[] {
  if (!dohQuestionMatches(value, name, 33)) return []
  const answers = ((value as any).Answer ?? []).slice(0, 64)
  const out: SrvRecord[] = []
  for (const row of answers) {
    if (row?.type !== 33 || typeof row.data !== 'string') continue
    const match = /^(\d{1,5})\s+(\d{1,5})\s+(\d{1,5})\s+([^\s]+)$/.exec(row.data.trim())
    if (!match) continue
    const priority = Number.parseInt(match[1], 10)
    const weight = Number.parseInt(match[2], 10)
    const port = Number.parseInt(match[3], 10)
    const target = match[4].replace(/\.$/, '').toLowerCase()
    if (!Number.isSafeInteger(priority) || !Number.isSafeInteger(weight) || !validPort(port) || !target) continue
    out.push({ priority, weight, port, name: target })
  }
  return out
}

const PUBLIC_DOH_ENDPOINTS: ReadonlyArray<{ url: (name: string, type: 15 | 33) => string; ip: string }> = [
  { url: (name, type) => `https://dns.alidns.com/resolve?name=${encodeURIComponent(name)}&type=${type}`, ip: '223.5.5.5' },
  { url: (name, type) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, ip: '1.1.1.1' },
]

/**
 * Fallback DoH lookup for public MX/SRV records when system c-ares DNS fails
 * (e.g. Fake-IP / local Windows DNS proxies that reject raw UDP MX/SRV).
 * Fixed bootstrap IPs avoid asking a Fake-IP resolver about itself.
 */
async function defaultQueryPublicDnsJson(name: string, type: 15 | 33, signal: AbortSignal): Promise<unknown> {
  for (const endpoint of PUBLIC_DOH_ENDPOINTS) {
    if (signal.aborted) return undefined
    try {
      const active = AbortSignal.any([signal, AbortSignal.timeout(3000)])
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        const req = httpsGet(new URL(endpoint.url(name, type)), {
          agent: false,
          signal: active,
          headers: { accept: 'application/dns-json, application/json' },
          lookup: ((_host: string, options: any, callback: any) => options.all
            ? callback(null, [{ address: endpoint.ip, family: 4 }]) : callback(null, endpoint.ip, 4)) as any,
        }, resolve)
        req.once('error', reject)
      })
      try {
        const contentType = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
        if (response.statusCode !== 200 || (contentType !== 'application/dns-json' && contentType !== 'application/json')) continue
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
          active.throwIfAborted()
          const bytes = Buffer.from(chunk)
          size += bytes.length
          if (size > DOH_MAX_BYTES) throw new Error('response too large')
          chunks.push(bytes)
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } finally {
        response.destroy()
      }
    } catch {
      if (signal.aborted) return undefined
    }
  }
  return undefined
}

async function defaultFetchPublicXml(url: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const bytes = await downloadPublicBytes(url, AUTOCONFIG_MAX_BYTES, signal)
    return bytes.toString('utf8')
  } catch {
    return undefined
  }
}

async function runWithTimeout<T>(task: (signal: AbortSignal) => Promise<T>, parent: AbortSignal, ms: number): Promise<T> {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(ms)])
  return withAbort(task(signal), signal)
}

/**
 * Discover mail server configuration for an email address or domain.
 * Returns `null` when no layer produces a verified, TLS-encrypted endpoint.
 */
export async function autodiscoverEmailServer(
  input: string,
  options: AutodiscoverOptions = {},
): Promise<AutodiscoverResult | null> {
  const domain = extractDiscoveryDomain(input)
  const callerSignal = options.signal
  callerSignal?.throwIfAborted()
  const deadline = AbortSignal.timeout(OVERALL_TIMEOUT_MS)
  const combined = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline
  const stepMs = Math.min(8000, Math.max(500, Math.trunc(options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS)))
  const allowOnline = options.allowOnlineLookup !== false
  const isPublicDomain = publicDnsName(domain)
  const deps = options.dependencies ?? {}
  const checked: AutodiscoverSource[] = []

  // Layer 1: Built-in provider domain
  checked.push('builtin-domain')
  const builtin = matchBuiltInDomain(domain)
  if (builtin) return buildResult(domain, 'builtin-domain', builtin, checked)

  // Layer 2: Curated offline extended provider database
  checked.push('offline-db')
  const offline = matchOfflineProvider(domain)
  if (offline) return buildResult(domain, 'offline-db', offline, checked)

  const canUseDoh = allowOnline && isPublicDomain && (deps.queryPublicDnsJson !== undefined || (deps.resolveMx === undefined && deps.resolveSrv === undefined))
  const queryDoh = deps.queryPublicDnsJson ?? defaultQueryPublicDnsJson

  // Layer 3: DNS MX reverse-lookup (system DNS first, DoH fallback for public domains)
  callerSignal?.throwIfAborted()
  if (!deadline.aborted) {
    checked.push('mx')
    const resolveMx = deps.resolveMx ?? dnsResolveMx
    let mxRecords: MxRecord[] = []
    try {
      mxRecords = await runWithTimeout(() => resolveMx(domain), combined, stepMs)
    } catch {
      callerSignal?.throwIfAborted()
    }
    if (mxRecords.length === 0 && canUseDoh && !deadline.aborted) {
      try {
        const doc = await runWithTimeout(sig => queryDoh(domain, 15, sig), combined, stepMs)
        mxRecords = parsePublicDnsMxAnswer(doc, domain)
      } catch {
        callerSignal?.throwIfAborted()
      }
    }
    const mxMatch = matchMxRecords(mxRecords)
    if (mxMatch) return buildResult(domain, 'mx', mxMatch, checked)
  }

  // Layer 4: DNS SRV (RFC 6186 / RFC 8314)
  callerSignal?.throwIfAborted()
  let srvPop3: DiscoveredEndpoint | undefined
  let srvSmtp: DiscoveredEndpoint | undefined
  if (!deadline.aborted) {
    checked.push('srv')
    const resolveSrv = deps.resolveSrv ?? dnsResolveSrv
    const querySrv = async (name: string): Promise<{ host: string; port: number } | undefined> => {
      let records: SrvRecord[] = []
      try {
        records = await runWithTimeout(() => resolveSrv(name), combined, stepMs)
      } catch {
        callerSignal?.throwIfAborted()
      }
      if (records.length === 0 && canUseDoh && !deadline.aborted) {
        try {
          const doc = await runWithTimeout(sig => queryDoh(name, 33, sig), combined, stepMs)
          records = parsePublicDnsSrvAnswer(doc, name)
        } catch {
          callerSignal?.throwIfAborted()
        }
      }
      return bestSrvRecord(records, isPublicDomain)
    }
    const [imapsSrv, imapSrv, submissionsSrv, submissionSrv, pop3sSrv] = await Promise.all([
      querySrv('_imaps._tcp.' + domain),
      querySrv('_imap._tcp.' + domain),
      querySrv('_submissions._tcp.' + domain),
      querySrv('_submission._tcp.' + domain),
      querySrv('_pop3s._tcp.' + domain),
    ])
    callerSignal?.throwIfAborted()
    const srvImap: DiscoveredEndpoint | undefined = imapsSrv
      ? { host: imapsSrv.host, port: imapsSrv.port, secure: true }
      : imapSrv ? { host: imapSrv.host, port: imapSrv.port, secure: false } : undefined
    srvSmtp = submissionsSrv
      ? { host: submissionsSrv.host, port: submissionsSrv.port, secure: true }
      : submissionSrv ? { host: submissionSrv.host, port: submissionSrv.port, secure: false } : undefined
    srvPop3 = pop3sSrv
      ? { host: pop3sSrv.host, port: pop3sSrv.port, secure: true }
      : undefined

    if (srvImap && srvSmtp) {
      const mappedBuiltin = IMAP_HOST_TO_BUILTIN.get(srvImap.host)
      if (mappedBuiltin) {
        return buildResult(domain, 'srv', builtinTemplate(mappedBuiltin), checked)
      }
      return buildResult(domain, 'srv', {
        labelZh: domain + ' (DNS SRV)',
        labelEn: domain + ' (DNS SRV)',
        imap: srvImap,
        smtp: srvSmtp,
        ...(srvPop3 ? { pop3: srvPop3 } : {}),
      }, checked)
    }
  }

  // Layers 5 & 6: Public HTTPS Autoconfig XML & Thunderbird ISPDB.
  // Never leak private/internal/reserved domain names over public HTTPS.
  if (allowOnline && isPublicDomain && !deadline.aborted) {
    const fetchXml = deps.fetchPublicXml ?? defaultFetchPublicXml

    // Layer 5: Domain-hosted HTTPS Autoconfig XML in parallel (no ?emailaddress= query!)
    callerSignal?.throwIfAborted()
    checked.push('domain-autoconfig')
    const domainUrls = [
      `https://autoconfig.${domain}/mail/config-v1.1.xml`,
      `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
    ]
    const domainXmls = await Promise.all(
      domainUrls.map(url => runWithTimeout(sig => fetchXml(url, sig), combined, stepMs).catch(() => undefined)),
    )
    callerSignal?.throwIfAborted()
    for (const xml of domainXmls) {
      if (!xml) continue
      const parsed = parseAutoconfigXml(xml, domain)
      if (parsed) return buildResult(domain, 'domain-autoconfig', parsed, checked)
    }

    // Layer 6: Mozilla Thunderbird ISPDB (free, open-source static XML)
    if (!deadline.aborted) {
      callerSignal?.throwIfAborted()
      checked.push('ispdb')
      const ispdbUrl = `https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`
      const ispdbXml = await runWithTimeout(sig => fetchXml(ispdbUrl, sig), combined, stepMs).catch(() => undefined)
      callerSignal?.throwIfAborted()
      if (ispdbXml) {
        const parsed = parseAutoconfigXml(ispdbXml, domain)
        if (parsed) return buildResult(domain, 'ispdb', parsed, checked)
      }
    }
  }

  // Fallback to POP3-only SRV match if nothing richer was found.
  if (srvPop3) {
    return buildResult(domain, 'srv', {
      labelZh: domain + ' (DNS SRV POP3)',
      labelEn: domain + ' (DNS SRV POP3)',
      pop3: srvPop3,
      ...(srvSmtp ? { smtp: srvSmtp } : {}),
    }, checked)
  }

  return null
}
