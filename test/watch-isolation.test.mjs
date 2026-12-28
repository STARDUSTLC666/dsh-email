import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmailRuntime } from '../lib/runtime.js'
import { EmailSettingsBackend, SETTINGS_API_ROUTE } from '../lib/web.js'

const cfg = () => ({ provider: 'qq', user: 'first@example.test', password: 'fixture' })
function setup(t) {
  const config = cfg()
  const state = { uids: [10], calls: 0, fetches: [] }
  const runtime = createEmailRuntime({settings: {}, effect: fn => fn()}, config, () => ({
    startIdleSweep() {}, dispose() {},
    async unseenUids() {
      state.calls++
      return {account: 'default', folder: 'INBOX', uidValidity: 7, count: state.uids.length, uids: state.uids}
    },
    async fetchByUids(_name, _folder, uids) {
      state.fetches.push(uids)
      await state.hold
      return uids.map(uid => ({uid}))
    },
  }))
  t.after(() => runtime.dispose())
  const watch = (signal, name = '', folder = '') => runtime.watch(name, folder, 1, 'web', signal)
  return {runtime, state, config, watch}
}

test('concurrent watches of the default mailbox and its explicit name consume different batches', async t => {
  const {state, watch} = setup(t)
  await watch()
  state.uids = [12, 11, 10]
  const results = await Promise.all([watch(), watch(undefined, 'default', 'INBOX')])
  assert.deepEqual(results.map(r => r.messages[0]?.uid), [11, 12])
  assert.deepEqual(state.fetches, [[11], [12]])
})

test('a new mailbox under the same name starts silently even if UIDVALIDITY matches', async t => {
  const {config, state, watch} = setup(t)
  await watch()
  config.password = 'rotated'
  state.uids = [11]
  assert.equal((await watch()).newCount, 1)
  config.user = 'second@example.test'
  state.uids = [1]
  assert.equal((await watch()).firstRun, true)
  state.uids = [2, 1]
  assert.equal((await watch()).messages[0]?.uid, 2)
})

test('stale FETCH cannot overwrite the replacement account baseline or deliver old mail', async t => {
  const {config, state, watch} = setup(t)
  await watch()
  const gate = Promise.withResolvers()
  state.hold = gate.promise
  state.uids = [100]
  const old = watch()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.fetches.length, 1)
  config.user = 'replacement@example.test'
  state.uids = [1]
  const next = await watch()
  gate.resolve()
  await assert.rejects(old)
  assert.equal(next.newCount, 0)
  state.uids = [2]
  assert.equal((await watch()).newCount, 1)
})

test('aborting a pending FETCH and a queued watch leaves the same message available', async t => {
  const {state, watch} = setup(t)
  await watch()
  state.uids = [11]
  const gate = Promise.withResolvers()
  state.hold = gate.promise
  const a = new AbortController(), b = new AbortController()
  const first = watch(a.signal), second = watch(b.signal)
  await new Promise(resolve => setImmediate(resolve))
  b.abort()
  a.abort()
  gate.resolve()
  const results = await Promise.allSettled([first, second])
  assert.deepEqual(results.map(r => r.reason?.name), ['AbortError', 'AbortError'])
  assert.equal(state.calls, 2)
  assert.equal((await watch()).messages[0]?.uid, 11)
})

test('watch keeps the cursor when UIDVALIDITY changes between SEARCH and FETCH', async t => {
  const runtime = createEmailRuntime({settings:{},effect:fn=>fn()}, cfg())
  t.after(() => runtime.dispose())
  let validity = 7, uids = [1], fetched = 0
  runtime.getPool().withImap = async (_, __, run) => run({
    mailbox: {uidValidity: validity}, search: async () => { validity++; return uids },
    fetchAll: async () => { fetched++; return [] }
  })
  await runtime.watch('', '', 5, 'web')
  validity = 7
  uids = [2]
  await assert.rejects(runtime.watch('', '', 5, 'web'), /UIDVALIDITY/)
  assert.equal(fetched, 0)
  assert.equal((await runtime.watch('', '', 5, 'web')).reset, true)
})

test('web watch forwards request cancellation to the mailbox', async () => {
  const backend = new EmailSettingsBackend({settings:{}}, {get: () => ({})}, {})
  const control = new AbortController()
  let forwarded
  backend.watchImpl = async (_a, _f, _l, _s, signal) => { forwarded = signal; return {} }
  const request = new Request('http://localhost' + SETTINGS_API_ROUTE, {
    method: 'POST', signal: control.signal,
    headers: {host: 'localhost', origin:'http://localhost', 'content-type':'application/json','x-dsh-email-settings':'1'},
    body: JSON.stringify({action:'watch'})
  })
  assert.equal((await backend.fetch(request)).status, 200)
  control.abort()
  assert.equal(forwarded?.aborted, true)
})

