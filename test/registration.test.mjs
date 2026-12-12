import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, validateAttachmentPaths, MailError, EmailService } from '../lib/index.js'

function fakeCtx(scopeValue = {}) {
  const ctx = {
    approval: { request: async () => 'allowed-once' },
    get(name) { if (name === 'approval') return this.approval; return undefined },
    tools: { register(def) { this.defs.push(def) }, defs: [] },
    listeners: [],
    on(event, fn, opts) {
      if (event !== 'tools/pre-execute') { this.listeners.push({ event, fn, opts }); return }
      let chain = this.listeners.find(row => row.event === event)
      if (!chain) {
        const handlers = []
        chain = { event, opts, handlers, fn: async (exec, next) => {
          if (exec.arguments && typeof exec.arguments === 'object') Object.freeze(exec.arguments)
          const dispatch = index => index < handlers.length ? handlers[index](exec, () => dispatch(index + 1)) : next()
          return dispatch(0)
        } }
        this.listeners.push(chain)
      }
      if (opts?.prepend) chain.handlers.unshift(fn); else chain.handlers.push(fn)
    },
    effect(fn) { this.effects.push(fn()) },
    effects: [],
    inject() {},
    logger: { warn() {} },
    settings: {
      registered: [],
      describe: () => [{ ns: 'dsh-email', user: scopeValue }],
      register(ns, schema, opts) {
        this.registered.push({ ns, opts })
        const defaults = {
          provider: '', user: '', password: '', inboxFolder: 'INBOX', sendApproval: true,
          maxBodyChars: 20000, downloadDir: '',
          imap: { host: '', port: 993, secure: true },
          smtp: { host: '', port: 465, secure: true },
        }
        return {
          get: () => ({ ...defaults, ...scopeValue }),
          replace: async () => {},
        }
      },
      writable: true,
    },
  }
  return ctx
}

const QQ = { provider: 'qq', user: 'a@b.c', password: 'p' }

test('all tool schemas use the portable Harness supported keyword subset', () => {
  // The host rejects extra validation keywords instead of silently ignoring them.
  // See deepseek-harness/packages/core/tools/src/json-schema.ts.
  const supported = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'title', 'description', 'default', 'examples', '$comment', 'deprecated', 'readOnly', 'writeOnly'])
  const check = (schema, path) => {
    assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema), path)
    for (const key of Object.keys(schema)) assert.ok(supported.has(key), path + '.' + key + ' is not supported by Harness')
    for (const [key, value] of Object.entries(schema.properties ?? {})) check(value, path + '.properties.' + key)
    if (schema.items) check(schema.items, path + '.items')
    for (const [index, value] of (schema.oneOf ?? []).entries()) check(value, path + '.oneOf.' + index)
  }
  const ctx = fakeCtx()
  apply(ctx, {})
  assert.equal(ctx.tools.defs.length, 16)
  for (const tool of ctx.tools.defs) { check(tool.parameters, tool.name + '.parameters'); check(tool.output.schema, tool.name + '.output') }
})

test('every registered tool parameters value is a compiled JSON Schema (native wire contract)', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  for (const def of ctx.tools.defs) {
    assert.equal(def.parameters.type, 'object', def.name + ' parameters root must be type object')
    assert.ok(def.parameters.properties && typeof def.parameters.properties === 'object', def.name + ' must have properties')
    for (const [key, node] of Object.entries(def.parameters.properties)) {
      assert.ok(typeof node.type === 'string' || Array.isArray(node.oneOf) && node.oneOf.every(branch => typeof branch.type === 'string'), def.name + '.' + key + ' must declare a scalar type or native oneOf')
    }
  }
  const read = ctx.tools.defs.find(def => def.name === 'email_read')
  assert.deepEqual(read.parameters.required, ['uid'])
  const send = ctx.tools.defs.find(def => def.name === 'email_send')
  assert.deepEqual(send.parameters.properties.attachments.items, { type: 'string' })
})

test('apply registers the sixteen email tools even without config', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const names = ctx.tools.defs.map(def => def.name).sort()
  assert.deepEqual(names, ['email_attachment', 'email_draft', 'email_folder_create', 'email_folder_delete', 'email_folder_purge', 'email_folder_rename', 'email_folders', 'email_health', 'email_list', 'email_mark', 'email_read', 'email_reply', 'email_schedule', 'email_search', 'email_send', 'email_watch'])
})

test('every tool returns a config hint instead of throwing when unconfigured', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const list = ctx.tools.defs.find(def => def.name === 'email_list')
  await assert.rejects(() => list.execute({}), /邮件账号配置不完整/)
  const folders = ctx.tools.defs.find(def => def.name === 'email_folders')
  await assert.rejects(() => folders.execute({}), /邮件账号配置不完整/)
  const watch = ctx.tools.defs.find(def => def.name === 'email_watch')
  await assert.rejects(() => watch.execute({}), /邮件账号配置不完整/)
  const mark = ctx.tools.defs.find(def => def.name === 'email_mark')
  await assert.rejects(() => mark.execute({ uid: 1, action: 'read' }), /邮件账号配置不完整/)
})

