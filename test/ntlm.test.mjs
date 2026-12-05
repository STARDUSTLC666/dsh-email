import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  md4, ntowfv2, ntlmv2Response, lmv2Response, negotiateMessage, parseChallengeMessage, authenticateMessage,
  splitNtlmLogin, tlsChannelBinding, certificateBindingHash, fileTime,
} from '../lib/ntlm.js'

const hex = value => Buffer.from(value.replace(/\s+/g, ''), 'hex')
const utf16 = value => Buffer.from(value, 'utf16le')

test('MD4 matches the RFC 1320 test suite and the MS-NLMP NT hash', () => {
  const vectors = {
    '': '31d6cfe0d16ae931b73c59d7e0c089c0',
    a: 'bde52cb31de33e46245e05fbdbd6fb24',
    abc: 'a448017aaf21d8525fc10ae87aa6729d',
    'message digest': 'd9130a8164549fe818874806e1c7014b',
    abcdefghijklmnopqrstuvwxyz: 'd79e1c308aa5bbcdeea8ed63df412da9',
    ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789: '043f8582f241db351ce627e153e7f0e4',
    '12345678901234567890123456789012345678901234567890123456789012345678901234567890': 'e33b4ddc9c38f2199c3e7b164fcc0536',
  }
  for (const [input, expected] of Object.entries(vectors)) assert.equal(md4(Buffer.from(input, 'ascii')).toString('hex'), expected, input)
  // MS-NLMP 4.2.2.1.2 NTOWFv1("Password").
  assert.equal(md4(utf16('Password')).toString('hex'), 'a4f49c406510bdcab6824ee7c30fd852')
  // Block boundaries around the 56-byte padding limit.
  for (const length of [55, 56, 63, 64, 65, 119, 120]) assert.equal(md4(Buffer.alloc(length, 0x61)).length, 16)
})

test('NTLMv2 responses match MS-NLMP section 4.2.4', () => {
  const key = ntowfv2('Password', 'User', 'Domain')
  assert.equal(key.toString('hex'), '0c868a403bfd7a93a3001ef22ef02e3f')
  const serverChallenge = hex('0123456789abcdef'), clientChallenge = hex('aaaaaaaaaaaaaaaa')
  assert.equal(lmv2Response(key, serverChallenge, clientChallenge).toString('hex'), '86c35097ac9cec102554764a57cccc19aaaaaaaaaaaaaaaa')
  const targetInfo = hex('02000c0044006f006d00610069006e00 01000c0053006500720076006500720000000000')
  const { proof, sessionKey, nt } = ntlmv2Response(key, serverChallenge, clientChallenge, Buffer.alloc(8), targetInfo)
  assert.equal(proof.toString('hex'), '68cd0ab851e51c96aabc927bebef6a1c')
  assert.equal(sessionKey.toString('hex'), '8de40ccadbc14a82f15cb0ad0de95ca3')
  assert.equal(nt.subarray(16, 24).toString('hex'), '0101000000000000')
})

test('logins split into NTLM user and domain', () => {
  assert.deepEqual(splitNtlmLogin('CORP\\zhang'), { domain: 'CORP', user: 'zhang' })
  assert.deepEqual(splitNtlmLogin('zhang@corp.example'), { domain: '', user: 'zhang@corp.example' })
  assert.deepEqual(splitNtlmLogin('zhang'), { domain: '', user: 'zhang' })
})

function challengeMessage({ timestamp } = {}) {
  const pairs = [
    [2, utf16('CORP')], [1, utf16('EX01')], [4, utf16('corp.example')], [3, utf16('ex01.corp.example')],
    ...(timestamp ? [[7, timestamp]] : []),
  ]
  const info = Buffer.concat([...pairs.map(([id, value]) => { const head = Buffer.alloc(4); head.writeUInt16LE(id, 0); head.writeUInt16LE(value.length, 2); return Buffer.concat([head, value]) }), Buffer.alloc(4)])
  const target = utf16('CORP')
  const header = Buffer.alloc(56)
  header.write('NTLMSSP\0', 0, 'latin1')
  header.writeUInt32LE(2, 8)
  header.writeUInt16LE(target.length, 12); header.writeUInt16LE(target.length, 14); header.writeUInt32LE(56, 16)
  header.writeUInt32LE(0xe28a8215, 20)
  hex('0123456789abcdef').copy(header, 24)
  header.writeUInt16LE(info.length, 40); header.writeUInt16LE(info.length, 42); header.writeUInt32LE(56 + target.length, 44)
  return Buffer.concat([header, target, info])
}

function field(message, offset) {
  const length = message.readUInt16LE(offset), at = message.readUInt32LE(offset + 4)
  return message.subarray(at, at + length)
}

