import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners, once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect as connectTcp, createServer } from 'node:net'
import { connect as connectTls, createServer as tlsServer } from 'node:tls'
import { createTlsFixture } from './tls-fixture.mjs'
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib'
import { resolveEmailSettings } from '../lib/index.js'
import { resolveNetwork } from '../lib/network.js'
import { fetchWithProxy, openProxiedSocket, parseProxyUrl, resolveProxyUrl } from '../lib/proxy.js'
import { startHttpProxy, startSocks5Proxy } from './helpers/proxy-peer.mjs'
import * as proxyApi from '../lib/proxy.js'

test('requestWithSocket closes an owned socket when invalid headers fail before ClientRequest creation', async () => {
  const { Socket } = await import('node:net'), socket = new Socket()
  await assert.rejects(async () => proxyApi.requestWithSocket(new URL('http://fixture.invalid/'), { headers: { 'x-fixture': 'bad\r\nheader' } }, socket))
  assert.equal(socket.destroyed, true)
})

test('requestWithSocket cleanup covers synchronous setup failures and keeps their original errors', async t => {
  const normalizationError = new Error('synthetic method normalization failure')
  const signalError = new Error('synthetic signal accessor failure')
  const optionError = new Error('synthetic timeout accessor failure')
  const urlError = new Error('synthetic URL accessor failure')
  const brokenUrl = Object.defineProperty(new URL('http://synthetic.invalid/'), 'hostname', { get() { throw urlError } })
  const cases = [
    ['option accessor', {}, error => error === optionError, Object.defineProperty({}, 'timeoutMs', { get() { throw optionError } })],
    ['URL accessor', {}, error => error === urlError, {}, brokenUrl],
    ['ClientRequest method validation', { method: 'BAD METHOD' }, error => error instanceof TypeError && error.code === 'ERR_INVALID_HTTP_TOKEN'],
    ['method normalization', { method: { toUpperCase() { throw normalizationError } } }, error => error === normalizationError],
    ['signal accessor', Object.defineProperty({}, 'signal', { get() { throw signalError } }), error => error === signalError],
    ['body serialization', { body: new Blob(['synthetic']) }, error => error instanceof TypeError],
    ['header normalization', { headers: { 'x-synthetic': 'bad\r\nheader' } }, error => error instanceof TypeError],
  ]
  for (const [name, init, expectedError, options, url = new URL('http://synthetic.invalid/')] of cases) await t.test(name, async t => {
    const peers = new Set(), received = []
    const server = createServer(peer => {
      peers.add(peer); peer.on('error', () => {}); peer.once('close', () => peers.delete(peer))
      peer.on('data', data => received.push(data))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const accepted = once(server, 'connection')
    const socket = connectTcp({ host: '127.0.0.1', port: server.address().port })
    t.after(async () => { socket.destroy(); for (const peer of peers) peer.destroy(); await new Promise(resolve => server.close(resolve)) })
    await Promise.all([once(socket, 'connect'), accepted])
    await assert.rejects(async () => proxyApi.requestWithSocket(url, init, socket, options), expectedError)
    assert.equal(socket.destroyed, true, 'the owned client socket must be destroyed before failure returns')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(peers.size, 0, 'the loopback peer must close without fixture cleanup')
    assert.equal(Buffer.concat(received).length, 0, 'invalid setup must not send any request')
  })
})

async function heldSocksPeer(t, holdAt) {
  const sockets = new Set(), received = []
  let reached
  const held = new Promise(resolve => { reached = resolve })
  const server = createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket))
    let buffered = Buffer.alloc(0), phase = 'selection'
    socket.on('data', data => {
      received.push(data); buffered = Buffer.concat([buffered, data])
      for (;;) {
        let size
        if (phase === 'selection') {
          if (buffered.length < 2) return
          size = 2 + buffered[1]
        } else if (phase === 'authentication') {
          if (buffered.length < 2 || buffered.length < 3 + buffered[1]) return
          size = 3 + buffered[1] + buffered[2 + buffered[1]]
        } else if (phase === 'CONNECT') {
          if (buffered.length < 5) return
          size = 7 + buffered[4]
        } else return
        if (buffered.length < size) return
        buffered = buffered.subarray(size)
        if (phase === holdAt) { phase = 'held'; reached(socket); return }
        if (phase === 'selection') { phase = 'authentication'; socket.write(Buffer.from([5, 2])) }
        else { phase = 'CONNECT'; socket.write(Buffer.from([1, 0])) }
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) })
  return { sockets, received, held, port: server.address().port }
}

