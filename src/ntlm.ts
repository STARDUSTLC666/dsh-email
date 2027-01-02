import { createHash, createHmac, randomBytes } from 'node:crypto'

/**
 * NTLMv2 for HTTP authentication against Exchange Server (MS-NLMP).
 *
 * Only the client side of the three-message handshake is implemented, without
 * signing or sealing: HTTP authenticates the connection and TLS protects it.
 * Exchange 2019 CU14 and Exchange SE enable Extended Protection by default, so
 * the AUTHENTICATE message carries the TLS channel binding and a MIC.
 */
export class NtlmError extends Error {}

const SIGNATURE = Buffer.from('NTLMSSP\0', 'latin1')

const NEGOTIATE_UNICODE = 0x00000001
const NEGOTIATE_OEM = 0x00000002
const REQUEST_TARGET = 0x00000004
const NEGOTIATE_NTLM = 0x00000200
const NEGOTIATE_ALWAYS_SIGN = 0x00008000
const NEGOTIATE_EXTENDED_SESSIONSECURITY = 0x00080000
const NEGOTIATE_TARGET_INFO = 0x00800000
const NEGOTIATE_VERSION = 0x02000000
const NEGOTIATE_128 = 0x20000000
const NEGOTIATE_56 = 0x80000000

/** Flags this client offers. No KEY_EXCH: RC4 is unavailable in OpenSSL 3, and HTTP needs no session key. */
export const CLIENT_FLAGS = (NEGOTIATE_UNICODE | NEGOTIATE_OEM | REQUEST_TARGET | NEGOTIATE_NTLM | NEGOTIATE_ALWAYS_SIGN
  | NEGOTIATE_EXTENDED_SESSIONSECURITY | NEGOTIATE_TARGET_INFO | NEGOTIATE_VERSION | NEGOTIATE_128 | NEGOTIATE_56) >>> 0

/** Windows 10.0 build 19041, NTLM revision 15. Servers only log it. */
const VERSION = Buffer.from([10, 0, 0x61, 0x4a, 0, 0, 0, 15])

const AV_EOL = 0
const AV_FLAGS = 6
const AV_TIMESTAMP = 7
const AV_TARGET_NAME = 9
const AV_CHANNEL_BINDINGS = 10
/** MsvAvFlags bit: the AUTHENTICATE message carries a MIC. */
const AV_FLAG_MIC = 0x00000002

/**
 * MD4 (RFC 1320). The NT hash needs it, and OpenSSL 3 only ships it in the
 * legacy provider, which a plugin cannot enable inside the host process.
 */
export function md4(input: Buffer): Buffer {
  const blocks = ((input.length + 8) >>> 6) + 1
  const data = Buffer.alloc(blocks * 64)
  input.copy(data)
  data[input.length] = 0x80
  const bits = input.length * 8
  data.writeUInt32LE(bits >>> 0, data.length - 8)
  data.writeUInt32LE(Math.floor(bits / 0x100000000) >>> 0, data.length - 4)
  let a = 0x67452301, b = 0xefcdab89 | 0, c = 0x98badcfe | 0, d = 0x10325476
  const x = new Array<number>(16)
  const rotl = (value: number, shift: number): number => (value << shift) | (value >>> (32 - shift))
  const f = (p: number, q: number, r: number): number => (p & q) | (~p & r)
  const g = (p: number, q: number, r: number): number => (p & q) | (p & r) | (q & r)
  const h = (p: number, q: number, r: number): number => p ^ q ^ r
  const r1 = (p: number, q: number, r: number, s: number, k: number, n: number): number => rotl((p + f(q, r, s) + x[k]!) | 0, n)
  const r2 = (p: number, q: number, r: number, s: number, k: number, n: number): number => rotl((p + g(q, r, s) + x[k]! + 0x5a827999) | 0, n)
  const r3 = (p: number, q: number, r: number, s: number, k: number, n: number): number => rotl((p + h(q, r, s) + x[k]! + 0x6ed9eba1) | 0, n)
  for (let offset = 0; offset < data.length; offset += 64) {
    for (let i = 0; i < 16; i++) x[i] = data.readInt32LE(offset + i * 4)
    const aa = a, bb = b, cc = c, dd = d
    for (const i of [0, 4, 8, 12]) {
      a = r1(a, b, c, d, i, 3); d = r1(d, a, b, c, i + 1, 7); c = r1(c, d, a, b, i + 2, 11); b = r1(b, c, d, a, i + 3, 19)
    }
    for (const i of [0, 1, 2, 3]) {
      a = r2(a, b, c, d, i, 3); d = r2(d, a, b, c, i + 4, 5); c = r2(c, d, a, b, i + 8, 9); b = r2(b, c, d, a, i + 12, 13)
    }
    for (const i of [0, 2, 1, 3]) {
      a = r3(a, b, c, d, i, 3); d = r3(d, a, b, c, i + 8, 9); c = r3(c, d, a, b, i + 4, 11); b = r3(b, c, d, a, i + 12, 15)
    }
    a = (a + aa) | 0; b = (b + bb) | 0; c = (c + cc) | 0; d = (d + dd) | 0
  }
  const out = Buffer.alloc(16)
  out.writeInt32LE(a, 0); out.writeInt32LE(b, 4); out.writeInt32LE(c, 8); out.writeInt32LE(d, 12)
  return out
}

