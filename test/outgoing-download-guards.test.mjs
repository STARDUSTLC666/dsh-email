import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,readFile,rename,rm,readdir,open,stat,realpath,unlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import * as mail from '../lib/mail-client.js'

test('guarded download reserves UUID-prefixed sanitized private files and retains historical files',async t=>{
 const root=await mkdtemp(join(tmpdir(),'task5a-download-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const a=await mail.writeDownloadedAttachment(root,'../../report.txt',Buffer.from('first')),b=await mail.writeDownloadedAttachment(root,'report.txt',Buffer.from('second'))
 assert.notEqual(a,b);assert.match(a,/[a-f0-9-]{36}-report[.]txt$/i)
 assert.equal(await readFile(a,'utf8'),'first');assert.equal(await readFile(b,'utf8'),'second')
 if(process.platform!=='win32')assert.equal((await stat(a)).mode&0o777,0o600)
})

test('parent replacement before open is detected before writing and does not delete replacement data',async t=>{
 const base=await mkdtemp(join(tmpdir(),'task5a-parent-')),root=join(base,'downloads'),old=join(base,'old');await mkdir(root);t.after(()=>rm(base,{recursive:true,force:true}))
 let changed=false
 const io={open:async(path,flags,mode)=>{if(!changed){changed=true;await rename(root,old);await mkdir(root)}return open(path,flags,mode)},stat,realpath,mkdir,unlink}
 await assert.rejects(()=>mail.writeDownloadedAttachment(root,'report.txt',Buffer.from('private'),undefined,io),{code:'DOWNLOAD_PARENT_CHANGED'})
 const reserved=await readdir(root);assert.equal(reserved.length,1);assert.equal((await stat(join(root,reserved[0]))).size,0);assert.deepEqual(await readdir(old),[])
 // Replacement is detected before private bytes are written; cleanup must not traverse the replaced parent.
})

test('abort after opening a download cleans only the reserved file',async t=>{
 const root=await mkdtemp(join(tmpdir(),'task5a-abort-'));t.after(()=>rm(root,{recursive:true,force:true}));const controller=new AbortController()
 const io={open:async(path,flags,mode)=>{const file=await open(path,flags,mode);controller.abort();return file},stat,realpath,mkdir,unlink}
 await assert.rejects(()=>mail.writeDownloadedAttachment(root,'report.txt',Buffer.from('private'),controller.signal,io),{name:'AbortError'})
 assert.deepEqual(await readdir(root),[])
})
