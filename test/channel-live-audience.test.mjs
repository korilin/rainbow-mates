import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {setTimeout as delay} from 'node:timers/promises'
import {createPartnerServer} from '../partner-server/server.mjs'
import {recordedDelivery} from '../shared/channel-delivery.mjs'
import {drafting,planning,modelPlan,optionsReply,offered} from '../test-support/brain-model.mjs'

async function until(read) {
  for (let i=0;i<500;i++) {
    const found=await read()
    if (found) return found
    await delay(10)
  }
  assert.fail('等待现场处理超时')
}

async function room(t,model) {
  const dir=await mkdtemp(join(tmpdir(),'rainbow-live-audience-'))
  let now=Date.parse('2026-12-03T14:00:00+08:00'),server
  const start=async()=>{
    server=createPartnerServer({apiKey:'fixture',serviceOptions:{dataDirectory:dir,workspaceRoot:dir,allowWrite:true,
      createMemory:null,clock:()=>now,locate:()=>'/fixture',readCatalog:async()=>({models:[{id:'fixture',efforts:[]}]}),run:model}})
    server.http.listen(0,'127.0.0.1')
    await once(server.http,'listening')
  }
  await start()
  const stop=()=>new Promise(resolve=>server.http.close(resolve))
  t.after(async()=>{await stop();await rm(dir,{recursive:true,force:true})})
  async function api(path,body,token='fixture',method=body?'POST':'GET') {
    const r=await fetch('http://127.0.0.1:'+server.http.address().port+path,{method,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},...(body && {body:JSON.stringify(body)})})
    const json=await r.json()
    assert.ok(r.ok,JSON.stringify(json))
    return json
  }
  for (const id of ['fish','green']) await api('/v1/roles/'+id,{type:'codex',name:id,model:'fixture'},'fixture','PUT')
  const bind=(members=['fish'],humanIds=['user'],extra={})=>api('/v2/channels',{clientId:'live',spaceId:'studio',
    template:'按眼前的听众决定要不要发言。',visibility:'group',timeZone:'Asia/Shanghai',members,humanIds,...extra})
  return {bind,post:(binding,id,text,extra={})=>api('/v2/messages',{id,text,...extra},binding.credential),
    deliver:envelope=>api('/v2/channel-deliveries',envelope),outputs:async binding=>(await api('/v2/outputs',null,binding.credential)).outputs,
    get core(){return server.channels.core},get now(){return now},advance(ms){now+=ms;server.channels.pump()},async restart(){await stop();await start()}}
}
const section=(prompt,key)=>JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"'+key+'":')))
const secret='灰紫密样编号九七'
const trigger='开工吧，也向新同事问个好。'
const safe='欢迎来参加打样。'
const listen=prompt=>drafting(prompt)?optionsReply([]):modelPlan(prompt,'listen')

test('成员在拟稿中加入，原收件只学习一次，重拟只使用新听众可看的材料，工作与交付属于新登记',async t=>{
  const drafts=[], tasks=[], hold=Promise.withResolvers()
  const w=await room(t,async({prompt})=>{
    if (!drafting(prompt) && !planning(prompt)) {
      tasks.push(prompt)
      return {text:'完成本次公开打样。'}
    }
    const {event,members}=section(prompt,'members')
    if (event.text!==trigger) return listen(prompt)
    if (drafting(prompt)) {
      drafts.push({prompt,members:members.map(m=>m.id),original:event.observerIds,reply:event.replyToId,targets:section(prompt,'self').availableAudiences})
      if (drafts.length===1) await hold.promise
      const text=drafts.length===1 ? secret : safe
      const audience=drafts.length===1?'user':'human:new'
      return optionsReply([{kind:'ask',audience,text},{kind:'work',action:{kind:'start',access:'read',title:'打样',instructions:'整理公开样张。'}}])
    }
    const proposal=JSON.parse(modelPlan(prompt,'work').text)
    proposal.candidates[0].speechOptionId=offered(prompt).find(item=>item.kind==='ask').optionId
    return {text:JSON.stringify(proposal)}
  })
  const privateRoom=await w.bind(['fish'],['user'],{disclosure:'participants'})
  await w.post(privateRoom,'swatch',secret)
  await until(async()=>(await w.outputs(privateRoom)).some(o=>o.type==='received' && o.messageId==='swatch'))
  const small=await w.bind(['fish'],['user'],{disclosure:'public'})
  await w.post(small,'start',trigger,{audience:'fish',replyToId:'swatch'})
  await until(()=>drafts.length===1)
  const wide=await w.bind(['fish','green'],['user','human:new'])
  const guest=await w.bind(['fish','green'],['user','human:new'],{actorId:'human:new'})
  hold.resolve()
  const done=await until(async()=>(await w.outputs(guest)).find(o=>o.task?.delivery))
  const output=await w.outputs(guest)
  assert.equal(drafts.length,2)
  assert.ok(drafts[0].prompt.includes(secret))
  assert.ok(!drafts[1].prompt.includes(secret))
  assert.ok(drafts[0].reply)
  assert.equal(drafts[1].reply,undefined)
  assert.deepEqual(drafts[1].original,['fish'])
  assert.ok(drafts[1].members.includes('green') && drafts[1].targets.includes('human:new'))
  const words=output.filter(o=>o.type==='message' && o.actorId==='fish' && !o.taskId)
  assert.ok(output.filter(o=>o.actorId==='fish').every(o=>o.replyToId===null))
  assert.deepEqual(words.map(o=>[o.text,o.audience,o.observerIds]),[[safe,'human:new',['fish','green']]])
  assert.ok(output.every(o=>!JSON.stringify(o).includes(secret)))
  assert.equal(tasks.length,1)
  assert.ok(!tasks[0].includes(secret))
  const origin=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='start'").id
  assert.equal(w.core.eventFor('green',origin),null)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_choice WHERE event_id=?',origin).n,1)
  const a=w.core.one('SELECT anchor,audience_origin FROM task_choice WHERE task=? AND version=1',done.task.id)
  assert.equal(a.anchor,origin)
  assert.deepEqual(w.core.eventFor('fish',a.audience_origin).observerIds,['fish','green'])
  assert.deepEqual(w.core.eventFor('fish',a.audience_origin).humanIds,['human:new','user'])
  await w.restart()
  assert.equal((await w.outputs(wide)).filter(o=>o.text===safe).length,1)
})

