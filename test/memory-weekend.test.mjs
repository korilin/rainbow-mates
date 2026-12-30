import assert from 'node:assert/strict'
import test from 'node:test'
import { calendarSpans, resolveMemoryTime } from '../partner-server/memory/event.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { overlapsMemoryTime, verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { temporalAnswer } from '../partner-server/memory/schedule-time.mjs'
import { calendarService, op } from '../test-support/calendar-service.mjs'

const zone='Asia/Shanghai', at=Date.parse('2026-12-03T10:00+08:00')
const midnight=date=>Date.parse(date+'T00:00+08:00')

test('周末按来源周次和时区覆盖周六至周日，未指定周次按所问的过去或将来定位',()=>{
  for (const [raw,start,end] of [['周末','2026-12-05','2026-12-07'],['本周末','2026-12-05','2026-12-07'],
    ['上周末','2026-11-28','2026-11-30'],['下周末','2026-12-12','2026-12-14'],
    ['下个周末','2026-12-12','2026-12-14'],['下下周末','2026-12-19','2026-12-21']]) {
    const body='功能 A 计划'+raw+'上线。'
    assert.deepEqual(calendarSpans(body).map(s=>body.slice(s.start,s.end)),[raw])
    const parsed=resolveMemoryTime(raw,at,zone)
    const [filter]=queryPlan(raw+'有哪些功能计划上线？',{queryAt:at,timeZone:zone}).times
    assert.deepEqual([parsed.precision,parsed.startMs,parsed.endMs],['range',midnight(start),midnight(end)])
    assert.deepEqual([filter.raw,filter.startMs,filter.endMs],[raw,parsed.startMs,parsed.endMs])
  }
  assert.equal(resolveMemoryTime('周末',at,zone,{direction:'past'}).startMs,midnight('2026-11-28'))
  assert.equal(resolveMemoryTime('周末',at,zone,{direction:'unknown'}).startMs,null)
  for (const direction of ['future','past','unknown']) {
    const sunday=midnight('2026-12-06')+3_600_000
    assert.equal(resolveMemoryTime('周末',sunday,zone,{direction}).startMs,midnight('2026-12-05'))
  }
  const eastern='America/New_York'
  for (const [anchor,start,end] of [['2026-03-02','2026-03-07T00:00-05:00','2026-03-09T00:00-04:00'],
    ['2026-10-26','2026-10-31T00:00-04:00','2026-11-02T00:00-05:00']]) {
    const now=Date.parse(anchor+'T10:00-05:00')
    const parsed=resolveMemoryTime('本周末',now,eastern)
    const recurring={...resolveMemoryTime('每个周末',now,eastern),timezone:eastern,role:'target_time'}
    const next=temporalAnswer(recurring,{kind:'plan'},{at:now,nextOccurrence:true}).occurrence
    for (const time of [parsed,next]) assert.deepEqual([time.startMs,time.endMs],[Date.parse(start),Date.parse(end)])
    assert.equal(temporalAnswer(recurring,{kind:'plan'},{at:next.endMs-1,nextOccurrence:true}),null)
  }
  for (const raw of ['某个周末','一个周末','大约下周末','下下下周末','未来三个周末','下个月的周末','下个月的第二个周末',
    '周末之后','每隔一个周末','周末下午三点','每个周末下午三点','周末前']) {
    assert.deepEqual(calendarSpans(raw).map(s=>raw.slice(s.start,s.end)),[raw])
    const value=resolveMemoryTime(raw,at,zone)
    assert.deepEqual([value.startMs,value.rule],[null,undefined],raw)
  }
})

test('当地周一跳过午夜时仍按两天的排期展示，不把时区边界显示为约定钟点',async t=>{
  const w=await calendarService(t,Date.parse('2009-05-28T10:00Z'),root=>root?.body==='功能 A 计划本周末上线。'
    ? [op(root,'功能 A',root.body,0,'周末')] : [],{timeZone:'Africa/Casablanca'})
  await w.send(w.meeting,'record','功能 A 计划本周末上线。')
  const q='功能 A 什么时候上线？'
  const text=await w.send(w.pet,'ask',q)
  assert.match(text,/5月30日至2009年5月31日/u)
  assert.doesNotMatch(text,/\d:\d/u)
  const proof=w.reads.get(q).find(r=>r.answerEvidence.status==='supported').answerEvidence.answers[0]
  assert.deepEqual([proof.startMs,proof.endMs],[Date.parse('2009-05-30T00:00Z'),Date.parse('2009-06-01T01:00+01:00')])
})

