import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { Channels } from '../partner-server/channels.mjs'

const minute=60000
const start=Date.parse('2026-12-04T10:00:00+08:00')
const listen={kind:'listen',participation:'listen',text:''}
const workReply = action => ({kind:'work',participation:'listen',action,text:'<rainbow-action>'+JSON.stringify(action)+'</rainbow-action>'})
async function until(check) {
  for(let i=0;i<200;i++) {
    const value=check()
    if(value) return value
    await delay(5)
  }
  throw new Error('调度未如期完成。')
}

function world(t,{roles=['fish'],onChat=async()=>listen,onWake}={}) {
  const folder=mkdtempSync(join(tmpdir(),'rainbow-life-'))
  const file=join(folder,'social.sqlite')
  let now=start,channels,core
  const wakes=[]
  function open(){
    core=new CompanionCore({filename:file,clock:()=>now})
    const service={
      companion:core,brain:{recordPublication(){},recordWork(){}},clock:()=>now,allowWrite:false,workingDirectory:()=>folder,
      roles:()=>roles.map(id=>({id,name:id,model:'test'})),activeRole:id=>({id,name:id,model:'test'}),
      observe:(event,to)=>core.observe(event,to),openTurn:input=>({id:input.id ?? crypto.randomUUID()}),cancelTurn:()=>true,
      execute:async(_turn,input,emit,receipt)=>{
        const result=await onChat(core.eventFor(input.roleId,input.scene.eventId),input,emit)
        if (input.purpose!=='task' && receipt.isCurrent()) core.transaction(()=>receipt.enact(result))
        return result
      },
      deliberateWake:async(id,wake,receipt)=>{
        wakes.push(wake)
        const result=await onWake?.(id,wake,receipt) ?? {kind:'reflect',reason:'整理个人关注点'}
        core.transaction(()=>{if(receipt.isCurrent()) receipt.enact(result)})
        return result
      }
    }
    channels=new Channels(service,'life-test')
    for (const id of roles) core.updateIdentity(id,{routineEnabled:true,quietStart:0,quietEnd:0,timeZone:'Asia/Shanghai'})
    channels.life.pump()
  }
  open()
  t.after(()=>{channels.close();core.close();rmSync(folder,{recursive:true,force:true})})
  return {get channels(){return channels},get core(){return core},wakes, clock:(n)=>{now=n},
    reopen(){channels.close();core.close();open()}, advance(ms){now+=ms; channels.pump()},
    bind(extra={}){
      const cfg={clientId:'client',spaceName:'书房',spaceId:'room',visibility:'direct',members:roles,
        timeZone:'Asia/Shanghai',actorId:'human:alice',actorName:'小爱',template:'按自己的判断接话',...extra}
      const {credential}=channels.binding(cfg)
      return channels.authenticate(credential)
    }}
}

test('unattended roles reflect without a channel, save a due time, and resume once after restart',async t=>{
  const w=world(t)
  assert.deepEqual(w.wakes,[])
  w.clock(start+45*minute)
  w.channels.life.pump()
  await until(()=>w.core.one("SELECT 1 FROM life_wake WHERE state='done'"))
  assert.equal(w.wakes.length,1)
  assert.equal(w.wakes[0].canPublish,false)
  assert.equal(w.wakes[0].spaceId,'self:fish')
  assert.equal(w.core.one('SELECT count(*) n FROM channel_output').n,0)
  w.reopen()
  assert.equal(w.wakes.length,1)
  w.clock(start+110*minute)
  w.channels.life.pump()
  await until(()=>w.core.one("SELECT count(*) n FROM life_wake WHERE state='done'").n===2)
  assert.notEqual(w.wakes[0].id,w.wakes[1].id)
})

async function seedGoal(w,channel,id,words='明天来问我读书的事情'){
  w.channels.accept(channel,{id,text:words})
  await until(()=>w.core.one("SELECT 1 FROM channel_receipt WHERE state='done'"))
  const row=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')=?",id)
  const scene=w.core.sceneFor('fish',row.id)
  w.core.applyDecision('fish',scene,{...listen,goals:[{key:'reading',kind:'commitment',text:'跟进读书',status:'open',
    dueAt:start+minute,expiresAt:start+day,followUpText:'此前拟写的旧发言'}]})
}
const day=24*60*minute