for (const phase of ['selection', 'authentication', 'CONNECT']) {
  test('SOCKS cancellation closes the real socket during ' + phase + ' and ignores late replies', async t => {
    const p = await heldSocksPeer(t, phase), controller = new AbortController()
    const reason = new Error('synthetic SOCKS cancellation')
    const pending = openProxiedSocket('socks5h://synthetic-user:synthetic-pass@127.0.0.1:' + p.port, 'unresolvable.synthetic.invalid', 465, { timeoutMs: 10000, signal: controller.signal })
    const rejected = assert.rejects(pending, error => error === reason)
    const peer = await p.held, before = Buffer.concat(p.received)
    controller.abort(reason)
    await rejected
    await new Promise(resolve => setTimeout(resolve, 100))
    const peersBeforeLateReply = p.sockets.size
    peer.write(Buffer.from(phase === 'selection' ? [5, 2] : phase === 'authentication' ? [1, 0] : [5, 0, 0, 1, 127, 0, 0, 1, 0, 25]), () => {})
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(peersBeforeLateReply, 0, 'cancelled SOCKS peer must close before any late success and the original handshake timeout')
    assert.equal(p.sockets.size, 0)
    assert.deepEqual(Buffer.concat(p.received), before, 'late replies must not trigger credentials, CONNECT or more handshake traffic')
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    if (phase === 'selection') assert.equal(before.includes(Buffer.from('synthetic-user')), false)
    if (phase === 'CONNECT') assert.equal(before.includes(Buffer.from('unresolvable.synthetic.invalid')), true, 'SOCKS5h must send the target hostname to the proxy')
  })
}