function avPairs(info) {
  const out = new Map()
  for (let pos = 0; pos + 4 <= info.length;) {
    const id = info.readUInt16LE(pos), length = info.readUInt16LE(pos + 2)
    pos += 4
    if (id === 0) break
    out.set(id, info.subarray(pos, pos + length))
    pos += length
  }
  return out
}

test('the AUTHENTICATE message carries the channel binding, target name and a verifiable MIC', () => {
  const negotiate = negotiateMessage()
  assert.equal(negotiate.subarray(0, 8).toString('latin1'), 'NTLMSSP\0')
  assert.equal(negotiate.readUInt32LE(8), 1)
  const raw = challengeMessage({ timestamp: fileTime(new Date('2026-12-05T08:00:00Z')) })
  const challenge = parseChallengeMessage(raw)
  const binding = Buffer.alloc(16, 7)
  const message = authenticateMessage(negotiate, challenge, { user: 'zhang', domain: 'CORP', password: 'Pa55w.rd', workstation: 'DSH' }, { channelBinding: binding, targetName: 'HTTP/mail.corp.example', clientChallenge: hex('1122334455667788') })
  assert.equal(message.readUInt32LE(8), 3)
  assert.deepEqual(field(message, 28), utf16('CORP'))
  assert.deepEqual(field(message, 36), utf16('zhang'))
  assert.deepEqual(field(message, 44), utf16('DSH'))
  // With a server timestamp the LM response is zeroed and a MIC is present.
  assert.deepEqual(field(message, 12), Buffer.alloc(24))
  const nt = field(message, 20)
  const pairs = avPairs(nt.subarray(44))
  assert.deepEqual(pairs.get(10), binding)
  assert.deepEqual(pairs.get(9), utf16('HTTP/mail.corp.example'))
  assert.equal(pairs.get(6).readUInt32LE(0) & 2, 2)
  assert.deepEqual(nt.subarray(24, 32), challenge.pairs.find(pair => pair.id === 7).value)
  // Verify like a server: recompute the proof and the MIC from the password.
  const key = createHmac('md5', md4(utf16('Pa55w.rd'))).update(utf16('ZHANGCORP')).digest()
  const proof = createHmac('md5', key).update(Buffer.concat([hex('0123456789abcdef'), nt.subarray(16)])).digest()
  assert.deepEqual(nt.subarray(0, 16), proof)
  const sessionKey = createHmac('md5', key).update(proof).digest()
  const zeroed = Buffer.from(message)
  zeroed.fill(0, 72, 88)
  const mic = createHmac('md5', sessionKey).update(Buffer.concat([negotiate, raw, zeroed])).digest()
  assert.deepEqual(message.subarray(72, 88), mic)
})

test('without a server timestamp the client sends an LMv2 response and no MIC', () => {
  const negotiate = negotiateMessage(), challenge = parseChallengeMessage(challengeMessage())
  const message = authenticateMessage(negotiate, challenge, { user: 'zhang', domain: '', password: 'x' }, { clientChallenge: hex('1122334455667788'), now: new Date(0) })
  assert.equal(field(message, 12).length, 24)
  assert.notDeepEqual(field(message, 12), Buffer.alloc(24))
  assert.deepEqual(message.subarray(72, 88), Buffer.alloc(16))
  const pairs = avPairs(field(message, 20).subarray(44))
  assert.equal(pairs.has(6), false)
  assert.deepEqual(pairs.get(10), Buffer.alloc(16))
})

test('malformed challenges are rejected', () => {
  assert.throws(() => parseChallengeMessage(Buffer.from('garbage')), /NTLM/)
  const raw = challengeMessage()
  raw.writeUInt32LE(raw.length + 10, 44)
  assert.throws(() => parseChallengeMessage(raw), /NTLM/)
})

test('the TLS channel binding follows RFC 5929 tls-server-end-point', () => {
  const pem = readFileSync(new URL('./fixtures/smtp-test-ca.pem', import.meta.url), 'utf8')
  const der = new X509Certificate(pem).raw
  assert.equal(certificateBindingHash(der), 'sha256')
  const application = Buffer.concat([Buffer.from('tls-server-end-point:'), createHash('sha256').update(der).digest()])
  const struct = Buffer.concat([Buffer.alloc(16), Buffer.from([application.length, 0, 0, 0]), application])
  assert.deepEqual(tlsChannelBinding(der), createHash('md5').update(struct).digest())
})

test('user names are upper-cased one character for one, as Windows does', () => {
  // String#toUpperCase turns ß into SS; Windows keeps it, and the response key must match Windows.
  const ntHash = hex('a4f49c406510bdcab6824ee7c30fd852')
  assert.deepEqual(ntowfv2('Password', 'straße', 'Domain'), createHmac('md5', ntHash).update(utf16('STRAßEDomain')).digest())
})
