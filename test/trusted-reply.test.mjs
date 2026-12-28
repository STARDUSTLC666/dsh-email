import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createEmailRuntime} from '../lib/runtime.js'
import {DraftStore} from '../lib/draft-store.js'
import {createOutgoingTransport} from '../lib/outgoing-coordinator.js'
import {buildEmailTools} from '../lib/tools.js'
const policy={addresses:['alice@example.test'],skipApproval:true,denyAddresses:['blocked@example.test']}
function fixture(t,extra={}){
 const home=mkdtempSync(join(tmpdir(),'email-trusted-reply-'))
 let asks=0;const submissions=[],actual={to:'alice@example.test',cc:'',subject:'Re: review',text:'Pinned body',account:'work',reply:{uid:1,folder:'INBOX',uidValidity:7,mode:'reply'}},value={sendApproval:true,allowTrustedReply:true,trustedRecipientsYaml:JSON.stringify({work:policy}),...extra}
 const config={user:'self@example.test',password:'synthetic',imap:{host:'127.0.0.1'},smtp:{host:'127.0.0.1'}}
 const dispatch=createOutgoingTransport(async mail=>{submissions.push(mail);return {state:'submitted',accepted:mail.envelope.map(row=>row.address),rejected:[],receipt:{messageId:'mock'}}})
 const pool={prepareReply:async()=>structuredClone(actual),dispatchOutgoing:(_account,d,p,s)=>dispatch(d,p,s),startIdleSweep(){},dispose(){}}
 const ctx={settings:{register:()=>({get:()=>value}),describe:()=>[{ns:'dsh-email',user:value}]},effect(){},get:()=>({request:async()=>{asks++;return 'allowed-once'}})}
 const runtime=createEmailRuntime(ctx,{...config,accounts:{work:config},defaultAccount:'work'},()=>pool,{store:new DraftStore(home)})
 t.after(()=>{runtime.dispose();rmSync(home,{recursive:true,force:true})})
 const tool=buildEmailTools(runtime).find(t=>t.name==='email_reply'),args=Object.freeze({account:'work',uid:1,text:'Answer'}),exec={name:'email_reply',arguments:args,agent:{session:{header:{cwd:home}}}}
 return {args,exec,tool,run:(next=async()=>({kind:'allow'}))=>runtime.broker.run(exec,next),counts:()=>({asks,submissions}),actual,value,config,pool}
}
test('trusted reply is opt-in, checks every actual Cc and retains host permission decisions',async t=>{
 const off=fixture(t,{allowTrustedReply:false});await off.run();assert.equal(off.counts().asks,1)
 const trusted=fixture(t);await trusted.run();assert.equal(trusted.counts().asks,0)
 const cc=fixture(t);cc.actual.cc='stranger@example.test';await cc.run();assert.equal(cc.counts().asks,1)
 const blocked=fixture(t);blocked.actual.cc='blocked@example.test';await assert.rejects(blocked.run(),{code:'recipient-denied'});assert.equal(blocked.counts().submissions.length,0)
 const host=fixture(t);assert.deepEqual(await host.run(async()=>({kind:'deny',reason:'host permission'})),{kind:'deny',reason:'host permission'});assert.equal(host.counts().submissions.length,0)
})
test('trusted and manually approved replies submit the reviewed envelope and thread',async t=>{
 for(const extra of [{},{allowTrustedReply:false}]){
  const f=fixture(t,extra);await f.run();await f.tool.execute(f.args,f.exec)
  const sent=f.counts().submissions[0];assert.equal(sent.envelope[0].address,'alice@example.test');assert.equal(sent.text,'Pinned body');assert.equal(sent.reply.uidValidity,7)
 }
})
test('a changed original cannot replace a previously reviewed reply envelope',async t=>{
 const f=fixture(t);await f.run();f.actual.to='attacker@else.test';f.actual.text='Changed source'
 await assert.rejects(f.tool.execute(f.args,f.exec),{code:'AUTHORIZATION_REQUIRED'});assert.equal(f.counts().submissions.length,0)
})
test('account or policy changes invalidate a reply authorization before SMTP',async t=>{
 const f=fixture(t);await f.run();f.config.user='other@example.test'
 await assert.rejects(f.tool.execute(f.args,f.exec),{code:'AUTHORIZATION_REQUIRED'});assert.equal(f.counts().submissions.length,0)
 const p=fixture(t);await p.run();p.value.trustedRecipientsYaml='work: { denyDomains: [example.test] }'
 await assert.rejects(p.tool.execute(p.args,p.exec));assert.equal(p.counts().submissions.length,0)
})
