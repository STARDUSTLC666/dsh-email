import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

/** Parse an exact x.y.z[-pre] semver; the suite only needs identity, not ranges. */
function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version).trim())
  assert.ok(match, `not an exact semver: ${version}`)
  return { nums: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : [] }
}

/** Semver precedence for exact versions, prerelease identifiers included. */
function compare(a, b) {
  const left = parse(a), right = parse(b)
  for (let index = 0; index < 3; index += 1) {
    if (left.nums[index] !== right.nums[index]) return left.nums[index] < right.nums[index] ? -1 : 1
  }
  if (left.pre.length === 0 || right.pre.length === 0) return left.pre.length === right.pre.length ? 0 : left.pre.length === 0 ? 1 : -1
  for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index += 1) {
    const x = left.pre[index], y = right.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
    if (nx && ny && Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    if (nx !== ny) return nx ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

test('engines.dsh admits the supported floor and every newer runtime', () => {
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh must stay a string for the Harness install gate')
  const floor = /^>=(.+)$/.exec(range.trim())
  assert.ok(floor, 'engines.dsh must stay a >= floor so newer runtimes keep installing')
  // 0.2.2-rc.1 is the runtime this compatibility build is for; rc.3 must keep working too.
  for (const runtime of ['0.2.2-rc.1', '0.2.2-rc.3', '0.2.2', '0.3.0']) {
    assert.ok(compare(runtime, floor[1]) >= 0, `engines.dsh ${range} must admit dsh ${runtime}`)
  }
  assert.ok(compare('0.2.2-rc.0', floor[1]) < 0, 'engines.dsh must still refuse pre-floor runtimes')
})

test('the bundle patch declares the plugin entry the profile composes', async () => {
  const patch = manifest.dsh?.bundle?.patch
  assert.equal(typeof patch, 'string', 'dsh.bundle.patch must stay declared')
  const path = join(root, patch)
  assert.ok(existsSync(path), `${patch} must ship in the package`)
  const text = await readFile(path, 'utf8')
  assert.match(text, /tool-email/, 'the bundle patch must insert the tool-email entry')
  assert.match(text, /name:\s*dsh-email/, 'the bundle patch must reference this package by name')
})

test('the browser half declares only client modules that exist on this runtime', () => {
  const inject = manifest.dsh?.client?.inject
  assert.ok(Array.isArray(inject) && inject.length > 0, 'dsh.client.inject must stay declared')
  assert.equal(manifest.dsh?.client?.platform, 'web', 'the client half targets web')
  for (const name of inject) assert.match(name, /^@deepseek-ai\/dsh-client-/, `unexpected client module ${name}`)
})

test('the shipped artifacts exist and the ui-primitives import stays optional', async () => {
  assert.ok(existsSync(join(root, 'lib/index.js')), 'lib/index.js must ship')
  assert.ok(existsSync(join(root, 'lib/client.js')), 'lib/client.js must ship')
  const client = await readFile(join(root, 'lib/client.js'), 'utf8')
  assert.match(client, /@deepseek-ai\/dsh-client-ui-primitives/, 'the client must keep trying the host primitives')
  assert.ok(client.length > 100_000, 'the browser bundle must not be a stub')
})
