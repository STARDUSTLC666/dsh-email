import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const bundle = await readFile(join(root, 'lib/client.js'), 'utf8')

/**
 * The Harness install gate decides with semver.satisfies(runtime, range, { includePrerelease: true }).
 * Reuse that very library instead of re-implementing prerelease precedence here.
 */
function loadSemver() {
  const require = createRequire(import.meta.url)
  const candidates = [require]
  try {
    candidates.push(createRequire(require.resolve('@stardustlc/dsh-updates')))
  } catch {
    // The optional dependency is absent; the direct resolution attempt below is enough.
  }
  for (const candidate of candidates) {
    try {
      return candidate('semver')
    } catch {
      // Try the next resolution root.
    }
  }
  throw new Error('semver is not resolvable from the plugin tree')
}

const semver = loadSemver()

test('the manifest floor installs on DSH 0.2.2-rc.1 and still refuses older prereleases', () => {
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh must stay a string for the Harness install gate')
  assert.equal(range, '>=0.2.2-rc.1', 'the floor must stay exactly the runtime this build targets')
  for (const runtime of ['0.2.2-rc.1', '0.2.2-rc.3', '0.2.2', '0.3.0']) {
    assert.ok(
      semver.satisfies(runtime, range, { includePrerelease: true }),
      `engines.dsh ${range} must admit dsh ${runtime}`,
    )
  }
  assert.equal(
    semver.satisfies('0.2.2-rc.0', range, { includePrerelease: true }),
    false,
    'engines.dsh must still refuse runtimes older than the floor',
  )
})

test('every user-facing requirement statement matches the manifest floor', async () => {
  const requirementFiles = [
    'README.md',
    'README.en.md',
    'docs/REFERENCE.zh.md',
    'docs/REFERENCE.en.md',
  ]
  for (const file of requirementFiles) {
    const text = await readFile(join(root, file), 'utf8')
    assert.ok(text.includes('0.2.2-rc.1'), `${file} must state the rc.1 floor`)
    assert.ok(!text.includes('0.2.2-rc.3'), `${file} must not advertise the old rc.3 floor`)
  }

  const workbench = await readFile(join(root, 'docs/WORKBENCH.md'), 'utf8')
  assert.ok(
    !workbench.includes('>=0.2.2-rc.3'),
    'docs/WORKBENCH.md must not require rc.3; it may only mention which release introduced the optional host primitives',
  )

  const changelog = await readFile(join(root, 'CHANGELOG.md'), 'utf8')
  const unreleased = changelog.split(/^## /m)[1] ?? ''
  assert.match(unreleased, /0\.2\.2-rc\.1/, 'the Unreleased entry must state the new floor')
  assert.match(unreleased, /0\.2\.2-rc\.3/, 'the Unreleased entry must state that rc.3 keeps working')
})

test('the source headers do not claim a floor the manifest no longer declares', async () => {
  for (const file of ['templates/style-switcher.js', 'templates/themes-and-motion.css']) {
    const text = await readFile(join(root, file), 'utf8')
    assert.ok(
      !text.includes('>=0.2.2-rc.3'),
      `${file} header must not advertise the old rc.3 floor`,
    )
  }
})

test('the bundle patch declares the plugin entry the profile composes', async () => {
  const patch = manifest.dsh?.bundle?.patch
  assert.equal(typeof patch, 'string', 'dsh.bundle.patch must stay declared')
  const path = join(root, patch)
  const text = await readFile(path, 'utf8')
  assert.match(text, /tool-email/, 'the bundle patch must insert the tool-email entry')
  assert.match(text, /name:\s*dsh-email/, 'the bundle patch must reference this package by name')
})

test('the browser half never hard-depends on the optional host primitives package', () => {
  const inject = manifest.dsh?.client?.inject
  assert.ok(Array.isArray(inject) && inject.length > 0, 'dsh.client.inject must stay declared')
  assert.equal(manifest.dsh?.client?.platform, 'web', 'the client half targets web')
  assert.ok(
    !inject.includes('@deepseek-ai/dsh-client-ui-primitives'),
    'ui-primitives only exists on newer hosts; the client must stay able to load without it',
  )
})

/** Minimal host shim: enough React surface for the bundle to expose its UI kit. */
function createFakeReact() {
  return {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false)
      return { type, props: props || {}, children: flat }
    },
    Children: { toArray: items => (Array.isArray(items) ? items : items ? [items] : []) },
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial
      return [value, () => {}]
    },
    useEffect() {},
    useLayoutEffect() {},
    useId: () => 'test-id',
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useCallback: fn => fn,
  }
}

/**
 * Load the browser bundle the way the host does: a module loader hands it a
 * `require` function. `hostPrimitives` decides whether the host module
 * `@deepseek-ai/dsh-client-ui-primitives` is available.
 */
function loadBundle({ hostPrimitives }) {
  const react = createFakeReact()
  const storage = new Map()
  const fakeWindow = {
    CustomEvent: class {
      constructor(type, init = {}) {
        this.type = type
        this.detail = init.detail
      }
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    addEventListener() {},
    removeEventListener() {},
    document: { querySelectorAll: () => [] },
  }
  const probeSource = bundle.replace(
    'return module.exports;',
    'module.exports.__uiProbe = { W }; return module.exports;',
  )
  let client
  runInNewContext(probeSource, {
    window: Object.assign(fakeWindow, {
      navigator: { clipboard: { async writeText() {} } },
      __ModuleLoader__: {
        load({ factory }) {
          client = factory(name => {
            if (name === 'react') return react
            if (name === '@deepseek-ai/dsh-client-ui-primitives') {
              if (!hostPrimitives) throw new Error('Module not mounted in standalone test: ' + name)
              return hostPrimitives
            }
            throw new Error('Module not mounted in standalone test: ' + name)
          })
        },
      },
    }),
    navigator: { clipboard: { async writeText() {} } },
    document: fakeWindow.document,
    CustomEvent: fakeWindow.CustomEvent,
    setTimeout,
    clearTimeout,
  })
  return client.__uiProbe
}

test('a host without ui-primitives falls back to the bundled controls', () => {
  const { W } = loadBundle({ hostPrimitives: null })
  const primitives = W.primitives()
  assert.equal(primitives.isFallback, true, 'a rc.1 host must take the bundled fallback path')
  for (const control of ['Button', 'Input', 'Checkbox', 'Switch', 'SegmentedControl', 'Menu', 'Modal']) {
    assert.equal(typeof primitives[control], 'function', `the fallback must provide ${control}`)
  }
  const button = primitives.Button({ variant: 'primary', icon: 'edit', children: '写邮件' })
  assert.equal(button.type, 'button', 'the fallback button must render a real button element')
})

test('a host with ui-primitives keeps using the host controls', () => {
  const hostButton = () => ({ type: 'HostButton', props: {} })
  const { W } = loadBundle({ hostPrimitives: { Button: hostButton } })
  const primitives = W.primitives()
  assert.equal(primitives.isFallback, false, 'a newer host must not take the fallback path')
  assert.equal(primitives.Button, hostButton, 'the host control must win over the fallback')
})
