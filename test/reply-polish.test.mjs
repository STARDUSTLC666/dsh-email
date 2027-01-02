import test from 'node:test'
import assert from 'node:assert/strict'
import {installReplyPolish,polishText} from '../lib/reply-polish.js'
import {EmailDraftBackend} from '../lib/draft-web.js'
import {authenticatedDraftClient} from './draft-auth-fixture.mjs'

function mockModel(stream) {
  return installReplyPolish({inject(_deps,ready){ready({
    agentDefaultModel:{currentSelection:()=>({model:'fixture',provider:'local'})},
    llm:{async prepareCall(config){return {config,stream}}}
  })}})
}

test('host stream combines deltas and final blocks without including reasoning or repeating text',async()=>{
 const edit=mockModel(async function* (req){
   assert.equal(req.model,'fixture')
   assert.deepEqual(req.messages,[{role:'user',content:[{type:'text',text:'Hi'}]}])
   assert.equal(req.tools,undefined)
   yield {type:'reasoning-delta',text:'private'}
   yield {type:'text-delta',index:1,text:'Hello'}
   yield {type:'block-end',index:1,block:{type:'text',text:'Hello!'}}
   yield {type:'finish',reason:{kind:'stop'}}
 })
 assert.equal(await edit('Hi'),'Hello!')
})
test('no fallback when missing model, cancelled, incomplete or unsafe responses',async()=>{
 for(const text of ['','  ', 'x'.repeat(12001),'text\n> old','On Monday wrote:\noriginal'])assert.throws(()=>polishText(text))
 await assert.rejects(installReplyPolish({})('Hello'),/default model/)
 const ctrl=new AbortController()
 const edit=mockModel(async function*(){ctrl.abort();yield {type:'text-delta',text:'partial'}})
 await assert.rejects(edit('input',ctrl.signal),/Cancelled/)
 for(const events of [[{type:'text-delta',text:'truncated'}],[{type:'tool-call-delta'}],[{type:'finish',reason:{kind:'error'}}]]) {
   await assert.rejects(mockModel(async function*(){yield*events})('input'),/Could not polish/)
 }
 await assert.rejects(mockModel(async function*(){throw Error('sensitive details')})('input'),err=>!err.message.includes('sensitive'))
})
test('owner confirmation and current editable reply required before any model call',async()=>{
 let count=0
 const draft={id:'example',revision:1,state:'draft',reply:{uid:4,mode:'reply'}}
 const api=new EmailDraftBackend({}, {}, {store:{get:async()=>draft},polish:async()=>{count++;return 'suggestion'}})
 const {client}=authenticatedDraftClient(api)
 const body={action:'polishReply',id:draft.id,text:'Hello',confirmed:true,revision:1}
 await assert.rejects(api.action(body))
 await assert.rejects(client.action({...body,confirmed:false}))
 await assert.rejects(client.action({...body,revision:2}))
 await assert.rejects(client.action({...body,text:'Hi\n> other'}))
 assert.equal(count,0)
 assert.deepEqual(await client.action(body),{text:'suggestion'})
 assert.equal(count,1)
})
