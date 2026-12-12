import { after } from 'node:test'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DraftStore } from '../lib/draft-store.js'
import { OutgoingCoordinator, createOutgoingTransport } from '../lib/outgoing-coordinator.js'
import { createMailInvocationBroker, readPreparedMail } from '../lib/approval.js'
import { resolveEmailSettings } from '../lib/config.js'
import { buildReplyMessage, replyCc } from '../lib/mail-client.js'
import { parseRecipientPolicies } from '../lib/recipient-policy.js'

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const homes=new Set()
after(async()=>{await Promise.all([...homes].map(path=>rm(path,{recursive:true,force:true})))})

// Only the fixture host grants approval. The production broker, file reader,
// durable reservation and SMTP/API dispatch are always exercised unchanged.
export function authenticatedClient(client,{settings=client.settings,workspace,approval=async()=> 'allowed-once'}={}) {
 let contextPromise
 const setup=()=>contextPromise??=(async()=>{
  const home=await mkdtemp(join(tmpdir(),'email-authorized-test-'));homes.add(home)
  const store=new DraftStore(home), receipts=new Map(), errors=new Map()
  const identity=account=>({accountIdentity:digest({account,user:settings.accounts.get(account)?.user}),identityRevision:digest({account,config:settings.accounts.get(account)})})
  let coordinator
  coordinator=new OutgoingCoordinator({store,settings:()=>settings,identity,policyRevision:()=>digest({settings:{...settings,accounts:[...settings.accounts],recipientPolicies:[...(settings.recipientPolicies??[])]}}),
   capability:account=>({identityRevision:identity(account).identityRevision,receive:{state:'unknown'},send:{state:settings.accounts.get(account)?.mailMode==='receive-only'?'receive-only':'unknown'},bcc:settings.accounts.get(account)?.transport==='agentmail'?'unknown':'supported'}),
   dispatch:async(dispatch,permit,signal)=>{
    const account=readPreparedMail(currentMail.get(permit)).snapshot.account
    try {
     const capture=receipt=>receipts.set(permit,receipt)
     return client.constructor.name==='EmailPool'?await client.dispatchOutgoing(account,dispatch,permit,signal,undefined,capture):await client.dispatchOutgoing(account,dispatch,permit,signal,capture)
    }catch(error){errors.set(permit,error);throw error}
   }})
  const broker=createMailInvocationBroker({get:()=>({request:approval})},exec=>coordinator.plan(exec.arguments,exec.agent?.session?.header?.cwd))
  return{home,store,coordinator,broker,receipts,errors}
 })()
 const currentMail=new WeakMap()
 const submit=async(raw,signal)=>{
  Object.freeze(raw)
  signal?.throwIfAborted()
  const f=await setup(), cwd=workspace??(raw.attachments?.length?dirname(raw.attachments[0]):f.home)
  const gate=await f.broker.run({name:'email_send',arguments:raw,signal,agent:{session:{header:{cwd}}}},async()=>({kind:'allow'}))
  if(gate.kind!=='allow')throw Object.assign(new Error(gate.reason),{code:'AUTHORIZATION_REQUIRED'})
  const invocation=f.broker.take(raw),mail=await f.coordinator.prepare(raw,invocation,signal),permit=await f.coordinator.authorize(mail,invocation)
  currentMail.set(permit,mail)
  const outcome=await f.coordinator.submit(mail,permit,signal), failure=f.errors.get(permit)
  if(failure)throw failure
  if(!outcome.receipt)throw Object.assign(new Error(outcome.reason||outcome.state),{code:outcome.reason||outcome.state})
  return{...outcome.receipt,...f.receipts.get(permit),accepted:outcome.accepted,rejected:outcome.rejected,requestId:outcome.requestId,state:outcome.state}
 }
 const prepareReply=async(account,folder,uid,mode,text,to,cc,signal,options)=>{
  if(typeof client.prepareReply==='function')return client.prepareReply(account,folder,uid,mode,text,to,cc,signal,options)
  account=account||settings.defaultAccount
  const cfg=settings.accounts.get(account),original=await client.read(account,uid,folder,signal,{markRead:false})
  const built=buildReplyMessage(original,mode,[cfg.user,cfg.authUser],text,to,options)
  return{...built,account,cc:replyCc(built,cc),reply:{uid,folder:original.folder||folder,...(original.uidValidity?{uidValidity:original.uidValidity}:{}),mode}}
 }
 return new Proxy(client,{get(target,key){
  if(key==='send')return async(account,to,subject,text,cc,attachments=[],signal,eighth,ninth)=>{
   const api=target.constructor.name==='AgentMailClient',f=await setup(),paths=[]
   for(const item of attachments){if(typeof item==='string')paths.push(item);else{const path=join(f.home,randomUUID()+'-'+basename(item.filename));await writeFile(path,item.content);paths.push(path)}}
   return submit({account:account||settings.defaultAccount,to,subject,text,cc,attachments:paths,html:api?ninth:eighth,...(api&&eighth?{reply:eighth}:{})},signal)
  }
  if(key==='sendPrepared')return async(account,to,subject,text,cc,attachments=[],signal,reply,_pop3,html)=>{
   const f=await setup(),paths=[]
   for(const item of attachments){if(typeof item==='string')paths.push(item);else{const directory=join(f.home,randomUUID());await mkdir(directory);const path=join(directory,basename(item.filename));await writeFile(path,item.content);paths.push(path)}}
   return submit({account:account||settings.defaultAccount,to,subject,text,cc,attachments:paths,reply,html},signal)
  }
  if(key==='reply')return async(account,folder,uid,mode,text,to,cc,signal,options={})=>{
   const built=await prepareReply(account,folder,uid,mode,text,to,cc,signal,options),receipt=await submit({...built,attachments:[]},signal)
   return{...receipt,mode,originalUid:uid,to:built.to.split(/, */),cc:built.cc,subject:built.subject}
  }
  const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value
 }})
}

