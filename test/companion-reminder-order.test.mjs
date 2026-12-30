import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { reminderRequest, reviewReminderOptions } from '../partner-server/companion/reminder.mjs'
import { channels } from '../test-support/memory-channels.mjs'
import { drafting, planning, modelPlan, offered, optionsReply } from '../test-support/brain-model.mjs'

const at=Date.parse('2026-12-03T12:00+08:00'), due=Date.parse('2026-12-04T15:00+08:00')
const event={kind:'message',id:'origin',actorId:'user',visibility:'direct',at,timeZone:'Asia/Shanghai'}
const read=text=>reminderRequest({...event,text})
const slice=(text,range)=>text.slice(range.start,range.end)

test('提醒前置、后置和句尾时刻共同绑定到本人原话，任务里的地点和引语保留逐字位置',()=>{
  for(const [text,task,message] of [
    ['明天下午三点提醒我喝水。','喝水'],
    ['提醒我明天下午三点喝水。','喝水'],
    ['提醒我，明天下午三点，喝水。','喝水'],
    ['提醒我在这个小窗明天下午三点的时候喝水，好吗？','喝水'],
    ['提醒我喝水，明天下午三点。','喝水'],
    ['提醒我喝水，明天下午三点就行。','喝水'],
    ['提醒我喝水 时间定在明天下午三点。','喝水'],
    ['请在这个小窗提醒我喝水。时间是明天下午三点。','喝水'],
    ['请提醒我喝水。时间是明天下午三点。到点请说“喝水吧”。','喝水','喝水吧'],
    ['提醒我喝水，时间安排在明天下午三点，在这个小窗。','喝水'],
    ['💧 明天下午三点提醒我回复“后天12:00开会”。','回复“后天12:00开会”'],
    ["明天下午三点提醒我回复'后天12:00开会'。","回复'后天12:00开会'"],
    ['明天下午三点提醒我在医院喝水。到点请说“💧该喝水了，别忘带药！”。','在医院喝水','💧该喝水了，别忘带药！'],
    ['提醒我明天下午三点在读书群签到。','在读书群签到'],
    ['提醒我明天下午三点在这个对话回复编辑。','在这个对话回复编辑'],
    ['提醒我明天下午三点回复「他写的“后天六点”」。到时请直接说“该回信了”。','回复「他写的“后天六点”」','该回信了'],
    ['明天下午三点提醒我喝水。也就是明天15:00。','喝水'],
  ]) {
    const r=read(text)
    assert.deepEqual([r.timeText,r.dueAt,r.task,r.message,r.requesterId,r.sourceId],['明天下午三点',due,task,message,'user','origin'],text)
    assert.equal(slice(text,r.evidence.time),r.timeText)
    assert.equal(slice(text,r.evidence.task),task)
    if(message) assert.equal(slice(text,r.evidence.message),message)
  }
  const ny=read('提醒我明天纽约时间12:10在书店取书。')
  assert.deepEqual([ny.task,ny.timeZone,ny.dueAt],['在书店取书','America/New_York',Date.parse('2026-12-03T12:10-05:00')])
  for(const text of [
    '提醒我喝水。','提醒我“明天下午三点喝水”。','请替我翻译“明天下午三点提醒我喝水”。','老师说明天下午三点提醒我喝水。',
    '提醒我明天下午喝水。','提醒我明天下午三点或四点喝水。','明天下午三点提醒我后天下午六点开会。',
    '提醒我喝水，明天下午三点。改到明天下午四点。','请明天下午三点在学校提醒我喝水。','请在学校明天下午三点提醒我喝水。',
    '提醒我明天火星时间12:10喝水。','提醒我明天纽约时间12:10（上海时间）喝水。',
    '提醒我在另一个小窗明天下午三点喝水。','请不要提醒我明天下午三点喝水。','提醒我明天下午三点喝水。不用了。',
    '如果我来了，请提醒我明天下午三点喝水。','提醒我喝水，时间是明天下午三点，前提是我来了。','每天15:00提醒我喝水。',
    '如果我回到家。请明天下午三点提醒我喝水。','每两天一次。请提醒我明天下午三点喝水。','请告诉小王明天下午三点提醒我喝水。',
    '我会明天下午三点提醒我自己喝水。','刚才李明说明天下午三点提醒我喝水。','上次到点请说“旧话”。提醒我明天下午三点喝水。',
    '明天下午三点提醒我喝水。小张到点请说“开会”。',
    '提醒我明天下午三点在另一个小窗喝水。','提醒我明天下午三点私信我喝水。',
    '提醒我参加明天下午三点的会议。','提醒我喝水。今天是十二月三日。','提醒我明天下午三点喝水，到点请说“多喝水。',
    '提醒我明天下午三点喝水。到点请说“喝水”，就发“出发”。','提醒我明天下午三点喝水。到时说特定的那句。',
  ]) assert.equal(read(text)?.dueAt,undefined,text)
})