test('waking from sleep handles the due promise before any overdue routine conversation',async t=>{
  const w=world(t,{onWake:(_id,wake)=>wake.actionId
    ? {kind:'speak',text:'现在一起读书吧。',audience:'human:alice',reason:'到了约定时间。'}
    : {kind:'reflect',reason:'例行回顾。'}})
  const room=w.bind()
  await seedGoal(w,room,'book')
  w.clock(start+3*60*minute)
  w.reopen()
  await until(()=>w.core.one("SELECT 1 FROM action WHERE status='delivered'"))
  assert.equal(w.wakes.length,1)
  assert.ok(w.wakes[0].actionId)
  assert.equal(w.core.one("SELECT count(*) n FROM life_wake WHERE result='superseded'").n,1)
  assert.deepEqual(w.channels.read(room).filter(o=>o.actorId==='fish').map(o=>o.text),['现在一起读书吧。'])
  w.advance(61*minute)
  await until(()=>w.wakes.length===2)
  assert.equal(w.wakes[1].actionId,undefined)
})

test('a promise becoming due while a routine thought is in flight invalidates its prepared message',async t=>{
  let resume
  const w=world(t,{onWake:async(_id,wake)=>{
    if (!wake.actionId) await new Promise(resolve=>{resume=resolve})
    return {kind:'speak',text:wake.actionId?'我们约的读书时间到了。':'重复的旧提醒。',audience:'human:alice',reason:'想起读书。'}
  }})
  const room=w.bind()
  await seedGoal(w,room,'book')
  w.core.run('UPDATE life_clock SET next_at=? WHERE role=?',start+100,'fish')
  w.clock(start+100)
  w.channels.life.pump()
  await until(()=>resume)
  w.clock(start+minute)
  w.channels.life.pump()
  resume()
  await until(()=>w.core.one("SELECT 1 FROM action WHERE status='delivered'"))
  assert.deepEqual(w.channels.read(room).filter(o=>o.actorId==='fish').map(o=>o.text),['我们约的读书时间到了。'])
})

test('an intent is reconsidered with fresh evidence and a new private address before a public effect',async t=>{
  const w=world(t,{onWake:async(_id,wake)=>{
    assert.equal(wake.goal.text,'跟进读书')
    assert.equal(wake.directPeerId,'human:alice')
    assert.ok(wake.recent.some(e=>e.text.includes('读书')))
    return {kind:'ask',text:'这本书有哪一段让你想多聊？',audience:'human:alice',reason:'现在对方在书房'}
  }})
  const room=w.bind()
  assert.throws(()=>w.bind({actorId:'human:bob'}),/私聊/)
  await seedGoal(w,room,'origin')
  w.clock(start+2*minute)
  w.channels.life.pump()
  await until(()=>w.core.one("SELECT id FROM life_wake WHERE result='ask'"))
  const got=w.channels.read(room).filter(x=>x.actorId==='fish')
  assert.deepEqual(got.map(x=>[x.text,x.audience,x.audienceKind]),[['这本书有哪一段让你想多聊？','human:alice','human']])
  assert.equal(w.core.one('SELECT status FROM action').status,'delivered')
  w.reopen()
  w.channels.life.pump()
  assert.equal(w.channels.read(room).filter(x=>x.actorId==='fish').length,1)
})

test('a cancelled goal and a quiet channel cannot emit stale speech from in-flight thought',async t=>{
  let release
  const w=world(t,{onWake:()=>new Promise(resolve=>{release=resolve})})
  const room=w.bind()
  await seedGoal(w,room,'root')
  w.clock(start+minute)
  w.channels.life.pump()
  await until(()=>release)
  w.channels.accept(room,{id:'stop',text:'我已经看完了，这件事可以结束'})
  const {id}=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='stop'")
  w.core.applyDecision('fish',w.core.sceneFor('fish',id),{...listen,goals:[{key:'reading',status:'done',text:'读完'}]})
  release({kind:'speak',text:'随后才生成的老结果'})
  await until(()=>w.core.one("SELECT result FROM life_wake WHERE result='cancelled'"))
  assert.equal(w.channels.read(room).filter(x=>x.actorId==='fish').length,0)
  w.bind({quiet:true})
  w.clock(start+60*minute)
  const last=w.wakes.length
  w.channels.life.pump()
  await until(()=>w.wakes.length>last)
  assert.equal(w.wakes.at(-1).canPublish,false)
  release({kind:'speak',text:'不能在静默时段打扰'})
  await until(()=>w.core.one("SELECT result FROM life_wake WHERE result='defer'"))
  assert.equal(w.channels.read(room).filter(x=>x.actorId==='fish').length,0)
})