test('execute validates args without touching the network', async () => {
  const ctx = fakeCtx()
  apply(ctx, QQ)
  const read = ctx.tools.defs.find(def => def.name === 'email_read')
  await assert.rejects(() => read.execute({ uid: -1 }), /uid 必须是正整数/)
  const search = ctx.tools.defs.find(def => def.name === 'email_search')
  await assert.rejects(() => search.execute({ query: '  ' }), /query 不能为空/)
  const attach = ctx.tools.defs.find(def => def.name === 'email_attachment')
  await assert.rejects(() => attach.execute({ uid: 0 }), /uid 必须是正整数/)
  const mark = ctx.tools.defs.find(def => def.name === 'email_mark')
  await assert.rejects(() => mark.execute({ uid: 0, action: 'read' }), /uid 必须是正整数/)
  await assert.rejects(() => mark.execute({ uid: 3, action: 'burn' }), /action 必须是/)
  await assert.rejects(() => mark.execute({ uid: 3, action: 'move' }), /toFolder/)
  await assert.rejects(() => mark.execute({ uid: 3, action: 'move', toFolder: '  ' }), /toFolder/)
  const reply = ctx.tools.defs.find(def => def.name === 'email_reply')
  await assert.rejects(() => reply.execute({ uid: 0, text: 'hi' }), /uid 必须是正整数/)
  await assert.rejects(() => reply.execute({ uid: 3, text: '   ' }), /text 或 html/)
  await assert.rejects(() => reply.execute({ uid: 3, text: 'hi', mode: 'broadcast' }), /mode 必须是/)
  await assert.rejects(() => reply.execute({ uid: 3, text: 'hi', mode: 'forward' }), /to 参数/)
})

test('email_send runs the approval round-trip with recipient, subject and attachment count', async () => {
  const ctx = fakeCtx()
  const seen = []
  ctx.approval.request = async (req) => { seen.push(req); return 'allowed-once' }
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  assert.ok(gate)
  assert.equal(gate.opts.prepend, true)
  const out = await gate.fn(
    { name: 'email_send', arguments: { to: 'boss@corp.com', subject: '周报', text: '正文', attachments: ['a.txt', 'b.txt'] } },
    async () => 'PASSED-THROUGH',
  )
  assert.equal(out, 'PASSED-THROUGH')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].toolName, 'email_send')
  for (const part of ['boss@corp.com', '周报', '附件 2 个', 'a.txt', 'b.txt']) assert.ok(seen[0].reason.includes(part))
})

test('other tools pass through the gate untouched', async () => {
  const ctx = fakeCtx()
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  for (const tool of ['email_list', 'email_attachment', 'email_folders', 'email_mark']) {
    const out = await gate.fn({ name: tool, arguments: {} }, async () => 'PASSED-THROUGH')
    assert.equal(out, 'PASSED-THROUGH')
  }
})

test('email_reply goes through the same approval gate with actual recipients and a mode-aware reason', async t => {
  t.mock.method(EmailService.prototype,'prepareReply',async(_a,_f,_uid,mode,_text,to)=>({account:'default',to:mode==='forward'?to:'sender@example.test',cc:'',subject:'fixture',text:'body',reply:{mode,uid:_uid,folder:'INBOX'}}))
  const ctx = fakeCtx()
  const seen = []
  ctx.approval.request = async (req) => { seen.push(req); return 'allowed-once' }
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const out = await gate.fn(
    { name: 'email_reply', arguments: { uid: 42, text: '收到', mode: 'forward', to: 'boss@corp.com' } },
    async () => 'PASSED-THROUGH',
  )
  assert.equal(out, 'PASSED-THROUGH')
  assert.equal(seen.length, 1)
  assert.match(seen[0].reason, /转发邮件.*账号 default.*boss@corp.com.*fixture/)
  const denied = await gate.fn(
    { name: 'email_reply', arguments: { uid: 7, text: 'x' } },
    async () => 'PASSED-THROUGH',
  )
  assert.equal(denied, 'PASSED-THROUGH') // default mode reply; second approval round-trip allowed it
})

test('sendApproval: false in the live settings skips the ask', async () => {
  const ctx = fakeCtx({ sendApproval: false })
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const out = await gate.fn({ name: 'email_send', arguments: { to: 'x@y.z', subject: 's', text: '正文' } }, async () => 'PASSED-THROUGH')
  assert.equal(out, 'PASSED-THROUGH')
})

test('an unconfigured account reports a setup hint before requesting confirmation', async () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  await assert.rejects(gate.fn({ name: 'email_send', arguments: { to: 'x@y.z', subject: 's', text: '正文' } }, async () => assert.fail('unconfigured send')), /邮件账号配置不完整/)
})

