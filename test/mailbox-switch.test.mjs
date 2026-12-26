import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, access, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EmailMailboxBackend } from '../lib/mailbox-web.js'
import { resolveEmailSettings } from '../lib/config.js'

for (const action of ['list','read','download','folders']) {
  test('a late ' + action + ' cannot expose a replaced mailbox or add contacts', async t => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-switch-'))
    t.after(() => rm(root, {force:true,recursive:true}))
    const path = join(root, 'synthetic.txt')
    const settings = user => resolveEmailSettings({ provider:'qq', user, password:'fixture' })
    let current = settings('first@example.test')
    let observations = 0, calls = 0
    const switchAccount = () => {
      calls++
      current = settings('second@example.test')
    }
    const message = {account:'default',folder:'INBOX',uid:1,subject:'earlier mailbox',from:[{address:'sender@example.test'}]}
    const pool = {
      async list(){ switchAccount(); return {messages:[message]} },
      async read(){ switchAccount(); return message },
      async folders(){ switchAccount(); return [{path:'Old folder'}] },
      async downloadAttachment(){
        await writeFile(path,'earlier mailbox')
        switchAccount()
        return { path, filename:'synthetic.txt' }
      },
    }
    const runtime = {getEffectiveSettings:()=>current,getPool:()=>pool}
    const backend = new EmailMailboxBackend(runtime, {}, undefined, {async observe(){ observations++ }})
    const response = await backend.fetch(new Request('http://localhost/api/dsh-email/mailbox',{
      method:'POST', headers:{'content-type':'application/json','x-dsh-email-mailbox':'1'},
      body:JSON.stringify({action,account:'default',folder:'INBOX',uid:1,index:0})
    }))
    assert.equal(calls,1)
    assert.equal(response.status,400)
    assert.match((await response.json()).error.message,/Account changed/)
    assert.equal(observations,0)
    if(action==='download')await assert.rejects(access(path), {code:'ENOENT'})
  })
}
