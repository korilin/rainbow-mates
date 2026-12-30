import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { recordedDelivery } from '../shared/channel-delivery.mjs'
import { calendarQuestion, calendarReply } from '../partner-server/memory/calendar-answer.mjs'
import { answerIntent, experienceDependency, queryPlan } from '../partner-server/memory/query-plan.mjs'
import { planQuestions } from '../partner-server/companion/question-recall.mjs'
import { channels, allPages } from '../test-support/memory-channels.mjs'
import { op } from '../test-support/calendar-service.mjs'
import { planning, drafting, modelPlan, optionsReply } from '../test-support/brain-model.mjs'

const zone='Asia/Shanghai', at=Date.parse('2026-12-03T09:02:54+08:00'),context={queryAt:at,timeZone:zone}
const midnight=date=>Date.parse(date+'T00:00+08:00')
const answer=(query,ctx=context)=>calendarReply(calendarQuestion(query),ctx)

test('日历问句用发言所在地日历和明确时区处理相对日、跨年、星期与当前钟点',()=>{
  for(const [q,day,weekday] of [
    ['下周的周五是几号？','2026-12-11','星期五'],['今天星期几？','2026-12-03','星期四'],
    ['今日的日期是什么？','2026-12-03','星期四'],['当前的日期和星期是什么？','2026-12-03','星期四'],['明日几月几号？','2026-12-04','星期五'],
    ['前天是周几？','2026-12-01','星期二'],['下下周日是哪一天？','2026-12-20','星期日'],
    ['三天后是几号？','2026-12-06','星期日'],['2027年1月1日是礼拜几？','2027-01-01','星期五'],
    ['12月2日是星期几？','2026-12-02','星期三'],['今天几号，星期几？','2026-12-03','星期四'],
  ]) {
    const group=answer(q),plan=queryPlan(q,context)
    assert.deepEqual([group.status,group.queryAt,group.source,group.timezone,group.startMs,group.endMs],
      ['supported',at,'delivery_clock',zone,midnight(day),midnight(day)+86400000],q)
    assert.ok(group.text.includes(weekday),q)
    assert.deepEqual(answerIntent(plan),{factual:true,expected:'calendar',list:false})
    assert.equal(experienceDependency(plan),'current')
  }
  for(const q of ['现在几点了？','现在是什么时间？','今日几点？','几点钟了？','目前几点了呢？']) {
    const reply=answer(q)
    assert.deepEqual([reply.startMs,reply.endMs],[at,at+1])
    assert.match(reply.text,/2026年12月3日 09:02/u)
  }
  const ny=answer('纽约时间今天星期几？')
  assert.equal(ny.timezone,'America/New_York')
  assert.equal(ny.startMs,Date.parse('2026-12-02T00:00-05:00'))
  assert.match(ny.text,/纽约时间.*2026年12月2日.*星期三/u)
  assert.match(answer('现在纽约时间几点了？').text,/12月2日 20:02/u)
  assert.match(answer('纽约当地现在几点？').text,/纽约时间.*12月2日 20:02/u)
  assert.match(answer('今天纽约时间上午十点换算成上海时间是几点？').text,/12月2日 23:00/u)
  const leap=answer('明天是几号？',{queryAt:Date.parse('2028-02-28T23:59+08:00'),timeZone:zone})
  assert.match(leap.text,/2028年2月29日/u)
  const range=answer('下周末是几号？')
  assert.deepEqual([range.startMs,range.endMs],[midnight('2026-12-12'),midnight('2026-12-14')])
  assert.match(range.text,/星期六.*12月13日.*星期日/u)
  for(const q of ['明日几点？','2026年2月30日是星期几？','CST 明天是几号？','火星时间现在几点？',
    '纽约时间上海时间今天是几号？','纽约时间2026年3月8日 02:30是几点？','春节是几号？'])
    assert.equal(answer(q).status,'unknown',q)
  assert.equal(answer('星期五是几号？',{timeZone:zone}).status,'unknown')
  assert.equal(answer('星期五是几号？',{queryAt:at}).status,'unknown')
})

