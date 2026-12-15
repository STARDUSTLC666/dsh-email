import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmailRuntime } from '../lib/runtime.js'
import { buildEmailTools } from '../lib/tools.js'
import { DraftStore } from '../lib/draft-store.js'
import { EmailService } from '../lib/mail-service.js'
import { createSmtpPeer } from './helpers/smtp-peer.mjs'
import { simpleParser } from 'mailparser'
import {createServer} from 'node:net'

async function fixture(t, extra = {}, dependencies = {}) {
  const home = await mkdtemp(join(tmpdir(), 'task5a-entry-')), smtp = await createSmtpPeer(), store = new DraftStore(home)
  const approvals = [], config = { user: 'sender@example.invalid', password: 'synthetic', network: {mode:'direct'},
    imap: { host: '127.0.0.1', port: 19993, secure: false }, smtp: {host:'127.0.0.1',port:smtp.port,secure:false}, ...extra }
  const ctx = { settings: {}, effect: () => {}, logger: {warn(){}}, get: () => ({request:async request => { approvals.push(request); return 'allowed-once' }}) }
  const runtime = createEmailRuntime(ctx, config, settings => new EmailService(settings, dependencies), { store })
  const tools = buildEmailTools(runtime)
  t.after(async () => { runtime.dispose(); await smtp.close(); await rm(home,{recursive:true,force:true}) })
  async function gate(raw, name = 'email_send', next = async () => ({kind:'allow'})) {
    const exec = { name, arguments:raw, callId:'synthetic-invocation', agent:{session:{header:{cwd:home}}} }
    return runtime.broker.run(exec,next)
  }
  return {runtime,store,tools,smtp,home,approvals,gate}
}

test('email_send keeps raw args identity and persists one submitted receipt with SMTP Bcc hidden', async t => {
  const f=await fixture(t), args=Object.freeze({to:'visible@example.invalid',cc:'copy@example.invalid',bcc:'hidden@example.invalid',subject:'entrypoint fixture',text:'original',requestId:'10000000-0000-4000-8000-000000000001'})
  const tool=f.tools.find(x=>x.name==='email_send')
  assert.deepEqual(tool.parameters.properties.bcc,{type:'string',description:'Hidden recipients; included in the envelope and excluded from message headers'})
  assert.equal(tool.parameters.properties.requestId.type,'string')
  assert.deepEqual(await f.gate(args),{kind:'allow'})
  const result=await tool.execute(args)
  assert.equal(result.state,'submitted'); assert.equal(result.requestId,args.requestId)
  assert.match(result.response,/synthetic accepted/)
  assert.equal((await readFile(join(f.store.root,'drafts-v1.json'),'utf8')).includes('synthetic accepted'),false)
  assert.deepEqual(result.accepted,['visible@example.invalid','copy@example.invalid','hidden@example.invalid'])
  assert.equal(f.smtp.messages.length,1); assert.equal(/^bcc:/im.test(f.smtp.messages[0]),false)
  assert.deepEqual(await f.gate(args),{kind:'allow'})
  const duplicate=await tool.execute(args)
  assert.equal(duplicate.messageId,result.messageId); assert.equal(f.smtp.messages.length,1)
  assert.equal(duplicate.response,'')
  assert.equal(f.runtime.store,f.store)
})

test('downstream host denial and direct legacy service send never submit SMTP', async t => {
  const f=await fixture(t), args=Object.freeze({to:'visible@example.invalid',subject:'denied',text:'body'})
  const denied={kind:'deny',reason:'host fixture denied'}
  assert.equal(await f.gate(args,'email_send',async()=>denied),denied)
  await assert.rejects(()=>f.tools.find(x=>x.name==='email_send').execute(args),{code:'AUTHORIZATION_REQUIRED'})
  await assert.rejects(()=>f.runtime.getPool().send('default',args.to,args.subject,args.text,undefined,[]),{code:'AUTHORIZATION_REQUIRED'})
  assert.equal(f.smtp.messages.length,0)
})

test('an omitted requestId stays absent on frozen args and is allocated by broker', async t => {
  const f=await fixture(t), args=Object.freeze({to:'visible@example.invalid',subject:'separate UUID',text:'body'})
  await f.gate(args)
  const result=await f.tools.find(x=>x.name==='email_send').execute(args)
  assert.match(result.requestId,/^[a-f0-9-]{36}$/i); assert.equal(Object.hasOwn(args,'requestId'),false)
  assert.equal(result.state,'submitted'); assert.equal(f.smtp.messages.length,1)
})

