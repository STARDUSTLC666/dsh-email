import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';

// Minimal DER encoders for this fixed test-only X.509 profile.
function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  let length;
  if (body.length < 128) {
    length = Buffer.from([body.length]);
  } else {
    let hex = body.length.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    const bytes = Buffer.from(hex, 'hex');
    length = Buffer.concat([Buffer.from([0x80 | bytes.length]), bytes]);
  }
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));

function integer(bytes) {
  let value = Buffer.from(bytes);
  while (value.length > 1 && value[0] === 0) value = value.subarray(1);
  if (value[0] & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return der(0x02, value);
}

function time(milliseconds) {
  const date = new Date(milliseconds);
  const stamp = date.toISOString().replace(/[-:]/g, '').replace('T', '').replace(/\.\d{3}Z$/, 'Z');
  const utc = date.getUTCFullYear() >= 1950 && date.getUTCFullYear() < 2050;
  return der(utc ? 0x17 : 0x18, Buffer.from(utc ? stamp.slice(2) : stamp, 'ascii'));
}

function extension(id, value, critical = false) {
  return sequence(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value));
}

let cachedFixture;

/**
 * Return { key, cert } PEM strings usable as tls/https server options and cert as ca.
 * A new RSA key and self-signed CA-capable certificate are made only in memory on
 * first use in each test process, then cached. Never persist or log these values.
 */
export function createTlsFixture() {
  if (cachedFixture) return cachedFixture;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const serial = randomBytes(16);
  serial[0] |= 1;
  const algorithm = sequence(oid('2a864886f70d01010b'), der(0x05)); // sha256WithRSAEncryption
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('localhost')))));
  const now = Date.now();
  const tbs = sequence(
    der(0xa0, integer([2])), // X.509 v3
    integer(serial),
    algorithm,
    name,
    sequence(time(now - 5 * 60 * 1000), time(now + 24 * 60 * 60 * 1000)),
    name,
    publicKey,
    der(0xa3, sequence(
      extension('551d13', sequence(der(0x01, Buffer.from([0xff]))), true), // CA:TRUE
      // digitalSignature, keyEncipherment, keyCertSign, cRLSign; one unused bit.
      extension('551d0f', der(0x03, Buffer.from([1, 0xa6])), true),
      extension('551d11', sequence(
        der(0x82, Buffer.from('localhost', 'ascii')),
        der(0x87, Buffer.from([127, 0, 0, 1])),
      )),
    )),
  );
  const certificate = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  const base64 = certificate.toString('base64').match(/.{1,64}/g).join('\n');
  cachedFixture = Object.freeze({
    key: privateKey,
    cert: '-----BEGIN CERTIFICATE-----\n' + base64 + '\n-----END CERTIFICATE-----\n',
  });
  return cachedFixture;
}
