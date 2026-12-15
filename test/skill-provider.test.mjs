import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inject, installEmailApplication } from '../lib/index.js'

const names = ['send-email', 'check-email']
const documents = names.map(name => ({
  name,
  path: fileURLToPath(new URL('../skills/' + name + '/SKILL.md', import.meta.url)),
}))
const readFile = fs.readFile.bind(fs)

function harness(options = {}) {
  const cleanups = [], listeners = [], callbacks = [], warnings = [], definitions = []
  const ctx = {
    settings: { register: () => ({ get: () => ({}) }) },
    tools: { register: definition => definitions.push(definition) },
    logger: { warn: message => warnings.push(message) },
    effect: effect => cleanups.push(effect()),
    on: (event, listener) => { if (event === 'dispose') listeners.push(listener) },
    get() {},
    inject: options.withoutInject ? undefined : (services, callback) => {
      if (services.includes('skills')) callbacks.push(callback)
    },
  }
  installEmailApplication(ctx)
  function scope(registration = undefined, capability = true) {
    const effects = [], events = [], providers = []
    const child = {
      effect: effect => effects.push(effect()),
      on: (event, listener) => { if (event === 'dispose') events.push(listener) },
      ...(capability ? { skills: { registerProvider(factory) {
        providers.push(factory({}))
        return registration
      } } } : {}),
    }
    return {
      child, providers,
      attach: () => callbacks.forEach(callback => callback(child)),
      dispose: () => { for (const off of [...effects, ...events]) if (typeof off === 'function') off() },
    }
  }
  return {
    callbacks, definitions, warnings, scope,
    skillWarnings: () => warnings.filter(message => /skills/i.test(message)),
    dispose: () => { for (const off of [...cleanups].reverse().concat(listeners)) if (typeof off === 'function') off() },
  }
}

async function attached(t, registration) {
  const host = harness()
  t.after(host.dispose)
  assert.equal(host.callbacks.length, 1, 'installEmailApplication must request the optional skills scope')
  const scope = host.scope(registration)
  scope.attach()
  assert.equal(scope.providers.length, 1, 'one live skills scope must register exactly one packaged provider')
  return { host, scope, provider: scope.providers[0] }
}

test('optional skills scope registers the two real packaged documents for model and user discovery', async t => {
  const { host, scope, provider } = await attached(t)
  scope.attach()
  assert.equal(scope.providers.length, 1, 'duplicate delivery of a live scope must not double-register')
  assert.deepEqual(inject, ['settings', 'tools'])
  assert.equal(host.definitions.length, 16)
  assert.equal(provider.name, 'dsh-email')
  const candidates = await provider.list({})
  assert.deepEqual(candidates.map(candidate => candidate.name), names)
  for (const document of documents) {
    const candidate = candidates.find(value => value.name === document.name)
    assert.equal(candidate.path, document.path)
    assert.equal(candidate.locator, dirname(document.path))
    assert.equal(candidate.provider, provider.name)
    assert.equal(candidate.source, 'custom')
    assert.equal(candidate.rank, 550)
    assert.ok(candidate.description.startsWith('Use when'))
    assert.equal(candidate.metadata.name, document.name)
    assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
    const definition = await provider.get(candidate, {})
    assert.equal(definition.content, await readFile(document.path, 'utf8'))
    assert.deepEqual(definition.resourceBase, { kind: 'directory', path: dirname(document.path) })
    assert.deepEqual(definition.invocation, candidate.invocation)
    for (const field of ['name', 'description', 'provider', 'source', 'rank', 'locator', 'path']) {
      assert.equal(definition[field], candidate[field], field)
    }
    assert.deepEqual(definition.metadata, candidate.metadata)
  }
})