test('a role resumes a failed decision after recovery and restart without client redelivery',async t=>{
  let broken=true
  const w=world(t,{onChat:async event=>{
    if(event.text==='早先消息' && broken) throw new Error('模型服务暂时不可用')
    return listen
  }})
  const room=w.bind()
  const receipt=()=>w.core.one("SELECT r.* FROM channel_receipt r JOIN channel_message m ON r.message=m.id WHERE json_extract(m.envelope,'$.id')='bad'")
  w.channels.accept(room,{id:'bad',text:'早先消息'})
  await until(()=>receipt()?.tries===1)
  w.channels.accept(room,{id:'good',text:'新的事件'})
  await until(()=>w.channels.read(room).some(e=>e.type==='received' && e.messageId==='good'))
  assert.equal(w.channels.read(room).filter(e=>e.type==='issue' && e.messageId==='bad').length,1)
  const {due}=receipt()
  w.reopen()
  broken=false
  w.clock(due-1)
  w.channels.pump()
  await delay(10)
  assert.equal(receipt().state,'pending')
  w.clock(due)
  w.channels.pump()
  await until(()=>receipt().state==='done')
  assert.equal(receipt().last_error,null)
  w.reopen()
  assert.equal(w.channels.read(room).filter(e=>e.type==='received' && e.messageId==='bad').length,1)
  assert.equal(w.core.history('fish',room.id).length,2)
})

