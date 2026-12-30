import assert from 'node:assert/strict'
import test from 'node:test'
import { calendarSpans, citedCalendarTime, resolveMemoryTime } from '../partner-server/memory/event.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { op } from '../test-support/calendar-service.mjs'
import { channels, allPages } from '../test-support/memory-channels.mjs'
import { drafting, planning, modelPlan, optionsReply } from '../test-support/brain-model.mjs'

const zone='Asia/Shanghai', at=Date.parse('2026-12-03T10:00+08:00')
const midnight=date=>Date.parse(date+'T00:00+08:00')
const options={queryAt:at,timeZone:zone}

test('相对日同义词及相邻两日的范围，原文位置、来源日历与查询窗口一致',()=>{
  for (const [words,start,end] of [
    [['大前天','大前日'],'2026-11-30','2026-12-01'],[['前天','前日'],'2026-12-01','2026-12-02'],
    [['昨天','昨日'],'2026-12-02','2026-12-03'],[['今天','今日'],'2026-12-03','2026-12-04'],
    [['明天','明日'],'2026-12-04','2026-12-05'],[['后天','后日'],'2026-12-05','2026-12-06'],
    [['大后天','大后日'],'2026-12-06','2026-12-07'],[['昨今两天','昨今两日'],'2026-12-02','2026-12-04'],
    [['今明天','今明两日','今明两天'],'2026-12-03','2026-12-05'],[['明后天','明后两日','明后两天'],'2026-12-04','2026-12-06'],
  ]) for (const raw of words) {
    const body='🗓 功能 A '+raw+'上线。'
    const spans=calendarSpans(body)
    assert.deepEqual(spans.map(s=>body.slice(s.start,s.end)),[raw])
    assert.equal(citedCalendarTime(body,raw.slice(-1),raw.slice(-1),spans).text,raw)
    const time=resolveMemoryTime(raw,at,zone), [filter]=queryPlan(raw+'有哪些功能上线？',options).times
    assert.deepEqual([time.startMs,time.endMs,filter.raw,filter.startMs,filter.endMs],[midnight(start),midnight(end),raw,time.startMs,time.endMs])
  }
  assert.deepEqual(resolveMemoryTime('明日的下午',at,zone),{startMs:midnight('2026-12-04'),endMs:midnight('2026-12-05'),
    precision:'daypart',resolution:'resolved',rule:{daypart:'下午'}})
  const shanghaiMidnight=Date.parse('2026-12-03T00:10+08:00')
  assert.equal(resolveMemoryTime('明日',shanghaiMidnight,'America/Los_Angeles').startMs,Date.parse('2026-12-03T00:00-08:00'))
  const dst=resolveMemoryTime('明后天',Date.parse('2026-03-06T23:45-05:00'),'America/New_York')
  assert.deepEqual([dst.precision,dst.startMs,dst.endMs],['range',Date.parse('2026-03-07T00:00-05:00'),Date.parse('2026-03-09T00:00-04:00')])
  assert.equal(resolveMemoryTime('从明日起三天后',at,zone).startMs,midnight('2026-12-07'))
  assert.equal(resolveMemoryTime('明日的下午三点',at,zone).startMs,Date.parse('2026-12-04T15:00+08:00'))
  for (const raw of ['近日','明日前后','明日之后','明日后','明后两天的下午','大约明日','清明日',
    '春节当日的下午三点','节假日下午三点','开幕前日','明日（遇节假日顺延）']) {
    const body='功能 A '+raw+'上线。'
    assert.deepEqual(calendarSpans(body).map(s=>body.slice(s.start,s.end)),[raw])
    assert.equal(resolveMemoryTime(raw,at,zone).startMs,null)
    assert.equal(queryPlan(raw+'有哪些功能上线？',options).times[0].startMs,null)
  }
  for (const phrase of ['说明日期','注明日程','目前日均订单','明年','今年']) {
    assert.ok(calendarSpans(phrase).every(s=>!['明日','前日','今','明'].includes(phrase.slice(s.start,s.end))))
  }
  for (const raw of ['明日常规上线','今日本项目有进展']) assert.equal(raw.slice(0,calendarSpans(raw)[0].end),raw.slice(0,2))
})

test('仅从完整、肯定且可确定为未来的声明修正提案类型',()=>{
  for (const [body,expected] of [
    ['功能 A 明日上线。','plan'],['明日功能 A 上线。','plan'],['功能 A 明后天上线。','plan'],
    ['功能 A 昨日上线。','fact'],['功能 A 近日上线。','fact'],['功能 A 明日上线了吗？','fact'],
    ['如果功能 A 明日上线。','fact'],['听说功能 A 明日上线。','fact'],['功能 A 明日不会上线。','fact'],
    ['功能 A 明日讨论上线。','fact'],['功能 A 展示明日上线的宣传图。','fact'],
  ]) {
    const root={id:'root',seq:1,kind:'user',speaker:'fish',body,at,timezone:zone,space_id:'studio'}
    const fact={...op(root,'功能 A',body,0,null),kind:'fact',slots:[]}
    const [result]=parseProposal(JSON.stringify({operations:[fact]}),{sources:[root],context:[],candidates:[],now:at})
    assert.equal(result.kind,expected,body)
    if (expected==='fact') assert.equal(result.times.some(t=>t.role==='target_time'),false)
  }
})