test('旧收件首次处理使用当前登记，participants 扩容后仍可私下判断，原消息不会补发给新成员',async t=>{
  const shown=[],plans=[]
  const pub='向现在场的人们问好。', restricted='仅在场的人知道这份草稿。'
  const w=await room(t,async({prompt})=>{
    const {event}=section(prompt,'members')
    if (![pub,restricted].includes(event.text)) return listen(prompt)
    if (drafting(prompt)) {
      shown.push({text:event.text,targets:section(prompt,'self').availableAudiences})
      return optionsReply([{kind:'speak',text:'很高兴在这里见面。'}])
    }
    plans.push({text:event.text,options:offered(prompt)})
    return modelPlan(prompt,event.text===pub?'speak':'reflect')
  })
  const old=await w.bind()
  const packet=(binding,id,text)=>recordedDelivery({...binding,actorId:'user'},{id,text,at:w.now,timeZone:'Asia/Shanghai'})
  const first=packet(old,'old-public',pub)
  w.advance(1000)
  const priv=await w.bind(['fish'],['user'],{disclosure:'participants'})
  const hidden=packet(priv,'old-private',restricted)
  w.advance(1000)
  const added=await w.bind(['fish','green'],['user','human:new'],{disclosure:'public'})
  await w.deliver(first)
  await until(async()=>(await w.outputs(added)).some(o=>o.text==='很高兴在这里见面。'))
  await w.bind(['fish','green'],['user','human:new'],{disclosure:'participants'})
  await w.deliver(hidden)
  await until(()=>plans.some(p=>p.text===restricted))
  assert.deepEqual(shown.map(s=>s.text),[pub])
  assert.ok(shown[0].targets.includes('human:new') && shown[0].targets.includes('green'))
  assert.deepEqual(plans.find(p=>p.text===restricted).options,[])
  for (const id of ['old-public','old-private']) {
    const row=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')=?",id)
    assert.ok(w.core.eventFor('fish',row.id))
    assert.equal(w.core.eventFor('green',row.id),null)
  }
})

test('离开后重入使旧草稿失效，持续变动延后同一收件，重启后按新登记恢复',async t=>{
  const gates=[Promise.withResolvers(),Promise.withResolvers()],seen=[]
  const text='继续讨论排练。'
  const w=await room(t,async({prompt})=>{
    const {event}=section(prompt,'members')
    if (event.text!==text) return listen(prompt)
    if (drafting(prompt)) {
      const index=seen.length
      seen.push(section(prompt,'self').availableAudiences)
      if (gates[index]) await gates[index].promise
      return optionsReply([{kind:'speak',text:'第'+(index+1)+'份草稿。'}])
    }
    return modelPlan(prompt,'speak')
  })
  const old=await w.bind()
  await w.post(old,'churn',text)
  await until(()=>seen.length===1)
  await w.bind(['green'])
  const returned=await w.bind()
  gates[0].resolve()
  await until(()=>seen.length===2)
  await w.bind(['fish'],['user','human:new'])
  gates[1].resolve()
  const pending=await until(()=>w.core.one("SELECT message,due FROM channel_receipt WHERE role='fish' AND state='pending' AND scene_retries=2"))
  assert.ok(pending.due>w.now)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_choice WHERE event_id=?',pending.message).n,0)
  await w.restart()
  w.advance(pending.due-w.now+1)
  await until(async()=>(await w.outputs(returned)).some(o=>o.text==='第3份草稿。'))
  assert.equal(seen.length,3)
  assert.ok(seen[2].includes('human:new'))
  assert.deepEqual((await w.outputs(returned)).filter(o=>o.type==='message' && o.choiceEventId===pending.message).map(o=>[o.text,o.replyToId]),[['第3份草稿。',null]])
})