test('排期跨渠道入库作答，周末范围可以交叠周六或周日，单日问题需要更具体的原话',{timeout:30000},async t=>{
  const events={A:'本周末',B:'每个周末',C:'本周六',D:'本周日',E:'本周五',F:'下周一',G:'每周六',H:'每周五',
    J:'下个周末',K:'上周末',L:'下下周末',M:'周末',N:'下周末'}
  const w=await calendarService(t,at,root=>{
    const match=/^功能 ([A-Z]) 计划(.+)上线。$/u.exec(root?.body)
    return match ? [op(root,'功能 '+match[1],root.body,0,match[2].endsWith('周末')?'周末':match[2])] : []
  })
  for (const [name,raw] of Object.entries(events)) await w.send(w.meeting,'weekend-'+name,'功能 '+name+' 计划'+raw+'上线。')
  let id=0
  const ask=async q=>({text:await w.send(w.pet,'ask-'+ ++id,q),rows:w.reads.get(q)})
  for (const [name,raw,when] of [['A','本周末',/12月5日至2026年12月6日/u],['B','每个周末',/每个周末/u],['J','下个周末',/12月12日至2026年12月13日/u]]) {
    const {text,rows}=await ask('功能 '+name+' 计划什么时候上线？')
    assert.match(text,when)
    assert.doesNotMatch(text,/\d:\d/u)
    const proof=rows.find(r=>r.answerEvidence.status==='supported').answerEvidence.answers[0]
    assert.deepEqual([proof.value,proof.sources[0].quote],[raw,raw])
    if (name==='B') assert.deepEqual([proof.startMs,proof.endMs,proof.rule],[null,null,{frequency:'weekly',isoWeekday:6,spanDays:2}])
    for (const q of ['计划具体哪一天上线？','计划星期几上线？','计划具体几点上线？']) {
      const fine=await ask('功能 '+name+' '+q)
      assert.match(fine.text,when)
      assert.match(fine.text,q.includes('几点') ? /没有说明具体几点/u : /没有说明具体哪一天/u)
      assert.ok(fine.rows.every(r=>r.answerEvidence.status!=='supported' && !r.answerEvidence.answers.length))
      assert.equal(fine.rows[0].answerEvidence.planContext.time.sources[0].quote,raw)
    }
  }
  const next=await ask('功能 B 下次计划哪天上线？')
  const when=next.rows.find(r=>r.answerEvidence.status==='supported').answerEvidence.answers[0]
  assert.deepEqual([when.value,when.occurrence.startMs,when.occurrence.endMs],['每个周末',midnight('2026-12-05'),midnight('2026-12-07')])
  assert.match(next.text,/12月5日至2026年12月6日/u)
  const which=await ask('功能 J 计划在哪个周末上线？')
  assert.match(which.text,/12月12日至2026年12月13日/u)
  assert.equal((await ask('功能 E 计划在哪个周末上线？')).rows.some(r=>r.answerEvidence.status==='supported'),false)
  const specific=await ask('功能 B 计划下周末具体哪一天上线？')
  assert.match(specific.text,/12月12日至2026年12月13日上线。原话没有说明具体哪一天/u)
  for (const [raw,letters] of [['周末','ABCDGM'],['周六','CG'],['周日','D'],['周五','EH'],['下周一','F'],
    ['每个周末','BG'],['每周六','G'],['下个周末','BGJN'],['上周末','K'],['下下周末','BGL']]) {
    const {rows}=await ask(raw+'有哪些功能计划上线？')
    assert.deepEqual(rows.filter(r=>r.answerEvidence.status==='supported').map(r=>r.answerEvidence.answers[0].value).sort(),
      [...letters].map(name=>'功能 '+name),raw)
  }
  const options={queryAt:at,timeZone:zone}
  for (const raw of ['本周末','每个周末']) {
    const time={...resolveMemoryTime(raw,at,zone),role:'target_time',timezone:zone}
    for (const [day,overlap] of [['本周五',false],['本周六',true],['本周日',true],['下周一',false]]) {
      assert.equal(overlapsMemoryTime(time,queryPlan(day+'有哪些安排？',options).times[0]),overlap,raw+day)
    }
    const reply=await ask('功能 '+(raw==='本周末'?'A':'B')+' 计划周六还是周日上线？')
    assert.ok(reply.rows.every(r=>r.answerEvidence.status!=='supported'))
  }
})

test('晚到的周末证据必须引用完整周次或周期，不能将周末证明为周六',()=>{
  const validate=(raw,query,timeText)=>{
    const body='功能 A 计划'+raw+'上线。'
    const source={id:'source',start:0,end:body.length,body,at,timezone:zone,calendarSpans:calendarSpans(body)}
    const row={id:'id',version:1,kind:'plan',slots:[],times:[],sources:[source],reasons:[],
      answerEvidence:{status:'unknown',missing:['date'],contradicted:[],answers:[],conditions:[]}}
    const plan=queryPlan(query,{queryAt:at,timeZone:zone})
    return verifiedJudgment({id:'id',version:1,status:'supported',evidence:[
      {field:'date',role:'target_time',sourceId:source.id,quote:body,timeText}]},row,plan,[source])
  }
  for (const raw of ['下个周末','每个周末']) {
    assert.equal(validate(raw,'功能 A 计划哪天上线？','周末'),null)
    assert.equal(validate(raw,'功能 A 计划具体哪天上线？',raw),null)
    assert.equal(validate(raw,'功能 A 下周六计划哪天上线？',raw),null)
    assert.equal(validate(raw,'功能 A 计划哪天上线？',raw).answers[0].value,raw)
  }
})