test('大肥鱼群发“功能 A 明日上线。”记成 fact 仍由群内原话确认日期，桌宠与 MCP 正反查询保留范围和精度',async t=>{
  let now=at
  const reads=new Map(), dates={A:'明日',B:'明日的下午',C:'明后天',D:'明日前后',E:'近日',F:'昨日'}
  const world=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=JSON.parse(prompt.split('\n').find(s=>s.startsWith('本条经历：')).slice('本条经历：'.length))
      const named=/^功能 ([A-F]) (.+)上线。$/u.exec(root?.body)
      if (!named) return {text:'{"operations":[]}'}
      const generic=['A','B','C','F'].includes(named[1])
      const operation=op(root,'功能 '+named[1],root.body,0,generic?null:named[2]==='明日前后'?'明日':named[2])
      if (generic) Object.assign(operation,{kind:'fact',slots:[]})
      return {text:JSON.stringify({operations:[operation]})}
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const ask=event.text.endsWith('？')
    if (planning(prompt)) {
      if (ask) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(p=>p.memories))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>++now)
  const room=await world.channel('产品群','group','大肥鱼','human:fish'),pet=await world.channel('桌宠','direct')
  for (const [name,raw] of Object.entries(dates)) await world.send(room,'功能 '+name+' '+raw+'上线。')
  const ask=async q=>({text:await world.send(pet,q,true),rows:reads.get(q).filter(r=>r.answerEvidence.status==='supported')})
  const q='大肥鱼给功能 A 排的上线日期是哪天？'
  const {text,rows}=await ask(q)
  assert.match(text,/大肥鱼.*功能 A.*2026年12月4日上线/u)
  assert.equal(rows.length,1)
  const repeated=await ask('再确认一下，'+q)
  assert.match(repeated.text,/大肥鱼.*功能 A.*2026年12月4日上线/u)
  assert.deepEqual(repeated.rows.map(r=>r.id),rows.map(r=>r.id))
  const proof=rows[0].answerEvidence.answers[0]
  assert.deepEqual([rows[0].kind,proof.value,proof.sources[0].quote,proof.startMs,proof.endMs,proof.timezone],
    ['plan','明日','明日',midnight('2026-12-04'),midnight('2026-12-05'),zone])
  const db=world.service.memory.database,owner=world.service.owner('dragon')
  const [source]=db.passagesFor(owner,rows[0].id,rows[0].version)
  assert.deepEqual([source.id,source.body],[proof.sources[0].sourceId,'功能 A 明日上线。'])
  assert.equal(db.get("SELECT raw_text FROM memory_time WHERE memory_id=? AND time_role='target_time'",rows[0].id).raw_text,'明日')
  for (const [raw,letters] of [['12月4日','AB'],['明日','AB'],['明日的下午','B'],['明后天','ABC'],['12月5日',''],['近日','']]) {
    const answer=await ask(raw+'有哪些功能计划上线？')
    assert.deepEqual(answer.rows.map(r=>r.answerEvidence.answers[0].value).sort(),[...letters].map(c=>'功能 '+c),raw)
  }
  const partial=await ask('功能 C 计划具体哪一天上线？')
  assert.match(partial.text,/12月4日至2026年12月5日上线。原话没有说明具体哪一天/u)
  assert.deepEqual(partial.rows,[])
  for (const name of ['D','E','F']) assert.deepEqual((await ask('功能 '+name+' 计划哪天上线？')).rows,[],name)
  now=Date.parse('2026-12-08T09:00+08:00')
  assert.match((await ask(q)).text,/2026年12月4日上线/u)
  assert.equal((await ask('明日有哪些功能计划上线？')).rows.length,0)
})

test('同版本原文补查要求完整相对日词组，不将“明后天”或“明日前后”缩成单日',()=>{
  for (const [raw,part,canAnswer] of [['明日','明日',true],['明日的下午','明日',false],['明后天','后天',false],
    ['明后天','明后天',true],['明日前后','明日',false],['明日前后','明日前后',false],['近日','近日',false]]) {
    const body='功能 A 计划'+raw+'上线。'
    const source={id:'source',start:0,end:body.length,body,at,timezone:zone,calendarSpans:calendarSpans(body)}
    const row={id:'id',version:1,kind:'plan',slots:[],times:[],sources:[source],reasons:[],
      answerEvidence:{status:'unknown',missing:['date'],contradicted:[],answers:[],conditions:[]}}
    const answer=verifiedJudgment({id:'id',version:1,status:'supported',evidence:[
      {field:'date',role:'target_time',sourceId:source.id,quote:body,timeText:part}]},row,queryPlan('功能 A 计划何时上线？',options),[source])
    assert.equal(Boolean(answer),canAnswer,raw+' / '+part)
  }
})
