import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createPartnerServer} from '../partner-server/server.mjs'
import {recordedScene,recordedDelivery} from '../shared/channel-delivery.mjs'
import {planning,drafting,modelPlan,optionsReply} from '../test-support/brain-model.mjs'

const start=Date.parse('2026-12-04T10:00:00+08:00'), admin='retirement-admin'
const config=(spaceId,extra={})=>({spaceId,clientId:'desktop',visibility:'group',members:['fish'],humanIds:['user'],
  disclosure:'participants',acceptanceChecks:[],timeZone:'Asia/Shanghai',template:'自主决定是否发言。',...extra})
async function until(fn) {
  for (let n=0;n<500;n++) {const result=await fn();if (result) return result;await delay(10)}
  assert.fail('等待现场处理超时')
}
async function fixture(t,respond,{memory=false}={}) {
  const directory=await mkdtemp(join(tmpdir(),'channel-retirement-'))
  let now=start,server
  async function open() {
    server=createPartnerServer({apiKey:admin,serviceOptions:{dataDirectory:directory,clock:()=>now,
      ...(memory?{modelDirectory:join(directory,'models')}:{createMemory:null}),
      locate:()=>'/fixture',readCatalog:async()=>({models:[{id:'fixture',efforts:[]}]}),run:async options=>{
        const {prompt}=options
        if (planning(prompt) || drafting(prompt)) {
          const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
          return await respond({event,draft:drafting(prompt),...options}) ??
            (drafting(prompt)?optionsReply([]):modelPlan(prompt,'listen'))
        }
        if (prompt.startsWith('核对定时提醒的公开答复。')) {
          const {candidates}=JSON.parse(prompt.split('\n').at(-1))
          return {text:JSON.stringify({reviews:candidates.map(c=>({index:c.index,quote:c.text,act:'accept'}))})}
        }
        if (prompt.includes('在本任务会话执行已授权工作')) return respond({task:true,...options})
        return {text:'{"operations":[]}'}
      }}})
    server.http.listen(0,'127.0.0.1')
    await once(server.http,'listening')
  }
  await open()
  const close=()=>new Promise(resolve=>server.http.close(resolve))
  t.after(async()=>{await close();await rm(directory,{recursive:true,force:true})})
  for (const id of ['fish','green']) server.service.saveRole(id,{type:'codex',model:'fixture',name:id})
  const base=()=>'http://127.0.0.1:'+server.http.address().port
  async function api(path,body,status=200,token=admin) {
    const r=await fetch(base()+path,{method:body?'POST':'GET',headers:{'content-type':'application/json',authorization:'Bearer '+token},
      ...(body && {body:JSON.stringify(body)})})
    const json=await r.json()
    assert.equal(r.status,status,JSON.stringify(json))
    return json
  }
  const serverId=(await api('/v1/state')).id
  return {api,base,serverId,get now(){return now},get server(){return server},get core(){return server.channels.core},
    advance:(ms)=>{now+=ms},restart:async()=>{await close();await open()},
    bind:(cfg,status)=>api('/v2/channels',cfg,status),
    retire:(spaceIds,opts={},status=200,token=admin)=>api('/v2/channel-retirements',{serverId,clientId:'desktop',spaceIds,at:now,...opts},status,token),
    send:(binding,id,text,status=202)=>api('/v2/messages',{id,text},status,binding.credential),
    deliver:(envelope,status=202)=>api('/v2/channel-deliveries',envelope,status)}
}

