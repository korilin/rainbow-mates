import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPartnerServer } from '../partner-server/server.mjs'
import { recordedScene,recordedDelivery } from '../shared/channel-delivery.mjs'
import { modelReply } from '../test-support/brain-model.mjs'

test('HTTP 与 WS 即时发言使用受理现场，历史信封按登记期或逐条证明投递，跨成员变更保持幂等',async t=>{
  let now=Date.parse('2026-12-03T10:00:00+08:00')
  const directory=await mkdtemp(join(tmpdir(),'time-and-roster-')), admin='timing-admin'
  const {http,channels,service}=createPartnerServer({apiKey:admin,serviceOptions:{dataDirectory:directory,clock:()=>now,
    createMemory:null,locate:()=>'/fixture',readCatalog:async()=>({models:[{id:'fixture',efforts:[]}]}),
    run:async({prompt})=>modelReply(prompt,{kind:'listen'})}})
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  const base='http://127.0.0.1:'+http.address().port
  let ws
  t.after(async()=>{ws?.close();await new Promise(resolve=>http.close(resolve));await rm(directory,{recursive:true,force:true})})
  for (const id of ['b','c']) service.saveRole(id,{type:'codex',model:'fixture',name:id})
  const post=async(path,key,input,status)=>{
    const res=await fetch(base+path,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key},body:JSON.stringify(input)})
    const data=await res.json()
    assert.equal(res.status,status,JSON.stringify(data))
    return data
  }
  const cfg={clientId:'plug',spaceId:'studio',visibility:'group',members:['b'],actorId:'user',actorName:'用户',
    humanIds:['user'],disclosure:'participants',acceptanceChecks:[],timeZone:'Asia/Shanghai',template:'请自行决定是否开口。'}
  const register=c=>post('/v2/channels',admin,c,200)
  const live=(session,data,status=202)=>post('/v2/messages',session.credential,data,status)
  const deliver=(e,status=202)=>post('/v2/channel-deliveries',admin,e,status)
  const bindOffline=(cfg,m,status=200)=>post('/v2/channel-versions',admin,recordedScene(cfg,m),status)
  const original=(id,text,at)=>({id,text,at,timeZone:'Asia/Shanghai'})
  const saved=id=>{
    const row=channels.core.one("SELECT id,envelope FROM channel_message WHERE json_extract(envelope,'$.id')=?",id)
    assert.ok(row)
    const message=JSON.parse(row.envelope)
    const observed=['b','c'].filter(role=>channels.core.eventFor(role,row.id))
    return {at:message.at,origin:message.bindingOrigin,observed,mode:message.timingSource}
  }
  const b=await register(cfg)
  const oldTime=++now
  const old=recordedDelivery(b,original('recorded','先前的原话',oldTime))
  await live(b,{id:'kept',text:'先前已受理'})
  const already=saved('kept')
  now++
  const tie=now
  const c=await register({...cfg,members:['c']})
  ws=new WebSocket(base.replace('http:','ws:')+'/v2/connect')
  await once(ws,'open')
  const frame=async(input,type)=>{
    const reply=new Promise(resolve=>{
      const read=event=>{
        const answer=JSON.parse(event.data)
        if (answer.type===type && answer.requestId===input.requestId) {ws.removeEventListener('message',read);resolve(answer)}
      }
      ws.addEventListener('message',read)
    })
    ws.send(JSON.stringify(input))
    return reply
  }
  await frame({type:'connect',credential:b.credential},'connected')
  const stale=original('denied','在传输中换了成员',oldTime)
  await live(b,stale,400)
  await live(b,{...stale,channelVersion:b.channelVersion},400)
  const rejected=await frame({...stale,type:'message.send',requestId:'refuse'},'error')
  assert.match(rejected.error,/channel-deliveries/u)
  assert.equal(channels.core.one("SELECT 1 FROM channel_message WHERE json_extract(envelope,'$.id')='denied'"),undefined)
  const immediate=await live(b,{text:'现在说给在场的人'})
  assert.deepEqual(saved(immediate.id),{at:now,origin:channels.core.one('SELECT origin FROM channel_registration WHERE channel=?',c.channelId).origin,
    observed:['c'],mode:'server'})
  const accepted=await frame({type:'message.send',text:'此刻的第二句话',requestId:'live'},'accepted')
  assert.deepEqual(saved(accepted.id).observed,['c'])
  await live(b,{id:'kept',text:'先前已受理'})
  assert.deepEqual(saved('kept'),already)
  await deliver(old)
  assert.deepEqual(saved('recorded'),{at:oldTime,origin:already.origin,observed:['b'],mode:'author'})
  const sameInstant=original('boundary-b','切换同一刻，已选定 B 的原现场',tie)
  await deliver(recordedDelivery(b,sameInstant))
  const cAtBoundary={...sameInstant,id:'boundary-c',text:'切换同一刻，已选定 C 的原现场'}
  await deliver(recordedDelivery(c,cAtBoundary))
  assert.deepEqual(saved('boundary-b').observed,['b'])
  assert.deepEqual(saved('boundary-c').observed,['c'])
  now+=1000
  await deliver(recordedDelivery(b,original('wrong','登记期已结束',now)),403)
  const rejoined=await register(cfg)
  assert.equal(rejoined.channelVersion,b.channelVersion)
  assert.notEqual(rejoined.authorProof,b.authorProof)
  await deliver(recordedDelivery(rejoined,original('too-early','当时还未重新加入',oldTime)),403)
  await deliver(old)
  const note=original('offline','离线现场已单独保存',oldTime-1000)
  const certified=await bindOffline(cfg,note)
  await bindOffline({...cfg,members:['c']},note,409)
  await live(rejoined,{id:note.id,text:note.text},409)
  await deliver(recordedDelivery(certified,{...note,id:'another'}),403)
  await deliver(recordedDelivery(certified,{...note,at:oldTime}),403)
  await deliver(recordedDelivery(certified,note))
  await deliver(recordedDelivery(await bindOffline(cfg,note),note))
  assert.deepEqual(saved(note.id),{at:note.at,origin:null,observed:['b'],mode:'author'})
  await bindOffline(cfg,{...note,at:now+1},400)
  await post('/v2/channel-versions',admin,cfg,400)
})