export function authenticatedMockTools(runtime,definitions,{workspace,approval=async()=> 'allowed-once'}={}) {
 let ready
 const init=()=>ready??=(async()=>{
  const home=await mkdtemp(join(tmpdir(),'email-tool-test-'));homes.add(home)
  const originalSettings=runtime.getEffectiveSettings.bind(runtime), originalPool=runtime.getPool.bind(runtime)
  const settings=()=>{const old=originalSettings();return old.accounts?.size?{...resolveEmailSettings({user:'fixture@example.invalid',password:'synthetic',imap:{host:'127.0.0.1'},smtp:{host:'127.0.0.1'}}),...old}:resolveEmailSettings({user:'fixture@example.invalid',password:'synthetic',imap:{host:'127.0.0.1'},smtp:{host:'127.0.0.1'}})}
  const identity=account=>({accountIdentity:digest({account,user:settings().accounts.get(account)?.user}),identityRevision:digest({account,cfg:settings().accounts.get(account)})})
  const current=()=>{const s=settings(),v=runtime.getSettingsValue?.()||{};return{...s,recipientPolicies:parseRecipientPolicies(v.trustedRecipientsYaml),allowTrustedReply:v.allowTrustedReply,sendApproval:v.sendApproval}}
  runtime.outgoing=new OutgoingCoordinator({store:new DraftStore(home),settings:current,identity,policyRevision:()=>digest(runtime.getSettingsValue?.()||{}),
   capability:account=>({identityRevision:identity(account).identityRevision,receive:{state:'unknown'},send:{state:'unknown'},bcc:'supported'}),
   resolveIntent:async raw=>raw.uid===undefined?raw:{...raw,...await originalPool().prepareReply(raw.account,raw.folder||'',raw.uid,raw.mode||'reply',raw.text||'',raw.to||'',raw.cc,undefined,{html:raw.html})},
   dispatch:createOutgoingTransport(async(message,signal)=>{
    const pool=originalPool(),to=message.envelope.filter(r=>r.field==='to').map(r=>r.address).join(', '),cc=message.envelope.filter(r=>r.field==='cc').map(r=>r.address).join(', ')
    const call=typeof pool.sendPrepared==='function'?pool.sendPrepared:pool.send
    const receipt=await call.call(pool,message.account,to,message.subject,message.text,cc,message.attachments,signal,message.reply||message.html,message.html)
    return{state:'submitted',accepted:receipt.accepted||[],rejected:receipt.rejected||[],receipt:{messageId:receipt.messageId||'fixture'}}
   })})
  runtime.broker=createMailInvocationBroker({get:()=>({request:approval})},exec=>runtime.outgoing.plan(exec.arguments,exec.agent?.session?.header?.cwd??workspace??home))
 })()
 return definitions.map(def=>!['email_send','email_reply'].includes(def.name)?def:{...def,execute:async(raw,exec={})=>{await init();Object.freeze(raw);exec.signal?.throwIfAborted();const gate=await runtime.broker.run({...exec,name:def.name,arguments:raw},async()=>({kind:'allow'}));if(gate.kind!=='allow')throw new Error(gate.reason);return def.execute(raw,exec)}})
}