test('pool creation resolves a multi-account profile once, not once per account', t => {
  let reads = 0
  const config = {defaultAccount:'mail0', accounts: Object.fromEntries(Array.from({length: 20}, (_, i) => ['mail' + i, {...cfg(), user:'mail'+i+'@example.test'}]))}
  const ctx = {settings:{register:()=>({get:()=>({})}),describe:()=>{reads++;return []}},effect:fn=>fn()}
  const runtime = createEmailRuntime(ctx, config)
  t.after(() => runtime.dispose())
  assert.equal(reads, 1)
  assert.equal(runtime.getEffectiveSettings().accounts.size, 20)
  assert.equal(reads, 2)
})

test('a 20-account settings page reads a bounded number of descriptors and preserves live capability changes', async t => {
  const accountsYaml = 'defaultAccount: mail0\n' + Array.from({length:20}, (_,i) => 'mail'+i+': {provider: qq, user: mail'+i+'@example.test, password: synthetic-only}').join('\n')
  const value = { accountsYaml, defaultAccount:'mail0', sendApproval:true }
  let reads = 0
  const ctx = {settings:{
    register:()=>({get:()=>value}),
    describe(){reads++;return [{ns:'dsh-email',user:value,revision:7}]},
  },effect:fn=>fn()}
  const runtime = createEmailRuntime(ctx, {})
  t.after(() => runtime.dispose())
  const backend = new EmailSettingsBackend(ctx,runtime.settingsScope,{},undefined,async()=>{})
  backend.runtime = runtime
  runtime.observeCapability('mail0',runtime.identity('mail0').identityRevision,'receive','ready')
  reads = 0
  const snapshot = await backend.snapshot()
  assert.equal(snapshot.settings.revision,7)
  assert.equal(snapshot.accountsDetail.list.length,20)
  assert.equal(snapshot.accountsDetail.list.find(row=>row.name==='mail0').capability.receive.state,'ready')
  assert.ok(reads<=2, 'host describe calls: '+reads)
  value.accountsYaml = accountsYaml.replace('mail0@','replacement@')
  assert.equal((await backend.snapshot()).accountsDetail.list.find(row=>row.name==='mail0').capability.receive.state,'unknown')
})

test('a late capability observation from a removed account is ignored', t => {
  const {config,runtime} = setup(t)
  const {identityRevision} = runtime.identity('default')
  config.accounts = {replacement:cfg()}
  assert.doesNotThrow(()=>runtime.observeCapability('default',identityRevision,'receive','ready'))
})

test('recovery from a failed pool start keeps the last healthy pool usable and disposes the failed one', t => {
  const config = cfg(), pools = []
  const runtime = createEmailRuntime({settings:{},effect:fn=>fn()},config,()=>{
    const pool = {closed:0,dispose(){this.closed++},startIdleSweep(){if(pools.length===2)throw Error('start failed')}}
    pools.push(pool)
    return pool
  })
  t.after(()=>runtime.dispose())
  const first = runtime.getPool()
  config.password = 'rotated'
  assert.throws(()=>runtime.getPool(),/start failed/)
  config.password = cfg().password
  assert.equal(runtime.getPool(),first)
  assert.equal(first.closed,0)
  assert.equal(pools[1].closed,1)
})

test('a config edit during FETCH suppresses old results before the next poll starts', async t => {
  const {config, state, watch} = setup(t)
  await watch()
  state.uids = [11]
  const gate = Promise.withResolvers()
  state.hold = gate.promise
  const old = watch()
  await new Promise(resolve => setImmediate(resolve))
  config.user = 'another@example.test'
  gate.resolve()
  await assert.rejects(old, /Mailbox changed/)
  assert.equal((await watch()).firstRun, true)
})

test('an aborted or failed watch cannot block a later batch in the same folder', async t => {
  const {runtime, state, watch} = setup(t)
  await watch()
  state.uids = [11]
  const client = runtime.getPool()
  const original = client.fetchByUids
  client.fetchByUids = async (...args) => {
    client.fetchByUids = original
    throw new Error('fixture unavailable')
  }
  const [first, next] = await Promise.allSettled([watch(), watch()])
  assert.equal(first.status, 'rejected')
  assert.equal(next.value.messages[0].uid, 11)
})

test('watch takes the oldest fresh slice from a large sparse index in bounded probes', async t => {
  const {state, watch} = setup(t)
  await watch()
  let probes = 0
  state.uids = new Proxy(Array.from({length:100000}, (_,i)=>200000-i*2), {
    get(target,key,receiver) {
      if (typeof key === 'string' && /^[0-9]+$/.test(key)) probes++
      return Reflect.get(target,key,receiver)
    }
  })
  assert.equal((await watch()).messages[0].uid,12)
  assert.ok(probes < 30, 'reads: ' + probes)
})
