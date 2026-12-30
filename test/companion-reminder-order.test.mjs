import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { appointment, nextReminder } from '../partner-server/companion/reminder.mjs'
import { channels } from '../test-support/memory-channels.mjs'
import { drafting, planning, modelPlan, understanding, reviewing, json, expressionReply, line } from '../test-support/brain-model.mjs'

const at=Date.parse('2026-12-03T12:00+08:00'), due=Date.parse('2026-12-04T15:00+08:00')
const event={kind:'message',id:'origin',actorId:'user',visibility:'direct',at,timeZone:'Asia/Shanghai'}
const slice=(text,range)=>text.slice(range.start,range.end)
test('同一时间表达式不依赖原文语序，引用、时区和精度由程序核对',()=>{
  const input={task:'喝水',timeText:'明天下午三点',expr:{op:'offset',days:1,clock:'15:00'}}
  for(const text of ['明天下午三点喊我喝水','喝水这事拜托了，明天下午三点','💧记得喝水，明天下午三点']){
    const r=appointment({...event,text},input,at)
    assert.equal(r.dueAt,due)
    assert.equal(slice(text,r.evidence.task),'喝水')
    for (const patch of [{message:'不存在'},{timeZone:'America/New_York'},{task:'散步'},{expr:{op:'offset',days:1}},{expr:{op:'unknown'}}])
      assert.throws(()=>appointment({...event,text},{...input,...patch},at))
    assert.throws(()=>appointment({...event,text},input,due))
    assert.throws(()=>appointment({...event,text,actorId:'other-role'},input,at))
  }
})

test('后置或句尾时间的提醒经 /v2 接受后，重启保留同一约定，到点送出原话，已取消事项无送达',async t=>{
  let now=at, cancelledKey
  const first='请在这个小窗提醒我今天上海时间12:10喝水，到点请说“💧该喝水了”。'
  const second='提醒我散步，时间定在今天上海时间12:20。'
  const cancel='请取消刚才的散步提醒。'
  const w=await channels(t,async({prompt})=>{
    if(understanding(prompt)) return json({questions:[]})
    if(reviewing(prompt)) return json({valid:true})
    if(!drafting(prompt) && !planning(prompt)) return json({operations:[]})
    const {event}=line(prompt,'members')
    const drink=event.text===first
    if(drafting(prompt)) return expressionReply({text:event.text===cancel?'好的，取消散步提醒。':drink?'我会提醒你喝水。':'我会提醒你散步。'})
    if(event.text===cancel) return modelPlan(prompt,'speak',{goals:[{key:cancelledKey,status:'cancelled'}]})
    const clock=drink?'12:10':'12:20'
    return modelPlan(prompt,'speak',{intent:{purpose:'acceptReminder',appointment:{task:drink?'喝水':'散步',
      timeText:'今天上海时间'+clock,message:drink?'💧该喝水了':undefined,expr:{op:'offset',days:0,clock}}}})
  },()=>now)
  const pet=await w.channel('桌宠','direct')
  const core=()=>w.service.companion
  const action=word=>core().one("SELECT * FROM action WHERE role='dragon' AND text LIKE ? ORDER BY at DESC",'%'+word+'%')
  const sent=await w.send(pet,first)
  const drink=action('喝水')
  assert.equal(drink.due_at,Date.parse('2026-12-03T12:10+08:00'))
  const book=core().current('dragon','goal',drink.goal_key,'dragon').reminder
  assert.deepEqual([book.task,book.message,slice(first,book.evidence.timeText)],['喝水','💧该喝水了','今天上海时间12:10'])
  now++
  await w.send(pet,second)
  const walk=action('散步')
  assert.equal(walk.due_at,Date.parse('2026-12-03T12:20+08:00'))
  cancelledKey=walk.goal_key
  now++
  await w.send(pet,cancel)
  assert.equal(action('散步').status,'cancelled')
  await w.reopen()
  assert.equal(action('喝水').id,drink.id)
  now=drink.due_at
  const stop=Date.now()+5000
  while(action('喝水').status==='pending' && Date.now()<stop) await delay(25)
  assert.deepEqual([action('喝水').status,core().current('dragon','goal',drink.goal_key,'dragon').status],['delivered','done'])
  now=walk.due_at+1
  await delay(1100)
  assert.equal(action('散步').status,'cancelled')
  const {outputs}=await w.outputs(pet)
  const dueOutputs=outputs.filter(o=>o.type==='message' && o.actorId==='dragon' && o.at>=drink.due_at)
  assert.deepEqual(dueOutputs.map(o=>[o.text,o.replyToId]),[['💧该喝水了',sent]])
})

test('周期取原始日历日，月末不漂移，跨越离线期间不逐次补发',()=>{
  const r=appointment({...event,text:'每个月31日15:00喝水'},{task:'喝水',repeatText:'每个月',timeText:'31日15:00',
    expr:{op:'recurrence',frequency:'month',interval:1,start:{op:'absolute',date:'2026-12-31',clock:'15:00'}}},at)
  const next=nextReminder(r,Date.parse('2027-01-31T15:01+08:00'))
  assert.equal(next.dueAt,Date.parse('2027-03-31T15:00+08:00'))
  assert.equal(nextReminder(next,next.dueAt).dueAt,Date.parse('2027-05-31T15:00+08:00'))
})
