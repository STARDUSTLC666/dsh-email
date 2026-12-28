import { authenticatedClient } from './authenticated-send-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect, createServer as createTcpServer, Socket } from 'node:net'
import * as network from '../lib/network.js'
import { resolveEmailSettings } from '../lib/config.js'
import { EmailService } from '../lib/mail-service.js'
import { Pop3Client } from '../lib/pop3.js'
import { createSmtpPeer } from './helpers/smtp-peer.mjs'
import { createMailboxPeer } from './helpers/mailbox-peer.mjs'

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}
function close(server) { return new Promise(resolve => server.close(resolve)) }
function dialLocal(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const failed = error => { socket.removeListener('connect', ready); reject(error) }
    const ready = () => { socket.removeListener('error', failed); socket.pause(); resolve(socket) }
    socket.once('error', failed); socket.once('connect', ready)
  })
}

test('account fetch follows redirects with Fetch method and body rules over selected loopback routes', async t => {
  const requests = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      requests.push({ path: req.url, method: req.method, body: Buffer.concat(chunks).toString(), authorization: req.headers.authorization })
      if (req.url === '/start') { res.writeHead(302, { location: '/done' }); res.end('redirect body') }
      else { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('fixture response') }
    })
  })
  const port = await listen(server); t.after(() => close(server))
  assert.equal(typeof network.createAccountFetcher, 'function', 'account-aware fetch transport must exist')
  const fetchFor = network.createAccountFetcher()
  const response = await fetchFor({ accountId: 'transport-redirect', input: { account: { mode: 'direct' } } }, new URL('http://127.0.0.1:' + port + '/start'), { method: 'POST', headers: { authorization: 'Bearer fixture-only' }, body: 'submitted-once' })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'fixture response')
  assert.deepEqual(requests.map(row => [row.method, row.body]), [['POST', 'submitted-once'], ['GET', '']])
})

test('account fetch never retries a committed POST after a mid-response reset', async t => {
  let requests = 0
  const server = createServer((req) => {
    req.on('data', () => {})
    req.on('end', () => { requests++; req.socket.destroy() })
  })
  const port = await listen(server); t.after(() => close(server))
  let proxyTunnels = 0
  assert.equal(typeof network.createAccountFetcher, 'function', 'account-aware fetch transport must exist')
  const connector = network.createNetworkConnector({ env: {}, tcp: async (host, targetPort) => {
    if (host === 'proxy.fixture.invalid') return new Socket()
    assert.equal(host, 'commit.fixture.test')
    assert.equal(targetPort, 80)
    return dialLocal(port)
  }, tunnel: async () => { proxyTunnels++; throw Object.assign(new Error('proxy must not be tried after request commit'), { code: 'ECONNRESET' }) } })
  const fetchFor = network.createAccountFetcher(connector)
  await assert.rejects(fetchFor({ accountId: 'transport-commit', input: { account: { mode: 'auto', proxyUrl: 'http://proxy.fixture.invalid:8080' } } }, 'http://commit.fixture.test/submit', { method: 'POST', body: 'synthetic-body' }))
  assert.equal(requests, 1)
  assert.equal(proxyTunnels, 0)
  const record = network.recentNetworkRecords('transport-commit')[0]
  assert.equal(record.actualRoute, 'direct')
  assert.equal(record.committed, true)
})