test('each participant can reply to the group and choose to listen to its peers',async t=>{
  const w=world(t,{roles:['a','b','c'],onChat:async event=>event.actorId==='human:alice'
    ? {kind:'speak',audience:'group',text:'我在听。'} : listen})
  const room=w.bind({visibility:'group'})
  w.channels.accept(room,{id:'topic',text:'大家聊聊方案'})
  await until(()=>!w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')"))
  const messages=w.channels.read(room).filter(e=>e.type==='message')
  for (const role of ['a','b','c']) {
    assert.equal(messages.filter(message=>message.actorId===role).length,1)
    assert.equal(w.core.history(role,room.id).length,4)
  }
})

test('a self-initiated task links an explicit acceptance or an execution failure to its originating decision',async t=>{
  for (const failed of [false,true]) {
    await t.test(failed?'failure':'success',async t=>{
      const w=world(t,{onWake:async()=>({kind:'work',reason:'按承诺补查',action:{kind:'start',access:'read',title:'查资料',instructions:'核对登记簿'}}),
        onChat:async(_event,input,emit)=>{
          if(input.purpose==='task') {
            if(failed) throw new Error('登记簿不存在')
            emit({type:'activity',event:{id:'read',kind:'command',status:'completed',exitCode:0,output:'登记簿确认周五上线。'}})
            return {text:'周五上线。',checkpoint:{completed:[{step:'核对登记簿',evidence:'read'}]}}
          }
          return listen
        }})
      const room=w.bind()
      await seedGoal(w,room,'origin')
      w.clock(start+2*minute)
      w.channels.life.pump()
      if (!failed) {
        const row=await until(()=>w.core.one("SELECT * FROM channel_task WHERE status='unverified'"))
        const delivery=w.channels.taskView(row).delivery
        w.channels.reviewTask(room,{taskId:row.id,version:delivery.version,attemptId:delivery.attemptId,verdict:'accepted'})
      }
      const actual=await until(()=>w.core.one("SELECT payload FROM event WHERE kind='outcome' AND json_extract(payload,'$.outcome') IS NOT NULL"))
      const event=JSON.parse(actual.payload)
      assert.equal(event.actorId,'system')
      assert.equal(event.outcome.actorId,'fish')
      assert.equal(event.outcome.status,failed?'failure':'success',event.text)
      assert.equal(event.at,start+2*minute)
      assert.equal(event.outcome.domain,'task')
      assert.equal(event.outcome.choiceEventId,w.wakes[0].id)
      assert.equal(event.outcome.evidenceId,event.id)
      assert.deepEqual(event.observerIds,['fish'])
    })
  }
})

test('a retry after a model failure retains its first wake time and can complete without duplicate publication',async t=>{
  let calls=0
  const w=world(t,{onWake:async()=>{if(calls++===0)throw new Error('模型离线');return {kind:'reflect',reason:'重新整理进展'}}})
  w.clock(start+45*minute);w.channels.life.pump()
  await until(()=>w.core.one('SELECT id FROM life_wake WHERE tries=1'))
  w.reopen()
  w.clock(start+48*minute);w.channels.life.pump()
  await until(()=>w.core.one("SELECT id FROM life_wake WHERE result='reflect'"))
  assert.equal(w.wakes.length,2)
  assert.equal(w.wakes[0].id,w.wakes[1].id)
  assert.equal(w.wakes[0].at,w.wakes[1].at)
})

test('a person joining later only receives new group outputs, and removed credentials cannot read',async t=>{
  const w=world(t)
  const alice=w.bind({visibility:'group'})
  w.channels.accept(alice,{id:'earlier',text:'我先说一件事'})
  await until(()=>w.channels.read(alice).some(e=>e.type==='received'))
  const bob=w.bind({visibility:'group',actorId:'human:bob',actorName:'小博'})
  assert.deepEqual(w.channels.read(bob),[])
  assert.throws(()=>w.channels.accept(bob,{id:'quote',text:'引用',replyToId:'earlier'}),/没有收到/)
  w.channels.accept(bob,{id:'hello',text:'小爱在吗',audience:alice.actorId})
  const entry=w.channels.read(bob).find(e=>e.id==='hello')
  assert.equal(entry.audienceKind,'human')
  assert.deepEqual(entry.humanIds,['human:alice','human:bob'])
  const credential=w.channels.credential(alice.id,alice.actorId,alice.actorName)
  w.bind({visibility:'group',actorId:'human:bob',humanIds:['human:bob']})
  assert.throws(()=>w.channels.authenticate(credential),/离开/)
  assert.ok(w.core.history('fish',bob.id).some(e=>e.text==='我先说一件事'))
})

test('a reported result without independent evidence stays unverified and emits no success outcome',async t=>{
  for (const scenario of ['no receipt','remaining work','blocker','uncertain effect','unrelated result','failed receipt']) {
    await t.test(scenario,async t=>{
      const w=world(t,{onChat:async(_event,input,emit)=>{
        if (input.purpose!=='task') return workReply({kind:'start',access:'read',title:'核对日期',instructions:'查发布日期'})
        if(scenario!=='no receipt') emit({type:'activity',event:{
          id:'calendar',kind:'command',status:'completed',exitCode:scenario==='failed receipt'?1:0,output:scenario==='unrelated result'?'目录为空':'十二月四日'}})
        const checkpoint={completed:[{step:'查发布日期',evidence:'calendar'}]}
        if (scenario==='blocker') checkpoint.blockers=['等待确认']
        if (scenario==='remaining work') checkpoint.remaining=['还须复核生产登记簿']
        if (scenario==='uncertain effect') checkpoint.effects=[{action:'已经登记',evidence:'calendar',status:'uncertain'}]
        return {text:'十二月四日',checkpoint}
      }})
      const room=w.bind()
      w.channels.accept(room,{id:'start',text:'麻烦查一下发布日期。'})
      await until(()=>w.core.one("SELECT 1 FROM channel_task WHERE status='unverified'"))
      w.channels.pump()
      const receipts=w.core.rows("SELECT payload FROM event WHERE space_id LIKE 'task:%'").map(r=>JSON.parse(r.payload))
      assert.deepEqual(receipts.map(e=>JSON.parse(e.text).status),['queued','running','unverified'])
      assert.ok(receipts.every(e=>e.kind==='task_state' && !e.outcome))
      assert.ok(w.channels.read(room).some(e=>e.type==='message' && e.actorId==='fish' && e.text.includes('待核实')))
      assert.equal(w.core.one('SELECT status FROM task_attempt').status,'unverified')
    })
  }
})

test('a lost lease interrupts the old task attempt, and only the new attempt can issue a terminal receipt',async t=>{
  const finish=[]
  const w=world(t,{onChat:async(_event,input)=>{
    if(input.purpose!=='task') return workReply({kind:'start',access:'read',title:'核对',instructions:'查日期'})
    return new Promise((resolve,reject)=>finish.push({resolve,reject}))
  }})
  const room=w.bind()
  w.channels.accept(room,{id:'job',text:'查日期'})
  await until(()=>finish.length===1)
  w.clock(start+minute)
  w.channels.pump()
  finish[0].reject(new Error('过期执行返回错误'))
  await until(()=>finish.length===2)
  finish[1].reject(new Error('确实未能读取'))
  await until(()=>w.core.one("SELECT 1 FROM event WHERE json_extract(payload,'$.outcome.status')='failure'"))
  const attempts=w.core.rows('SELECT attempt,status FROM task_attempt ORDER BY started')
  assert.equal(new Set(attempts.map(a=>a.attempt)).size,2)
  assert.deepEqual(attempts.map(a=>a.status),['interrupted','error'])
  const terminal=w.core.rows("SELECT payload FROM event WHERE kind='outcome'")
  assert.equal(terminal.length,1)
  assert.equal(JSON.parse(JSON.parse(terminal[0].payload).text).attemptId,attempts[1].attempt)
})

test('changing and restoring an empty channel roster invalidates a pending invitation',async t=>{
  let release
  const w=world(t,{roles:['fish','dragon'],onWake:()=>new Promise(resolve=>release=resolve)})
  const cfg={visibility:'group',actorId:'fish',humanIds:[]}
  const seat=w.bind(cfg)
  const before=w.core.one('SELECT origin FROM channel_registration').origin
  w.core.run("UPDATE life_clock SET next_at=? WHERE role='fish'",start+minute)
  w.clock(start+minute)
  w.channels.pump()
  await until(()=>release)
  assert.equal(w.wakes[0].sourceKind,'binding')
  w.bind({...cfg,members:['dragon'],actorId:'dragon'})
  w.bind(cfg)
  assert.notEqual(w.core.one('SELECT origin FROM channel_registration').origin,before)
  release({kind:'speak',text:'已过期的主动招呼'})
  await until(()=>w.core.one("SELECT 1 FROM life_wake WHERE result='defer'"))
  assert.deepEqual(w.channels.read(seat),[])
})

test('a task initiated in an empty room identifies its authorization as the source',async t=>{
  const w=world(t,{onWake:async()=>({kind:'work',action:{kind:'start',access:'read',title:'准备新话题',instructions:'找一首歌'}}),
    onChat:async()=>({text:'我想分享一首木吉他曲。'})})
  const room=w.bind()
  w.clock(start+45*minute)
  w.channels.pump()
  const row=await until(()=>w.core.one("SELECT * FROM channel_task WHERE status='unverified'"))
  const task=w.channels.taskView(row)
  assert.deepEqual([task.origin.kind,task.origin.initiatedBy,task.sourceMessageId],['binding','heartbeat',undefined])
  assert.ok(task.origin.eventId.startsWith('binding-'))
  const delivered=w.channels.read(room).find(x=>x.type==='message')
  assert.equal(delivered.replyToId,null)
  assert.equal(delivered.choiceEventId,w.wakes[0].id)
})

test('only a successful check selected for this message before execution can verify delivery',async t=>{
  for (const [scenario,requested,observed,remaining,expected] of [
    ['preselected command','calendar','date-assert',false,'done'],
    ['different command','calendar','echo yes',false,'unverified'],
    ['not preselected',undefined,'date-assert',false,'unverified'],
    ['unfinished work','calendar','date-assert',true,'unverified']
  ]) await t.test(scenario,async t=>{
    const w=world(t,{onChat:async(_event,input,emit)=>{
      if (input.purpose!=='task') return workReply({kind:'start',access:'read',title:'检查',instructions:'检查日期'})
      emit({type:'activity',event:{id:'judge',kind:'command',label:observed,status:'completed',exitCode:0,output:'ok'}})
      return {text:'检查说明。',checkpoint:{remaining:remaining?['待办']:[]}}
    }})
    const room=w.bind({acceptanceChecks:[{id:'calendar',command:'date-assert'}]})
    w.channels.accept(room,{id:'check',text:'检查约定日期',acceptanceCheckId:requested})
    const row=await until(()=>w.core.one("SELECT * FROM channel_task WHERE status IN ('done','unverified','error')"))
    assert.equal(row.status,expected)
    assert.equal(w.core.one("SELECT COUNT(*) n FROM channel_effect WHERE json_extract(payload,'$.outcome.status')='success'").n,expected==='done'?1:0)
  })
})

test('a peer can explicitly return its received delivery, while a newcomer and the author cannot review it',async t=>{
  const w=world(t,{roles:['fish','dragon'],onChat:async(event,input)=>{
    if(input.purpose==='task') return {text:'这是提案草稿'}
    if(input.roleId==='fish' && event.text==='请拟一段提案') return workReply({kind:'start',access:'read',title:'提案',instructions:'拟一段开场'})
    return listen
  }})
  const member=w.bind({visibility:'group',actorId:'dragon',humanIds:[]})
  w.channels.accept(member,{id:'request',text:'请拟一段提案'})
  const task=await until(()=>w.core.one("SELECT * FROM channel_task WHERE status='unverified'"))
  const delivery=w.channels.taskView(task).delivery
  w.channels.pump()
  const request={taskId:task.id,version:delivery.version,attemptId:delivery.attemptId,verdict:'rejected'}
  const author=w.bind({visibility:'group',actorId:'fish',humanIds:[]})
  const newcomer=w.bind({visibility:'group',actorId:'human:bob',humanIds:['human:bob']})
  assert.throws(()=>w.channels.reviewTask(author,request),/他人交付/)
  assert.throws(()=>w.channels.reviewTask(newcomer,request),/未收到/)
  assert.deepEqual(w.channels.reviewTask(member,request),request)
  assert.throws(()=>w.channels.reviewTask(member,{...request,verdict:'accepted'}),/已由收件人验收/)
  assert.equal(w.core.one("SELECT count(*) n FROM channel_effect WHERE json_extract(payload,'$.outcome.status')='failure'").n,1)
})

test('a task delivers its report without replaying complete or unfinished control envelopes',async t=>{
  const w=world(t,{onChat:async(event,input)=>{
    if(input.purpose==='task') return {text:'核对完成。\n<rainbow-action>{"kind":"start","instructions":"INTERNAL"}</rainbow-action>\n附表见记录。\n<rainbow-action>UNFINISHED'}
    if(event.text==='核对') return workReply({kind:'start',title:'核对',instructions:'核对数据',access:'read'})
    return listen
  }})
  const room=w.bind({visibility:'group'})
  w.channels.accept(room,{id:'t',text:'核对'})
  const delivery=await until(()=>w.channels.read(room).find(e=>e.type==='message' && e.taskId))
  assert.match(delivery.text,/核对完成。/)
  assert.match(delivery.text,/附表见记录。/)
  assert.doesNotMatch(delivery.text,/rainbow-action|INTERNAL|UNFINISHED/)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_task').n,1)
})

test('a stale wake cannot reinstall a cancelled and reopened goal in the commit transaction',async t=>{
  let resume,guarded
  const w=world(t,{onWake:async(role,wake,receipt)=>{
    w.core.observe({kind:'heartbeat',id:wake.id,spaceId:wake.spaceId,spaceName:wake.spaceName,visibility:wake.visibility,
      observerIds:wake.observerIds,actorId:role,at:wake.at,timeZone:wake.timeZone,text:'复核承诺'})
    await new Promise(resolve=>resume=resolve)
    guarded=w.core.applyDecision(role,w.core.sceneFor(role,wake.id),{...listen,goals:[{key:'reading',text:'老安排',status:'open'}]},
      null,null,receipt.isCurrent)
    return {kind:'defer'}
  }})
  const room=w.bind()
  await seedGoal(w,room,'root')
  w.clock(start+minute)
  w.channels.pump()
  await until(()=>resume)
  for (const [id,status,text] of [['cancel','cancelled','取消旧安排'],['replace','open','新的约定']]) {
    w.channels.accept(room,{id,text})
    const event=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')=?",id)
    w.core.applyDecision('fish',w.core.sceneFor('fish',event.id),{...listen,goals:[{key:'reading',text,status}]})
  }
  resume()
  await until(()=>guarded)
  assert.equal(guarded.stale,true)
  assert.equal(w.core.current('fish','goal','reading','fish').text,'新的约定')
  assert.equal(w.core.one('SELECT 1 FROM decision WHERE event_id=?',w.wakes[0].id),undefined)
})

test('group work receipts and peer follow-up deliveries share their cause across topics',async t=>{
  const work={kind:'start',access:'read',title:'检查答复',instructions:'检查前一条结果'}
  const w=world(t,{roles:['fish','dragon','cat'],
    onChat:async(event,input)=>{
      if(input.purpose==='task') return {text:'这份答复已读。'}
      if (event.actorId==='human:alice' && input.roleId==='fish' || event.actorId==='fish') return {...workReply(work),replyToId:event.id}
      return listen
    },onWake:async(role)=>role==='fish'?{kind:'work',action:work}:{kind:'reflect'}
  })
  const room=w.bind({visibility:'group'})
  for (const topic of ['root','another']) {
    w.channels.accept(room,{id:topic,text:'检查新计划 '+topic})
    await until(()=>{w.advance(1000);return w.core.one('SELECT count(*) n FROM channel_work_receipt WHERE topic=?',topic).n===3 &&
      !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')") &&
      !w.core.one("SELECT 1 FROM channel_task WHERE status IN ('running','queued')")})
    const receipts=w.core.rows(`SELECT w.*,c.choice_event AS storedChoice,json_extract(m.envelope,'$.topicId') AS deliveredTopic,
      json_extract(m.envelope,'$.chainDepth') AS deliveredDepth,json_extract(m.envelope,'$.choiceEventId') AS deliveredChoice
      FROM channel_work_receipt w JOIN task_choice c USING(task,version) JOIN task_delivery d USING(task,version)
      JOIN channel_message m ON m.id=d.message WHERE w.topic=? ORDER BY w.depth`,topic)
    assert.deepEqual(receipts.map(r=>r.depth),[1,3,3])
    for (const r of receipts) {
      assert.equal(r.operation,'start')
      assert.equal(r.topic,r.deliveredTopic)
      assert.equal(r.deliveredDepth,r.depth+1)
      assert.equal(r.choice_event,r.storedChoice)
      assert.equal(r.choice_event,r.deliveredChoice)
    }
    w.channels.accept(room,{id:topic,text:'检查新计划 '+topic})
    assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt WHERE topic=?',topic).n,3)
  }
  w.clock(start+45*minute)
  w.channels.pump()
  const pulse=await until(()=>w.core.one("SELECT id FROM life_wake WHERE role='fish' AND result='work'"))
  const accepted=w.core.one("SELECT topic,depth FROM channel_work_receipt WHERE role='fish' AND choice_event=?",pulse.id)
  assert.deepEqual([accepted.topic,accepted.depth],[pulse.id,1])
})

test('a due personal commitment can be reconsidered privately when outsiders join or the role leaves',async t=>{
  for(const scenario of ['expanded','left']) await t.test(scenario,async t=>{
    const w=world(t,{roles:['fish','dragon'],onWake:async(_role,wake)=>{
      assert.equal(wake.spaceId,'self:fish')
      assert.deepEqual(wake.observerIds,['fish'])
      assert.equal(wake.sourceId,undefined)
      assert.equal(wake.goal.text,'跟进读书')
      assert.equal(wake.canPublish,false)
      return {kind:'defer',nextAt:start+90*minute,reason:'稍后单独再想想'}
    }})
    const room=w.bind({visibility:'group',disclosure:'participants'})
    await seedGoal(w,room,'old')
    if (scenario==='expanded') w.bind({visibility:'group',humanIds:['human:alice','human:bob']})
    else w.bind({visibility:'group',members:['dragon']})
    w.clock(start+2*minute)
    w.channels.pump()
    await until(()=>w.core.one("SELECT 1 FROM life_wake WHERE result='defer'"))
    assert.equal(w.wakes.length,1)
    assert.equal(w.core.one('SELECT due_at FROM action').due_at,start+90*minute)
    assert.equal(w.channels.read(room).filter(e=>e.type==='message').length,1)
  })
})

test('ongoing work does not prevent a role from talking or hearing its peers',async t=>{
  const finish=Promise.withResolvers()
  const action={kind:'start',title:'听这一段',instructions:'听完给出结果',access:'read'}
  const w=world(t,{roles:['a','b','c'],onChat:async(event,input)=>{
    if(input.purpose==='task') { await finish.promise; return {text:'已听完这一段。'} }
    const speech={kind:'ask',text:'要不要再听一次？',audience:'group',replyToId:event.id}
    return event.actorId==='human:alice' ? {kind:'work',action,speech,replyToId:event.id} : listen
  }})
  const room=w.bind({visibility:'group'})
  w.channels.accept(room,{id:'music',text:'听听这段试唱'})
  await until(()=>w.core.one("SELECT count(*) n FROM channel_task WHERE status='running'").n===3 &&
    !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')"))
  const messages=()=>w.channels.read(room).filter(row=>row.topicId==='music' && row.type==='message')
  assert.equal(messages().length,3)
  finish.resolve()
  await until(()=>{w.advance(1000);return w.core.one('SELECT count(*) n FROM task_delivery').n===3 &&
    !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')")})
  assert.equal(messages().length,6)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,3)
  for(const role of ['a','b','c']) assert.equal(w.core.history(role,room.id).length,7)
})


test('a due commitment retains rejected work for reconsideration while its independent question is delivered',async t=>{
  const started=Promise.withResolvers(), release=Promise.withResolvers(), finish=Promise.withResolvers()
  const w=world(t,{
    onChat:async (event,input)=>{
      if(input.purpose==='task') {await finish.promise; return {text:'初稿'} }
      return event.text==='准备初稿' ? workReply({kind:'start',access:'read',title:'初稿',instructions:'整理初稿'}) : listen
    },
    onWake:async (_role,wake)=>{
      const task=wake.tasks[0]
      started.resolve(task)
      await release.promise
      return {kind:'work',action:{kind:'update',taskId:task.id,version:task.version,instructions:'加一节'},
        speech:{kind:'ask',when:'independent',audience:'human:alice',text:'你更喜欢哪种节奏？'}}
    }
  })
  const room=w.bind()
  w.channels.accept(room,{id:'work',text:'准备初稿'})
  await until(()=>w.core.one("SELECT id FROM channel_task WHERE status='running'"))
  await seedGoal(w,room,'follow')
  w.clock(start+minute)
  w.channels.pump()
  const task=await started.promise
  w.channels.stop(room,task.id)
  release.resolve()
  finish.resolve()
  const wake=await until(()=>w.core.one("SELECT * FROM life_wake WHERE result='ask'"))
  assert.match(wake.reason,/工作未获准/)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt WHERE choice_event=?',wake.id).n,0)
  const action=w.core.one('SELECT status,due_at FROM action WHERE id=?',wake.action_id)
  assert.equal(action.status,'pending')
  assert.ok(action.due_at>start+minute)
  assert.deepEqual(w.channels.read(room).filter(e=>e.choiceEventId===wake.id).map(e=>e.text),['你更喜欢哪种节奏？'])
})

test('ready human and peer receipts alternate without overtaking older messages from the same class',async t=>{
  const entered=Promise.withResolvers(), release=Promise.withResolvers(), seen=[]
  const w=world(t,{roles:['fish','dragon'],onChat:async (event,input)=>{
    if(input.roleId==='fish'){
      seen.push(event.text)
      if(event.text==='正在判断'){entered.resolve();await release.promise}
    }
    return listen
  }})
  const room=w.bind({visibility:'group'})
  w.channels.accept(room,{id:'hold',text:'正在判断'})
  await entered.promise
  for(let n=1;n<=4;n++) w.core.transaction(()=>w.channels.speak(room,'dragon','同伴'+n,{topicId:'hold',chainDepth:1}))
  for(let n=1;n<=2;n++) w.channels.accept(room,{id:'new'+n,text:'真人'+n})
  release.resolve()
  await until(()=>seen.length===7)
  assert.deepEqual(seen,['正在判断','同伴1','真人1','同伴2','真人2','同伴3','同伴4'])
})

test('continuous provider errors stop after the second failed receipt, even after restart',async t=>{
  let attempts=0
  const w=world(t,{onChat:async()=>{attempts++;throw Error('offline')}})
  const room=w.bind()
  const receipt=()=>w.core.one("SELECT * FROM channel_receipt WHERE role='fish' AND tries>0")
  w.channels.accept(room,{id:'blocked',text:'请看看新问题。'})
  await until(()=>receipt()?.tries===1)
  w.clock(receipt().due)
  w.channels.pump()
  await until(()=>receipt().state==='failed')
  w.reopen()
  w.clock(receipt().due+minute)
  w.channels.pump()
  assert.equal(receipt().state,'failed')
  assert.equal(attempts,2)
})
