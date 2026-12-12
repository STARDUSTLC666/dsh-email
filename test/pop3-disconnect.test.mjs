import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import Pop3Command from 'node-pop3'
import { withPop3 } from '../lib/pop3-wire.js'

// All sockets below are plaintext loopback. Observe real dependency objects without
// replacing their command, parser, stream, or networking behavior.
function observe(t) {
  const prototype = Object.getPrototypeOf(Pop3Command.prototype)
  const command = prototype.command, updateStream = prototype._updateStream
  const clients = new Set(), sockets = new Set(), streams = [], closes = new Map()
  t.mock.method(prototype, 'command', function (...args) {
    clients.add(this)
    if (this._socket && !sockets.has(this._socket)) {
      const socket = this._socket
      sockets.add(socket)
      closes.set(socket, new Promise(resolve => socket.once('close', resolve)))
    }
    return Reflect.apply(command, this, args)
  })
  t.mock.method(prototype, '_updateStream', function (...args) {
    const stream = Reflect.apply(updateStream, this, args)
    streams.push(stream)
    return stream
  })
  return { clients, sockets, streams, closes }
}

async function peer(t, onCommand) {
  const commands = [], sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.setNoDelay(true)
    socket.on('error', () => {})
    socket.once('close', () => sockets.delete(socket))
    socket.write('+OK synthetic POP3 fixture\r\n')
    let pending = ''
    socket.on('data', bytes => {
      pending += bytes.toString('ascii')
      for (let end; (end = pending.indexOf('\r\n')) >= 0;) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 2)
        commands.push(line)
        onCommand(line, socket)
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
  return { commands, port: server.address().port }
}

function config(port) {
  return { transport: 'pop3', user: 'synthetic-fixture', authUser: 'fixture-user',
    authPassword: 'fixture-password', network: { account: { mode: 'direct' } },
    pop3: { host: '127.0.0.1', port, secure: false,
      connectionTimeoutMs: 1000, socketTimeoutMs: 15000 } }
}

function gate() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function disconnect(kind, remote, observed) {
  const local = [...observed.sockets].at(-1)
  assert.ok(local, 'a real production socket was captured')
  if (kind === 'end') remote.end()
  else if (kind === 'close') local.destroy()
  else local.destroy(new Error('synthetic local socket error'))
}

async function outcomeBeforeRescue(operation, controller, trigger, observed) {
  const result = operation.then(value => ({ kind: 'resolved', value }), error => ({ kind: 'rejected', error }))
  let triggerTimer
  try { await Promise.race([trigger, new Promise((_, reject) => { triggerTimer = setTimeout(() => reject(new Error('fixture command was not reached')), 2000) })]) }
  finally { clearTimeout(triggerTimer) }
  const started = performance.now()
  let timer
  let outcome
  try { outcome = await Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve({ kind: 'rescue-required' }), 600) })]) }
  finally { clearTimeout(timer) }
  const beforeRescue = { streamDestroyed: observed.streams.every(stream => stream.destroyed),
    streamCount: observed.streams.length, ms: performance.now() - started }
  if (outcome.kind === 'rescue-required') controller.abort(new Error('test rescue after missing disconnect rejection'))
  await result
  await socketsClosed(observed)
  return { ...outcome, ...beforeRescue }
}

async function socketsClosed(observed) {
  // socket.closed can become true before the queued close event and cleanup.
  await Promise.all(observed.closes.values())
  await nextTurn()
}

function assertClean(observed) {
  for (const client of observed.clients) {
    assert.equal(client._socket, null, 'session must release its socket reference')
    assert.equal(client._stream, null, 'session must release its active stream reference')
    assert.equal(client.listenerCount('response'), 0, 'no command response waiter remains')
    assert.equal(client.listenerCount('error'), 0, 'no session error forwarder remains')
  }
  for (const stream of observed.streams) assert.equal(stream.destroyed, true, 'the actual dependency stream was destroyed')
  for (const socket of observed.sockets) {
    assert.equal(socket.destroyed, true)
    for (const event of ['data', 'end', 'error', 'close', 'timeout']) {
      const adapterListeners = socket.listeners(event).filter(listener =>
        !(event === 'end' && listener.name === 'onReadableStreamEnd')
        && !(event === 'error' && listener.name === 'ignoreError'))
      assert.equal(adapterListeners.length, 0, 'no adapter ' + event + ' listener remains: ' +
        JSON.stringify(adapterListeners.map(listener => listener.name || listener.toString())))
    }
  }
}

for (const command of ['USER', 'PASS']) for (const kind of ['end', 'close', 'error']) {
  test(command + ' wait rejects promptly on socket ' + kind, { timeout: 5000 }, async t => {
    const observed = observe(t), trigger = gate(), controller = new AbortController()
    t.after(() => controller.abort())
    const fixture = await peer(t, (line, socket) => {
      if (line.startsWith(command + ' ')) { trigger.resolve(); disconnect(kind, socket, observed) }
      else if (line.startsWith('USER ')) socket.write('+OK user accepted\r\n')
    })
    let enteredTask = false
    const operation = withPop3(config(fixture.port), async () => { enteredTask = true }, controller.signal)
    const outcome = await outcomeBeforeRescue(operation, controller, trigger.promise, observed)
    assert.equal(outcome.kind, 'rejected', 'EOF/error must reject before the 600 ms rescue, not the default 120 s cancel')
    assert.equal(enteredTask, false)
    assert.equal(fixture.commands.filter(line => line.startsWith('USER ')).length, 1)
    assert.equal(fixture.commands.filter(line => line.startsWith('PASS ')).length, command === 'PASS' ? 1 : 0)
    assert.match(outcome.error.message, /POP3/)
    assert.doesNotMatch(outcome.error.message, /fixture-password|synthetic local socket error/)
    assertClean(observed)
    t.diagnostic('disconnect settled in ' + outcome.ms.toFixed(1) + ' ms')
  })
}