test('SOCKS cancellation during TCP establishment leaves no live peer or greeting', async t => {
  const peers = new Set(), received = []
  const server = createServer(peer => {
    peers.add(peer); peer.on('error', () => {}); peer.once('close', () => peers.delete(peer)); peer.on('data', data => received.push(data))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const peer of peers) peer.destroy(); await new Promise(resolve => server.close(resolve)) })
  const controller = new AbortController(), reason = new Error('synthetic TCP cancellation')
  const pending = openProxiedSocket('socks5://127.0.0.1:' + server.address().port, 'unresolvable.synthetic.invalid', 465, { signal: controller.signal })
  controller.abort(reason)
  await assert.rejects(pending, error => error === reason)
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(peers.size, 0)
  assert.equal(Buffer.concat(received).length, 0)
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('requestWithSocket uses exactly the supplied connected socket without resolving the URL host', async () => {
  assert.equal(typeof proxyApi.requestWithSocket, 'function')
  let requests = 0
  const server = httpServer(async (req, res) => { requests++; let body = ''; for await (const chunk of req) body += chunk; res.end(req.method + ':' + body) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const socket = connectTcp({ host: '127.0.0.1', port: server.address().port })
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
    const response = await proxyApi.requestWithSocket(new URL('http://must-not-resolve.invalid/submit'), { method: 'POST', body: 'synthetic-body' }, socket, { env: {}, timeoutMs: 1000 })
    assert.equal(await response.text(), 'POST:synthetic-body'); assert.equal(requests, 1)
  } finally { socket.destroy(); await new Promise(resolve => server.close(resolve)) }
})

/** A CONNECT proxy that answers with `status`, then echoes whatever it tunnels. */
async function stubProxy(status = 200) {
  const seen = []
  const server = createServer(socket => {
    let buffered = ''
    socket.on('data', chunk => {
      buffered += chunk.toString('latin1')
      const end = buffered.indexOf('\r\n\r\n')
      if (end < 0) return
      const head = buffered.slice(0, end)
      seen.push(head)
      const lines = head.split('\r\n')
      socket.write(`HTTP/1.1 ${status} ${status === 200 ? 'Connection established' : 'Proxy Authentication Required'}\r\n\r\n`, 'latin1')
      // Whatever the client writes after the handshake comes back, which proves
      // the socket really became a tunnel rather than a plain connection.
      socket.removeAllListeners('data')
      socket.on('data', data => socket.write(data))
      if (status !== 200) socket.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise(resolve => server.close(resolve)) }
}

test('a bare host:port is read as an HTTP proxy, and bad input is rejected with the scheme list', () => {
  assert.equal(parseProxyUrl('127.0.0.1:7897').href, 'http://127.0.0.1:7897/')
  assert.equal(parseProxyUrl('socks5://127.0.0.1:1080').protocol, 'socks5:')
  assert.equal(parseProxyUrl('   '), undefined)
  assert.throws(() => parseProxyUrl('ftp://127.0.0.1:21'), /不支持的代理协议/)
  assert.throws(() => parseProxyUrl('http://'), /代理地址/)
})

test('the account proxy wins over the environment, which wins over a direct connection', () => {
  assert.equal(resolveProxyUrl('http://127.0.0.1:7897', { HTTPS_PROXY: 'http://env.test:8080' }), 'http://127.0.0.1:7897/')
  assert.equal(resolveProxyUrl('', { HTTPS_PROXY: 'http://env.test:8080' }), 'http://env.test:8080/')
  assert.equal(resolveProxyUrl(undefined, { https_proxy: 'socks5://env.test:1080' }), 'socks5://env.test:1080')
  assert.equal(resolveProxyUrl(undefined, {}), undefined)
  // NO_PROXY bypasses the environment, but never an address the user typed.
  assert.equal(resolveProxyUrl(undefined, { HTTPS_PROXY: 'http://env.test:8080', NO_PROXY: 'gmail.com' }, 'imap.gmail.com'), undefined)
  assert.equal(resolveProxyUrl('http://127.0.0.1:7897', { NO_PROXY: '*' }, 'imap.gmail.com'), 'http://127.0.0.1:7897/')
})

test('a loopback mail host ignores an environment proxy but still honours an explicit one', () => {
  const env = { HTTPS_PROXY: 'http://env.test:8080', ALL_PROXY: 'socks5://env.test:1080' }
  // A CONNECT to 127.0.0.1 through an external proxy would target the proxy's own
  // loopback, so a local relay or test fixture must stay direct.
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', 'smtp.localhost', '::1', '[::1]']) {
    assert.equal(resolveProxyUrl(undefined, env, host), undefined, host)
  }
  // The escape hatch stays: an explicitly typed proxy is the user's decision.
  assert.equal(resolveProxyUrl('http://127.0.0.1:7897', env, 'localhost'), 'http://127.0.0.1:7897/')
  // Non-loopback hosts keep inheriting the environment.
  assert.equal(resolveProxyUrl(undefined, env, 'smtp.qq.com'), 'http://env.test:8080/')
  assert.equal(resolveProxyUrl(undefined, env, '10.0.0.5'), 'http://env.test:8080/')
})

test('openProxiedSocket tunnels through an HTTP CONNECT proxy', async () => {
  const proxy = await stubProxy()
  try {
    const socket = await openProxiedSocket(proxy.url, 'smtp.example.test', 465)
    assert.equal(proxy.seen.length, 1)
    assert.match(proxy.seen[0], /^CONNECT smtp\.example\.test:465 HTTP\/1\.1/)
    socket.write('ping')
    const echoed = await new Promise(resolve => socket.once('data', data => resolve(data.toString('latin1'))))
    assert.equal(echoed, 'ping')
    socket.destroy()
  } finally {
    await proxy.close()
  }
})

test('a CONNECT proxy that refuses the tunnel fails with the proxy status, not a bare timeout', async () => {
  const proxy = await stubProxy(407)
  try {
    await assert.rejects(openProxiedSocket(proxy.url, 'smtp.example.test', 465), /HTTP 407/)
  } finally {
    await proxy.close()
  }
})

test('an unreachable proxy reports itself instead of the mail host', async () => {
  await assert.rejects(openProxiedSocket('http://127.0.0.1:1', 'smtp.example.test', 465), /无法连接代理/)
})

test('the proxy survives config resolution and is validated for the selected target route', () => {
  const base = { provider: 'gmail', user: 'user@gmail.com', password: 'fixture-only' }
  const settings = resolveEmailSettings({ ...base, proxy: '127.0.0.1:7897' })
  assert.equal(settings.accounts.get('default').proxy, '127.0.0.1:7897')
  // Named accounts inherit it from the shared section, and may override it.
  const named = resolveEmailSettings({ ...base, proxy: 'http://127.0.0.1:7897', accounts: { work: { user: 'work@gmail.com', password: 'fixture-only', provider: 'gmail' } } })
  assert.equal(named.accounts.get('work').proxy, 'http://127.0.0.1:7897')
  const overridden = resolveEmailSettings({ ...base, proxy: 'http://127.0.0.1:7897', accounts: { work: { user: 'work@gmail.com', password: 'fixture-only', provider: 'gmail', proxy: 'socks5://127.0.0.1:1080' } } })
  assert.equal(overridden.accounts.get('work').proxy, 'socks5://127.0.0.1:1080')
  const invalid = resolveEmailSettings({ ...base, proxy: 'ftp://127.0.0.1:21' }).accounts.get('default')
  assert.equal(invalid.network.legacyGlobalProxy, 'ftp://127.0.0.1:21')
  assert.throws(() => resolveNetwork(invalid.network, { protocol: 'imap', ...invalid.imap }, {}), error => error.code === 'NETWORK_CONFIG')
  assert.throws(() => parseProxyUrl(invalid.network.legacyGlobalProxy), /不支持的代理协议/)
  const selected = resolveNetwork(overridden.accounts.get('work').network, { protocol: 'imap', ...overridden.accounts.get('work').imap }, {})
  assert.equal(selected.source, 'legacy-account')
  assert.equal(selected.proxyUrl, 'socks5://127.0.0.1:1080')
  assert.equal(resolveEmailSettings(base).accounts.get('default').proxy, undefined)
})

test('an HTTPS proxy must pass TLS certificate validation before CONNECT credentials are sent',async t=>{
  const sockets=new Set(),received=[]
  const server=tlsServer({key:TEST_KEY,cert:TEST_CERT},socket=>socket.on('data',data=>received.push(data.toString())))
  server.on('connection',socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket))});server.on('tlsClientError',()=>{})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve))})
  await assert.rejects(openProxiedSocket('https://fixture-user:fixture-password@127.0.0.1:'+server.address().port,'smtp.example.test',465),/certificate|self.signed|verify|证书/i)
  assert.equal(received.length,0)
  await assert.rejects(
    openProxiedSocket('https://fixture-user:fixture-password@127.0.0.1:'+server.address().port,'smtp.example.test',465,{tls:{ca:TEST_CERT,servername:'absent-fixture.invalid'}}),
    error=>error.code==='PROXY_UNREACHABLE'&&/altnames/.test(error.message),
  )
  assert.equal(received.length,0,'wrong-SAN proxy must not receive CONNECT or proxy credentials')
})