test('a forged candidate never becomes an arbitrary filesystem read', async t => {
  const { provider } = await attached(t)
  const candidates = await provider.list({})
  const reads = []
  t.mock.method(fs, 'readFile', async path => { reads.push(path); throw new Error('unexpected read') })
  for (const candidate of [
    { ...candidates[0], path: 'C:/outside-fixture/SKILL.md' },
    { ...candidates[0], locator: 'C:/outside-fixture' },
    { ...candidates[0], name: 'forged-skill' },
    { ...candidates[0], provider: 'forged-provider' },
    { ...candidates[0], source: 'forged-source' },
    {}, null,
  ]) assert.equal(await provider.get(candidate, {}), undefined)
  assert.deepEqual(reads, [])
})

test('malformed, missing and mismatched frontmatter are excluded without disclosing paths or file errors', async t => {
  const variants = [
    'body without frontmatter',
    '---\nname: send-email\ndescription: [unterminated\n---\nbody',
    '---\nname: other-skill\ndescription: Use when sending\n---\nbody',
    '---\nname: send-email\ndescription: 17\n---\nbody',
    '---\nname: send-email\ndescription: " "\n---\nbody',
    '---\n- invalid\n---\nbody',
    null,
  ]
  for (const variant of variants) {
    await t.test(variant === null ? 'missing document' : variant.slice(0, 45).replaceAll('\n', ' '), async subtest => {
      const { host, provider } = await attached(subtest)
      subtest.mock.method(fs, 'readFile', async (path, options) => {
        if (path === documents[0].path) {
          if (variant === null) throw new Error('private/path/test-secret@example.invalid')
          return variant
        }
        return readFile(path, options)
      })
      assert.deepEqual((await provider.list({})).map(candidate => candidate.name), ['check-email'])
      assert.equal(await provider.get({
        name: 'send-email', path: documents[0].path, locator: dirname(documents[0].path),
        provider: 'dsh-email', source: 'custom',
      }, {}), undefined)
      assert.ok(host.skillWarnings().length <= 1)
      assert.ok(host.skillWarnings().every(message => !/private|secret|[A-Z]:|@|unterminated/.test(message)))
    })
  }
})

test('already cancelled list and get perform no disk reads', async t => {
  const { provider } = await attached(t)
  const controller = new AbortController()
  controller.abort()
  const reads = []
  t.mock.method(fs, 'readFile', async path => { reads.push(path); throw new Error('unexpected read') })
  assert.deepEqual(await provider.list({ signal: controller.signal }), [])
  assert.equal(await provider.get({
    name: 'send-email', path: documents[0].path, locator: dirname(documents[0].path),
    provider: 'dsh-email', source: 'custom',
  }, { signal: controller.signal }), undefined)
  assert.deepEqual(reads, [])
})

test('cancellation during a read preserves the caller signal and suppresses the candidate', async t => {
  const { provider } = await attached(t)
  const controller = new AbortController(), seen = []
  t.mock.method(fs, 'readFile', async (path, options) => {
    seen.push({ path, signal: options?.signal })
    controller.abort()
    return readFile(path, 'utf8')
  })
  assert.deepEqual(await provider.list({ signal: controller.signal }), [])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].signal, controller.signal)
})

test('missing injection or registration leaves tools usable and emits one redacted diagnostic', async t => {
  for (const withoutInject of [true, false]) {
    const host = harness({ withoutInject })
    t.after(host.dispose)
    assert.equal(host.definitions.length, 16)
    assert.equal(host.skillWarnings().length, 1)
    if (!withoutInject) {
      const missing = host.scope(undefined, false)
      missing.attach(); missing.attach()
      const noRegistration = host.scope()
      noRegistration.child.skills.registerProvider = undefined
      noRegistration.attach()
    }
    assert.equal(host.skillWarnings().length, 1)
    assert.ok(host.skillWarnings().every(message => !/password|[A-Z]:|@|Error/.test(message)))
  }
})