test('prepared file bytes survive path deletion and emit through the final sink', async t => {
  const f=await fixture(t), file=join(f.home,'reviewed.txt'); await writeFile(file,'reviewed attachment')
  const args=Object.freeze({to:'visible@example.invalid',subject:'immutable file',text:'body',attachments:Object.freeze(['reviewed.txt'])})
  await f.gate(args)
  const context=f.runtime.broker.take(args), mail=await f.runtime.outgoing.prepare(args,context), permit=await f.runtime.outgoing.authorize(mail,context)
  await unlink(file)
  const result=await f.runtime.outgoing.submit(mail,permit)
  assert.equal(result.state,'submitted')
  const parsed=await simpleParser(f.smtp.messages[0]); assert.equal(parsed.attachments[0].content.toString(),'reviewed attachment')
})

test('AgentMail submission uses the bound requestId and rejects unknown Bcc before fetching', async t => {
  const requests=[], f=await fixture(t,{provider:'agentmail',user:'inbox@agentmail.to',password:'synthetic-api',imap:undefined,smtp:undefined},{fetch:async (url,init)=>{requests.push({url:String(url),init});return new Response(JSON.stringify({message_id:'api-bound-message'}),{status:200})}})
  const args=Object.freeze({to:'visible@example.invalid',subject:'API intent',text:'body',requestId:'10000000-0000-4000-8000-000000000010'})
  await f.gate(args); const result=await f.tools.find(x=>x.name==='email_send').execute(args)
  assert.equal(result.state,'submitted'); assert.equal(requests.length,1)
  assert.match(result.response,/提交/)
  assert.equal(requests[0].init.headers['Idempotency-Key'],args.requestId)
  assert.deepEqual(JSON.parse(requests[0].init.body).to,['visible@example.invalid'])
  await assert.rejects(()=>f.gate(Object.freeze({...args,bcc:'hidden@example.invalid',requestId:'10000000-0000-4000-8000-000000000011'})),{code:'BCC_UNSUPPORTED'})
  assert.equal(requests.length,1)
})

test('duplicate request across a runtime restart returns the same receipt without SMTP', async t => {
  const f=await fixture(t), args=Object.freeze({to:'visible@example.invalid',subject:'persistent UUID',text:'body',requestId:'10000000-0000-4000-8000-000000000020'})
  await f.gate(args); const sent=await f.tools.find(x=>x.name==='email_send').execute(args)
  const config={user:'sender@example.invalid',password:'synthetic',network:{mode:'direct'},imap:{host:'127.0.0.1',port:19993,secure:false},smtp:{host:'127.0.0.1',port:f.smtp.port,secure:false}}
  const next=createEmailRuntime({settings:{},effect:()=>{},get:()=>({request:async()=> 'allowed-once'})},config,settings=>new EmailService(settings),{store:new DraftStore(f.home)})
  t.after(()=>next.dispose())
  await next.broker.run({name:'email_send',arguments:args,agent:{session:{header:{cwd:f.home}}}},async()=>({kind:'allow'}))
  const result=await buildEmailTools(next).find(x=>x.name==='email_send').execute(args)
  assert.equal(result.state,'submitted'); assert.equal(result.messageId,sent.messageId);assert.equal(f.smtp.messages.length,1)
})


test('missing API acceptance receipt is uncertain and an identical retry never calls the API twice',async t=>{
 let calls=0;const f=await fixture(t,{provider:'agentmail',user:'inbox@agentmail.to',password:'synthetic-api',imap:undefined,smtp:undefined},{fetch:async()=>{calls++;return new Response('{}',{status:200})}})
 const args=Object.freeze({to:'visible@example.invalid',subject:'unknown receipt',text:'body',requestId:'10000000-0000-4000-8000-000000000030'})
 await f.gate(args);const first=await f.tools.find(x=>x.name==='email_send').execute(args)
 assert.equal(first.state,'uncertain');assert.equal(first.reason,'API_RECEIPT_MISSING')
 await f.gate(args);const second=await f.tools.find(x=>x.name==='email_send').execute(args)
 assert.equal(second.state,'uncertain');assert.equal(calls,1)
})