test('带真实行动、发言、期限、指代或来源限定的问句持续读取经历',async()=>{
  for(const q of ['下周五有哪些排期？','他当时说的下周五是几号？','到期了吗？','我们约的是几点？','功能 A 明天几点上线？',
    '开会后三天是几号？','重启之前三天后是几号？','从他回来那天算起过几天是几号？','开幕后日是几号？',
    '他今天说的日期是什么？','会议时间是几点？','前面那条消息是几点？','你还记得今天是什么日子吗？']) {
    assert.equal(queryPlan(q,context).calendar,undefined,q)
    assert.notEqual(answerIntent(queryPlan(q,context)).expected,'calendar',q)
  }
  const [scoped]=await planQuestions('只看产品群，今天是几号？')
  assert.equal(queryPlan(scoped.query,{...context,question:scoped}).calendar,undefined)
  const due=queryPlan('到期了吗？',context)
  assert.equal(experienceDependency(due),'history')
  assert.equal(answerIntent(due).factual,true)
  const [zoned]=await planQuestions('按纽约时间，今天是几号？')
  const request=queryPlan(zoned.query,{...context,question:zoned})
  assert.match(calendarReply(request.calendar,context).text,/纽约时间.*12月2日/u)
  const mixed=await planQuestions('今天星期几，下周五有哪些排期？')
  assert.deepEqual(mixed.map(q=>answerIntent(queryPlan(q.query,{...context,question:q})).expected),['calendar','memory'])
})

test('首次 /v2 日历提问与 MCP 无需本人有任何正式记忆，混合提问逐问保留日历或群内排期的来源',async t=>{
  const reads=new Map()
  let now=at
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=JSON.parse(prompt.split('\n').find(s=>s.startsWith('本条经历：')).slice('本条经历：'.length))
      const ops=root?.body==='功能 A 计划下周五上线。' ? [op(root,'功能 A',root.body,0,'下周五')] : []
      return {text:JSON.stringify({operations:ops})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const ask=event.text.endsWith('？')
    if (planning(prompt)) {
      if(ask) reads.set(event.text,(await allPages(memoryUrl,event.text))[0])
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>now)
  const desk=await w.channel('桌宠','direct')
  const q='下周的周五是几号？'
  const text=await w.send(desk,q,true),mcp=reads.get(q)
  assert.match(text,/2026年12月11日.*星期五/u)
  assert.deepEqual([mcp.memories,mcp.calendarAnswer.text,mcp.calendarAnswer.queryAt,mcp.calendarAnswer.source],[[],text,at,'delivery_clock'])
  assert.equal(w.service.memory.database.get('SELECT COUNT(*) AS n FROM memory').n,0)
  const unknown='火星时间现在几点？'
  assert.equal(await w.send(desk,unknown,true),reads.get(unknown).calendarAnswer.text)
  assert.equal(reads.get(unknown).calendarAnswer.status,'unknown')
  const historical='他当时说的下周五是几号？'
  assert.doesNotMatch(await w.send(desk,historical,true),/12月11日/u)
  assert.equal(reads.get(historical).calendarAnswer,undefined)
  const group=await w.channel('产品群','group','大肥鱼','human:fish')
  await w.send(group,'功能 A 计划下周五上线。')
  const both='下周的周五是几号？下周五有哪些功能计划上线？'
  const compound=await w.send(desk,both,true),page=reads.get(both)
  assert.match(compound,/^1\. .*2026年12月11日.*星期五.*\n2\. .*大肥鱼.*功能 A.*12月11日上线/u)
  assert.deepEqual(page.questions.map(q=>q.answerIntent.expected),['calendar','object'])
  assert.equal(page.questions[0].calendarAnswer.queryAt,at)
  assert.equal(page.questions[1].calendarAnswer,undefined)
  assert.deepEqual(page.memories.map(m=>m.questionIndex),[1])
  await w.reopen()
  now=Date.parse('2026-12-14T08:00+08:00')
  assert.match(await w.send(desk,q,true),/2026年12月25日/u)
  assert.equal(reads.get(q).calendarAnswer.queryAt,now)
  const late='现在几点了？'
  await w.deliver(recordedDelivery({...desk,actorId:'user'},{id:'late-clock',at,timeZone:'America/New_York',text:late}))
  let clock
  const until=Date.now()+5000
  while (!clock && Date.now()<until) {
    const {outputs}=await w.outputs(desk)
    clock=outputs.find(o=>o.type==='message' && o.replyToId==='late-clock')?.text
    if (!clock) await delay(10)
  }
  assert.match(clock,/纽约时间.*2026年12月2日 20:02/u)
  assert.deepEqual([reads.get(late).calendarAnswer.queryAt,reads.get(late).calendarAnswer.queryTimezone],[at,'America/New_York'])
})
