import assert from 'node:assert/strict';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import test from 'node:test';
import tls from 'node:tls';

const REQUEST = Buffer.from('fixture-client-request\0\r\n');
const RESPONSE = Buffer.from('fixture-server-response\0\r\n');
const REQUEST_HASH = '2d4a0ba9160d5ff82e9bc078e1aed775d4fa6d276f8587f5a8d2f43025dc972c';
const RESPONSE_HASH = 'f5dbe08c38122c2e41d189beace1275fe65808018cde055dc717e775e8e58749';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function withServer(fixture, run) {
  const sockets = new Set();
  const received = [];
  let secureConnections = 0;
  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  };
  const server = tls.createServer(fixture, (socket) => {
    track(socket);
    secureConnections += 1;
    socket.on('data', (chunk) => {
      received.push(chunk);
      if (Buffer.concat(received).length >= REQUEST.length) socket.end(RESPONSE);
    });
  });
  server.on('connection', track);
  server.on('tlsClientError', (_error, socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    await run({
      port: server.address().port,
      get received() { return Buffer.concat(received); },
      get secureConnections() { return secureConnections; },
    });
  } finally {
    const closed = [...sockets].map((socket) => new Promise((resolve) => {
      socket.once('close', resolve);
      socket.destroy();
    }));
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await Promise.all(closed);
    assert.equal(server.listening, false);
    assert.equal(sockets.size, 0, 'all accepted TCP and TLS sockets must close');
  }
}

async function exchange(port, options) {
  const received = [];
  let secureConnections = 0;
  let error;
  let authorized = false;
  const socket = tls.connect({ host: '127.0.0.1', port, ...options, rejectUnauthorized: true });
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.setTimeout(3000, () => socket.destroy(new Error('fixture TLS exchange timed out')));
  socket.on('error', (failure) => { error = failure; });
  socket.on('data', (chunk) => received.push(chunk));
  socket.once('secureConnect', () => {
    secureConnections += 1;
    authorized = socket.authorized;
    socket.write(REQUEST);
  });
  try {
    await closed;
    return { error, authorized, secureConnections, received: Buffer.concat(received) };
  } finally {
    socket.destroy();
    await closed;
    assert.equal(socket.destroyed, true);
  }
}

test('independent in-memory TLS certificate factory', { timeout: 15000 }, async (t) => {
  t.diagnostic('runtime=' + process.version + ' openssl=' + process.versions.openssl + ' platform=' + process.platform + ' arch=' + process.arch);
  let createTlsFixture;
  await assert.doesNotReject(async () => {
    ({ createTlsFixture } = await import('./tls-fixture.mjs'));
  }, 'the independent in-memory certificate factory must exist');
  const fixture = createTlsFixture();

  // Broken signing, CA constraints, SANs, validity, or key pairing must fail here.
  await t.test('issues a short-lived self-signed RSA certificate with both loopback SANs', () => {
    const cert = new X509Certificate(fixture.cert);
    assert.equal(cert.ca, true);
    assert.equal(cert.checkIssued(cert), true);
    assert.equal(cert.verify(cert.publicKey), true);
    assert.equal(cert.publicKey.asymmetricKeyType, 'rsa');
    assert.ok(cert.publicKey.asymmetricKeyDetails.modulusLength >= 2048);
    assert.equal(cert.checkPrivateKey(createPrivateKey(fixture.key)), true);
    assert.equal(cert.checkHost('localhost'), 'localhost');
    assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
    assert.equal(cert.checkHost('absent-fixture.invalid'), undefined);
    const now = Date.now();
    const validFrom = Date.parse(cert.validFrom);
    const validTo = Date.parse(cert.validTo);
    assert.ok(validFrom <= now && validFrom >= now - 10 * 60 * 1000);
    assert.ok(validTo > now && validTo <= now + 2 * 24 * 60 * 60 * 1000);
  });

  // Wrong SAN encoding, signature, returned TLS options, or app bytes must fail.
  for (const servername of [undefined, 'localhost']) {
    await t.test('explicitly trusted fixture exchanges exact bodies over TCP TLS: ' + (servername ?? '127.0.0.1'), async () => {
      await withServer(fixture, async (server) => {
        const result = await exchange(server.port, { ca: fixture.cert, servername });
        assert.equal(result.error?.message, undefined);
        assert.equal(result.authorized, true);
        assert.equal(result.secureConnections, 1);
        assert.equal(server.secureConnections, 1);
        assert.deepEqual(server.received, REQUEST);
        assert.deepEqual(result.received, RESPONSE);
        assert.equal(sha256(server.received), REQUEST_HASH);
        assert.equal(sha256(result.received), RESPONSE_HASH);
        t.diagnostic('request_sha256=' + REQUEST_HASH + ' response_sha256=' + RESPONSE_HASH);
      });
    });
  }

  // Accidentally accepting an untrusted issuer must fail before either app sees bytes.
  await t.test('without fixture CA fails before application bytes', async () => {
    await withServer(fixture, async (server) => {
      const result = await exchange(server.port, { servername: 'localhost' });
      assert.equal(result.error?.code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      assert.equal(result.authorized, false);
      assert.equal(result.secureConnections, 0);
      assert.equal(server.secureConnections, 0);
      assert.equal(result.received.length, 0);
      assert.equal(server.received.length, 0);
    });
  });

  // Accidentally bypassing identity validation must fail despite explicit CA trust.
  await t.test('trusted certificate with absent SAN hostname fails before application bytes', async () => {
    await withServer(fixture, async (server) => {
      const result = await exchange(server.port, { ca: fixture.cert, servername: 'absent-fixture.invalid' });
      assert.equal(result.error?.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
      assert.equal(result.authorized, false);
      assert.equal(result.secureConnections, 0);
      assert.equal(server.secureConnections, 0);
      assert.equal(result.received.length, 0);
      assert.equal(server.received.length, 0);
    });
  });
});