const hmacMd5 = (key: Buffer, data: Buffer): Buffer => createHmac('md5', key).update(data).digest()
const utf16 = (value: string): Buffer => Buffer.from(value, 'utf16le')

/**
 * Upper case the way Windows does it: one UTF-16 unit for one, so ß stays ß
 * instead of becoming SS as String#toUpperCase would make it.
 */
function windowsUpper(value: string): string {
  let out = ''
  for (const character of value) {
    const upper = character.toUpperCase()
    out += upper.length === character.length ? upper : character
  }
  return out
}

/** NTOWFv2: the NTLMv2 response key for one user and domain. */
export function ntowfv2(password: string, user: string, domain: string): Buffer {
  return hmacMd5(md4(utf16(password)), utf16(windowsUpper(user) + domain))
}

/**
 * Split an Exchange login into NTLM user and domain. `CORP\zhang` names the
 * domain; a UPN (`zhang@corp.example`) or a bare name leaves it empty, and
 * the domain controller resolves it.
 */
export function splitNtlmLogin(login: string): { user: string; domain: string } {
  const slash = login.indexOf('\\')
  if (slash > 0) return { domain: login.slice(0, slash), user: login.slice(slash + 1) }
  return { domain: '', user: login }
}

/** The NEGOTIATE message. Domain and workstation are left out; the AUTHENTICATE message names them. */
export function negotiateMessage(): Buffer {
  const out = Buffer.alloc(40)
  SIGNATURE.copy(out, 0)
  out.writeUInt32LE(1, 8)
  out.writeUInt32LE(CLIENT_FLAGS, 12)
  out.writeUInt32LE(40, 20)
  out.writeUInt32LE(40, 28)
  VERSION.copy(out, 32)
  return out
}

export interface AvPair { id: number; value: Buffer }

export interface NtlmChallenge {
  /** The CHALLENGE message as received; the MIC covers these exact bytes. */
  raw: Buffer
  flags: number
  serverChallenge: Buffer
  pairs: AvPair[]
}

function parseAvPairs(info: Buffer): AvPair[] {
  const pairs: AvPair[] = []
  let pos = 0
  while (pos + 4 <= info.length) {
    const id = info.readUInt16LE(pos), length = info.readUInt16LE(pos + 2)
    pos += 4
    if (id === AV_EOL) return pairs
    if (pos + length > info.length) break
    pairs.push({ id, value: Buffer.from(info.subarray(pos, pos + length)) })
    pos += length
  }
  throw new NtlmError('服务器返回的 NTLM 目标信息无效 / The server sent invalid NTLM target information')
}

export function parseChallengeMessage(raw: Buffer): NtlmChallenge {
  if (raw.length < 32 || !raw.subarray(0, 8).equals(SIGNATURE) || raw.readUInt32LE(8) !== 2) {
    throw new NtlmError('服务器返回的 NTLM 质询无效 / The server sent an invalid NTLM challenge')
  }
  const flags = raw.readUInt32LE(20)
  let pairs: AvPair[] = []
  if (raw.length >= 48) {
    const length = raw.readUInt16LE(40), offset = raw.readUInt32LE(44)
    if (length > 0) {
      if (offset < 48 || offset + length > raw.length) throw new NtlmError('服务器返回的 NTLM 质询无效 / The server sent an invalid NTLM challenge')
      pairs = parseAvPairs(raw.subarray(offset, offset + length))
    }
  }
  return { raw: Buffer.from(raw), flags, serverChallenge: Buffer.from(raw.subarray(24, 32)), pairs }
}