test('account fetch aborts an in-flight owned connect', async () => {
  let dialSignal
  const connector = network.createNetworkConnector({ env: {}, setTimer: callback => setTimeout(callback, 500), clearTimer: timer => clearTimeout(timer), tcp: async (_host, _port, signal) => {
    dialSignal = signal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  const fetchFor = network.createAccountFetcher(connector)
  const controller = new AbortController()
  const pending = fetchFor({ accountId: 'transport-abort', input: { account: { mode: 'direct' } } }, 'http://cancel.fixture.test/submit', { signal: controller.signal })
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new DOMException('fixture cancelled', 'AbortError'))
  const error = await pending.then(() => undefined, reason => reason)
  assert.equal(error?.code, 'NETWORK_CANCELLED')
  assert.equal(dialSignal.aborted, true)
  assert.equal(network.recentNetworkRecords('transport-abort')[0].committed, false)
})

test('mail socket reconnect stays pinned to the route selected by anonymous readiness', async t => {
  const peer = createTcpServer(socket => socket.write('220 fixture greeting\r\n'))
  const health = createTcpServer(() => {})
  const peerPort = await listen(peer), healthPort = await listen(health)
  t.after(() => close(peer)); t.after(() => close(health))
  let tunnels = 0
  const connector = network.createNetworkConnector({ env: {}, tcp: async host => host === 'proxy.fixture.invalid' ? dialLocal(healthPort) : dialLocal(peerPort), tunnel: async () => { tunnels++; throw new Error('pinned direct route must not tunnel') } })
  const ctx = { accountId: 'pinned-route-fixture', input: { account: { mode: 'auto', proxyUrl: 'http://proxy.fixture.invalid:8080' } } }
  const target = { protocol: 'smtp', host: 'smtp.fixture.invalid', port: 25, secure: false }
  const first = await connector.openMailSocketWithRoute(ctx, target)
  assert.equal(first.route, 'direct')
  first.socket.destroy()
  assert.equal(typeof connector.openMailSocketOnRoute, 'function', 'SMTP OAuth retry needs a fixed selected route')
  const retry = await connector.openMailSocketOnRoute(ctx, target, first.route)
  assert.equal(retry.route, 'direct')
  retry.socket.destroy()
  assert.equal(tunnels, 0)
  const records = network.recentNetworkRecords('pinned-route-fixture')
  assert.deepEqual(records.map(row => row.actualRoute), ['direct', 'direct'])
  assert.ok(records[1].attempts.every(row => row.route === 'direct'), 'pinned retry must not switch routes')
})

test('mail socket readiness restores fragmented SMTP and POP3 greetings', async t => {
  for (const scenario of [
    { protocol: 'smtp', fragments: ['220-fixture.example hello\r\n', '220 ready\r\n'], expected: '220-fixture.example hello\r\n220 ready\r\n' },
    { protocol: 'pop3', fragments: ['+O', 'K fixture greeting\r\n'], expected: '+OK fixture greeting\r\n' },
  ]) {
    const server = createTcpServer(socket => { socket.write(scenario.fragments[0]); setTimeout(() => socket.write(scenario.fragments[1]), 5) })
    const port = await listen(server); t.after(() => close(server))
    const opened = await network.openMailSocketWithRoute({ accountId: 'banner-' + scenario.protocol, input: { account: { mode: 'direct' } } }, { protocol: scenario.protocol, host: '127.0.0.1', port, secure: false })
    assert.equal(opened.route, 'direct')
    const greeting = await new Promise(resolve => {
      let bytes = ''
      const onData = chunk => { bytes += chunk.toString(); if (bytes.endsWith('\r\n') && (scenario.protocol === 'pop3' || bytes.endsWith('220 ready\r\n'))) { opened.socket.removeListener('data', onData); resolve(bytes) } }
      opened.socket.on('data', onData); opened.socket.resume()
    })
    assert.equal(greeting, scenario.expected)
    opened.socket.destroy()
  }
})


async function socks5Forwarder(targetPort) {
  let tunnels = 0
  const server = createTcpServer(client => {
    client.on('error', () => {})
    let buffer = Buffer.alloc(0), phase = 'methods', upstream
    client.on('data', chunk => {
      if (phase === 'connected') return
      buffer = Buffer.concat([buffer, chunk])
      if (phase === 'methods') {
        if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
        buffer = buffer.subarray(2 + buffer[1]); client.write(Buffer.from([5, 0])); phase = 'request'
      }
      if (phase === 'request') {
        if (buffer.length < 4) return
        const type = buffer[3]
        const addressLength = type === 1 ? 4 : type === 4 ? 16 : type === 3 && buffer.length >= 5 ? 1 + buffer[4] : 0
        const requestLength = 4 + addressLength + 2
        if (addressLength === 0 || buffer.length < requestLength) return
        buffer = buffer.subarray(requestLength); phase = 'connected'; tunnels++
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        upstream = connect({ host: '127.0.0.1', port: targetPort })
        upstream.on('error', () => client.destroy()); client.pipe(upstream); upstream.pipe(client)
        if (buffer.length) upstream.write(buffer)
        client.once('close', () => upstream.destroy())
      }
    })
  })
  const port = await listen(server)
  return { port, get tunnels() { return tunnels }, close: () => close(server) }
}

test('SMTP submission uses the account SOCKS5h route and receives the buffered greeting', async t => {
  const smtp = await createSmtpPeer(); t.after(() => smtp.close())
  const proxy = await socks5Forwarder(smtp.port); t.after(() => proxy.close())
  const settings = resolveEmailSettings({ provider: 'qq', user: 'sender@example.invalid', password: 'fixture-password',
    network: { mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:' + proxy.port },
    smtp: { host: 'smtp.fixture.invalid', port: 25, secure: false } })
  const service = authenticatedClient(new EmailService(settings)); t.after(() => service.dispose())
  const sent = await service.sendPrepared('default', 'recipient@example.invalid', 'Routed fixture', 'one local message', '', [])
  assert.equal(sent.accepted[0], 'recipient@example.invalid')
  assert.equal(smtp.messages.length, 1)
  assert.equal(proxy.tunnels, 1, 'SMTP must use the resolved account route')
})

test('IMAP uses the account route for readiness and one fresh client', async t => {
  const peer = await createMailboxPeer(); t.after(() => peer.close())
  const proxy = await socks5Forwarder(peer.port); t.after(() => proxy.close())
  const settings = resolveEmailSettings({ provider: 'qq', user: 'user@example.invalid', password: 'fixture-password',
    network: { mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:' + proxy.port },
    imap: { host: 'imap.fixture.invalid', port: 143, secure: false } })
  const service = authenticatedClient(new EmailService(settings)); t.after(() => service.dispose())
  let callbackCount = 0
  const value = await service.withImap('default', 'INBOX', async client => { callbackCount++; return client.usable }, true)
  assert.equal(value, true)
  assert.equal(callbackCount, 1, 'mailbox work must run once after route selection')
  assert.equal(proxy.tunnels, 2, 'close the anonymous probe, then open one fresh ImapFlow connection')
  assert.equal(network.recentNetworkRecords('default')[0]?.actualRoute, 'proxy')
})

test('POP3 client uses the named account route and replays fragmented greeting before USER/PASS', async t => {
  const commands = []
  const peer = createTcpServer(socket => {
    socket.on('error', () => {})
    socket.write('+O'); setTimeout(() => socket.write('K local fixture\r\n'), 5)
    let text = ''
    socket.on('data', chunk => {
      text += chunk.toString()
      while (text.includes('\r\n')) {
        const index = text.indexOf('\r\n'), line = text.slice(0, index); text = text.slice(index + 2); commands.push(line)
        if (line.startsWith('USER ')) socket.write('+OK user\r\n')
        else if (line.startsWith('PASS ')) socket.write('+OK authenticated\r\n')
        else if (line === 'UIDL') socket.write('+OK ids\r\n.\r\n')
        else if (line === 'LIST') socket.write('+OK sizes\r\n.\r\n')
        else if (line === 'QUIT') socket.end('+OK goodbye\r\n')
      }
    })
  })
  const mailPort = await listen(peer); t.after(() => close(peer))
  const proxy = await socks5Forwarder(mailPort); t.after(() => proxy.close())
  const settings = resolveEmailSettings({ receiveProtocol: 'pop3', user: 'user@example.invalid', password: 'fixture-password',
    pop3: { host: 'pop3.fixture.invalid', port: 110, secure: false } })
  settings.accounts.get('default').network = { account: { mode: 'proxy', proxyUrl: 'socks5h://127.0.0.1:' + proxy.port } }
  const client = new Pop3Client(settings); t.after(() => client.clear())
  const listed = await client.list('default', 'INBOX', 20, 0, false)
  assert.equal(listed.count, 0)
  assert.deepEqual(commands.map(line => line.split(' ')[0]), ['USER', 'PASS', 'UIDL', 'LIST', 'QUIT'])
  assert.equal(proxy.tunnels, 1, 'POP3 must use the resolved account route')
  const record = network.recentNetworkRecords('default')[0]
  assert.equal(record?.actualRoute, 'proxy')
})
