import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { References } from '../desktop/references.mjs'
import { Store } from '../desktop/store.mjs'
import { Conversations } from '../desktop/conversations.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'

async function waitFor(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return
    await sleep(30)
  }
  assert.fail('Timed out waiting for ' + condition)
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'rainbow-paired-'))
  const {http,fleet} = createPartnerServer({cloud:true, apiKey:'admin-test-only',serviceOptions:{
    dataDirectory:root,inferenceLimits:{day:0},modelDirectory:null,run:() => assert.fail('unexpected provider call')
  }})
  const clients = []
  await new Promise(done => http.listen(0,'127.0.0.1',done))
  const server = 'http://127.0.0.1:' + http.address().port
  t.after(async () => {
    for (const client of clients) client.stopAll()
    await new Promise(done => http.close(done))
    for (const client of clients) client.store.close()
    rmSync(root,{recursive:true})
  })
  async function connect(id,code) {
    const store = new Store(join(root,id,'cache.sqlite'))
    const partner = new PartnerClient(() => store.value.settings)
    const app = new Conversations({store,partner,references:new References(),defaultDirectory:root})
    clients.push(app)
    if (code) {
      const settings = await partner.pair(server,code,id)
      store.mutate(state => Object.assign(state.settings,settings))
    }
    await app.refreshPartner()
    assert.equal(app.partnerError,'')
    return app
  }
  const a = await connect('studio',fleet.code('client').code)
  const {code} = await a.dispatch('pairCode',{kind:'client'})
  const b = await connect('book',code)
  return {a,b,connect,server,root}
}

test('paired desktop clients share rooms, messages, read markers and membership',async t=>{
  const {a,b,root} = await fixture(t)
  assert.equal(a.store.value.localProfileId,b.store.value.localProfileId)
  assert.notEqual(a.snapshot().partner.deviceId,b.snapshot().partner.deviceId)
  const roleId = a.snapshot().roles[0].id
  const id = await a.dispatch('room',{name:'跨端验证',roleIds:[roleId],cwd:root})
  await b.dispatch('syncDirectory')
  const room = app => app.store.value.threads.find(thread => thread.id === id)
  assert.equal(room(b).name,'跨端验证')
  assert.equal(room(a).cwd,root)
  assert.equal(room(b).cwd,'')
  await b.dispatch('send',{threadId:id,text:'周五上线功能 A',clientMessageId:'client-msg'})
  await waitFor(()=>room(a).messages.length && room(b).messages.length)
  assert.equal(room(a).messages[0].id,'client-msg')
  await b.dispatch('send',{threadId:id,text:'周五上线功能 A',clientMessageId:'client-msg'})
  assert.equal(room(b).messages.length,1)
  a.dispatch('markRead',{threadId:id,seq:room(a).messageSeq})
  await waitFor(()=>!room(a).readPending)
  await b.dispatch('syncDirectory')
  assert.equal(room(b).readSeq,room(a).messageSeq)
  await a.dispatch('renameThread',{threadId:id,name:'新名称'})
  await assert.rejects(b.dispatch('renameThread',{threadId:id,name:'旧版本覆盖'}),error=>error.status===409)
  assert.equal(room(b).name,'新名称')
  const child = await b.dispatch('reply',{threadId:id,messageId:'client-msg'})
  await a.dispatch('syncDirectory')
  assert.equal(a.store.value.threads.find(thread=>thread.id===child).parentId,id)
  await a.dispatch('deleteThread',{threadId:id})
  await b.dispatch('syncDirectory')
  assert.equal(room(b),undefined)
  assert.ok(!b.store.value.threads.some(thread=>thread.id===child))
})

test('paired desktop restores offline sends once, rejects revoked devices and retains group edits',async t=>{
  const {a,b,connect} = await fixture(t)
  await a.dispatch('createThreadGroup',{name:'同组'})
  await b.dispatch('syncDirectory')
  const groupId = b.store.value.threadGroups.find(g=>g.name==='同组').id
  await b.dispatch('moveThread',{threadId:'clubroom',groupId})
  await a.dispatch('syncDirectory')
  const room = app => app.store.value.threads.find(thread=>thread.id==='clubroom')
  assert.equal(room(a).groupId,groupId)
  const inputs = {threadId:'clubroom',text:'恢复投递',clientMessageId:'pending-message'}
  b.stopAll()
  b.partnerState = null
  await b.dispatch('send',inputs)
  assert.equal(b.store.value.outbox.length,1)
  const after = await connect('book')
  await waitFor(()=>room(a).messages.length && !after.store.value.outbox.length)
  assert.equal(room(a).messages[0].text,inputs.text)
  await a.dispatch('revokeDevice',{id:after.snapshot().partner.deviceId})
  await assert.rejects(after.dispatch('syncDirectory'),error=>error.status===401)
})

test('cloud files freeze offline content, upload before send and download only on demand',async t=>{
  const {a,b,root,connect} = await fixture(t)
  const path=join(root,'memo.txt')
  writeFileSync(path,'on Friday')
  const [file]=a.references.paths('clubroom',[path])
  a.stopAll()
  a.partnerState=null
  await a.dispatch('send',{threadId:'clubroom',text:'附件',clientMessageId:'note',referenceIds:[file.id]})
  const queued=a.store.value.outbox[0].message.references[0]
  assert.equal(queued.path,undefined)
  assert.match(queued.blobId,/^[a-f0-9]{64}$/)
  assert.equal(existsSync(join(root,'attachments',queued.blobId)),false)
  writeFileSync(path,'changed later')
  await connect('studio')
  const received=()=>b.store.value.threads.find(room=>room.id==='clubroom').messages.find(m=>m.id==='note')
  await waitFor(received)
  assert.equal(received().references[0].path,undefined)
  assert.equal(received().references[0].blobId,queued.blobId)
  assert.equal(existsSync(b.attachments.file(b.store.value.settings,queued.blobId)),false)
  const asset=await b.messageAsset('clubroom','note',file.id)
  assert.equal(readFileSync(asset.path,'utf8'),'on Friday')
  writeFileSync(asset.path,'corrupt')
  await assert.rejects(b.messageAsset('clubroom','note',file.id),/校验失败/)
})

test('cloud file gate rejects directories, credentials, private keys and oversized files before queuing',async t=>{
  const {a,root} = await fixture(t)
  for(const [name,contents,reason] of [
    ['',null,/目录/],['.env','secret',/凭据/],['untitled.txt','-----BEGIN OPENSSH PRIVATE KEY-----',/凭据/],
    ['sensitive.txt','password = sample-value',/凭据/],['large.dat',Buffer.alloc(16*1024*1024+1),/16 MiB/]
  ]) {
    const path=join(root,name)
    if(contents) writeFileSync(path,contents)
    const [file]=a.references.paths('clubroom',[path])
    await assert.rejects(a.dispatch('send',{threadId:'clubroom',text:'附件',referenceIds:[file.id]}),reason)
    assert.equal(a.store.value.outbox.length,0)
  }
})