test('direct mode ignores inherited environment proxies and proxy parse failures hide URL credentials', () => {
  assert.equal(resolveProxyUrl('direct',{HTTPS_PROXY:'http://env.test:8080'}),undefined);
  assert.throws(()=>parseProxyUrl('http://fixture-user:do-not-echo@bad host'),error=>!error.message.includes('fixture-user')&&!error.message.includes('do-not-echo'));
  assert.throws(()=>parseProxyUrl('http://proxy.test:8080/unsupported-path'),/路径/);
  assert.throws(()=>parseProxyUrl('http://proxy.test:0'),/端口/);
  const cfg=resolveEmailSettings({provider:'gmail',user:'user@gmail.com',password:'fixture-only',proxy:'direct'});
  assert.equal(cfg.accounts.get('default').proxy,'direct');
});
test('cancelling a pending CONNECT closes the proxy socket before its timeout',async t=>{
  const sockets=new Set();let accepted;
  const read=new Promise(resolve=>{accepted=resolve});
  const server=createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('data',accepted);socket.on('close',()=>sockets.delete(socket))});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{for(const socket of sockets)socket.destroy();server.close()});
  const controller=new AbortController(),pending=openProxiedSocket('http://127.0.0.1:'+server.address().port,'smtp.example.test',465,{signal:controller.signal});
  await read;controller.abort(new Error('fixture cancel'));await assert.rejects(pending,/fixture cancel/);
  for(let i=0;i<100&&sockets.size;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(sockets.size,0);
});

const { key: TEST_KEY, cert: TEST_CERT } = createTlsFixture()

async function startHttpsTarget(t, handler) {
  const observed = { requestEntries: 0, applicationBytes: 0 }
  const server = httpsServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => { observed.requestEntries++; handler(req, res) })
  server.on('secureConnection', socket => socket.on('data', chunk => { observed.applicationBytes += chunk.length }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return { port: server.address().port, url: `https://localhost:${server.address().port}`, observed }
}

test('HTTPS target observer records a partial request before end', { timeout: 5000 }, async t => {
  const chunks = []; let completedBodies = 0, resolvePartial
  const partialRead = new Promise(resolve => { resolvePartial = resolve })
  const target = await startHttpsTarget(t, req => {
    req.on('error', () => {})
    req.on('data', chunk => { chunks.push(chunk); if (Buffer.concat(chunks).length === 4) resolvePartial() })
    req.on('end', () => { completedBodies++ })
  })
  const socket = connectTls({ host: '127.0.0.1', port: target.port, servername: 'localhost', ca: TEST_CERT, rejectUnauthorized: true })
  socket.on('error', () => {})
  try {
    await once(socket, 'secureConnect')
    const partialRequest = Buffer.from('POST /partial HTTP/1.1\r\nHost: localhost\r\nContent-Length: 5\r\nConnection: close\r\n\r\npart')
    socket.write(partialRequest)
    await partialRead
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'part')
    assert.equal(completedBodies, 0, 'partial request must remain unfinished')
    t.diagnostic('partial_request_completed_bodies=' + completedBodies + ' request_entries=' + target.observed.requestEntries + ' application_bytes=' + target.observed.applicationBytes + ' sent_bytes=' + partialRequest.length)
    assert.equal(target.observed.requestEntries, 1, 'headers must count before the body ends')
    assert.equal(target.observed.applicationBytes, partialRequest.length, 'decrypted application bytes must count before the body ends')
    t.diagnostic('runtime=' + process.version + ' openssl=' + process.versions.openssl + ' platform=' + process.platform + ' arch=' + process.arch)
  } finally {
    const closed = once(socket, 'close')
    socket.destroy()
    await closed
  }
})

