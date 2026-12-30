import assert from 'node:assert/strict'
import test from 'node:test'
import { reminderRequest } from '../partner-server/companion/reminder.mjs'
import { channels } from '../test-support/memory-channels.mjs'
import { drafting,planning,modelPlan,offered,optionsReply } from '../test-support/brain-model.mjs'

const at=Date.parse('2026-12-03T12:00:00+08:00')
const due=Date.parse('2026-12-03T12:10:00+08:00')
const source='今天是 12 月 3 日。请你答应我今天上海时间 12:10，在这个小窗主动提醒我喝水。到点请说“该喝水了”，发出来以后这项承诺就完成了。'
const accepted='好，我答应你：今天上海时间 12:10，我会在这个小窗主动说“该喝水了”。到点发出来，这项承诺就完成了。'
const event={kind:'message',id:'source',actorId:'user',visibility:'direct',at,timeZone:'Asia/Shanghai'}

test('提醒时刻来自紧邻动作的原文，按指定时区解释相对日并保留原话',()=>{
  const read=(text,fields)=>reminderRequest({...event,text,...fields})
  const span=word=>({start:source.indexOf(word),end:source.indexOf(word)+word.length})
  assert.deepEqual(read(source),{sourceId:event.id,requesterId:'user',timeText:'今天上海时间 12:10',timeZone:'Asia/Shanghai',
    dueAt:due,task:'喝水',message:'该喝水了',evidence:{time:span('今天上海时间 12:10'),task:span('喝水'),message:span('该喝水了')}})
  for (const text of ['今天是12月3日，请十分钟后提醒我喝水。','请在12:10提醒我喝水。','上海时间今天12:10提醒我喝水。'])
    assert.equal(read(text).dueAt,due,text)
  assert.equal(read('请在明天纽约时间12:10提醒我取药。').dueAt,Date.parse('2026-12-03T12:10-05:00'))
  assert.equal(read('明天 America/New_York 12:10 提醒我取药。').dueAt,Date.parse('2026-12-03T12:10-05:00'))
  for (const text of ['今天是12月3日，请提醒我喝水。','现在是12:10，请提醒我喝水。','明天，12:10提醒我喝水。',
    '请在火星时间12:10提醒我喝水。','请在12:10 CST提醒我喝水。','请在11:10提醒我喝水。',
    '请在今天12:10或明天12:20提醒我喝水。','请在明天下午提醒我喝水。','请在另一个群12:10提醒我喝水。',
    '如果我没回来，12:10提醒我喝水。','每周五12:10提醒我喝水。']) {
    assert.equal(read(text).dueAt,undefined,text)
  }
  assert.equal(read('明天纽约时间凌晨一点半提醒我开会。',{at:Date.parse('2026-10-31T12:00-04:00')}).dueAt,undefined)
  assert.equal(read('明天纽约时间凌晨两点半提醒我开会。',{at:Date.parse('2026-03-07T12:00-05:00')}).dueAt,undefined)
})

