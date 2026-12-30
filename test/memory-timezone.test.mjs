import assert from 'node:assert/strict'
import test from 'node:test'
import { calendarSpans, citedCalendarTime, resolveMemoryTime } from '../partner-server/memory/event.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { reminderRequest } from '../partner-server/companion/reminder.mjs'
import { op } from '../test-support/calendar-service.mjs'
import { channels, allPages } from '../test-support/memory-channels.mjs'
import { drafting, planning, modelPlan, optionsReply } from '../test-support/brain-model.mjs'

const local='Asia/Shanghai', ny='America/New_York', at=Date.parse('2026-12-04T09:00+08:00')
const target=Date.parse('2026-12-04T10:00-05:00'), nyPhrase='纽约时间明天上午十点'
const plan=q=>queryPlan(q,{queryAt:at,timeZone:local})

test('区名、IANA 与偏移同原话日历合并，提醒和查询使用同一时刻并保留无法核对的时区',()=>{
  for(const [raw,zone] of [
    [nyPhrase,ny],['纽约当地时间，明天上午十点',ny],['明天纽约时间上午十点',ny],
    ['明天上午十点（纽约时间）',ny],['America/New_York 明天上午十点',ny],
    ['UTC-05:00 明天上午十点','-05:00'],['2026-12-04T10:00-05:00','-05:00'],
    ['纽约时间、上海时间明天上午十点',null],['火星时间明天上午十点',null],['明天上午十点 XYZ时区',null],
    ['Mars/Olympus 明天上午十点',null],['CST 明天上午十点',null],['纽约时间2026-12-04T10:00+08:00',null],
  ]) {
    const body='请在'+raw+'提醒我喝水。'
    const spans=calendarSpans(body)
    assert.deepEqual(spans.map(s=>body.slice(s.start,s.end)),[raw])
    const time=resolveMemoryTime(raw,at,local), filter=plan(raw+'有哪些上线计划？').times[0]
    const request=reminderRequest({kind:'message',actorId:'user',id:'m',visibility:'direct',text:body,timeZone:local,at})
    assert.deepEqual([time.startMs,time.timezone,filter.startMs,filter.timezone,request.dueAt],[zone?target:null,zone,zone?target:null,zone,zone?target:undefined],raw)
  }
  for (const [raw,iso] of [
    ['纽约时间2026-03-08 02:30',null],['纽约时间2026-11-01 01:30',null],
    ['纽约时间2026-11-01 01:30-04:00','2026-11-01T05:30Z'],['纽约时间2026-11-01 01:30-05:00','2026-11-01T06:30Z'],
    ['纽约时间2026-07-04 10:00','2026-07-04T14:00Z'],
  ]) assert.equal(resolveMemoryTime(raw,at,local).startMs,iso?Date.parse(iso):null,raw)
  const raw='纽约时间明天10:00至12:00',time=resolveMemoryTime(raw,at,local),[filter]=plan(raw+'有哪些上线计划？').times
  assert.deepEqual([time.startMs,time.endMs,filter.startMs,filter.endMs],[target,target+121*60000,target,target+121*60000])
  const conversion=plan('换算成纽约时间，上海时间12月4日有哪些功能计划上线？')
  assert.deepEqual([conversion.display.zone,conversion.times[0].timezone,conversion.remaining],[ny,local,[]])
  const scoped=plan('按纽约时间，12月4日有哪些功能计划上线？')
  assert.deepEqual([scoped.times[0].timezone,scoped.times[0].startMs],[ny,Date.parse('2026-12-04T00:00-05:00')])
  const separate=plan('换算成上海时间，按纽约时间，12月4日有哪些功能计划上线？')
  assert.deepEqual([separate.display.zone,separate.times[0].timezone,separate.remaining],[local,ny,[]])
  assert.equal(plan('换算成火星时间，功能 A 计划何时上线？').scopeUnresolved,true)
})