test('fetchWithProxy tunnels HTTPS POST through HTTP CONNECT with Basic auth and validates TLS certificates', async t => {
  const received = []
  const target = await startHttpsTarget(t, (req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, contentType: req.headers['content-type'], body: Buffer.concat(chunks).toString('utf8') })
      res.writeHead(200, { 'content-type': 'application/json', 'x-multi': ['a', 'b'] })
      res.end(JSON.stringify({ ok: true, via: 'http-connect' }))
    })
  })
  const proxy = await startHttpProxy({ auth: { user: 'alice', pass: 'p@ss:word' } })
  t.after(() => proxy.close())

  const proxyUrl = `http://alice:${encodeURIComponent('p@ss:word')}@127.0.0.1:${proxy.port}`
  const response = await fetchWithProxy(
    `${target.url}/token`,
    { method: 'POST', redirect: 'error', body: new URLSearchParams({ grant_type: 'refresh_token', code: 'abc' }) },
    proxyUrl,
    { tls: { ca: TEST_CERT } },
  )
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { ok: true, via: 'http-connect' })
  assert.equal(proxy.seen.length, 1)
  assert.equal(proxy.seen[0].method, 'CONNECT')
  assert.equal(proxy.seen[0].target, `localhost:${target.port}`)
  assert.equal(received.length, 1)
  assert.equal(received[0].method, 'POST')
  assert.equal(received[0].url, '/token')
  assert.match(received[0].contentType, /application\/x-www-form-urlencoded/i)
  assert.equal(received[0].body, 'grant_type=refresh_token&code=abc')
  const trustedObserved = { ...target.observed }
  assert.equal(trustedObserved.requestEntries, 1)
  assert.ok(trustedObserved.applicationBytes > Buffer.byteLength('grant_type=refresh_token&code=abc'), 'trusted application bytes include request headers and body')
  t.diagnostic('trusted_request_entries=' + trustedObserved.requestEntries + ' trusted_application_bytes=' + trustedObserved.applicationBytes + ' completed_bodies=' + received.length)

  // Without trusting the test CA, TLS verification must reject before sending the POST body.
  await assert.rejects(
    fetchWithProxy(`${target.url}/token`, { method: 'POST', body: 'secret=1' }, proxyUrl),
    /certificate|self.signed|verify/i,
  )
  assert.equal(received.length, 1, 'untrusted TLS peer must never receive the request body')
  assert.deepEqual(target.observed, trustedObserved, 'untrusted TLS must add neither a request entry nor any decrypted application bytes')
  t.diagnostic('untrusted_new_request_entries=' + (target.observed.requestEntries - trustedObserved.requestEntries) + ' untrusted_new_application_bytes=' + (target.observed.applicationBytes - trustedObserved.applicationBytes))

  await assert.rejects(
    fetchWithProxy(`${target.url}/token`, { method: 'POST', body: 'secret=wrong-san' }, proxyUrl, { tls: { ca: TEST_CERT, servername: 'absent-fixture.invalid' } }),
    error => error.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
  )
  assert.equal(received.length, 1, 'wrong-SAN target must never receive request headers or body')
  assert.deepEqual(target.observed, trustedObserved, 'wrong-SAN TLS must add neither a request entry nor any decrypted application bytes')
  t.diagnostic('wrong_san_new_request_entries=' + (target.observed.requestEntries - trustedObserved.requestEntries) + ' wrong_san_new_application_bytes=' + (target.observed.applicationBytes - trustedObserved.applicationBytes))

  // Wrong proxy credentials must fail with HTTP 407.
  await assert.rejects(
    fetchWithProxy(`${target.url}/token`, { method: 'GET' }, `http://alice:wrong@127.0.0.1:${proxy.port}`, { tls: { ca: TEST_CERT } }),
    /HTTP 407/,
  )
})

