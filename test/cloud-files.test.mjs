import {createHash,randomBytes} from 'node:crypto'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createPartnerServer} from '../partner-server/server.mjs'
import {restoreBackup} from '../partner-server/backup.mjs'

test('paired attachments validate content, reject revoked agents and survive encrypted restore',async t=>{
  const root=mkdtempSync(join(tmpdir(),'rainbow-cloud-'))
  const {http,fleet}=createPartnerServer({apiKey:'test-master',cloud:true,serviceOptions:{dataDirectory:root,inferenceLimits:{day:0}}})
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{await new Promise(resolve=>http.close(resolve));rmSync(root,{recursive:true})})
  const base='http://127.0.0.1:'+http.address().port
  const pair=kind=>fleet.pair({kind,code:fleet.code(kind).code,name:kind})
  const a=pair('client'),b=pair('client'),agent=pair('agent')
  const bytes=randomBytes(192601)
  const id=createHash('sha256').update(bytes).digest('hex')
  const file=(device,body)=>fetch(base+'/v3/files/'+id,{method:body?'PUT':'GET',body,
    headers:{authorization:'Bearer '+device.token,'content-type':'application/octet-stream'}})
  assert.equal((await file(agent)).status,401)
  assert.equal((await file(a,Buffer.from('invalid'))).status,400)
  assert.equal((await file(a,bytes)).status,200)
  assert.deepEqual(Buffer.from(await (await file(b)).arrayBuffer()),bytes)
  fleet.revoke(a.deviceId)
  assert.equal((await file(a)).status,401)
  const passphrase=randomBytes(24).toString('hex')
  const backup=await fetch(base+'/v1/backup',{method:'POST',body:JSON.stringify({passphrase}),
    headers:{authorization:'Bearer test-master','content-type':'application/json'}})
  assert.equal(backup.status,200)
  const archive=Buffer.from(await backup.arrayBuffer())
  const folder=await restoreBackup(archive,passphrase,root)
  assert.deepEqual(readFileSync(join(folder,'attachments',id)),bytes)
  await assert.rejects(restoreBackup(archive,'different-passphrase',root))
})