test('公开提问可以在收紧后的群内作答；同一名单转为公开时，旧的成员限定消息只作私评',async t=>{
  const decisions=[]
  const w=await room(t,async({prompt})=>{
    const {event}=section(prompt,'members')
    if (event.actorId!=='user') return listen(prompt)
    if (drafting(prompt)) return optionsReply([{kind:'speak',text:'收到，稍后核对。'}])
    const allowed=offered(prompt).some(o=>o.kind==='speak')
    decisions.push([event.text,allowed])
    return modelPlan(prompt,allowed?'speak':'reflect')
  })
  const pub=await w.bind(),speak='帮我核对这份公开简报。',privateText='请看看限定发给当场成员的简报。'
  const packet=(from,id,text)=>recordedDelivery({...from,actorId:'user'},{id,text,at:w.now,timeZone:'Asia/Shanghai'})
  const first=packet(pub,'first',speak)
  w.advance(1000)
  const restricted=await w.bind(['fish'],['user'],{disclosure:'participants'})
  await w.deliver(first)
  const answer=await until(async()=>(await w.outputs(restricted)).find(o=>o.replyToId==='first'))
  assert.equal(answer.disclosure,'participants')
  const second=packet(restricted,'second',privateText)
  w.advance(1000)
  const open=await w.bind(['fish'],['user'],{disclosure:'public'})
  await w.deliver(second)
  await until(async()=>(await w.outputs(open)).some(o=>o.type==='received' && o.messageId==='second'))
  assert.deepEqual(decisions,[[speak,true],[privateText,false]])
  assert.ok(!(await w.outputs(open)).some(o=>o.replyToId==='second'))
})

test('发布失败的持久草稿在扩容重启后失效，同一观察只提交重新拟定的一项选择',async t=>{
  let drafts=0
  const w=await room(t,async({prompt})=>{
    const {event}=section(prompt,'members')
    if (event.text!=='继续记录。') return listen(prompt)
    if (drafting(prompt)) {
      drafts++
      const wide=section(prompt,'self').availableAudiences.includes('green')
      return optionsReply([{kind:'speak',text:wide?'这是新场合的发言。':'这是原场合的发言。'}])
    }
    return modelPlan(prompt,'speak')
  })
  const original=await w.bind()
  w.core.db.exec(`CREATE TEMP TRIGGER fail_stage BEFORE INSERT ON channel_message
    WHEN json_extract(NEW.envelope,'$.replyToId')='retry' BEGIN SELECT RAISE(ABORT,'stage unavailable'); END`)
  await w.post(original,'retry','继续记录。')
  const saved=await until(()=>w.core.one("SELECT message,draft,due FROM channel_receipt WHERE tries=1 AND draft IS NOT NULL"))
  assert.equal(JSON.parse(saved.draft).response.text,'这是原场合的发言。')
  assert.equal(w.core.one('SELECT count(*) n FROM brain_choice WHERE event_id=?',saved.message).n,0)
  const wide=await w.bind(['fish','green'])
  await w.restart()
  w.advance(saved.due-w.now+1)
  await until(async()=>(await w.outputs(wide)).some(o=>o.type==='message' && o.choiceEventId===saved.message))
  assert.deepEqual((await w.outputs(wide)).filter(o=>o.type==='message' && o.choiceEventId===saved.message).map(o=>[o.text,o.replyToId]),[['这是新场合的发言。',null]])
  assert.equal(drafts,2)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_choice WHERE event_id=?',saved.message).n,1)
})

test('扩容后旧公开事实可回忆，但模型指定新读者打不开的引用须重拟',async t=>{
  let oldId,attempts=0
  const sentence='功能 A 周五上线。', invitation='今天聊点什么？', independent='今晚想聊聊音乐。'
  const w=await room(t,async({prompt})=>{
    const event=section(prompt,'members').event
    if (event.text!==invitation) return listen(prompt)
    if (drafting(prompt)) {
      const state=section(prompt,'self')
      if (state.self.roleId!=='fish') return optionsReply([])
      assert.ok(state.workingMemory.some(row=>row.text===sentence))
      assert.ok(!state.availableReplyTargets.some(row=>row.id===oldId))
      return optionsReply([{kind:'speak',text:independent,replyToId:attempts++===0?oldId:null}])
    }
    return modelPlan(prompt,section(prompt,'role').role.id==='fish'?'speak':'listen')
  })
  const small=await w.bind()
  await w.post(small,'launch',sentence)
  oldId=(await until(()=>w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='launch'"))).id
  await until(()=>w.core.eventFor('fish',oldId))
  const wide=await w.bind(['fish','green'],['user','human:new'])
  const guest=await w.bind(['fish','green'],['user','human:new'],{actorId:'human:new'})
  await w.post(wide,'greeting',invitation)
  const spoken=await until(async()=>(await w.outputs(guest)).find(row=>row.text===independent))
  assert.equal(attempts,2)
  assert.deepEqual([spoken.replyToId,spoken.replyIntent,spoken.topicId],[null,'independent',spoken.id])
  assert.equal(w.core.eventFor('green',oldId),null)
  assert.ok(!(await w.outputs(guest)).some(row=>row.id==='launch'))
})