test('fetchWithProxy tunnels HTTPS through SOCKS5 and authenticated SOCKS5h with remote hostname resolution', async t => {
  const target = await startHttpsTarget(t, (req, res) => {
    if (req.url === '/empty') { res.writeHead(204); res.end(); return }
    if (req.url === '/redirect') { res.writeHead(302, { location: '/token' }); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ host: req.headers.host, path: req.url, auth: req.headers.authorization || '' }))
  })

  const openSocks = await startSocks5Proxy()
  t.after(() => openSocks.close())
  const res1 = await fetchWithProxy(
    `${target.url}/v1/userinfo`,
    { headers: { authorization: 'Bearer tok-1' }, redirect: 'error' },
    openSocks.url,
    { tls: { ca: TEST_CERT } },
  )
  assert.equal(res1.status, 200)
  assert.deepEqual(await res1.json(), { host: `localhost:${target.port}`, path: '/v1/userinfo', auth: 'Bearer tok-1' })
  assert.equal(openSocks.seen[0].host, 'localhost')
  assert.equal(openSocks.seen[0].atyp, 0x03, 'domain name must be handed to SOCKS5 for remote resolution')

  // 204 No Content must produce a valid Response without throwing on null body.
  const empty = await fetchWithProxy(`${target.url}/empty`, { method: 'GET' }, openSocks.url, { tls: { ca: TEST_CERT } })
  assert.equal(empty.status, 204)

  // redirect: 'error' must block 3xx redirects through the proxy.
  await assert.rejects(
    fetchWithProxy(`${target.url}/redirect`, { redirect: 'error' }, openSocks.url, { tls: { ca: TEST_CERT } }),
    /redirect/i,
  )

  const authSocks = await startSocks5Proxy({ auth: { user: 'socks-u', pass: 'socks-p' } })
  t.after(() => authSocks.close())
  const res2 = await fetchWithProxy(
    `${target.url}/auth-ok`,
    { method: 'GET' },
    `socks5h://socks-u:socks-p@127.0.0.1:${authSocks.port}`,
    { tls: { ca: TEST_CERT } },
  )
  assert.equal(res2.status, 200)
  assert.equal(authSocks.seen[0].authUser, 'socks-u')
})

test('fetchWithProxy forwards plain HTTP through HTTP proxy, honours env/NO_PROXY/direct, and supports AbortSignal', async t => {
  let holdRes
  const plainTarget = httpServer((req, res) => {
    if (req.url === '/slow') { holdRes = res; return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ url: req.url, host: req.headers.host, proxyAuth: req.headers['proxy-authorization'] || null }))
  })
  await new Promise(resolve => plainTarget.listen(0, '127.0.0.1', resolve))
  const targetPort = plainTarget.address().port
  t.after(() => { holdRes?.destroy(); return new Promise(resolve => plainTarget.close(resolve)) })

  const proxy = await startHttpProxy({
    auth: { user: 'u', pass: 'p' },
    rewriteTarget: () => ({ host: '127.0.0.1', port: targetPort }),
  })
  t.after(() => proxy.close())

  // Inherited HTTPS_PROXY routes non-loopback hosts through the proxy, stripping Proxy-Authorization before origin.
  const envProxy = `http://u:p@127.0.0.1:${proxy.port}`
  const viaEnv = await fetchWithProxy(
    'http://oauth-fixture.example/check?x=1',
    { method: 'GET' },
    undefined,
    { env: { HTTPS_PROXY: envProxy } },
  )
  assert.equal(viaEnv.status, 200)
  assert.deepEqual(await viaEnv.json(), { url: '/check?x=1', host: 'oauth-fixture.example', proxyAuth: null })
  assert.equal(proxy.seen[0].target, 'http://oauth-fixture.example/check?x=1')

  // NO_PROXY and explicit 'direct' both bypass the environment proxy and invoke directFetch.
  let directCalls = 0
  const directFetch = async () => { directCalls++; return new Response('direct') }
  assert.equal(await (await fetchWithProxy('http://oauth-fixture.example/a', {}, 'direct', { env: { HTTPS_PROXY: envProxy }, directFetch })).text(), 'direct')
  assert.equal(await (await fetchWithProxy('http://oauth-fixture.example/b', {}, undefined, { env: { HTTPS_PROXY: envProxy, NO_PROXY: 'oauth-fixture.example' }, directFetch })).text(), 'direct')
  assert.equal(directCalls, 2)

  // AbortSignal cancels an in-flight proxied request cleanly.
  const ctrl = new AbortController()
  const slowReq = fetchWithProxy('http://oauth-fixture.example/slow', { signal: ctrl.signal }, envProxy)
  for (let i = 0; i < 100 && !holdRes; i++) await new Promise(r => setTimeout(r, 10))
  ctrl.abort(new Error('abort-proxied-fetch'))
  await assert.rejects(slowReq, /abort-proxied-fetch/)
})