test('settings namespace is registered with the row config as base', () => {
  const ctx = fakeCtx()
  apply(ctx, QQ)
  const registration = ctx.settings.registered.find(r => r.ns === 'dsh-email')
  assert.ok(registration)
  assert.equal(registration.opts.applies, 'live')
  assert.equal(registration.opts.base.user, 'a@b.c')
})

test('configured accounts can come from the live settings value instead of the row', () => {
  const ctx = fakeCtx({ provider: 'qq', user: 'from@settings.com', password: 's', sendApproval: true })
  apply(ctx, {}) // row config empty; apply-time nudge must not throw
  const list = ctx.tools.defs.find(def => def.name === 'email_list')
  assert.ok(list) // getPool built from the live value without throwing
})

test('validateAttachmentPaths stats files and enforces the total cap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-email-test-'))
  try {
    await writeFile(join(dir, 'a.txt'), 'hello')
    await writeFile(join(dir, 'b.bin'), Buffer.alloc(100))
    const ok = await validateAttachmentPaths([join(dir, 'a.txt'), join(dir, 'b.bin')], 1000)
    assert.equal(ok.length, 2)
    await assert.rejects(
      () => validateAttachmentPaths([join(dir, 'a.txt'), join(dir, 'b.bin')], 10),
      err => err instanceof MailError && /总大小超过上限/.test(err.message),
    )
    await assert.rejects(
      () => validateAttachmentPaths([join(dir, 'missing.txt')], 1000),
      err => err instanceof MailError && /不存在或不可读/.test(err.message),
    )
      await assert.rejects(
        () => validateAttachmentPaths([42], 1000),
        err => err instanceof MailError && /附件路径无效/.test(err.message),
      )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('approval "rejected" denies with an actionable message covering Full Access', async () => {
  const ctx = fakeCtx()
  ctx.approval.request = async () => 'rejected'
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const decision = await gate.fn(
    { name: 'email_send', arguments: { to: 'boss@corp.com', subject: 's', text: '正文' } },
    async () => 'PASSED-THROUGH',
  )
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /Full Access/)
  assert.match(decision.reason, /草稿页.*手动发送/)
})

test('reply denial explains the default-off trusted reply switch and offers Drafts', async t => {
  t.mock.method(EmailService.prototype,'prepareReply',async()=>({account:'default',to:'sender@example.test',cc:'',subject:'fixture',text:'body'}))
  const ctx = fakeCtx()
  ctx.approval.request = async () => 'rejected'
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const decision = await gate.fn({ name: 'email_reply', arguments: { uid: 1, text: 'fixture reply' } }, async () => assert.fail('must stay denied'))
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /可信回复免审默认关闭/)
  assert.match(decision.reason, /草稿页/)
})

test('approval "allowed-once" proceeds to the tool', async () => {
  const ctx = fakeCtx()
  ctx.approval.request = async () => 'allowed-once'
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const out = await gate.fn({ name: 'email_send', arguments: { to: 'x@y.z', subject: 's', text: '正文' } }, async () => 'PASSED-THROUGH')
  assert.equal(out, 'PASSED-THROUGH')
})

test('sendApproval: false bypasses the approval round-trip entirely', async () => {
  const ctx = fakeCtx({ sendApproval: false })
  ctx.approval.request = async () => { throw new Error('must not be called') }
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const out = await gate.fn({ name: 'email_send', arguments: { to: 'x@y.z', subject: 's', text: '正文' } }, async () => 'PASSED-THROUGH')
  assert.equal(out, 'PASSED-THROUGH')
})

test('no approval channel denies with the headless hint', async () => {
  const ctx = fakeCtx()
  ctx.approval = undefined
  apply(ctx, QQ)
  const gate = ctx.listeners.find(l => l.event === 'tools/pre-execute')
  const decision = await gate.fn({ name: 'email_send', arguments: { to: 'x@y.z', subject: 's', text: '正文' } }, async () => 'PASSED-THROUGH')
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /headless|审批通道/)
})


test('all sixteen public tools declare finite timeouts', () => {
  const ctx = fakeCtx()
  apply(ctx, {})
  const readmeTools = ['email_draft', 'email_list', 'email_read', 'email_search', 'email_send', 'email_schedule', 'email_folder_create', 'email_folder_delete', 'email_folder_purge', 'email_folder_rename', 'email_folders', 'email_attachment', 'email_health', 'email_watch', 'email_mark', 'email_reply']
  assert.deepEqual(ctx.tools.defs.map(def => def.name).sort(), [...readmeTools].sort())
  const slow = new Set(['email_search', 'email_watch', 'email_folder_purge'])
  for (const def of ctx.tools.defs) {
    assert.ok(Number.isFinite(def.timeoutMs) && def.timeoutMs > 0, def.name + ' 必须声明有限正数 timeoutMs')
    assert.equal(def.timeoutMs, slow.has(def.name) ? 120000 : 60000, def.name + ' 的 timeoutMs 与工具预算一致')
  }
})
