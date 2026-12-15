import { createHash } from 'node:crypto'
import { OutgoingCoordinator } from '../lib/outgoing-coordinator.js'
import { takeOutgoingSendPermit } from '../lib/approval.js'
import { installEmailDrafts, EMAIL_DRAFT_ROUTE } from '../lib/draft-web.js'

export function attachDraftOutgoing(runtime,store) {
 const identity=account=>{const cfg=runtime.getEffectiveSettings().accounts.get(account),revision=createHash('sha256').update(JSON.stringify({account,cfg})).digest('hex');return{accountIdentity:revision,identityRevision:revision}}
 runtime.store=store
 runtime.outgoing=new OutgoingCoordinator({store,settings:()=>runtime.getEffectiveSettings(),identity,
  policyRevision:()=>createHash('sha256').update(JSON.stringify(runtime.getSettingsValue())).digest('hex'),
  capability:account=>({identityRevision:identity(account).identityRevision,receive:{state:'unknown'},send:{state:'unknown',source:'config'},bcc:'supported'}),
  dispatch:async(dispatch,permit,signal)=>{
   const pool=runtime.getPool()
   if(typeof pool.dispatchOutgoing==='function')return pool.dispatchOutgoing(runtime.getEffectiveSettings().defaultAccount,dispatch,permit,signal)
   const message=await takeOutgoingSendPermit(permit,dispatch,signal)
   const to=message.envelope.filter(r=>r.field==='to').map(r=>r.address).join(', '),cc=message.envelope.filter(r=>r.field==='cc').map(r=>r.address).join(', ')
   const receipt=await pool.sendPrepared(message.account,to,message.subject,message.text,cc,message.attachments,signal,message.reply,message.html)
   return{state:'submitted',accepted:receipt.accepted||[],rejected:receipt.rejected||[],receipt:{messageId:receipt.messageId,sentCopy:receipt.sentCopy}}
  }})
 return runtime
}

export function authenticatedDraftClient(backend,cookie='fixture-owner-A') {
 let continuation
 const routes=[]
 const host={on(event,fn){if(event==='connection/request')continuation=fn},effect(){},connection:{fetch:{register(route){routes.push(route)}}}}
 installEmailDrafts({inject(_names,callback){callback(host)}},backend)
 const nonces=new Map()
 const run=operation=>continuation({url:EMAIL_DRAFT_ROUTE,headers:{cookie}},null,operation)
 const client=new Proxy(backend,{get(target,key){
  if(key==='action')return async(body,signal)=>run(async()=>{
   const input=body&&['send','schedule'].includes(body.action)&&!Object.hasOwn(body,'nonce')?{...body,nonce:nonces.get(body.preview)}:body
   const result=await target.action(input,signal)
   if(body?.action==='preview'&&result?.id)nonces.set(result.id,result.nonce)
   return result
  })
  if(key==='fetch')return request=>run(()=>target.fetch(request))
  const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value
 }})
 return{client,run,raw:backend,routes}
}