test('connectHttpProxy handles coalesced CONNECT+banner packets and 407 error bodies without looping', async t => {
  const sockets = new Set()
  const bannerServer = createServer(sock => {
    sockets.add(sock)
    sock.on('error', () => {})
    sock.once('data', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n220 smtp.example ESMTP\r\n', 'latin1')
    })
  })
  const errorBodyServer = createServer(sock => {
    sockets.add(sock)
    sock.on('error', () => {})
    sock.once('data', () => {
      sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 26\r\n\r\n<html>Auth Required</html>', 'latin1')
    })
  })
  await new Promise(resolve => bannerServer.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => errorBodyServer.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of sockets) s.destroy()
    await new Promise(resolve => bannerServer.close(resolve))
    await new Promise(resolve => errorBodyServer.close(resolve))
  })

  const tunnel = await openProxiedSocket(`http://127.0.0.1:${bannerServer.address().port}`, 'smtp.example', 25, { timeoutMs: 2000 })
  const banner = await new Promise(resolve => tunnel.once('data', chunk => resolve(chunk.toString('latin1'))))
  assert.equal(banner, '220 smtp.example ESMTP\r\n')
  tunnel.destroy()

  await assert.rejects(
    openProxiedSocket(`http://127.0.0.1:${errorBodyServer.address().port}`, 'oauth2.googleapis.com', 443, { timeoutMs: 2000 }),
    /HTTP 407/,
  )
})

test('fetchWithProxy decompresses gzip/deflate/br (including empty & HEAD), enforces timeoutMs, closes keep-alive sockets and sanitizes POST->303 redirects', async t => {
  let openSockets = 0
  let stalledRes
  const target = await startHttpsTarget(t, (req, res) => {
    if (req.url === '/gzip') {
      const body = gzipSync(Buffer.from(JSON.stringify({ ok: true, enc: 'gzip' })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': String(body.length) })
      res.end(body)
      return
    }
    if (req.url === '/deflate') {
      const body = deflateSync(Buffer.from(JSON.stringify({ ok: true, enc: 'deflate' })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' })
      res.end(body)
      return
    }
    if (req.url === '/deflate-raw') {
      const body = deflateRawSync(Buffer.from(JSON.stringify({ ok: true, enc: 'raw' })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'deflate' })
      res.end(body)
      return
    }
    if (req.url === '/br') {
      const body = brotliCompressSync(Buffer.from(JSON.stringify({ ok: true, enc: 'br' })))
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br' })
      res.end(body)
      return
    }
    if (req.url === '/empty-gzip') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': '0' })
      res.end()
      return
    }
    if (req.url === '/hang') {
      stalledRes = res
      return
    }
    if (req.url === '/post-303') {
      res.writeHead(303, { location: '/after-303' })
      res.end()
      return
    }
    if (req.url === '/after-303') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ method: req.method, contentLength: req.headers['content-length'] ?? null, contentType: req.headers['content-type'] ?? null }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'keep-alive', 'content-length': '2' })
    res.end('ok')
  })
  const plainTarget = httpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'keep-alive', 'content-length': '2' })
    res.end('ok')
  })
  plainTarget.on('connection', s => { openSockets++; s.on('close', () => { openSockets-- }) })
  await new Promise(resolve => plainTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    stalledRes?.destroy()
    plainTarget.closeAllConnections?.()
    return new Promise(resolve => plainTarget.close(resolve))
  })

  const proxy = await startHttpProxy()
  const forwardProxy = await startHttpProxy({ rewriteTarget: () => ({ host: '127.0.0.1', port: plainTarget.address().port }) })
  t.after(async () => { await proxy.close(); await forwardProxy.close() })

  for (const [path, expected] of [
    ['/gzip', { ok: true, enc: 'gzip' }],
    ['/deflate', { ok: true, enc: 'deflate' }],
    ['/deflate-raw', { ok: true, enc: 'raw' }],
    ['/br', { ok: true, enc: 'br' }],
  ]) {
    const res = await fetchWithProxy(`${target.url}${path}`, {}, proxy.url, { tls: { ca: TEST_CERT } })
    assert.deepEqual(await res.json(), expected, path)
  }

  // Empty compressed response and HEAD with Content-Encoding must not throw zlib errors.
  const emptyGzip = await fetchWithProxy(`${target.url}/empty-gzip`, {}, proxy.url, { tls: { ca: TEST_CERT } })
  assert.equal(await emptyGzip.text(), '')
  const headGzip = await fetchWithProxy(`${target.url}/gzip`, { method: 'HEAD' }, proxy.url, { tls: { ca: TEST_CERT } })
  assert.equal(headGzip.status, 200)
  assert.equal(await headGzip.text(), '')

  // options.timeoutMs bounds stalled HTTP response headers after CONNECT+TLS succeeds.
  await assert.rejects(
    fetchWithProxy(`${target.url}/hang`, {}, proxy.url, { tls: { ca: TEST_CERT }, timeoutMs: 1000 }),
    /超时/,
  )

  // POST -> 303 -> GET must strip stale Content-Length and Content-Type.
  const redirected = await fetchWithProxy(
    `${target.url}/post-303`,
    { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '11' }, body: 'hello=world' },
    proxy.url,
    { tls: { ca: TEST_CERT } },
  )
  assert.deepEqual(await redirected.json(), { method: 'GET', contentLength: null, contentType: null })

  // Caller-supplied Connection: keep-alive must still close one-shot sockets cleanly.
  const keepAliveRes = await fetchWithProxy('http://oauth-fixture.example/', { headers: { connection: 'keep-alive' } }, forwardProxy.url)
  assert.equal(await keepAliveRes.text(), 'ok')
  for (let i = 0; i < 50 && openSockets > 0; i++) await new Promise(r => setTimeout(r, 10))
  assert.equal(openSockets, 0, 'one-shot proxied socket must not stay open')
})

