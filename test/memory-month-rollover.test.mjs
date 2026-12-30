import assert from 'node:assert/strict'
import test from 'node:test'
import { calendarSpans, resolveMemoryTime } from '../partner-server/memory/event.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { op } from '../test-support/calendar-service.mjs'
import { allPages, channels } from '../test-support/memory-channels.mjs'
import { drafting, planning, modelPlan, optionsReply } from '../test-support/brain-model.mjs'

const zone='Asia/Shanghai',at=Date.parse('2026-12-03T09:00+08:00')
const midnight=date=>Date.parse(date+'T00:00+08:00')
const plan=q=>queryPlan(q,{queryAt:at,timeZone:zone})

test('未写年份的月和月日按本地民用日期选择年份，整月以月末决定是否已经过去',()=>{
  for(const [raw,direction,from,to,precision] of [
    ['1 月','future','2027-01-01','2027-02-01','month'],['一月份','past','2026-01-01','2026-02-01','month'],
    ['十二月份','future','2026-12-01','2027-01-01','month'],['12月','past','2026-12-01','2027-01-01','month'],
    ['12月','unknown','2026-12-01','2027-01-01','month'],['下个月','past','2027-01-01','2027-02-01','month'],
    ['上个月','future','2026-11-01','2026-12-01','month'],['明年的1月份','past','2027-01-01','2027-02-01','month'],
    ['2026 年 1 月','future','2026-01-01','2026-02-01','month'],['2月3号','future','2027-02-03','2027-02-04','day'],
    ['12月2号','future','2027-12-02','2027-12-03','day'],['12月4日','past','2025-12-04','2025-12-05','day'],
  ]) {
    const t=resolveMemoryTime(raw,at,zone,{direction})
    assert.deepEqual([t.startMs,t.endMs,t.precision],[midnight(from),midnight(to),precision],raw+'/'+direction)
  }
  for (const raw of ['1月','1月2日','某年的1月','13月份','两三月','农历一月']) {
    assert.equal(resolveMemoryTime(raw,at,zone,{direction:'unknown'}).startMs,null,raw)
  }
  const nearNewYear=Date.parse('2027-01-01T01:00+08:00')
  const ny=resolveMemoryTime('纽约时间12月',nearNewYear,zone),sh=resolveMemoryTime('上海时间12月',nearNewYear,zone)
  assert.deepEqual([ny.startMs,ny.endMs],[Date.parse('2026-12-01T00:00-05:00'),Date.parse('2027-01-01T00:00-05:00')])
  assert.deepEqual([sh.startMs,sh.endMs],[midnight('2027-12-01'),midnight('2028-01-01')])
  assert.equal(resolveMemoryTime('2月29日',Date.parse('2027-12-01T00:00+08:00'),zone).startMs,midnight('2028-02-29'))
  assert.equal(resolveMemoryTime('2月29日',at,zone).startMs,null)
  assert.equal(plan('1月有哪些功能计划上线？').times[0].startMs,midnight('2027-01-01'))
  assert.equal(plan('1月说过哪些功能的上线计划？').times[0].startMs,midnight('2026-01-01'))
  assert.equal(plan('12月2日有哪些上线计划？').times[0].startMs,midnight('2026-12-02'))
  for (const [raw,direction,first,last] of [
    ['12月至1月','future','2026-12-01','2027-02-01'],['12月至1月','past','2025-12-01','2026-02-01'],
    ['2028年12月至1月','past','2028-12-01','2029-02-01'],['12月至2025年1月','future','2024-12-01','2025-02-01'],
  ]) {
    const time=resolveMemoryTime(raw,at,zone,{direction})
    assert.deepEqual([time.startMs,time.endMs,time.rule],[midnight(first),midnight(last),{startPrecision:'month',endPrecision:'month'}])
  }
})

