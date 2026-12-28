import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createEmailRuntime} from '../lib/runtime.js'
import {EmailService} from '../lib/mail-service.js'
import {buildEmailTools} from '../lib/tools.js'
import {DraftStore} from '../lib/draft-store.js'
import {graphOAuth,graphHttp} from '../lib/microsoft-graph.js'

import {graphLogin} from '../lib/exchange-online-login.js'

async function fixture(t,send=async()=>new Response(null,{status:202}),account){
 const home=await mkdtemp(join(tmpdir(),'graph-entry-')), store=new DraftStore(home), calls=[]
 const config=account??{provider:'outlook',user:'fixture@outlook.com',clientId:'fixture-app',sendTransport:'graph',network:{mode:'direct'}}
 const ctx={settings:{},effect(){},get:()=>({request:async()=> 'allowed-once'})}
 const runtime=createEmailRuntime(ctx,config,s=>new EmailService(s),{store})
 t.mock.method(graphOAuth,'token',async()=> 'synthetic-graph-token')
 graphHttp.fetch=async(url,init)=>{calls.push({url:String(url),init});return send(url,init)}
 t.after(async()=>{delete graphHttp.fetch;runtime.dispose();await rm(home,{recursive:true,force:true})})
 const args=Object.freeze({to:'visible@example.invalid',bcc:'hidden@example.invalid',subject:'Graph entry',text:'reviewed content',requestId:'10000000-0000-4000-8000-000000000073'})
 const gate=()=>runtime.broker.run({name:'email_send',arguments:args,agent:{session:{header:{cwd:home}}}},async()=>({kind:'allow'}))
 return {runtime,home,store,config,calls,args,gate,tool:buildEmailTools(runtime).find(x=>x.name==='email_send')}
}
test('Graph real tool consumes approval and reloads its 202 receipt without sending again',async t=>{
 const f=await fixture(t)
 await assert.rejects(f.tool.execute(f.args),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(f.calls.length,0)
 await f.gate()
 const out=await f.tool.execute(f.args)
 assert.equal(out.state,'submitted');assert.equal(out.messageId,'');assert.deepEqual(out.receipt.submission,{transport:'graph',status:202,recipients:['visible@example.invalid','hidden@example.invalid']})
 assert.equal(f.calls.length,1)
 const payload=JSON.parse(f.calls[0].init.body)
 assert.equal(payload.message.bccRecipients[0].emailAddress.address,'hidden@example.invalid')
 const stored=await new DraftStore(f.home).getOutgoing({accountIdentity:f.runtime.identity('default').accountIdentity,requestId:f.args.requestId})
 assert.equal(stored.state,'submitted');assert.equal(stored.receipt.submission.status,202)
 await f.gate();assert.equal((await f.tool.execute(f.args)).state,'submitted');assert.equal(f.calls.length,1)
})
test('Graph submission traces survive reload without inventing per-recipient acceptance',async t=>{
 const f=await fixture(t,async()=>new Response(null,{status:202,headers:{'request-id':'20000000-0000-4000-8000-000000000074','client-request-id':'10000000-0000-4000-8000-000000000073',date:'Fri, 11 Dec 2026 13:30:58 GMT'}}))
 await f.gate();const out=await f.tool.execute(f.args)
 assert.equal(out.state,'submitted');assert.deepEqual(out.accepted,[])
 assert.deepEqual(out.receipt.submission,{transport:'graph',status:202,recipients:['visible@example.invalid','hidden@example.invalid'],requestId:'20000000-0000-4000-8000-000000000074',clientRequestId:f.args.requestId,date:'2026-12-11T13:30:58.000Z'})
 const saved=await new DraftStore(f.home).getOutgoing({accountIdentity:f.runtime.identity('default').accountIdentity,requestId:f.args.requestId})
 assert.equal(saved.state,'submitted');assert.deepEqual(saved.accepted,[]);assert.deepEqual(saved.receipt.submission,out.receipt.submission)
 await f.gate();const again=await f.tool.execute(f.args)
 assert.deepEqual(again.receipt.submission,out.receipt.submission);assert.equal(f.calls.length,1)
})
test('Graph uncertain and explicit failure results survive the coordinator without duplicate POST',async t=>{
 for(const status of [403,503]){
  const f=await fixture(t,async()=>new Response(null,{status}))
  await f.gate();const out=await f.tool.execute(f.args)
  assert.equal(out.state,status===403?'failed':'uncertain')
  await f.gate();assert.equal((await f.tool.execute(f.args)).state,out.state)
  assert.equal(f.calls.length,1)
 }
})
test('settings changed during Graph token refresh block the final HTTP submission',async t=>{
 const f=await fixture(t)
 t.mock.method(graphOAuth,'token',async()=>{f.config.sendTransport='smtp';return 'fixture'})
 await f.gate()
 const out=await f.tool.execute(f.args)
 assert.equal(out.state,'blocked');assert.equal(f.calls.length,0)
})
test('accounts without a separate Graph login keep their existing identity for durable request deduplication',async t=>{
 const {createHash}=await import('node:crypto')
 const f=await fixture(t),cfg=f.runtime.getEffectiveSettings().accounts.get('default')
 const previous={account:'default',transport:cfg.transport??'imap',user:cfg.user,authUser:cfg.authUser,authKind:cfg.authKind,imap:cfg.imap,smtp:cfg.smtp,sendTransport:cfg.sendTransport??'smtp',apiBase:cfg.apiBase,clientId:cfg.clientId,oauthProvider:cfg.oauthProvider}
 const identity=createHash('sha256').update(JSON.stringify(previous)).digest('hex')
 assert.equal(f.runtime.identity('default').accountIdentity,identity)
})
test('changing the Microsoft login email invalidates a previously approved Graph snapshot',async t=>{
 const f=await fixture(t)
 await f.gate()
 const ctx=f.runtime.broker.take(f.args),mail=await f.runtime.outgoing.prepare(f.args,ctx),permit=await f.runtime.outgoing.authorize(mail,ctx)
 f.config.graphLoginUser='different@qq.com'
 const result=await f.runtime.outgoing.submit(mail,permit)
 assert.equal(result.state,'blocked');assert.equal(f.calls.length,0)
})
test('switching send transport invalidates a previously approved snapshot',async t=>{
 const f=await fixture(t)
 await f.gate()
 const ctx=f.runtime.broker.take(f.args),mail=await f.runtime.outgoing.prepare(f.args,ctx),permit=await f.runtime.outgoing.authorize(mail,ctx)
 f.config.sendTransport='smtp'
 const result=await f.runtime.outgoing.submit(mail,permit)
 assert.equal(result.state,'blocked');assert.equal(f.calls.length,0)
})

const preview = {provider:'exchange-graph',user:'preview@example.invalid',clientId:'00000000-0000-0000-0000-000000000001',network:{mode:'direct'}}
test('Exchange Online needs separate write consent, even with Outlook send authorization', async t=>{
 for (const account of [preview,{...preview,graphWrite:true,mailMode:'receive-only'}, {graphWrite:true,accounts:{default:preview}}]) {
  const f=await fixture(t,undefined,account)
  assert.equal(f.runtime.capability('default').send.state,'receive-only')
  await assert.rejects(f.gate(),{code:'ACCOUNT_CANNOT_SEND'})
  assert.equal(f.calls.length,0)
 }
})
test('Exchange Online uses the broker, its own authorized token, Bcc and a durable 202 receipt',async t=>{
 const f=await fixture(t,undefined,{...preview,graphWrite:true})
 const token=t.mock.method(graphLogin,'token',async()=> 'synthetic-exchange-token')
 await assert.rejects(f.tool.execute(f.args),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(token.mock.callCount(),0)
 await f.gate()
 const out=await f.tool.execute(f.args)
 assert.equal(out.state,'submitted')
 assert.deepEqual(out.accepted,[])
 assert.equal(out.receipt.submission.status,202)
 assert.equal(f.calls.length,1)
 const {url,init}=f.calls[0]
 assert.equal(url,'https://graph.microsoft.com/v1.0/me/sendMail')
 assert.equal(init.headers.authorization,'Bearer synthetic-exchange-token')
 assert.equal(JSON.parse(init.body).message.bccRecipients[0].emailAddress.address,'hidden@example.invalid')
 assert.equal(token.mock.calls[0].arguments[1].write,true)
 await f.gate()
 assert.equal((await f.tool.execute(f.args)).state,'submitted')
 assert.equal(f.calls.length,1)
})
test('Exchange Online revoking write consent during token refresh blocks submission', async t=>{
 const f=await fixture(t,undefined,{...preview,graphWrite:true})
 t.mock.method(graphLogin,'token',async()=>{f.config.graphWrite=false;return 'synthetic-exchange-token'})
 await f.gate()
 const out=await f.tool.execute(f.args)
 assert.equal(out.state,'blocked')
 assert.equal(f.calls.length,0)
})