test('删除关闭 WS 与在途公开判断；旧现场仅补原观察，重投重启保持退役，另一集成的同名房间独立',async t=>{
  let drafts=0
  const gate=Promise.withResolvers()
  const w=await fixture(t,async({event,prompt,draft})=>{
    if (event.text!=='准备好就开始整理。') return
    if (draft) {
      drafts++
      await gate.promise
      return optionsReply([{kind:'ask',audience:'user',text:'我先整理哪一部分？'}])
    }
    return modelPlan(prompt,'ask')
  },{memory:true})
  t.after(()=>gate.resolve())
  const room=config('old'), binding=await w.bind(room), other=await w.bind(config('old',{clientId:'plugin'}))
  const socket=new WebSocket(w.base().replace('http:','ws:')+'/v2/connect')
  t.after(()=>socket.close())
  await once(socket,'open')
  const connected=once(socket,'message')
  socket.send(JSON.stringify({type:'connect',credential:binding.credential}))
  assert.equal(JSON.parse((await connected)[0].data).type,'connected')
  await w.send(binding,'live','准备好就开始整理。')
  await until(()=>drafts)
  const knownAt=w.now
  w.advance(100)
  assert.equal((await w.retire(['old'],{},401,binding.credential)).error,'API key 无效。')
  assert.equal((await w.retire(['old'],{serverId:'another'},403)).code,'SERVER_ID_MISMATCH')
  const disconnected=once(socket,'close')
  const ended=await w.retire(['old','offline'])
  assert.equal((await disconnected)[0].code,1008)
  assert.deepEqual(ended.retirements[0],{channelId:binding.channelId,spaceId:'old',retiredAt:w.now})
  assert.equal((await w.send(binding,'fresh','新消息',410)).code,'CHANNEL_RETIRED')
  await w.api('/v2/outputs',null,410,binding.credential)
  assert.equal((await w.bind(room,410)).code,'CHANNEL_RETIRED')
  await w.api('/v2/outputs',null,200,other.credential)
  gate.resolve()
  await until(()=>!w.server.channels.active.has('chat:fish'))
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication').n,0)
  const old={id:'old-envelope',text:'以前的纪要仍在。',at:knownAt,timeZone:room.timeZone}
  const envelope=recordedDelivery(binding,old)
  const outputCount=()=>w.core.one('SELECT count(*) n FROM channel_output WHERE channel=?',binding.channelId).n
  const before=outputCount()
  await w.deliver(envelope)
  await w.deliver(envelope)
  const offline=config('offline',{members:['green']})
  const note={...old,id:'first-offline',text:'小绿当时独自听见。'}
  const archived=await w.api('/v2/channel-versions',recordedScene(offline,note))
  assert.equal(archived.credential,undefined)
  await w.deliver(recordedDelivery(archived,note))
  w.advance(100)
  await w.deliver(recordedDelivery(binding,{...old,id:'later',at:w.now}),410)
  await w.api('/v2/channel-versions',recordedScene(offline,{id:'newer',at:w.now}),410)
  assert.deepEqual(await w.retire(['old','offline']),ended)
  await w.restart()
  await w.deliver(envelope)
  await w.bind(offline,410)
  assert.deepEqual(await w.retire(['old','offline']),ended)
  assert.equal(outputCount(),before)
  assert.equal(w.core.one("SELECT count(*) n FROM channel_registration").n,1)
  assert.equal(w.core.one("SELECT count(*) n FROM channel_receipt WHERE state='archived' AND projected=1").n,3)
  const remembered=(role,body)=>w.server.service.memory.database.get('SELECT count(*) n FROM source WHERE owner=? AND body=?',w.server.service.owner(role),body).n
  assert.deepEqual([remembered('fish',old.text),remembered('green',old.text),remembered('fish',note.text),remembered('green',note.text)],[1,0,0,1])
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication').n,0)
  assert.equal(drafts,1)
})

test('任一子会话存在已授权工作时整组保留，完工后可删且持久保存实际交付凭据',async t=>{
  const gate=Promise.withResolvers()
  let executing=false
  const w=await fixture(t,async({event,prompt,draft,task})=>{
    if (task) {executing=true;await gate.promise;return {text:'公开曲目清单完成。'}}
    if (event.text==='整理排练曲目。') return draft ? optionsReply([{kind:'work',action:{kind:'start',title:'排练曲目',
      instructions:'整理排练用的曲目清单。',access:'read'}}]) : modelPlan(prompt,'work')
  })
  t.after(()=>gate.resolve())
  const main=await w.bind(config('main')),child=await w.bind(config('child'))
  await w.send(child,'work','整理排练曲目。')
  await until(()=>executing)
  assert.equal((await w.retire(['main','child'],{},409)).code,'CHANNEL_HAS_ACTIVE_TASKS')
  assert.equal(w.core.one('SELECT count(*) n FROM channel_retirement').n,0)
  await w.api('/v2/outputs',null,200,main.credential)
  gate.resolve()
  const accepted=await until(()=>w.core.one('SELECT task,version,attempt FROM task_delivery'))
  await w.api('/v2/tasks/review',{taskId:accepted.task,version:accepted.version,attemptId:accepted.attempt,verdict:'accepted'},200,child.credential)
  await w.retire(['main','child'])
  await w.restart()
  const receipt=w.core.one('SELECT verdict FROM task_delivery WHERE task=?',accepted.task)
  assert.equal(receipt.verdict,'accepted')
  assert.ok(w.core.one('SELECT id FROM channel_task WHERE id=?',accepted.task))
  assert.ok(w.core.one('SELECT 1 FROM channel_effect WHERE projected=1 AND role=?','fish'))
  await w.api('/v2/tasks/stop',{taskId:accepted.task},410,child.credential)
  await w.api('/v2/outputs',null,410,main.credential)
})