test('throwing registration is isolated from existing email tools and redacts the error', t => {
  const host = harness()
  t.after(host.dispose)
  assert.equal(host.callbacks.length, 1, 'the optional provider seam must exist')
  const scope = host.scope()
  scope.child.skills.registerProvider = () => { throw new Error('private/path/password=fixture') }
  assert.doesNotThrow(scope.attach)
  assert.equal(host.definitions.length, 16)
  assert.equal(host.skillWarnings().length, 1)
  assert.ok(!/private|password=/.test(host.skillWarnings()[0]))
})

test('no-return registration deactivates logically on scope loss with no later reads', async t => {
  const { host, scope, provider } = await attached(t)
  const candidates = await provider.list({})
  scope.dispose(); scope.dispose()
  const reads = []
  t.mock.method(fs, 'readFile', async path => { reads.push(path); throw new Error('unexpected read') })
  assert.deepEqual(await provider.list({}), [])
  assert.equal(await provider.get(candidates[0], {}), undefined)
  host.dispose(); host.dispose()
  assert.deepEqual(reads, [])
})

test('function-return registration cleanup runs exactly once across scope and plugin disposal', async t => {
  let removed = 0
  const { host, scope, provider } = await attached(t, () => { removed++ })
  const candidates = await provider.list({})
  host.dispose(); scope.dispose(); host.dispose(); scope.dispose()
  assert.equal(removed, 1)
  assert.deepEqual(await provider.list({}), [])
  assert.equal(await provider.get(candidates[0], {}), undefined)
})

test('a fresh optional scope re-registers while the old scope remains inactive', async t => {
  let removed = 0
  const { host, scope, provider } = await attached(t, () => { removed++ })
  const first = await provider.list({})
  scope.dispose()
  const next = host.scope(() => { removed++ })
  next.attach(); next.attach()
  assert.equal(next.providers.length, 1)
  assert.deepEqual((await next.providers[0].list({})).map(value => value.name), names)
  assert.deepEqual(await provider.list({}), [])
  assert.equal(await provider.get(first[0], {}), undefined)
  assert.equal(removed, 1)
  host.dispose()
  assert.equal(removed, 2)
})

test('disposal during a pending read suppresses results and keeps the retired scope inactive', async t => {
  const { scope, provider } = await attached(t)
  let finishRead
  const pendingRead = new Promise(resolve => { finishRead = resolve })
  let reads = 0
  const content = await readFile(documents[0].path, 'utf8')
  t.mock.method(fs, 'readFile', () => { reads++; return pendingRead })
  const pending = provider.list({})
  assert.equal(reads, 1)
  scope.dispose()
  finishRead(content)
  assert.deepEqual(await pending, [])
  assert.deepEqual(await provider.list({}), [])
  assert.equal(reads, 1)
})

test('late asynchronous registration cleanup is invoked once after disposal', async t => {
  let finishRegistration, removed = 0
  const pending = new Promise(resolve => { finishRegistration = resolve })
  const { host, scope, provider } = await attached(t, pending)
  scope.dispose(); host.dispose()
  finishRegistration(() => { removed++ })
  await Promise.resolve(); await Promise.resolve()
  assert.equal(removed, 1)
  scope.dispose(); host.dispose()
  assert.equal(removed, 1)
  assert.deepEqual(await provider.list({}), [])
})

test('a late rejected registration is contained without leaking the error or an unhandled rejection', async t => {
  let failRegistration
  const pending = new Promise((_resolve, reject) => { failRegistration = reject })
  const { host, provider } = await attached(t, pending)
  failRegistration(new Error('private/path/token=fixture'))
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(await provider.list({}), [])
  assert.equal(host.skillWarnings().length, 1)
  assert.ok(!/private|token=/.test(host.skillWarnings()[0]))
})

test('package allowlist includes both fixed skill document directories without changing hard injection', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(manifest.files.includes('skills'), 'clean packages must include the packaged skill documents')
  assert.deepEqual(inject, ['settings', 'tools'])
})