test('跨日界的群内多对象排期经 /v2 落库，桌宠和 MCP 按原排期或指定展示时区作答，并核对时段、单日与原话',async t=>{
  const reads=new Map()
  let now=at
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=JSON.parse(prompt.split('\n').find(s=>s.startsWith('本条经历：')).slice('本条经历：'.length))
      const name=/^功能 ([ABEFG]) 计划/u.exec(root?.body)?.[1]
      const quote={A:'上午十点',B:'上午十点',E:'下午',F:'明天',G:'明天'}[name]
      return {text:JSON.stringify({operations:name?[op(root,'功能 '+name,root.body,0,quote)]:[]})}
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(s=>s.startsWith('{"members":')))
    const ask=event.text.endsWith('？')
    if(planning(prompt)) {
      if(ask) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(page=>page.memories))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>++now)
  const room=await w.channel('产品群','group','大肥鱼','human:fish'),pet=await w.channel('桌宠','direct')
  const first='功能 A 计划'+nyPhrase+'上线。'
  for(const body of [first,'功能 B 计划明天上海时间上午十点上线。','功能 C 和功能 D 分别在纽约时间明天上午十点和上海时间明天上午十点上线。',
    '功能 E 计划纽约时间明天下午上线。','功能 F 计划火星时间明天上线。','功能 G 计划明天（纽约时间）上线。']) await w.send(room,body)
  const ask=async q=>({text:await w.send(pet,q,true),hits:reads.get(q).filter(r=>r.answerEvidence.status==='supported')})
  const q='大肥鱼给功能 A 排的上线日期和时间是什么？'
  const original=await ask(q)
  const newYork=/2026年12月4日 10:00（纽约时间，America\/New_York）/u, shanghai=/2026年12月4日 23:00（上海时间，Asia\/Shanghai）/u
  assert.match(original.text,newYork);assert.match(original.text,shanghai)
  assert.ok(original.text.search(newYork)<original.text.search(shanghai))
  const [row]=original.hits,[answer]=row.answerEvidence.answers
  assert.deepEqual([original.hits.length,answer.value,answer.sources[0].quote,answer.timezone,answer.startMs,answer.endMs],[1,nyPhrase,nyPhrase,ny,target,target+60000])
  const db=w.service.memory.database,owner=w.service.owner('dragon')
  const [source]=db.passagesFor(owner,row.id,row.version)
  assert.deepEqual([source.timezone,source.body],[local,first])
  const stored=db.get("SELECT raw_text,timezone,start_ms FROM memory_time WHERE memory_id=? AND time_role='target_time'",row.id)
  assert.deepEqual([stored.raw_text,stored.timezone,stored.start_ms],[nyPhrase,ny,target])
  const translated=await ask('换算成上海时间，大肥鱼给功能 A 排的上线时间是什么时候？')
  assert.match(translated.text,shanghai);assert.match(translated.text,newYork)
  assert.ok(translated.text.search(shanghai)<translated.text.search(newYork))
  assert.deepEqual(translated.hits.map(r=>[r.id,r.version,r.answerEvidence.displayTimezone]),[[row.id,row.version,local]])
  for(const [raw,letters] of [
    ['纽约时间12月4日上午十点','AC'],['上海时间12月4日23:00','AC'],['上海时间12月4日上午十点',''],
    ['上海时间12月5日上午十点','BD'],['纽约时间12月4日下午','E'],['上海时间12月4日下午',''],
    ['上海时间12月4日','AC'],['纽约时间12月4日','ABCDEG'],['火星时间12月4日',''],
  ]) {
    const {hits}=await ask(raw+'有哪些功能计划上线？')
    assert.deepEqual(hits.map(r=>r.answerEvidence.answers[0].value).sort(),[...letters].map(c=>'功能 '+c),raw)
  }
  const partial=await ask('换算成上海时间，功能 E 计划几点上线？')
  assert.deepEqual(partial.hits,[])
  assert.match(partial.text,/12月4日下午.*纽约时间/u)
  assert.doesNotMatch(partial.text,/\d{2}:\d{2}/u)
  assert.deepEqual((await ask('功能 F 计划哪天上线？')).hits,[])
})

test('同版原文的补核只承认连同时区的完整词，任何钟点筛选必须能由该词重算',()=>{
  const body='功能 A 计划'+nyPhrase+'上线。'
  const source={id:'source',start:0,end:body.length,body,at,timezone:local,calendarSpans:calendarSpans(body)}
  const row={id:'id',version:1,kind:'plan',slots:[],times:[],sources:[source],reasons:[],
    answerEvidence:{status:'unknown',missing:['date'],contradicted:[],answers:[],conditions:[]}}
  assert.equal(citedCalendarTime(body,'上午十点','上午十点').text,nyPhrase)
  for(const [raw,query,want] of [[nyPhrase,'功能 A 计划何时上线？',true],['明天上午十点','功能 A 计划何时上线？',false],
    [nyPhrase,'上海时间12月4日23:00功能 A 计划何时上线？',true],[nyPhrase,'上海时间12月5日上午十点功能 A 计划何时上线？',false]]) {
    const result=verifiedJudgment({id:'id',version:1,status:'supported',evidence:[
      {field:'date',role:'target_time',sourceId:source.id,quote:body,timeText:raw}]},row,plan(query),[source])
    assert.equal(Boolean(result),want,raw+'/'+query)
    if(result) assert.deepEqual([result.answers[0].startMs,result.answers[0].timezone],[target,ny])
  }
})