test('审查碰到任务引语里的另一个时刻仍能受约；错时、拒绝或把已登记误判为未承诺均不能通过',async()=>{
  const text='请提醒我明天下午三点发送“后天18:00开会”。到点请说“该发了”。'
  const request=read(text),reviewed=new Map()
  const choices=[
    ['我答应你，明天下午三点提醒你发送“后天18:00开会”。','accept'],
    ['好，明天下午三点我提醒你发送「后天18:00开会」。到点我会说“该发了”。','accept'],
    ['好，明天下午三点我提醒你。到点我会说“去散步吧”。','accept'],
    ['我会在明天下午四点提醒你发送“后天18:00开会”。','accept'],
    ['我不能答应，明天下午三点不会提醒你。','accept'],
    ['我答应你，明天下午三点提醒你。','uncommitted'],
    ['这个约定我不答应。','uncommitted'],
  ]
  await reviewReminderOptions(choices.map(([text])=>({kind:'speak',text})),request,{...event,text},async prompt=>{
    const {candidates}=JSON.parse(prompt.split('\n').at(-1))
    return {text:JSON.stringify({reviews:candidates.map(c=>({index:c.index,quote:c.text,act:choices[c.index][1]}))})}
  },reviewed,at)
  assert.deepEqual(choices.map(([t])=>reviewed.get(t)),['accept','accept',null,null,null,null,'uncommitted'])
})

test('后置或句尾时间的提醒经 /v2 接受后，重启保留同一约定，到点送出原话，已取消事项无送达',async t=>{
  let now=at, cancelledKey
  const first='请在这个小窗提醒我今天上海时间12:10喝水，到点请说“💧该喝水了”。'
  const second='提醒我散步，时间定在今天上海时间12:20。'
  const cancel='请取消刚才的散步提醒。'
  const w=await channels(t,async({prompt})=>{
    if(prompt.startsWith('核对定时提醒的公开答复')) {
      const {request,candidates}=JSON.parse(prompt.split('\n').at(-1))
      return {text:JSON.stringify({reviews:candidates.map(c=>({index:c.index,quote:c.text,act:request===cancel?'uncommitted':'accept'}))})}
    }
    if(!drafting(prompt) && !planning(prompt)) return {text:'{"operations":[]}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const reply=event.text===first?'好，我会提醒你喝水。':event.text===second?'好，我会提醒你散步。':event.text===cancel?'好的，散步提醒取消。':null
    if(drafting(prompt)) return optionsReply(reply?[{kind:'speak',text:reply}]:[])
    if(reply) return modelPlan(prompt,'speak',event.text===cancel ? {goals:[{key:cancelledKey,status:'cancelled'}]} : {})
    const exact=offered(prompt).find(o=>o.text==='💧该喝水了' && o.audience==='user')
    return modelPlan(prompt,exact?'speak':'listen',{},exact?.optionId)
  },()=>now)
  const pet=await w.channel('桌宠','direct')
  const core=()=>w.service.companion
  const action=word=>core().one("SELECT * FROM action WHERE role='dragon' AND text LIKE ? ORDER BY at DESC",'%'+word+'%')
  const sent=await w.send(pet,first)
  const drink=action('喝水')
  assert.equal(drink.due_at,Date.parse('2026-12-03T12:10+08:00'))
  const book=core().current('dragon','goal',drink.goal_key,'dragon').reminder
  assert.deepEqual([book.task,book.message,slice(first,book.evidence.time)],['喝水','💧该喝水了','今天上海时间12:10'])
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