function avPair(id: number, value: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt16LE(id, 0)
  head.writeUInt16LE(value.length, 2)
  return Buffer.concat([head, value])
}

/** Windows FILETIME: 100 ns intervals since 1601-01-01, little-endian. */
export function fileTime(date: Date): Buffer {
  const out = Buffer.alloc(8)
  out.writeBigUInt64LE((BigInt(date.getTime()) + 11644473600000n) * 10000n)
  return out
}

/** One DER TLV: tag, and the start and end of its contents. */
function tlv(der: Buffer, pos: number): { tag: number; start: number; end: number } {
  if (pos + 2 > der.length) throw new NtlmError('服务器证书无法解析 / Could not parse the server certificate')
  const tag = der[pos]!
  let length = der[pos + 1]!, start = pos + 2
  if (length & 0x80) {
    const count = length & 0x7f
    if (count < 1 || count > 4 || start + count > der.length) throw new NtlmError('服务器证书无法解析 / Could not parse the server certificate')
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + der[start + i]!
    start += count
  }
  if (start + length > der.length) throw new NtlmError('服务器证书无法解析 / Could not parse the server certificate')
  return { tag, start, end: start + length }
}

const SIGNATURE_HASHES: Record<string, 'sha224' | 'sha256' | 'sha384' | 'sha512'> = {
  '2a864886f70d01010e': 'sha224', '2a864886f70d01010b': 'sha256', '2a864886f70d01010c': 'sha384', '2a864886f70d01010d': 'sha512',
  '2a8648ce3d040301': 'sha224', '2a8648ce3d040302': 'sha256', '2a8648ce3d040303': 'sha384', '2a8648ce3d040304': 'sha512',
}
const PSS_HASHES: Record<string, 'sha224' | 'sha256' | 'sha384' | 'sha512'> = {
  '608648016503040204': 'sha224', '608648016503040201': 'sha256', '608648016503040202': 'sha384', '608648016503040203': 'sha512',
}

/**
 * The hash RFC 5929 assigns to a certificate: the one in its signature
 * algorithm, except that MD5 and SHA-1 (and anything unknown) become SHA-256.
 */
export function certificateBindingHash(der: Buffer): 'sha224' | 'sha256' | 'sha384' | 'sha512' {
  const certificate = tlv(der, 0)
  const tbs = tlv(der, certificate.start)
  const algorithm = tlv(der, tbs.end)
  const oid = tlv(der, algorithm.start)
  if (oid.tag !== 0x06) throw new NtlmError('服务器证书无法解析 / Could not parse the server certificate')
  const name = der.subarray(oid.start, oid.end).toString('hex')
  if (name === '2a864886f70d01010a') {
    // RSASSA-PSS names its hash in the parameters; the default is SHA-1.
    const params = der.subarray(oid.end, algorithm.end).toString('hex')
    for (const [hash, value] of Object.entries(PSS_HASHES)) if (params.includes(hash)) return value
    return 'sha256'
  }
  return SIGNATURE_HASHES[name] ?? 'sha256'
}

/**
 * MsvAvChannelBindings for TLS: MD5 over a gss_channel_bindings_struct with
 * empty addresses and `tls-server-end-point:` + certificate hash as the
 * application data (RFC 5929, RFC 4121 section 4.1.1.2).
 */
export function tlsChannelBinding(certificateDer: Buffer): Buffer {
  const application = Buffer.concat([
    Buffer.from('tls-server-end-point:', 'ascii'),
    createHash(certificateBindingHash(certificateDer)).update(certificateDer).digest(),
  ])
  const head = Buffer.alloc(20)
  head.writeUInt32LE(application.length, 16)
  return createHash('md5').update(Buffer.concat([head, application])).digest()
}

/** NTLMv2 response over the exact target information the client sends (MS-NLMP 3.3.2). */
export function ntlmv2Response(key: Buffer, serverChallenge: Buffer, clientChallenge: Buffer, time: Buffer, targetInfo: Buffer): { nt: Buffer; proof: Buffer; sessionKey: Buffer } {
  const temp = Buffer.concat([Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]), time, clientChallenge, Buffer.alloc(4), targetInfo, Buffer.alloc(4)])
  const proof = hmacMd5(key, Buffer.concat([serverChallenge, temp]))
  return { nt: Buffer.concat([proof, temp]), proof, sessionKey: hmacMd5(key, proof) }
}