test('承诺到期拟稿中删除原群，定时旧稿撤销且行动没有被登记为已送达',async t=>{
  const gate=Promise.withResolvers()
  let awake=false
  const w=await fixture(t,async({event,prompt,draft})=>{
    if (event.text==='请你今天上海时间 10:01 在这个群提醒我练节拍。')
      return draft ? optionsReply([{kind:'speak',audience:'user',text:'好，到点我在这里提醒你练节拍。'}]) : modelPlan(prompt,'speak')
    if (event.kind==='heartbeat' && event.spaceName!=='独处') {
      if (draft) {awake=true;await gate.promise;return optionsReply([{kind:'ask',audience:'user',text:'节拍练习进行得怎么样？'}])}
      return modelPlan(prompt,'ask')
    }
  })
  t.after(()=>gate.resolve())
  const room=await w.bind(config('practice'))
  w.core.updateIdentity('fish',{routineEnabled:true,quietStart:0,quietEnd:0,timeZone:'Asia/Shanghai'})
  await w.send(room,'intent','请你今天上海时间 10:01 在这个群提醒我练节拍。')
  const action=await until(()=>w.core.one("SELECT id FROM action WHERE status='pending'"))
  w.advance(60_000)
  w.server.channels.pump()
  await until(()=>awake)
  const wake=w.core.one("SELECT id FROM life_wake WHERE action_id=? AND state='waiting'",action.id)
  assert.ok(wake)
  await w.retire(['practice'])
  gate.resolve()
  await until(()=>!w.server.channels.life.active.has('fish'))
  assert.equal(w.core.one('SELECT result FROM life_wake WHERE id=?',wake.id).result,'cancelled')
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication WHERE choice_id=?',wake.id).n,0)
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',action.id).status,'cancelled')
  await w.restart()
  assert.equal(w.server.channels.life.channelObservation('fish',undefined),null)
  assert.equal(w.core.one("SELECT count(*) n FROM channel_message WHERE json_extract(envelope,'$.origin')='role'").n,1)
  assert.equal(w.core.one("SELECT count(*) n FROM life_wake WHERE action_id=? AND state='waiting'",action.id).n,0)
})

test('删除已明确约定提醒的群只取消该群的提醒，保留其它房间的提醒及一般个人目标，重启不会重发',async t=>{
  const request='请你今天上海时间 10:01 在这个群提醒我复盘。'
  const w=await fixture(t,async({event,prompt,draft})=>{
    if (event.text===request) return draft ? optionsReply([{kind:'speak',audience:'user',text:'好，到点我在这个群提醒你复盘。'}]) : modelPlan(prompt,'speak')
    if (event.text==='我在练节拍。') return draft ? optionsReply([]) : modelPlan(prompt,'listen',{
      goals:[{key:'rhythm',kind:'interest',status:'open',text:'思考节拍',followUpText:'自己整理节拍练习',
        dueAt:start+20*60_000,expiresAt:start+40*60_000}]})
  })
  const doomed=await w.bind(config('studio')), live=await w.bind(config('lobby'))
  await w.send(doomed,'studio-reminder',request)
  await w.send(doomed,'practice','我在练节拍。')
  await w.send(live,'lobby-reminder',request)
  await until(()=>w.core.one('SELECT count(*) n FROM action').n===3)
  const pick=(room,key)=>w.core.one('SELECT * FROM action WHERE space_id=? AND goal_key LIKE ?',room.channelId,key)
  const reminder=pick(doomed,'reminder-%')
  const history=w.core.current('fish','goal',reminder.goal_key,'fish')
  await w.retire(['studio'])
  assert.equal(pick(doomed,'rhythm').status,'pending')
  assert.equal(pick(live,'reminder-%').status,'pending')
  assert.deepEqual([pick(doomed,'reminder-%').status,pick(doomed,'reminder-%').reason],['cancelled','提醒未送达，原会话已删除。'])
  assert.equal(w.core.eventFor('fish',history.reminder.sourceId).text,request)
  assert.equal(w.core.current('fish','goal',reminder.goal_key,'fish').status,'cancelled')
  assert.equal(w.core.profile('fish').goals.find(g=>g.key===reminder.goal_key).status,'cancelled')
  assert.equal(w.core.entries('fish','goal',30,false).find(g=>g.key===reminder.goal_key).status,'open')
  await w.restart()
  w.advance(60_000)
  w.server.channels.pump()
  assert.equal(w.core.one('SELECT count(*) n FROM life_wake WHERE action_id=?',reminder.id).n,0)
  assert.equal(pick(doomed,'reminder-%').status,'cancelled')
})