test('fetchWithProxy supports dual-TLS https:// proxy to https:// target, honours env proxy even when globalThis.fetch is wrapped, and matches IPv6 NO_PROXY', async t => {
  const target = await startHttpsTarget(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ dualTls: true, path: req.url }))
  })
  const tlsProxySockets = new Set()
  const tlsProxy = tlsServer({ key: TEST_KEY, cert: TEST_CERT }, client => {
    tlsProxySockets.add(client)
    client.on('error', () => {})
    client.on('close', () => tlsProxySockets.delete(client))
    let buf = Buffer.alloc(0)
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk])
      const end = buf.indexOf('\r\n\r\n')
      if (end < 0) return
      client.off('data', onData)
      const rest = buf.subarray(end + 4)
      const upstream = connectTcp({ host: '127.0.0.1', port: target.port })
      tlsProxySockets.add(upstream)
      upstream.on('error', () => client.destroy())
      upstream.on('close', () => tlsProxySockets.delete(upstream))
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n', 'latin1')
        if (rest.length > 0) upstream.write(rest)
        client.pipe(upstream)
        upstream.pipe(client)
      })
    }
    client.on('data', onData)
  })
  await new Promise(resolve => tlsProxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const s of tlsProxySockets) s.destroy()
    await new Promise(resolve => tlsProxy.close(resolve))
  })

  const dualRes = await fetchWithProxy(
    `${target.url}/dual-check`,
    { method: 'GET', redirect: 'error' },
    `https://localhost:${tlsProxy.address().port}`,
    { tls: { ca: TEST_CERT } },
  )
  assert.deepEqual(await dualRes.json(), { dualTls: true, path: '/dual-check' })

  // Even when a host wraps globalThis.fetch after module load, HTTPS_PROXY must still route through the proxy.
  const origFetch = globalThis.fetch
  let wrappedCalled = false
  globalThis.fetch = async () => { wrappedCalled = true; return new Response('direct-bypass') }
  const savedHttpsProxy = process.env.HTTPS_PROXY
  process.env.HTTPS_PROXY = 'http://127.0.0.1:1'
  t.after(() => {
    globalThis.fetch = origFetch
    if (savedHttpsProxy === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = savedHttpsProxy
  })
  await assert.rejects(fetchWithProxy('https://oauth2.googleapis.com/token', {}), /无法连接代理/)
  assert.equal(wrappedCalled, false, 'wrapping globalThis.fetch must never silently bypass HTTPS_PROXY')

  // IPv6 literals in NO_PROXY match bracketed URL hostnames.
  assert.equal(resolveProxyUrl(undefined, { HTTPS_PROXY: 'http://127.0.0.1:8080', NO_PROXY: '2001:db8::1' }, '[2001:db8::1]'), undefined)
  assert.equal(resolveProxyUrl(undefined, { HTTPS_PROXY: 'http://127.0.0.1:8080', NO_PROXY: '[2001:db8::1]:443' }, '[2001:db8::1]'), undefined)
})
