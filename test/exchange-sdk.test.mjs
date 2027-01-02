import test from 'node:test'
import assert from 'node:assert/strict'
import { getFolders, getItems, findFolders, findItems } from '../lib/ews-sdk.js'
import { ExchangeOnlineGraph, GraphRequestError } from '../lib/exchange-online-graph.js'
import { graphMsal } from '../lib/graph-msal.js'

test('EWS templates preserve typed identifiers, MIME shape, escaping and pagination',()=>{
  const query=getFolders('A&B{{ids}}@example.invalid',[{distinguished:'inbox'},{id:'foo"bar'}])
  assert.match(query,/A&amp;B\{\{ids\}\}@example\.invalid/)
  assert.match(query,/Id="foo&quot;bar"/)
  assert.throws(()=>getFolders('u',[{distinguished:'constructor'}]))
  assert.match(findFolders('u',123),/PropertyTag="0x10F4"/)
  assert.match(getItems(['itemid123'],'message'),/<t:IncludeMimeContent>true/)
  const page=findItems('u',{id:'AQ+/'},27,38,[])
  assert.match(page,/MaxEntriesReturned="27" Offset="38"/)
  assert.doesNotMatch(page,/Restriction|\{\{/)
})

test('Graph SDK passes throttling and server errors back without replaying writes',async()=>{
  for(const status of [429,503]){
    let attempts=0
    const c=new ExchangeOnlineGraph(async()=>'fixture',true,'direct',async(url,init,proxy)=>{
      attempts++
      assert.equal(url.href,'https://graph.microsoft.com/v1.0/me/messages/a%2Fb/move')
      assert.equal(init.redirect,'error')
      assert.equal(proxy,'direct')
      assert.equal(init.method,'POST')
      return new Response(null,{status,headers:{'retry-after':'0'}})
    })
    await assert.rejects(c.move('a/b','inbox'),e=>e instanceof GraphRequestError && e.status===status)
    assert.equal(attempts,1)
  }
})

test('MSAL renews a v1 refresh token through the configured transport, preserving rotation and read-only scopes',async()=>{
  const cfg={user:'person@example.invalid',clientId:'00000000-0000-0000-0000-000000000002',proxy:'direct'}
  let calls=0
  const client=await graphMsal('work',cfg,false,async(url,init)=>{
    calls++
    assert.equal(new URL(url).pathname,'/organizations/oauth2/v2.0/token')
    const form=new URLSearchParams(init.body)
    assert.equal(form.get('grant_type'),'refresh_token')
    assert.equal(form.get('refresh_token'),'from-preview')
    assert.doesNotMatch(form.get('scope'),/Mail.Send|Mail.ReadWrite/)
    assert.equal(init.redirect,'error')
    return Response.json({access_token:'next-access',refresh_token:'rotated',token_type:'Bearer',scope:'Mail.Read User.Read',expires_in:3600})
  })
  assert.equal((await client.acquire({refresh:'from-preview'})).refresh_token,'rotated')
  assert.equal(calls,1)
})
