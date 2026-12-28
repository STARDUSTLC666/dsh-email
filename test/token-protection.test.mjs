import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import lockfile from 'proper-lockfile'
import { readTokenStore, writeTokenStore, oauth2TokenFile } from '../lib/oauth2.js'
import { readOAuth2Document } from '../lib/oauth2-storage.js'
import { oauthStorageMode } from '../lib/token-protection.js'

// The Ubuntu CI runs these natively. On Windows only this test process
// exercises the POSIX policy; oauth2-storage.test separately covers DPAPI.
const windows = process.platform === 'win32'
if (windows) Object.defineProperty(process, 'platform', { value: 'linux' })
const fixture = { version: 1, accounts: { sample: { user: 'fixture@example.invalid', clientId: 'test', refreshToken: 'synthetic-only', accessToken: 'no-network', expiresAt: 123 } } }
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'email-protection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  process.env.DSH_HOME = join(root, 'profile')
  const file = oauth2TokenFile(), key = join(root, 'separate-key')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(key, randomBytes(32), { mode: 0o600 })
  process.env.DSH_EMAIL_TOKEN_KEY_FILE = key
  delete process.env.DSH_EMAIL_OLD_TOKEN_KEY_FILE
  const read = () => readFileSync(file, 'utf8')
  function offline(mode) {
    const args = windows ? ['--input-type=module', '-e', `Object.defineProperty(process,'platform',{value:'linux'}); await import('./lib/migrate-oauth2.js')`, 'cli', mode] : ['lib/migrate-oauth2.js', mode]
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 15000, windowsHide: true })
    assert.ok(![root, fixture.accounts.sample.refreshToken].some(item => (result.stdout + result.stderr).includes(item)))
    return result.status
  }
  return { file, key, read, offline }
}

test('AES-GCM round trips, randomizes every write, binds filename and rejects tampering', t => {
  const { file, read } = setup(t)
  assert.equal(oauthStorageMode(), 'aes-256-gcm')
  writeTokenStore(fixture)
  const doc = JSON.parse(read())
  assert.equal(doc.version, 3)
  assert.ok(!read().includes('synthetic-only'))
  if (!windows) assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(readTokenStore(), fixture)
  writeTokenStore(fixture)
  assert.notEqual(JSON.parse(read()).nonce, doc.nonce)
  writeFileSync(file + '.other', read())
  assert.throws(() => readOAuth2Document(file + '.other'))
  for (const field of ['nonce', 'ciphertext', 'tag', 'version', 'protection']) {
    const altered = { ...doc, [field]: field === 'version' ? 1 : (doc[field][0] === 'A' ? 'B' : 'A') + doc[field].slice(1) }
    writeFileSync(file, JSON.stringify(altered))
    const before = read()
    assert.throws(() => readTokenStore(), /原文件未被覆盖/)
    assert.throws(() => writeTokenStore(fixture), /原文件未被覆盖/)
    assert.equal(read(), before)
  }
})

test('missing, empty, short and wrong keys never downgrade or overwrite', t => {
  const { key, read } = setup(t)
  writeTokenStore(fixture)
  const original = read()
  writeFileSync(key + '.bad', 'bad')
  writeFileSync(key, randomBytes(32))
  for (const value of [undefined, '', 'relative', key + '.missing', key + '.bad', key]) {
    if (value === undefined) delete process.env.DSH_EMAIL_TOKEN_KEY_FILE
    else process.env.DSH_EMAIL_TOKEN_KEY_FILE = value
    assert.throws(() => readTokenStore(), /原文件未被覆盖/)
    assert.throws(() => writeTokenStore(fixture), /原文件未被覆盖/)
    assert.equal(read(), original)
  }
})

test('plaintext migration and key rotation require explicit offline commands, preserve originals on failure', t => {
  const { file, key, read, offline } = setup(t)
  delete process.env.DSH_EMAIL_TOKEN_KEY_FILE
  assert.equal(oauthStorageMode(), 'plaintext-0600')
  writeTokenStore(fixture)
  const plain = read()
  process.env.DSH_EMAIL_TOKEN_KEY_FILE = key + '.missing'
  assert.equal(offline('migrate'), 1)
  assert.equal(read(), plain)
  process.env.DSH_EMAIL_TOKEN_KEY_FILE = key
  assert.throws(() => readTokenStore(), /显式迁移/)
  assert.throws(() => writeTokenStore(fixture), /显式迁移/)
  assert.equal(read(), plain)
  assert.equal(offline('migrate'), 0)
  assert.deepEqual(readTokenStore(), fixture)
  const protectedData = read()
  assert.equal(offline('migrate'), 1)
  assert.equal(read(), protectedData)
  writeFileSync(key + '.new', randomBytes(32), { mode: 0o600 })
  process.env.DSH_EMAIL_TOKEN_KEY_FILE = key + '.new'
  process.env.DSH_EMAIL_OLD_TOKEN_KEY_FILE = key + '.new'
  assert.equal(offline('rotate'), 1)
  assert.equal(read(), protectedData)
  process.env.DSH_EMAIL_OLD_TOKEN_KEY_FILE = key
  assert.equal(offline('rotate'), 0)
  assert.deepEqual(readTokenStore(), fixture)
  process.env.DSH_EMAIL_TOKEN_KEY_FILE = key
  assert.throws(() => readTokenStore())
  assert.equal(readdirSync(dirname(file)).some(n => n.endsWith('.tmp')), false)
})

test('a competing writer cannot replace an encrypted store or leave temporary plaintext', t => {
  const { file, read, offline } = setup(t)
  writeTokenStore(fixture)
  const before = read()
  const release = lockfile.lockSync(file + '.storage', { realpath: false })
  try {
    assert.throws(() => writeTokenStore({ version: 1, accounts: {} }), { code: 'ELOCKED' })
    assert.equal(offline('rotate'), 1)
    assert.equal(read(), before)
  } finally { release() }
  writeTokenStore(fixture)
  assert.notEqual(read(), before)
  assert.deepEqual(readdirSync(dirname(file)), ['oauth2-tokens.json'])
})

test('Graph migration works independently and protects each account file from mixups', t => {
  const { file } = setup(t)
  const graph = join(dirname(file), 'graph-oauth')
  const name = '1'.repeat(64) + '.json'
  const doc = { version: 1, access: 'synthetic-access', refresh: 'synthetic-refresh', scope: 'User.Read Mail.Read', expiresAt: 123 }
  mkdirSync(graph)
  writeFileSync(join(graph, name), JSON.stringify(doc), { mode: 0o600 })
  writeTokenStore(fixture)
  const main = readFileSync(file)
  const args = windows ? ['--input-type=module', '-e', `Object.defineProperty(process,'platform',{value:'linux'}); await import('./lib/migrate-oauth2.js')`, 'cli'] : ['lib/migrate-oauth2.js']
  const migrate = target => spawnSync(process.execPath, [...args, 'migrate', target], { timeout: 15000, windowsHide: true }).status
  assert.equal(migrate('../' + name), 2)
  assert.equal(migrate(name.replace('.', '/')), 2)
  assert.equal(migrate(name), 0)
  assert.deepEqual(readOAuth2Document(join(graph, name)), doc)
  assert.deepEqual(readFileSync(file), main)
  const other = join(graph, '2'.repeat(64) + '.json')
  writeFileSync(other, readFileSync(join(graph, name)))
  assert.throws(() => readOAuth2Document(other))
})