for (const command of ['RETR', 'TOP']) for (const kind of ['end', 'close', 'error']) {
  test('partial ' + command + ' destroys the active stream on socket ' + kind, { timeout: 5000 }, async t => {
    const observed = observe(t), trigger = gate(), controller = new AbortController()
    t.after(() => controller.abort())
    const fixture = await peer(t, (line, socket) => {
      if (line.startsWith('USER ') || line.startsWith('PASS ')) socket.write('+OK accepted\r\n')
      else if (line.startsWith(command + ' ')) {
        socket.write('+OK body follows\r\nSubject: synthetic\r\n\r\npartial body')
        setImmediate(() => {
          // Wait for the real parser to create its stream before an explicit
          // local close/error. EOF itself preserves all bytes sent by the peer.
          if (kind === 'end') { trigger.resolve(); socket.end(); return }
          const local = [...observed.sockets].at(-1)
          if (observed.streams.length) { trigger.resolve(); disconnect(kind, socket, observed) }
          else local.once('data', () => { trigger.resolve(); disconnect(kind, socket, observed) })
        })
      }
    })
    const operation = withPop3(config(fixture.port), wire => wire.command(command, command === 'TOP' ? [1, 0] : [1]), controller.signal)
    const outcome = await outcomeBeforeRescue(operation, controller, trigger.promise, observed)
    assert.equal(outcome.kind, 'rejected', 'truncated body must fail without waiting for total cancellation')
    assert.equal(outcome.streamCount, 1)
    assert.equal(outcome.streamDestroyed, true, 'stream must be destroyed before test rescue or outer cancellation')
    assert.equal(fixture.commands.filter(line => line.startsWith('USER ')).length, 1)
    assert.equal(fixture.commands.filter(line => line.startsWith('PASS ')).length, 1)
    assert.equal(fixture.commands.filter(line => line.startsWith(command + ' ')).length, 1)
    assertClean(observed)
    t.diagnostic('partial body failed in ' + outcome.ms.toFixed(1) + ' ms')
  })
}

for (const command of ['USER', 'PASS', 'RETR', 'TOP']) {
  test('abort releases a pending ' + command + ' and its socket/stream/listeners', { timeout: 5000 }, async t => {
    const observed = observe(t), trigger = gate(), controller = new AbortController()
    t.after(() => controller.abort())
    const reason = new Error('synthetic caller cancellation')
    const fixture = await peer(t, (line, socket) => {
      if (line.startsWith(command + ' ')) {
        if (command === 'RETR' || command === 'TOP') {
          socket.write('+OK body follows\r\nSubject: synthetic\r\n\r\npartial body')
          const local = [...observed.sockets].at(-1)
          local.once('data', () => { trigger.resolve(); controller.abort(reason) })
        } else { trigger.resolve(); controller.abort(reason) }
      } else if (line.startsWith('USER ') || line.startsWith('PASS ')) socket.write('+OK accepted\r\n')
    })
    const operation = withPop3(config(fixture.port), wire => wire.command(command, command === 'TOP' ? [1, 0] : [1]), controller.signal)
    const outcome = await outcomeBeforeRescue(operation, controller, trigger.promise, observed)
    assert.equal(outcome.kind, 'rejected')
    assert.equal(outcome.error, reason, 'preserve the original cancellation reason')
    assertClean(observed)
  })
}

test('normal POP3 reads remain complete and USER/PASS are sent once', { timeout: 5000 }, async t => {
  const observed = observe(t)
  const fixture = await peer(t, (line, socket) => {
    if (line.startsWith('USER ') || line.startsWith('PASS ')) socket.write('+OK accepted\r\n')
    else if (line === 'STAT') socket.write('+OK 1 32\r\n')
    else if (line === 'UIDL') socket.write('+OK identifiers\r\n1 synthetic-uid\r\n.\r\n')
    else if (line === 'RETR 1' || line === 'TOP 1 0') {
      socket.write('+OK message\r\nSubject: synthetic\r\n\r\n..dot')
      setImmediate(() => socket.write('-stuffed\r\n.\r\n'))
    } else if (line === 'QUIT') socket.end('+OK bye\r\n')
  })
  const result = await withPop3(config(fixture.port), async wire => ({
    stat: (await wire.command('STAT')).info,
    uidl: (await wire.command('UIDL')).bytes.toString('ascii'),
    retr: (await wire.command('RETR', [1])).bytes.toString('ascii'),
    top: (await wire.command('TOP', [1, 0])).bytes.toString('ascii'),
  }))
  assert.equal(result.stat, '1 32')
  assert.equal(result.uidl, '1 synthetic-uid\r\n')
  assert.equal(result.retr, 'Subject: synthetic\r\n\r\n.dot-stuffed\r\n')
  assert.equal(result.top, result.retr)
  assert.deepEqual(fixture.commands, ['USER fixture-user', 'PASS fixture-password', 'STAT', 'UIDL', 'RETR 1', 'TOP 1 0', 'QUIT'])
  await socketsClosed(observed)
  assertClean(observed)
})
