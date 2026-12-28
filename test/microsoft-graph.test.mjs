import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveEmailSettings } from '../lib/config.js'
import { GraphOAuth, sendGraphMessage, GRAPH_SCOPES } from '../lib/microsoft-graph.js'

const cfg = { user: 'fixture@outlook.com', clientId: 'fixture-client', network: { account: { mode: 'direct' } } }
const json = (value, status=200) => new Response(JSON.stringify(value), { status, headers: {'content-type':'application/json'} })
const mail = { account: 'outlook', requestId:'12345678-1234-4234-9234-123456789abc', subject:'测试', text:'hello', html:'<p>hello</p>', envelope:[{field:'to',address:'to@example.invalid',name:'Reader'},{field:'cc',address:'cc@example.invalid'},{field:'bcc',address:'hidden@example.invalid'}], attachments:[{filename:'note.txt',content:Buffer.from('reviewed bytes')}] }
function authFixture(handler) {
 let store={version:1,accounts:{}}
 const auth=new GraphOAuth({read:()=>structuredClone(store),write:value=>{store=structuredClone(value)},fetch:handler})
 return {auth,store:()=>store}
}
test('Graph is opt-in and rejects non-Microsoft/password configurations',()=>{
 const base={provider:'outlook',user:cfg.user,clientId:cfg.clientId}
 assert.equal(resolveEmailSettings(base).accounts.get('default').sendTransport,'smtp')
 assert.equal(resolveEmailSettings({...base,sendTransport:'graph'}).accounts.get('default').sendTransport,'graph')
 assert.throws(()=>resolveEmailSettings({...base,sendTransport:'graph',authKind:'password',password:'fixture'}),/Graph/)
 assert.throws(()=>resolveEmailSettings({...base,sendTransport:'graph',oauthProvider:'google'}),/Graph/)
 assert.equal(resolveEmailSettings({authKind:'password',accounts:{a:{...base,authKind:'oauth2',sendTransport:'graph'}}}).accounts.get('a').sendTransport,'graph')
 assert.throws(()=>resolveEmailSettings({provider:'gmail',user:'x@gmail.com',password:'fixture',sendTransport:'graph'}),/Graph/)
})
test('Graph accepts Microsoft production device URLs and rejects lookalike origins',async()=>{
 for(const url of ['https://login.microsoft.com/device','https://microsoft.com/devicelogin','https://www.microsoft.com/link']){
  const f=authFixture(async()=>json({device_code:'d',user_code:'C',verification_uri:url,expires_in:900,interval:5}))
  assert.equal((await f.auth.start('a',cfg)).url,url)
 }
 for(const url of ['https://login.microsoft.com.evil.invalid/device','https://login.microsoft.com@evil.invalid/device','http://login.microsoft.com/device','https://login.microsoft.com:444/device']){
  const f=authFixture(async()=>json({device_code:'d',user_code:'C',verification_uri:url,expires_in:900,interval:5}))
  await assert.rejects(f.auth.start('a',cfg),{code:'GRAPH_LOGIN_RESPONSE'})
 }
})
test('Graph device consent verifies mailbox and stores its own scoped token',async()=>{
 const calls=[]
 const f=authFixture(async(url,init)=>{
  calls.push([String(url),init])
  if(String(url).endsWith('/devicecode')) return json({device_code:'device',user_code:'CODE',verification_uri:'https://microsoft.com/devicelogin',interval:1,expires_in:900})
  if(String(url).endsWith('/token')) return json({access_token:'graph-fixture',refresh_token:'refresh-fixture',scope:'User.Read Mail.Send',expires_in:3600})
  return json({mail:cfg.user,userPrincipalName:cfg.user})
 })
 const start=await f.auth.start('outlook',cfg)
 assert.equal(start.code,'CODE')
 assert.deepEqual(await f.auth.poll('outlook',cfg),{status:'ok',user:cfg.user})
 assert.equal(f.auth.state('outlook',cfg),'logged-in')
 assert.equal(f.auth.state('outlook',{...cfg,clientId:'other'}),'none')
 assert.equal(f.store().accounts.outlook.accessToken,'graph-fixture')
 assert.equal(new URLSearchParams(calls[0][1].body).get('scope').includes('https://graph.microsoft.com/Mail.Send'),true)
 assert.equal(GRAPH_SCOPES.includes('https://outlook.office.com/SMTP.Send'),false)
})
test('external Microsoft login binds Graph consent independently from the Outlook sender',async()=>{
 const external={...cfg,graphLoginUser:' login@qq.com '}
 const f=authFixture(async url=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}):String(url).endsWith('/token')?json({access_token:'graph-external',refresh_token:'refresh-external',scope:'User.Read Mail.Send',expires_in:3600}):json({mail:'LOGIN@qq.com',userPrincipalName:'LOGIN@qq.com'}))
 await f.auth.start('a',external)
 assert.deepEqual(await f.auth.poll('a',external),{status:'ok',user:'fixture@outlook.com'})
 assert.equal(await f.auth.token('a',external),'graph-external')
 for(const changed of [{...cfg},{...external,graphLoginUser:'other@qq.com'},{...external,user:'other@outlook.com'}]) {
  assert.equal(f.auth.state('a',changed),'none')
  await assert.rejects(f.auth.token('a',changed),{code:'GRAPH_LOGIN_REQUIRED'})
 }
 let sent
 const out=await sendGraphMessage('a',external,mail,{},undefined,{token:(n,c)=>f.auth.token(n,c),fetch:async(_,init)=>{sent=JSON.parse(init.body);return new Response(null,{status:202})}})
 assert.equal(out.state,'submitted');assert.equal(sent.message.from.emailAddress.address,'fixture@outlook.com')
})
test('explicit Graph login never accepts a different identity even if it matches the sender',async()=>{
 const f=authFixture(async url=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}):String(url).endsWith('/token')?json({access_token:'a',refresh_token:'r',scope:'User.Read Mail.Send',expires_in:3600}):json({mail:cfg.user,userPrincipalName:cfg.user}))
 const external={...cfg,graphLoginUser:'login@qq.com'}
 await f.auth.start('a',external)
 await assert.rejects(f.auth.poll('a',external),error=>{assert.equal(error.code,'GRAPH_IDENTITY_UNCONFIRMED');assert.match(error.message,/login@qq.com/);return true})
 assert.deepEqual(f.store().accounts,{})
})
test('external Graph identity survives refresh rotation and rejects malformed config',async()=>{
 const external={...cfg,graphLoginUser:'login@qq.com'}
 let store={version:1,accounts:{a:{...external,accessToken:'old',refreshToken:'old-refresh',expiresAt:0}}}
 const auth=new GraphOAuth({read:()=>structuredClone(store),write:s=>{store=s},fetch:async()=>json({access_token:'new',refresh_token:'rotated',expires_in:3600,scope:'User.Read Mail.Send'})})
 assert.equal(await auth.token('a',external),'new');assert.equal(auth.state('a',cfg),'none')
 for(const graphLoginUser of ['bad','two@example.test\nother@example.test',3])assert.throws(()=>resolveEmailSettings({provider:'outlook',user:cfg.user,sendTransport:'graph',graphLoginUser}),/graphLoginUser|登录邮箱/)
 const resolved=resolveEmailSettings({provider:'outlook',user:cfg.user,graphLoginUser:' login@qq.com '}).accounts.get('default')
 assert.equal(resolved.graphLoginUser,'login@qq.com');assert.equal(resolved.user,cfg.user);assert.equal(resolved.authUser,cfg.user)
})