test('从 /v2 受约到行动同笔落库，以根消息校正错误毫秒；提问、拒绝、倾听不登记冒认的提醒',async t=>{
  const none='我想先确认一下，你说的是哪个时区？', reject='这个提醒我没法答应。', suggest='要不要改到明天中午？'
  const cases=new Map([
    [source,{text:accepted,kind:'ask',act:'accept',wrongGoal:true}],
    ['明天纽约时间12:10提醒我取药。',{text:'收到，明天纽约时间12:10我会提醒你取药。',kind:'speak',act:'accept'}],
    ['请今天12:15提醒我整理桌面。',{text:'好，今天14:50我提醒你整理桌面。',kind:'speak',act:'accept',wrongGoal:true}],
    ['请今天12:20提醒我检查草稿。',{text:reject,kind:'speak',act:'uncommitted',wrongGoal:true}],
    ['今天12:30提醒我交稿。',{text:suggest,kind:'ask',act:'uncommitted',wrongGoal:true}],
    ['今天是12月3日，提醒我散步。',{text:none,kind:'ask',act:'uncommitted',wrongGoal:true}],
    ['请今天12:40提醒我打电话。',{text:'我答应你，届时我会提醒你。',kind:'speak',act:'accept',choose:'listen',wrongGoal:true}],
    ['请在火星时间12:10提醒我喝茶。',{text:'已经安排好了。',kind:'speak',act:'accept',wrongGoal:true}],
    ['今天上海时间12:25提醒我休息。',{text:'12 月 3 日上海时间 12:25 已经过了。',kind:'speak',act:'uncommitted',clockConflict:true}],
    ['今天上海时间12:28提醒我出门。',{text:'今天是12月4日。需要改期吗？',kind:'ask',act:'uncommitted',clockConflict:true}],
  ])
  const w=await channels(t,async({prompt})=>{
    if (prompt.startsWith('核对定时提醒的公开答复')) {
      assert.match(prompt,/角色服务会同时保存约定与定时行动/u)
      const {request,candidates}=JSON.parse(prompt.split('\n').at(-1))
      return {text:JSON.stringify({reviews:candidates.map(c=>({index:c.index,quote:c.text,act:cases.get(request)?.act}))})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{"operations":[]}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const item=cases.get(event.text)
    if (event.text===source) {
      assert.match(prompt,/角色服务会同时保存约定与定时行动/u)
      const key=drafting(prompt) ? 'self' : 'role'
      const {clock}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"'+key+'":')))
      assert.equal(clock.serverNow,'2026-12-03 12:00:00 [Asia/Shanghai]')
      assert.equal(clock.target,'2026-12-03 12:10:00 [Asia/Shanghai]')
      assert.equal(clock.inFuture,true)
    }
    if (drafting(prompt)) return optionsReply(item?[{kind:item.kind,text:item.text}]:[])
    const kind=item && offered(prompt).some(opt=>opt.kind===item.kind) ? item.choose ?? item.kind : 'listen'
    return modelPlan(prompt,kind,item?.wrongGoal ? {goals:[{kind:'commitment',status:'open',key:'model-key',text:'错误换算的提醒',
      dueAt:Date.parse('2026-12-03T14:50+08:00')}]} : {})
  },()=>at)
  const pet=await w.channel('桌宠','direct','大肥鱼','user'), core=w.service.companion
  for(const [text,item] of cases) {
    const inputId=await w.send(pet,text)
    const [row]=core.rows("SELECT id FROM event WHERE json_extract(payload,'$.text')=? AND kind='message'",text)
    assert.ok(row,inputId)
    const response=core.turnResult('dragon',row.id)
    const actions=core.rows('SELECT * FROM action WHERE role=? AND event_id=?','dragon',row.id)
    const good=text===source || text.includes('纽约')
    if (good) {
      assert.equal(response.text,item.text)
      assert.equal(actions.length,1)
      const [action]=actions
      const goal=core.current('dragon','goal',action.goal_key,'dragon')
      assert.equal(action.status,'pending')
      assert.equal(action.due_at,text===source?due:Date.parse('2026-12-03T12:10-05:00'))
      assert.equal(action.due_at,goal.dueAt)
      assert.equal(action.space_id,core.eventFor('dragon',row.id).spaceId)
      assert.equal(goal.reminder.sourceId,row.id)
      assert.equal(core.one('SELECT event_id FROM action_anchor WHERE action_id=?',action.id).event_id,row.id)
      if (text===source) {
        assert.equal(goal.reminder.message,'该喝水了')
        assert.equal(goal.reminder.task,'喝水')
      }
    } else {
      assert.deepEqual(actions,[],text)
      if (item.act==='uncommitted' && !item.clockConflict) assert.equal(response.text,item.text)
      else assert.equal(response.kind,'listen')
    }
  }
  assert.equal(core.current('dragon','goal','model-key','dragon'),null)
})