export function lmv2Response(key: Buffer, serverChallenge: Buffer, clientChallenge: Buffer): Buffer {
  return Buffer.concat([hmacMd5(key, Buffer.concat([serverChallenge, clientChallenge])), clientChallenge])
}

export interface NtlmCredentials {
  user: string
  domain: string
  password: string
  workstation?: string
}

export interface AuthenticateOptions {
  /** 16-byte channel binding hash; absent over plain HTTP. */
  channelBinding?: Buffer
  /** Service principal, e.g. HTTP/mail.corp.example. */
  targetName?: string
  /** Test hooks. */
  clientChallenge?: Buffer
  now?: Date
}

/** The AUTHENTICATE message with an NTLMv2 response. */
export function authenticateMessage(negotiate: Buffer, challenge: NtlmChallenge, credentials: NtlmCredentials, options: AuthenticateOptions = {}): Buffer {
  if ((challenge.flags & NEGOTIATE_UNICODE) === 0) {
    throw new NtlmError('服务器只接受 OEM 编码的 NTLM，暂不支持 / The server only accepts OEM NTLM, which is not supported')
  }
  const timestamp = challenge.pairs.find(pair => pair.id === AV_TIMESTAMP && pair.value.length === 8)
  const time = timestamp ? timestamp.value : fileTime(options.now ?? new Date())
  const clientChallenge = options.clientChallenge ?? randomBytes(8)
  // A server timestamp means the server can check a MIC, so the client provides one.
  const withMic = timestamp !== undefined
  const serverFlags = challenge.pairs.find(pair => pair.id === AV_FLAGS && pair.value.length === 4)
  const avFlags = ((serverFlags ? serverFlags.value.readUInt32LE(0) : 0) | (withMic ? AV_FLAG_MIC : 0)) >>> 0
  const pairs = challenge.pairs
    .filter(pair => pair.id !== AV_FLAGS && pair.id !== AV_TARGET_NAME && pair.id !== AV_CHANNEL_BINDINGS)
    .map(pair => avPair(pair.id, pair.value))
  if (avFlags !== 0) {
    const value = Buffer.alloc(4)
    value.writeUInt32LE(avFlags, 0)
    pairs.push(avPair(AV_FLAGS, value))
  }
  pairs.push(avPair(AV_CHANNEL_BINDINGS, options.channelBinding ?? Buffer.alloc(16)))
  if (options.targetName) pairs.push(avPair(AV_TARGET_NAME, utf16(options.targetName)))
  pairs.push(Buffer.alloc(4))
  const key = ntowfv2(credentials.password, credentials.user, credentials.domain)
  const { nt, sessionKey } = ntlmv2Response(key, challenge.serverChallenge, clientChallenge, time, Buffer.concat(pairs))
  const lm = withMic ? Buffer.alloc(24) : lmv2Response(key, challenge.serverChallenge, clientChallenge)
  const domain = utf16(credentials.domain), user = utf16(credentials.user), workstation = utf16(credentials.workstation ?? '')
  const fields: Buffer[] = [lm, nt, domain, user, workstation, Buffer.alloc(0)]
  const header = Buffer.alloc(88)
  SIGNATURE.copy(header, 0)
  header.writeUInt32LE(3, 8)
  // Payload order: domain, user, workstation, LM, NT. The header order is LM, NT, domain, user, workstation, session key.
  const payloadOrder = [2, 3, 4, 0, 1, 5]
  const offsets = new Array<number>(6)
  let cursor = header.length
  for (const index of payloadOrder) { offsets[index] = cursor; cursor += fields[index]!.length }
  fields.forEach((field, index) => {
    if (field.length > 0xffff) throw new NtlmError('NTLM 字段过长 / NTLM field too long')
    const at = 12 + index * 8
    header.writeUInt16LE(field.length, at)
    header.writeUInt16LE(field.length, at + 2)
    header.writeUInt32LE(offsets[index]!, at + 4)
  })
  header.writeUInt32LE(((challenge.flags & CLIENT_FLAGS) | NEGOTIATE_UNICODE | NEGOTIATE_NTLM) >>> 0, 60)
  VERSION.copy(header, 64)
  const message = Buffer.concat([header, ...payloadOrder.map(index => fields[index]!)])
  if (withMic) hmacMd5(sessionKey, Buffer.concat([negotiate, challenge.raw, message])).copy(message, 72)
  return message
}
