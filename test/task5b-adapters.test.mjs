import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EmailDraftBackend } from '../lib/draft-web.js'
import { DraftStore, draftFields } from '../lib/draft-store.js'
import { resolveEmailSettings } from '../lib/config.js'
import { attachDraftOutgoing, authenticatedDraftClient } from './draft-auth-fixture.mjs'
import { installScheduleApproval, scheduleTool } from '../lib/schedule-tool.js'

async function fixture(t) {
 const home=await mkdtemp(join(tmpdir(),'email-5b-'));t.after(()=>rm(home,{recursive:true,force:true}))
 const config={user:'sender@example.test',password:'synthetic',imap:{host:'127.0.0.1'},smtp:{host:'127.0.0.1'}}
 let sends=0
 const runtime={getEffectiveSettings:()=>resolveEmailSettings(config),getSettingsValue:()=>({}),getPool:()=>({sendPrepared:async()=>{sends++;return{account:'default',messageId:'fixture',accepted:['target@example.test'],rejected:[]}}})}
 const store=new DraftStore(home),backend=new EmailDraftBackend(runtime,{snapshot:async()=>({accounts:['default'],settings:{revision:0,value:{}}})},{store})
 const draft=await backend.create({to:'target@example.test',subject:'Reviewed fixture',text:'body'})
 return{backend,store,draft,sends:()=>sends}
}

test('a caller-provided confirmed flag and preview id never replace an authenticated Web carrier',async t=>{
 const f=await fixture(t)
 await assert.rejects(async()=>{
  const p=await f.backend.action({action:'preview',id:f.draft.id,revision:f.draft.revision})
  await f.backend.action({action:'send',id:f.draft.id,preview:p.id,confirmed:true})
 },{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(f.sends(),0)
 assert.equal((await f.store.get(f.draft.id)).state,'draft')
})

test('draft Bcc survives validation and persistence without inheriting any original hidden recipients',async t=>{
 const f=await fixture(t),fields=draftFields({to:'target@example.test',bcc:'hidden@example.test',subject:'Bcc',text:'Body'})
 assert.equal(fields.bcc,'hidden@example.test')
 const d=await f.store.create(fields)
 assert.equal((await new DraftStore(f.store.root+'/../..').get(d.id)).bcc,'hidden@example.test')
})

test('schedule allowed-once followed by a downstream host denial creates no executable grant',async t=>{
 const f=await fixture(t)
 f.backend.action=async input=>input.action==='preview'?{id:'preview',matching:{blocked:false},body:{text:'body'}}:{draft:{state:'scheduled'}}
 let gate,questions=0
 installScheduleApproval({on(_event,fn){gate=fn},get(){return{request:async()=>{questions++;return'allowed-once'}}}},f.backend)
 const args=Object.freeze({action:'schedule',id:f.draft.id,sendAt:new Date(Date.now()+120000).toISOString()}),exec={name:'email_schedule',arguments:args}
 assert.equal((await gate(exec,async()=>({kind:'deny',reason:'downstream host denied'}))).kind,'deny')
 await assert.rejects(scheduleTool(f.backend).execute(args,exec),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(questions,1)
 assert.equal(f.sends(),0)
 assert.equal((await f.store.get(f.draft.id)).state,'draft')
})

async function actual(t) {
 const f=await fixture(t),runtime=f.backend.runtime
 const config=runtime.getEffectiveSettings()
 runtime.getEffectiveSettings=()=>({...config,allowedDirectories:[f.store.root]})
 attachDraftOutgoing(runtime,f.store)
 return{...f,...authenticatedDraftClient(f.backend)}
}

test('authenticated Web preview and its one-use nonce submit through the same durable outgoing ledger',async t=>{
 const f=await actual(t),p=await f.client.action({action:'preview',id:f.draft.id,revision:1})
 assert.match(p.nonce,/^[0-9a-f-]{36}$/)
 const result=await f.client.action({action:'send',id:f.draft.id,preview:p.id,confirmed:true})
 assert.equal(result.draft.state,'sent');assert.equal(f.sends(),1)
 const record=await f.store.getOutgoing({accountIdentity:f.backend.runtime.outgoing.dependencies.identity('default').accountIdentity,requestId:p.requestId})
 assert.equal(record.state,'submitted')
 await assert.rejects(f.client.action({action:'send',id:f.draft.id,preview:p.id,nonce:p.nonce,confirmed:true}))
 assert.equal(f.sends(),1)
})

test('a preview nonce from another authenticated cookie cannot submit or consume the original session review',async t=>{
 const f=await actual(t),p=await f.client.action({action:'preview',id:f.draft.id,revision:1})
 const other=authenticatedDraftClient(f.backend,'fixture-owner-B')
 await assert.rejects(other.client.action({action:'send',id:f.draft.id,preview:p.id,nonce:p.nonce,confirmed:true}),{code:'AUTHORIZATION_REQUIRED'})
 assert.equal(f.sends(),0)
 await f.client.action({action:'send',id:f.draft.id,preview:p.id,nonce:p.nonce,confirmed:true})
 assert.equal(f.sends(),1)
})

test('a confirmed Web schedule submits once at its saved time through the same ledger',async t=>{
 const f=await actual(t),p=await f.client.action({action:'preview',id:f.draft.id,revision:1}),sendAt=new Date(Date.now()+60000).toISOString()
 const queued=await f.client.action({action:'schedule',id:f.draft.id,preview:p.id,confirmed:true,sendAt})
 assert.equal(queued.draft.state,'scheduled');assert.equal(f.sends(),0)
 f.backend.options.now=()=>Date.parse(sendAt)
 await f.backend.runScheduled();await f.backend.runScheduled()
 assert.equal(f.sends(),1);assert.equal((await f.store.get(f.draft.id)).state,'sent')
})