test('forged JSON context cannot invoke an embedded service or final SMTP/API sink',async t=>{
 const f=await fixture(t),service=f.runtime.getPool(),raw={to:'visible@example.invalid',subject:'forged',text:'body',source:'tool',confirmed:true}
 await assert.rejects(()=>service.sendIntent(raw,{}),{code:'AUTHORIZATION_REQUIRED'})
 await assert.rejects(()=>service.dispatchOutgoing('default',{},{}),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(f.smtp.messages.length,0)
})


test('embedded service uses the same authenticated coordinator and durable reservation',async t=>{
 const f=await fixture(t),raw=Object.freeze({to:'visible@example.invalid',subject:'embedded context',text:'body',requestId:'10000000-0000-4000-8000-000000000040'})
 await f.gate(raw);const context=f.runtime.broker.take(raw),first=await f.runtime.getPool().sendIntent(raw,context)
 assert.equal(first.state,'submitted');assert.equal(first.requestId,raw.requestId)
 await f.gate(raw);const again=await f.runtime.getPool().sendIntent(raw,f.runtime.broker.take(raw))
 assert.equal(again.receipt.messageId,first.receipt.messageId);assert.equal(f.smtp.messages.length,1)
})

test('capability observations reject stale identities and permit explicitly approved SMTP retries',async t=>{
 const f=await fixture(t),revision=f.runtime.identity('default').identityRevision
 f.runtime.observeCapability('default','stale','send','unavailable','SMTP_AUTH_REJECTED')
 assert.equal(f.runtime.capability('default').send.state,'unknown')
 f.runtime.observeCapability('default',revision,'receive','ready')
 f.runtime.observeCapability('default',revision,'send','unavailable','SMTP_AUTH_REJECTED')
 assert.equal(f.runtime.capability('default').receive.state,'ready');assert.equal(f.runtime.capability('default').send.state,'unavailable')
 assert.equal(f.runtime.capability('default').send.reason,'SMTP_AUTH_REJECTED')
 const raw=Object.freeze({to:'visible@example.invalid',subject:'retry after observed auth error',text:'body'})
 const send=f.tools.find(x=>x.name==='email_send')
 await assert.rejects(()=>send.execute(raw),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(f.smtp.messages.length,0)
 assert.deepEqual(await f.gate(raw),{kind:'allow'})
 assert.equal(f.approvals.length,1)
 assert.equal((await send.execute(raw)).state,'submitted')
 assert.equal(f.smtp.messages.length,1)
 f.runtime.resetCapability('default');assert.equal(f.runtime.capability('default').send.state,'unknown')
 assert.equal(JSON.stringify(f.runtime.networkFacts()).includes('synthetic'),false)
})


test('fresh Sent-copy failure detail stays transient and cannot trigger a duplicate SMTP send',async t=>{
 const f=await fixture(t,{saveSent:true}),server=createServer(socket=>{socket.on('error',()=>{});socket.end('* BYE synthetic Sent storage unavailable\r\n')})
 await new Promise(resolve=>server.listen(19993,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)))
 const raw=Object.freeze({to:'visible@example.invalid',subject:'separate Sent failure',text:'body',requestId:'10000000-0000-4000-8000-000000000050'})
 await f.gate(raw);const first=await f.tools.find(x=>x.name==='email_send').execute(raw)
 assert.equal(first.state,'submitted');assert.equal(first.sentCopy.status,'failed');assert.match(first.sentCopy.error,/SMTP/)
 const stored=await readFile(join(f.store.root,'drafts-v1.json'),'utf8');assert.equal(stored.includes(first.sentCopy.error),false)
 await f.gate(raw);const retry=await f.tools.find(x=>x.name==='email_send').execute(raw)
 assert.equal(retry.messageId,first.messageId);assert.deepEqual(retry.sentCopy,{status:'failed'});assert.equal(f.smtp.messages.length,1)
})


test('real host confirmation names all recipient fields and the active body and attachment paths',async t=>{
  const f=await fixture(t),outside=await mkdtemp(join(tmpdir(),'email-outside-disclosure-'))
  t.after(()=>rm(outside,{recursive:true,force:true}))
  const args=Object.freeze({to:'visible@example.invalid',cc:'copy@example.invalid',bcc:'hidden@example.invalid',subject:'Review named content',textFile:'body.txt',html:'<p>inline</p>',htmlFile:'unused.html',attachments:Object.freeze([join(outside,'report.pdf')])})
  assert.equal((await f.gate(args)).kind,'allow')
  const reason=f.approvals[0].reason
  for(const value of ['visible@example.invalid','copy@example.invalid','hidden@example.invalid','Review named content','body.txt','report.pdf'])assert.ok(reason.includes(value),value+' must be disclosed')
  assert.match(reason,/outside|工作区之外/i)
  assert.match(reason,/after|通过后/i)
  assert.equal(reason.includes('unused.html'),false)
  assert.equal(f.smtp.messages.length,0)
})