test('群内「功能 A 计划在 1 月上线」经 /v2 和 MCP 保留月份、绝对年与原话，具体日和月内单日筛选均不冒认',async t=>{
  const reads=new Map()
  let clock=at
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=JSON.parse(prompt.split('\n').find(s=>s.startsWith('本条经历：')).slice('本条经历：'.length))
      const match=/^功能 ([A-I]) 计划在\s*(.*?)\s*上线。$/u.exec(root?.body)
      if(!match) return {text:'{"operations":[]}'}
      const operation=op(root,'功能 '+match[1],root.body,0,match[2])
      if(match[1]==='A') Object.assign(operation,{kind:'fact',slots:[],times:[]})
      if(match[1]==='I') operation.times[0].direction='past'
      return {text:JSON.stringify({operations:[operation]})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const question=event.text.endsWith('？')
    if (planning(prompt)) {
      if (question) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(page=>page.memories))
      return modelPlan(prompt,question?'speak':'listen')
    }
    return optionsReply(question?[{kind:'speak',factId:'answer'}]:[])
  },()=>++clock)
  const room=await w.channel('产品群','group','大肥鱼','human:fish'),pet=await w.channel('桌宠','direct')
  const dates={A:'1 月',B:'12月',C:'下个月',D:'今年1月',E:'某年1月',F:'明年1月12日',G:'明年',H:'12月至1月',I:'二月'}
  for (const [name,raw] of Object.entries(dates)) await w.send(room,'功能 '+name+' 计划在 '+raw+'上线。')
  const ask=async q=>({text:await w.send(pet,q,true),rows:reads.get(q).filter(r=>r.answerEvidence.status==='supported')})
  const month='大肥鱼给功能 A 排在几月上线？'
  const answer=await ask(month),[row]=answer.rows,[proof]=row.answerEvidence.answers
  assert.match(answer.text,/大肥鱼.*功能 A.*2027年1月上线/u)
  assert.doesNotMatch(answer.text,/\d日|\d:\d/u)
  assert.deepEqual([answer.rows.length,proof.value,proof.precision,proof.startMs,proof.endMs,proof.sources[0].quote],
    [1,'1 月','month',midnight('2027-01-01'),midnight('2027-02-01'),'1 月'])
  const day=await ask('功能 A 具体是哪一天上线？')
  assert.deepEqual(day.rows,[])
  assert.match(day.text,/2027年1月上线。原话没有说明具体哪一天/u)
  assert.match((await ask('功能 F 计划在哪个月上线？')).text,/2027年1月上线/u)
  const year=await ask('功能 G 计划在哪个月上线？')
  assert.deepEqual(year.rows,[])
  assert.match(year.text,/2027年上线。原话没有说明具体哪个月/u)
  assert.match((await ask('功能 H 计划什么时候上线？')).text,/2026年12月至2027年1月上线/u)
  assert.match((await ask('功能 I 计划几月上线？')).text,/2027年2月上线/u)
  for(const [raw,letters] of [['1 月','ACF'],['明年一月','ACF'],['2026年1月','D'],['12月','B'],
    ['2027年1月1日',''],['2027年1月31日',''],['2027年1月12日','F'],['2027年2月','I']]) {
    const {rows}=await ask(raw+'有哪些功能计划上线？')
    assert.deepEqual(rows.map(r=>r.answerEvidence.answers[0].value).sort(),[...letters].map(c=>'功能 '+c),raw)
  }
  await w.reopen()
  clock=Date.parse('2027-02-08T09:00+08:00')
  assert.match((await ask(month)).text,/2027年1月上线/u)
  assert.deepEqual((await ask('过去的1月份有哪些功能计划上线？')).rows.map(r=>r.answerEvidence.answers[0].value).sort(),['功能 A','功能 C','功能 F'])
  assert.deepEqual((await ask('功能 E 具体是哪一天上线？')).rows,[])
})

test('同版本原文补核由发言时钟重算月份；排期只能证明月份和相容的筛选',()=>{
  const raw='1 月',body='功能 A 计划在 '+raw+' 上线。'
  const source={id:'m',start:0,end:body.length,body,at,timezone:zone,calendarSpans:calendarSpans(body)}
  const row={id:'id',version:1,kind:'plan',slots:[],times:[],sources:[source],reasons:[],
    answerEvidence:{status:'unknown',missing:['date'],contradicted:[],answers:[],conditions:[]}}
  const check=q=>verifiedJudgment({id:'id',version:1,status:'supported',evidence:[{field:'date',role:'target_time',
    sourceId:source.id,quote:body,timeText:raw}]},row,plan(q),[source])
  assert.equal(check('功能 A 计划几月上线？').answers[0].startMs,midnight('2027-01-01'))
  assert.equal(check('功能 A 计划具体哪一天上线？'),null)
  assert.equal(check('2026年1月的功能 A 计划何时上线？'),null)
})