test('missing grant or wrong mailbox never creates a usable Graph login',async()=>{
 for(const wrong of ['grant','mailbox']){
  const f=authFixture(async(url)=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://microsoft.com/devicelogin',interval:1,expires_in:900}):String(url).endsWith('/token')?json({access_token:'a',refresh_token:'r',scope:wrong==='grant'?'User.Read':'User.Read Mail.Send',expires_in:3600}):json({mail:'other@outlook.com'}))
  await f.auth.start('a',cfg)
  await assert.rejects(f.auth.poll('a',cfg))
  assert.equal(f.auth.state('a',cfg),'none')
  assert.equal(f.store().accounts.a,undefined)
 }
})
test('Graph identity failures explain missing fields and unconfirmed addresses without saving credentials',async()=>{
 for(const [identity,code,shown] of [
  [{mail:null,userPrincipalName:null},'GRAPH_IDENTITY_INCOMPLETE',['Graph mail：(空)','Graph userPrincipalName：(空)']],
  [{userPrincipalName:'opaque@outlook.com'},'GRAPH_IDENTITY_INCOMPLETE',['Graph mail：(缺失)','opaque@outlook.com']],
  [{mail:'primary@outlook.com',userPrincipalName:'principal@outlook.com'},'GRAPH_IDENTITY_UNCONFIRMED',['primary@outlook.com','principal@outlook.com']],
 ]){
  const f=authFixture(async url=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}):String(url).endsWith('/token')?json({access_token:'private-access-fixture',refresh_token:'private-refresh-fixture',scope:'User.Read Mail.Send',expires_in:3600}):json({...identity,privateField:'private-profile-fixture'}))
  await f.auth.start('a',cfg)
  await assert.rejects(f.auth.poll('a',cfg),error=>{
   assert.equal(error.code,code)
   for(const value of [cfg.user,...shown]) assert.ok(error.message.includes(value),error.message)
   assert.doesNotMatch(error.message,/private-access-fixture|private-refresh-fixture|private-profile-fixture/)
   return true
  })
  assert.equal(f.auth.state('a',cfg),'none');assert.deepEqual(f.store().accounts,{})
 }
})
test('Graph identity diagnostics bound and redact field text and reject malformed profiles',async()=>{
 for(const [identity,code] of [
  [{mail:'Bearer private-access-fixture\r\n'+ 'x'.repeat(2000),userPrincipalName:'other@outlook.com'},'GRAPH_IDENTITY_UNCONFIRMED'],
  [null,'GRAPH_IDENTITY_RESPONSE'],[[],'GRAPH_IDENTITY_RESPONSE']
 ]){
  const f=authFixture(async url=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://login.microsoft.com/device'}):String(url).endsWith('/token')?json({access_token:'private-access-fixture',refresh_token:'private-refresh-fixture',scope:'User.Read Mail.Send',expires_in:3600}):json(identity))
  await f.auth.start('a',cfg)
  await assert.rejects(f.auth.poll('a',cfg),error=>{
   assert.equal(error.code,code);assert.ok(error.message.length<1300)
   assert.doesNotMatch(error.message,/private-access-fixture|private-refresh-fixture|[\r\n]/)
   return true
  })
  assert.deepEqual(f.store().accounts,{})
 }
})
test('changed account and cancelled flows do not persist late credentials',async()=>{
 const f=authFixture(async()=>json({device_code:'d',user_code:'C',verification_uri:'https://microsoft.com/devicelogin',interval:1,expires_in:900}))
 await f.auth.start('a',cfg)
 await assert.rejects(f.auth.poll('a',{...cfg,clientId:'changed'}))
 f.auth.cancel('a')
 await assert.rejects(f.auth.poll('a',cfg))
 assert.deepEqual(f.store().accounts,{})
})
test('Graph sends reviewed bytes with structured Bcc and a submission-only receipt',async()=>{
 let posted
 const out=await sendGraphMessage('outlook',cfg,mail,{},undefined,{token:async()=> 'fixture-token',fetch:async(url,init)=>{assert.equal(String(url),'https://graph.microsoft.com/v1.0/me/sendMail');assert.equal(init.redirect,'error');posted=JSON.parse(init.body);return new Response(null,{status:202})}})
 assert.equal(out.state,'submitted'); assert.equal(out.receipt.submission.transport,'graph');assert.equal(out.receipt.submission.status,202)
 assert.equal(out.receipt.messageId,'')
 assert.equal(posted.message.bccRecipients[0].emailAddress.address,'hidden@example.invalid')
 assert.equal(posted.message.toRecipients[0].emailAddress.name,'Reader')
 assert.equal(posted.message.attachments[0].contentBytes,Buffer.from('reviewed bytes').toString('base64'))
 assert.equal(posted.saveToSentItems,true)
})
test('Graph records only bounded trace headers and exposes no invented server acceptance',async()=>{
 const {renderSend,renderReply}=await import('../lib/tool-contract.js')
 const out=await sendGraphMessage('a',cfg,mail,{},undefined,{token:async()=> 'fixture',fetch:async()=>new Response(null,{status:202,headers:{'request-id':'Bearer private-trace-secret','client-request-id':'not-a-uuid',date:'bad date','x-private':'private-header'}})})
 assert.equal(out.state,'submitted');assert.deepEqual(out.accepted,[])
 assert.deepEqual(out.receipt.submission,{transport:'graph',status:202,recipients:['to@example.invalid','cc@example.invalid','hidden@example.invalid']})
 assert.doesNotMatch(JSON.stringify(out),/private-trace-secret|private-header/)
 const shown=JSON.stringify(renderSend({account:'a',state:'submitted',messageId:'',accepted:[],rejected:[],response:'202',submission:out.receipt.submission}))
 assert.match(shown,/已提交至 Microsoft Graph/);assert.doesNotMatch(shown,/服务器接受|投递待核实|Graph request-id|client-request-id/)
 const reply=JSON.stringify(renderReply({account:'a',state:'submitted',messageId:'',accepted:[],rejected:[],response:'202',submission:out.receipt.submission,mode:'reply',originalUid:1,to:['to@example.invalid'],subject:'fixture'}))
 assert.match(reply,/已提交至 Microsoft Graph/);assert.doesNotMatch(reply,/服务器接受|投递待核实/)
})
test('Graph explicit HTTP failures are final and never retried; network/5xx stays uncertain',async()=>{
 for(const status of [400,401,403,413,429,500,503]){
  let calls=0
  const result=await sendGraphMessage('a',cfg,mail,{},undefined,{token:async()=> 'fixture',fetch:async()=>{calls++;return json({error:{message:'private token fixture'}},status)}})
  assert.equal(calls,1)
  assert.equal(result.state,status>=500?'uncertain':'failed')
  assert.equal(JSON.stringify(result).includes('private token'),false)
 }
 let calls=0
 const out=await sendGraphMessage('a',cfg,mail,{},undefined,{token:async()=> 'fixture',fetch:async()=>{calls++;throw new Error('disconnected')}})
 assert.equal(out.state,'uncertain');assert.equal(calls,1)
})
test('Graph rejects oversized mail and thread+Bcc before issuing a send',async()=>{
 let calls=0
 const deps={token:async()=> 'fixture',fetch:async()=>{calls++;return new Response(null,{status:202})}}
 const large=await sendGraphMessage('a',cfg,{...mail,attachments:[{filename:'big',content:Buffer.alloc(4*1024*1024)}]}, {},undefined,deps)
 assert.equal(large.state,'blocked');assert.equal(calls,0)
 const hidden=await sendGraphMessage('a',cfg,mail,{inReplyTo:'<id@example.invalid>'},undefined,deps)
 assert.equal(hidden.reason,'GRAPH_THREAD_BCC_UNSUPPORTED');assert.equal(calls,0)
})
test('Graph refresh is single-flight, persists rotated token and rejects invalid_grant',async()=>{
 let now=1000,calls=0,store={version:1,accounts:{a:{...cfg,accessToken:'old',refreshToken:'old-refresh',expiresAt:1001}}}
 const auth=new GraphOAuth({read:()=>structuredClone(store),write:s=>{store=structuredClone(s)},now:()=>now,fetch:async()=>{calls++;return json({access_token:'new',refresh_token:'rotated',scope:'User.Read Mail.Send',expires_in:3600})}})
 assert.deepEqual(await Promise.all([auth.token('a',cfg),auth.token('a',cfg)]),['new','new'])
 assert.equal(calls,1);assert.equal(store.accounts.a.refreshToken,'rotated')
 now+=3600000
 const expired=new GraphOAuth({read:()=>structuredClone(store),write:s=>{store=s},now:()=>now,fetch:async()=>json({error:'invalid_grant'},400)})
 await assert.rejects(expired.token('a',cfg),{code:'GRAPH_RELOGIN_REQUIRED'})
 assert.equal(store.accounts.a,undefined)
})
test('device slow_down returns the new polling interval and concurrent polls share one request',async()=>{
 let calls=0,release
 const ready=new Promise(r=>{release=r})
 const f=authFixture(async url=>String(url).endsWith('/devicecode')?json({device_code:'d',user_code:'C',verification_uri:'https://microsoft.com/devicelogin',interval:1,expires_in:900}):(calls++,await ready,json({error:'slow_down'},400)))
 await f.auth.start('a',cfg)
 const one=f.auth.poll('a',cfg),two=f.auth.poll('a',cfg)
 release()
 assert.deepEqual(await one,{status:'pending',interval:6})
 assert.deepEqual(await two,{status:'pending',interval:6})
 assert.equal(calls,1)
})
test('threaded Graph MIME preserves sender name, references and inline image CID',async()=>{
 const {simpleParser}=await import('mailparser')
 let posted
 const out=await sendGraphMessage('a',{...cfg,senderName:'Fixture Sender'},{...mail,envelope:mail.envelope.filter(r=>r.field!=='bcc'),html:'<img src="cid:img1">',attachments:[{filename:'image.png',content:Buffer.from([137,80,78,71,13,10,26,10,0])}]},{inReplyTo:'<thread@example.invalid>',references:['<thread@example.invalid>']},undefined,{token:async()=> 'fixture',fetch:async(_,init)=>{posted=init;return new Response(null,{status:202})}})
 assert.equal(out.state,'submitted')
 const parsed=await simpleParser(Buffer.from(posted.body,'base64'))
 assert.equal(parsed.from.value[0].name,'Fixture Sender')
 assert.equal(parsed.inReplyTo,'<thread@example.invalid>')
 assert.equal(parsed.attachments[0].contentId,'<img1>')
})
test('removing a Graph account clears its token and prevents a late refresh from restoring it',async()=>{
 let release,store={version:1,accounts:{a:{user:cfg.user,clientId:cfg.clientId,accessToken:'old',refreshToken:'old-refresh',expiresAt:0}}}
 const ready=new Promise(r=>{release=r})
 const auth=new GraphOAuth({read:()=>structuredClone(store),write:s=>{store=s},fetch:async()=>{await ready;return json({access_token:'late',refresh_token:'late-refresh',scope:'User.Read Mail.Send',expires_in:3600})}})
 const task=auth.token('a',cfg)
 auth.clear('a');release()
 await assert.rejects(task,{code:'GRAPH_LOGIN_CHANGED'})
 assert.equal(store.accounts.a,undefined)
})
test('disposing a running refresh prevents late persistence',async()=>{
 let release,store={version:1,accounts:{a:{user:cfg.user,clientId:cfg.clientId,accessToken:'old',refreshToken:'old-refresh',expiresAt:0}}}
 const ready=new Promise(r=>{release=r})
 const auth=new GraphOAuth({read:()=>structuredClone(store),write:s=>{store=s},fetch:async()=>{await ready;return json({access_token:'late',refresh_token:'late-refresh',scope:'User.Read Mail.Send',expires_in:3600})}})
 const task=auth.token('a',cfg);auth.dispose();release()
 await assert.rejects(task,{code:'GRAPH_LOGIN_CHANGED'})
 assert.equal(store.accounts.a.accessToken,'old')
})
