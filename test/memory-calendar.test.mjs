import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPartnerServer } from '../partner-server/server.mjs'
import { exportBackup, restoreBackup } from '../partner-server/backup.mjs'
import { calendarSpans, citedCalendarTime, resolveMemoryTime, timePhrase } from '../partner-server/memory/event.mjs'
import { applyInterpretation, queryPlan } from '../partner-server/memory/query-plan.mjs'
import { temporalAnswer } from '../partner-server/memory/schedule-time.mjs'
import { overlapsMemoryTime, verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { calendarService, op } from '../test-support/calendar-service.mjs'

const zone='Asia/Shanghai'
const epoch=Date.parse('2026-12-07T08:00:00+08:00')
const midnight=date=>Date.parse(date+'T00:00:00+08:00')

test('复合星期以一段原文绑定周次、星期几和时刻，保留单独谓词与范围',()=>{
  const context={queryAt:Date.parse('2026-12-03T10:00:00+08:00'),timeZone:zone}
  for (const [raw,expected] of [['下周的周五','2026-12-11'],['上个星期的星期五','2026-11-27'],['本周星期五','2026-12-04'],
    ['下下个礼拜的星期五','2026-12-18']]) {
    const text='🗓️'+raw+'下午三点半上线。'
    const [span]=calendarSpans(text)
    assert.equal(text.slice(span.start,span.end),raw+'下午三点半')
    assert.equal(citedCalendarTime(text,'五','五下午').text,raw+'下午三点半')
    const [date,...extra]=queryPlan(text,context).times
    assert.deepEqual(extra,[])
    assert.equal(date.raw,raw+'下午三点半')
    assert.equal(date.startMs,Date.parse(expected+'T15:30:00+08:00'))
  }
  const weekly=resolveMemoryTime('每周的礼拜五',context.queryAt,zone)
  assert.deepEqual(weekly.rule,{frequency:'weekly',isoWeekday:5})
  const shifted=queryPlan('上个星期的星期五说过，下周的周五或下下周的礼拜五上线。',context).times
  assert.deepEqual(shifted.map(v=>v.role),['spoken_at','target_time'])
  assert.deepEqual(shifted[1].alternatives.map(v=>v.startMs),[midnight('2026-12-11'),midnight('2026-12-18')])
  const [range]=queryPlan('从本周星期五到下周的周五有哪些功能上线？',context).times
  assert.deepEqual([range.startMs,range.endMs],[midnight('2026-12-04'),midnight('2026-12-12')])
})

test('完整的周、月、年、日期时刻共用原词和来源时区，未解条件保留',()=>{
  for (const [word,expected] of [['上上','2026-11-27'],['上','2026-12-04'],['这','2026-12-11'],
    ['本','2026-12-11'],['下','2026-12-18'],['下下','2026-12-25']]) {
    for (const unit of ['周','星期','礼拜']) for (const particle of ['','个']) {
      const raw=word+particle+unit+'五'
      const parsed=queryPlan(raw+'有哪些上线计划？',{queryAt:epoch,timeZone:zone})
      assert.equal(parsed.times[0].raw,raw)
      assert.equal(parsed.times[0].startMs,midnight(expected),raw)
      assert.equal(resolveMemoryTime(raw,epoch,zone).startMs,midnight(expected),raw)
    }
  }
  for (const [raw,expected] of [['明年12月4日','2027-12-04'],['今年 12 月 4 日','2026-12-04'],['去年12月4号','2025-12-04'],
    ['下个月3号','2027-01-03'],['上上个月4日','2026-10-04'],['2028-02-29','2028-02-29']]) {
    assert.equal(queryPlan(raw,{queryAt:epoch,timeZone:zone}).times[0].startMs,midnight(expected),raw)
    assert.equal(resolveMemoryTime(raw,epoch,zone).startMs,midnight(expected),raw)
  }
  const mondayAtEast=Date.parse('2026-12-07T00:30:00+08:00')
  assert.equal(resolveMemoryTime('下个星期五',mondayAtEast,'America/Los_Angeles').startMs,Date.parse('2026-12-11T00:00:00-08:00'))
  assert.equal(resolveMemoryTime('下个星期五',mondayAtEast,zone).startMs,midnight('2026-12-18'))
  for (const raw of ['明年12月4日下午三点半','明年 12 月 4 日 15:30']) {
    assert.equal(queryPlan(raw,{queryAt:epoch,timeZone:zone}).times[0].startMs,Date.parse('2027-12-04T15:30:00+08:00'))
  }
  assert.equal(resolveMemoryTime('2026-12-31T23:10:33.555Z',epoch,zone).startMs,Date.parse('2026-12-31T23:10:33.555Z'))
  for (const raw of ['2026-03-08T02:30','2026-11-01T01:30','2027年2月29日']) {
    const [constraint]=queryPlan(raw,{queryAt:epoch,timeZone:'America/New_York'}).times
    assert.deepEqual([constraint.raw,constraint.startMs,constraint.endMs],[raw,null,null])
  }
  const plan=queryPlan('下个星期五有哪些上线计划？',{queryAt:epoch,timeZone:zone})
  applyInterpretation(plan,{times:[{raw:'星期五',role:'spoken_at'}]})
  assert.deepEqual(plan.times.map(t=>[t.raw,t.role]),[['下个星期五','target_time']])
})

test('日期与原话时段各自可核对，日界只用于检索，不能当作约定钟点',()=>{
  const at=Date.parse('2026-12-03T10:15+08:00')
  for (const word of ['凌晨','清晨','早上','上午','中午','下午','傍晚','晚上','深夜']) {
    const raw='下周五'+word
    const time=resolveMemoryTime(raw,at,zone)
    assert.deepEqual(time,{resolution:'resolved',precision:'daypart',startMs:midnight('2026-12-11'),endMs:midnight('2026-12-12'),rule:{daypart:word}})
    const [filter]=queryPlan(raw+'有哪些功能上线？',{queryAt:at,timeZone:zone}).times
    assert.deepEqual([filter.raw,filter.rule],[raw,time.rule])
    const weekly={...resolveMemoryTime('每周五'+word,at,zone),timezone:zone,role:'target_time'}
    assert.deepEqual(weekly.rule,{frequency:'weekly',isoWeekday:5,daypart:word})
    assert.equal(overlapsMemoryTime(weekly,filter),true)
    const next=temporalAnswer(weekly,{kind:'plan'},{nextOccurrence:true,at}).occurrence
    assert.deepEqual([next.startMs,next.precision,next.rule.daypart],[midnight('2026-12-04'),'daypart',word])
  }
  assert.equal(resolveMemoryTime('2026-03-08下午',at,'America/New_York').endMs-Date.parse('2026-03-08T00:00-05:00'),23*3600000)
  for (const raw of ['下午','过阵子','2027年2月29日下午','下周五下午左右','周五三点','周五午夜一点','下周五下午或晚上九点','从周五下午到周六上午'])
    assert.equal(resolveMemoryTime(raw,at,zone).startMs,null,raw)
  const query='功能 A 下周五上午还是下午上线？'
  assert.deepEqual(queryPlan(query,{queryAt:at,timeZone:zone}).times.map(w=>[w.raw,w.precision]),[['下周五','day']])
})

test('年月日按原话的层级共同解析，数词、相对修饰和无效的外层都留在同一引文',()=>{
  const at=Date.parse('2026-12-03T10:00:00+08:00'),options={queryAt:at,timeZone:zone}
  const cases=[
    ['后年12月4日','2028-12-04'],['明年的十二月的四号','2027-12-04'],['前年的十一月二十九日','2024-11-29'],
    ['大后年的一月一日','2029-01-01'],['大前年二月廿八','2023-02-28'],
    ['下下年的二月二十九日','2028-02-29'],['上上年的二月廿九号','2024-02-29'],['二〇二八年２月２９日','2028-02-29'],
    ['二千零二十八年的二月二十九号','2028-02-29'],['下个月的15号','2027-01-15'],['下一个月的十五号','2027-01-15'],
    ['上上个月的三十一日','2026-10-31'],['下下个月的二十八号','2027-02-28'],['两年后的二月二十九日','2028-02-29'],
    ['三个月后的三十一号','2027-03-31'],['下个月的十五号三天后','2027-01-18'],
  ]
  for (const [raw,date] of cases) {
    const body='🗓功能 A 计划'+raw+'上线。'
    const spans=calendarSpans(body)
    assert.deepEqual(spans.map(s=>body.slice(s.start,s.end)),[raw],raw)
    const [filter]=queryPlan(raw+'有哪些功能计划上线？',options).times
    assert.deepEqual([filter.raw,filter.startMs,resolveMemoryTime(raw,at,zone).startMs],[raw,midnight(date),midnight(date)],raw)
    assert.equal(citedCalendarTime(body,raw.slice(-2),raw.slice(-2),spans).text,raw)
  }
  for (const raw of ['明年二月二十九号','后年十三月四日','二〇二八年二月三十日','下个月的零日','下下下个月的十五号',
    '某年的十二月四日','财年后的十二月四日','明年之后的十二月四日','明后年的十二月四日','后年年底的十二月四日',
    '农历闰十二月四日','二〇二八年农历十二月四日','公元前2028年12月4日','明年的十五号','两三个月后的十五号']) {
    const body='计划'+raw+'上线'
    assert.deepEqual(calendarSpans(body).map(s=>body.slice(s.start,s.end)),[raw],raw)
    assert.equal(queryPlan(body,options).times[0].startMs,null,raw)
    assert.equal(resolveMemoryTime(raw,at,zone).startMs,null,raw)
  }
  for (const s of ['下个月的1小时培训','下个月的三个工作日','下个月十五点'])
    assert.notEqual(resolveMemoryTime(s.match(timePhrase)[0],at,zone).precision,'day',s)
  assert.deepEqual(['后年','后年的二月','下个月'].map(raw=>resolveMemoryTime(raw,at,zone).precision),['year','month','month'])
  const newYear=Date.parse('2027-01-01T00:15+08:00')
  assert.equal(resolveMemoryTime('后年的一月一日',newYear,zone).startMs,midnight('2029-01-01'))
  assert.equal(resolveMemoryTime('后年的一月一日',newYear,'America/Los_Angeles').startMs,Date.parse('2028-01-01T00:00-08:00'))
})

const first='功能 A 下个星期五上线。', second='功能 B 星期五上线。'
const announcement=first+second
const nextYear='功能 C 明年12月4日下午三点半上线。'
const unknown='功能 D 下下个星期五上线。'
test('群里说的后年和下个月随原句入库，次年在另一时区重启后桌宠与 MCP 仍按来源日期作答', {timeout:30000},async t=>{
  const at=Date.parse('2026-12-03T10:00:00+08:00')
  const events={A:['后年12月4日','后年12月4日','2028-12-04'],B:['后年的十二月四日','十二月四日','2028-12-04'],
    C:['下个月的十五号','十五号','2027-01-15'],D:['某年的十二月四日','十二月四日',null]}
  const w=await calendarService(t,at,root=>{
    const hit=/^功能 ([A-D]) 计划(.+)上线。$/u.exec(root?.body)
    return hit ? [op(root,'功能 '+hit[1],root.body,0,events[hit[1]][1])] : []
  })
  for (const [name,[raw]] of Object.entries(events)) await w.send(w.meeting,'announce-'+name,'功能 '+name+' 计划'+raw+'上线。')
  const inspect=async(world,name)=>{
    const [raw,,date]=events[name],q='功能 '+name+' 计划哪天上线？'
    const reply=await world.send(world.pet,'ask-date-'+name,q)
    const verified=world.reads.get(q).filter(row=>row.answerEvidence.status==='supported')
    if (!date) {
      assert.match(reply,/没有足以确认/u)
      assert.deepEqual(verified,[])
      return
    }
    const [time]=verified[0].answerEvidence.answers
    assert.deepEqual([time.precision,time.startMs,time.timezone,time.value,time.sources[0].quote],['day',midnight(date),zone,raw,raw])
    const [year,month,day]=date.split('-').map(Number)
    assert.match(reply,new RegExp(year+'年'+month+'月'+day+'日','u'))
  }
  for (const name of Object.keys(events)) await inspect(w,name)
  for (const [raw,letters] of [['二〇二八年十二月四日',['A','B']],['2026年12月4日',[]],['下个月的15号',['C']]]) {
    const q=raw+'有哪些功能计划上线？'
    await w.send(w.pet,'list-'+raw,q)
    assert.deepEqual(w.reads.get(q).filter(r=>r.answerEvidence.status==='supported').map(r=>r.answerEvidence.answers[0].value).sort(),letters.map(n=>'功能 '+n))
  }
  const parent=await mkdtemp(join(tmpdir(),'restored-calendar-test-'))
  const pass='civil-calendar-backup'
  const directory=await restoreBackup(await exportBackup(w.service,pass),pass,parent)
  const reopened=await calendarService(t,Date.parse('2027-01-03T09:00-08:00'),()=>[],{directory,timeZone:'America/Los_Angeles',suffix:'-new'})
  t.after(()=>rm(parent,{recursive:true,force:true}))
  for (const name of Object.keys(events)) await inspect(reopened,name)
})

test('真实投递按各事件的完整日历原话入库，跨渠道公开提问和 MCP 使用同一范围', {timeout:30000},async t=>{
  const w=await calendarService(t,epoch,root=>root?.body===announcement ? [op(root,'功能 A',first,0,'星期五'),op(root,'功能 B',second,1,'星期五')]
        : root?.body===nextYear ? [op(root,'功能 C',nextYear,0,'2月4日')]
        : root?.body===unknown ? [op(root,'功能 D',unknown,0,null)] : [])
  const {send,meeting,pet,service,reads}=w
  await send(meeting,'a-b',announcement)
  await send(meeting,'c',nextYear)
  await send(meeting,'d',unknown)
  const db=service.memory.database,owner=service.owner('fish')
  for(const [label,phrase,date,pattern] of [['A','下个星期五',midnight('2026-12-18'),/12月18日/u],
    ['B','星期五',midnight('2026-12-11'),/12月11日/u],['C','明年12月4日下午三点半',Date.parse('2027-12-04T15:30+08:00'),/2027年12月4日 15:30/u]]){
    const query='功能 '+label+' 什么时候上线？'
    assert.match(await send(pet,'ask-'+label,query),pattern)
    const [row]=reads.get(query).filter(r=>r.answerEvidence.status==='supported')
    const answer=row.answerEvidence.answers[0]
    assert.deepEqual([answer.value,answer.startMs,answer.sources[0].quote],[phrase,date,phrase])
    const stored=db.get("SELECT raw_text,start_ms FROM memory_time WHERE memory_id=? AND version=? AND time_role='target_time'",row.id,row.version)
    assert.deepEqual([stored.raw_text,stored.start_ms],[phrase,date])
  }
  for(const [id,query,letter] of [['next','下个星期五有哪些上线计划？','A'],['this','本个礼拜五有哪些上线计划？','B']]) {
    assert.match(await send(pet,id,query),new RegExp('功能 '+letter,'u'))
    assert.deepEqual(reads.get(query).map(r=>r.slots.find(s=>s.slot==='object').rawValue),['功能 '+letter])
  }
  const omittedQuery='功能 D 什么时候上线？'
  assert.match(await send(pet,'missing',omittedQuery),/没有足以确认/u)
  const row=reads.get(omittedQuery)[0],plan=queryPlan(omittedQuery,{queryAt:w.now,timeZone:zone})
  const passages=db.passagesFor(owner,row.id,row.version),source=passages[0]
  const proof=(timeText,quote,src=passages)=>verifiedJudgment({id:row.id,version:row.version,status:'supported',evidence:[
    {field:'date',role:'target_time',sourceId:source.id,timeText,quote}]},row,plan,src)
  assert.equal(proof('星期五','星期五上线'),null)
  assert.equal(proof('下个星期五',unknown),null)
  assert.equal(proof('下下个星期五',unknown).answers.at(-1).startMs,midnight('2026-12-25'))
  const offset=source.body.indexOf('星期五')
  const clipped={...source,start:source.start+offset,body:source.body.slice(offset),calendarSpans:calendarSpans(source.body,offset)}
  assert.equal(proof('星期五','星期五上线',[clipped]),null)

  // An already-stored date shortened by an earlier extractor is checked by the same read path.
  const staleQuestion='功能 A 什么时候上线？'
  const stale=reads.get(staleQuestion).find(r=>r.answerEvidence.status==='supported')
  db.run("UPDATE memory_time SET raw_text=?,start_ms=?,end_ms=? WHERE memory_id=? AND time_role='target_time'",
    '星期五',midnight('2026-12-11'),midnight('2026-12-12'),stale.id)
  assert.match(await send(pet,'stale-date',staleQuestion),/没有足以确认/u)
  assert.equal(reads.get(staleQuestion).find(r=>r.id===stale.id).times.find(t=>t.role==='target_time').resolution,'unresolved')
})

test('截断的事件区间和有歧义的上下文日期均不能成为提案依据',()=>{
  const source=(id,body)=>({seq:id==='root'?1:2,id,kind:'user',body,space_id:'studio',at:epoch,received_at:epoch,speaker:'human:a',timezone:zone})
  const root=source('root','下个星期五上线。')
  const earlier=source('topic','功能 A 怎么排期？')
  root.reply_to=earlier.id
  const operation=op(root,'功能 A','星期五上线',0,'星期五')
  operation.sources.push(earlier.id)
  Object.assign(operation.slots[0],{source:earlier.id,derivation:'context'})
  const parse=(draft,context)=>parseProposal(JSON.stringify({operations:[draft]}),{sources:[root],context,candidates:[],now:epoch})[0]
  assert.throws(()=>parse(operation,[earlier]),/完整的日期时间短语/u)
  const draft={...operation,eventQuote:root.body}
  const parsed=parse(draft,[earlier])
  assert.equal(parsed.times[0].rawText,'下个星期五')
  root.body='功能 A 照旧上线。'
  earlier.body='功能 B 下个星期五上线。功能 C 星期五上线。'
  const unrelated=op(root,'功能 A',root.body,0,'星期五')
  unrelated.sources.push(earlier.id)
  Object.assign(unrelated.times[0],{source:earlier.id,derivation:'context'})
  assert.throws(()=>parse(unrelated,[earlier]),/完整的日期时间短语/u)
  earlier.body='功能 A 下个星期五上线。'
  assert.equal(parse(unrelated,[earlier]).times[0].rawText,'下个星期五')
  const unrelatedSource=source('other','功能 B 星期五上线。')
  unrelated.sources=['root','other']
  unrelated.times[0].source='other'
  assert.throws(()=>parse(unrelated,[unrelatedSource]),/跨来源日期/u)
  assert.equal([...nextYear.matchAll(timePhrase)][0][0],'明年12月4日下午三点半')
})

test('日周偏移沿来源日历跨时区、保留范围和原文限定；有歧义的锚点不指向发言日',()=>{
  const at=Date.parse('2026-12-03T09:21:00+08:00')
  for(const [phrase,date] of [['三天后','2026-12-06'],['３ 日之后','2026-12-06'],['二十一天前','2026-11-12'],
    ['两个星期后','2026-12-17'],['一百零二天后','2027-03-15'],['再过两礼拜','2026-12-17'],
    ['从明天起三天后','2026-12-07'],['12月5日三天后','2026-12-08'],['从12月5日后再过三天','2026-12-08'],['自12月10日起三天后','2026-12-13'],['两个月后','2027-02-03'],
    ['一年后','2027-12-03'],['大前天','2026-11-30']]) {
    const plan=queryPlan(phrase+'有哪些功能上线？',{queryAt:at,timeZone:zone})
    assert.equal(plan.times.length,1,phrase)
    assert.deepEqual([plan.times[0].raw,plan.times[0].startMs],[phrase,midnight(date)],phrase)
  }
  for(const phrase of ['三到五天后','3 天至 5 天后']) {
    const range=resolveMemoryTime(phrase,at,zone)
    assert.deepEqual([range.precision,range.startMs,range.endMs],['range',midnight('2026-12-06'),midnight('2026-12-09')])
  }
  const prior=resolveMemoryTime('三至五天前',at,zone)
  assert.deepEqual([prior.startMs,prior.endMs],[midnight('2026-11-28'),midnight('2026-12-01')])
  const dst=Date.parse('2026-03-07T23:00:00-05:00'), ny='America/New_York'
  const day=resolveMemoryTime('一天后',dst,ny)
  assert.equal(day.startMs,Date.parse('2026-03-08T00:00:00-05:00'))
  assert.equal(day.endMs-day.startMs,23*3600000)
  assert.equal(resolveMemoryTime('一天后的下午三点',dst,ny).startMs,Date.parse('2026-03-08T15:00:00-04:00'))
  assert.equal(resolveMemoryTime('3小时后',dst,ny).startMs,dst+3*3600000)
  assert.equal(resolveMemoryTime('一天后02:30',dst,ny).resolution,'ambiguous')
  assert.equal(resolveMemoryTime('一天后01:30',Date.parse('2026-10-31T11:00:00-04:00'),ny).resolution,'ambiguous')
  assert.equal(resolveMemoryTime('一个月后',Date.parse('2026-01-31T04:00:00+08:00'),zone).startMs,null)
  for (const phrase of ['上线三天后','大约三天后','两三天后','三个工作日后','三天后下午三点左右','至少两周后','三天内','三天前后',
    '未来三个工作日','涂釉之后再过三天','封板之后再过三天','三天后再过两天','按工作日算，三天后','三天后上线，遇周末顺延',
    '三天后（只算工作日）','三天后下午三点上线，按工作日计算','过了三天','一百二天后','十来天后','2026年后','12月后']) {
    const [only]=[...('功能 A '+phrase+'复盘。').matchAll(timePhrase)]
    assert.equal(only[0],phrase)
    assert.equal(resolveMemoryTime(phrase,at,zone).startMs,null,phrase)
    assert.equal(queryPlan(phrase+'有哪些计划？',{queryAt:at,timeZone:zone}).times[0].startMs,null)
  }
})

test('12 月 3 日群里写入相对日，桌宠的回答、MCP 引文、日期筛选和晚到的补查同指 12 月 6 日', {timeout:30000},async t=>{
  const at=Date.parse('2026-12-03T10:00:00+08:00')
  const facts=new Map([
    ['功能 A 三天后上线。',['A','天后']],
    ['功能 B 三个工作日后上线。',['B','工作日后']],
    ['功能 C 大约三天后上线。',['C','三天后']],
    ['功能 D 上线三天后复盘。',['D','三天后','复盘']],
    ['功能 E 三到五天后上线。',['E','五天后']],
    ['功能 W 三天后上线。',['W',null]],
  ])
  const w=await calendarService(t,at,root=>{
    const info=facts.get(root?.body)
    return info ? [op(root,'功能 '+info[0],root.body,0,info[1],info[2])] : []
  })
  for(const [text,[name]] of facts) await w.send(w.meeting,'announce-'+name,text)
  const q='功能 A 计划哪天上线？'
  assert.match(await w.send(w.pet,'when',q),/12月6日/u)
  const answer=w.reads.get(q).find(r=>r.answerEvidence.status==='supported').answerEvidence.answers[0]
  assert.deepEqual([answer.value,answer.sources[0].quote,answer.startMs],['三天后','三天后',midnight('2026-12-06')])
  const list='12月6日有哪些功能计划上线？'
  assert.match(await w.send(w.pet,'list',list),/功能 A/u)
  const supported=w.reads.get(list).filter(r=>r.answerEvidence.status==='supported')
  assert.deepEqual(supported.map(r=>r.slots.find(s=>s.slot==='object').rawValue),['功能 A'])
  for(const [name,verb] of [['B','上线'],['C','上线'],['D','复盘']]) {
    assert.match(await w.send(w.pet,'unknown-'+name,'功能 '+name+' 计划哪天'+verb+'？'),/没有足以确认/u)
  }
  assert.match(await w.send(w.pet,'range','功能 E 计划哪天上线？'),/12月6日至2026年12月8日/u)
  const missing='功能 W 计划哪天上线？'
  await w.send(w.pet,'omitted',missing)
  const row=w.reads.get(missing)[0], db=w.service.memory.database
  const passages=db.passagesFor(w.service.owner('fish'),row.id,row.version),source=passages[0]
  const prove=(timeText,quote)=>verifiedJudgment({id:row.id,version:row.version,status:'supported',evidence:[
    {field:'date',role:'target_time',sourceId:source.id,timeText,quote}]},row,queryPlan(missing,{queryAt:w.now,timeZone:zone}),passages)
  assert.equal(prove('天后','天后上线'),null)
  assert.equal(prove('三天后',source.body).answers.at(-1).startMs,midnight('2026-12-06'))
})

test('中文时段用同一当地时刻解释单次与每周排期，午夜跨日、无效读法和夏令时不混淆',()=>{
  const at=Date.parse('2026-12-03T10:15:00+08:00')
  const options={queryAt:at,timeZone:zone}
  for (const [clock,actual] of [
    ['中午十一点半','04T11:30'],['中午12:00','04T12:00'],['中午一点','04T13:00'],['中午十三点','04T13:00'],
    ['凌晨十二点','04T00:00'],['早上八点','04T08:00'],['上午十二点','04T12:00'],['下午12:00','04T12:00'],
    ['下午三点一刻','04T15:15'],['傍晚六点','04T18:00'],['晚上十一点半','04T23:30'],['晚上23:30','04T23:30'],
    ['晚上十二点','05T00:00'],['晚上十二点半','05T00:30'],['晚十二点','05T00:00'],['早七点','04T07:00'],['凌晨零点一分三秒','04T00:01:03'],
    ['24:00','05T00:00'],['二十四点整','05T00:00'],['00:00','04T00:00'],['23:30','04T23:30'],
  ]) {
    const expected=Date.parse('2026-12-'+actual+'+08:00')
    const raw='周五'+clock
    const parsed=queryPlan(raw+'有哪些功能上线？',options).times[0]
    assert.deepEqual([parsed.raw,parsed.startMs],[raw,expected])
    assert.equal(resolveMemoryTime(raw,at,zone).startMs,expected,raw)
    const recurring={...resolveMemoryTime('每'+raw,at,zone),timezone:zone}
    assert.equal(recurring.rule.isoWeekday,actual.startsWith('05') ? 6 : 5,raw)
    assert.equal(overlapsMemoryTime(recurring,parsed),true,raw)
  }
  for (const clock of ['早上十二点','中午八点','中午一二点','凌晨十一点','上午13:00','下午九点','晚上两点','晚上五点',
    '半夜十二点','午夜一点','三点半','十二点','24:01','24:00:00.001','24点一分三秒','二十四点半','25:00','23:60']) {
    for (const day of ['周五','每周五']) {
      const raw=day+clock
      const constraint=queryPlan(raw+'有哪些功能上线？',options).times[0]
      assert.equal(constraint.raw,raw,raw)
      const value=resolveMemoryTime(raw,at,zone)
      assert.deepEqual([constraint.startMs,value.startMs,value.rule],[null,null,undefined],raw)
    }
  }
  assert.equal(resolveMemoryTime('昨晚十二点',at,zone).startMs,midnight('2026-12-03'))
  assert.equal(resolveMemoryTime('明早七点',at,zone).startMs,Date.parse('2026-12-04T07:00+08:00'))
  assert.equal(resolveMemoryTime('2026-12-31T24:00:00Z',at,zone).startMs,Date.parse('2027-01-01T00:00:00Z'))
  assert.equal(resolveMemoryTime('每周日晚上十二点',at,zone).rule.isoWeekday,1)
  for (const [day,clock,tz] of [['2026-03-08','凌晨两点半','America/New_York'],['2026-11-01','凌晨一点半','America/New_York'],
    ['2018-11-03','晚上十二点','America/Sao_Paulo']]) {
    assert.equal(resolveMemoryTime(day+clock,at,tz).resolution,'ambiguous')
    const recurringDay=day==='2018-11-03'?'六':'日'
    const recurring={...resolveMemoryTime('每周'+recurringDay+clock,at,tz),timezone:tz}
    const actualDay=day==='2018-11-03'?'2018-11-04':day
    const window={...resolveMemoryTime(actualDay,at,tz),timezone:tz}
    assert.equal(overlapsMemoryTime(recurring,window),false,day)
  }
})

test('群聊只约定下周五下午，桌宠与 MCP 给出已知日期和时段，追问及反查保留钟点未知', {timeout:30000},async t=>{
  const at=Date.parse('2026-12-03T10:00+08:00')
  const events={A:'下周五下午',B:'下周五上午',C:'下周五15:00',D:'下周五',E:'过阵子'}
  const w=await calendarService(t,at,root=>{
    const match=/^功能 ([A-E]) 计划(.+)上线。$/u.exec(root?.body)
    return match ? [op(root,'功能 '+match[1],root.body,0,match[2].startsWith('下周五')?'周五':match[2])] : []
  })
  for (const [name,raw] of Object.entries(events)) await w.send(w.meeting,'record-'+name,'功能 '+name+' 计划'+raw+'上线。')
  let id=0
  const ask=async q=>({text:await w.send(w.pet,'question-'+ ++id,q),rows:w.reads.get(q)})
  for (const q of ['功能 A 计划哪天上线？','功能 A 计划哪个时段上线？','功能 A 计划上午还是下午上线？']) {
    const {text,rows}=await ask(q)
    assert.match(text,/2026年12月11日下午上线/u)
    assert.doesNotMatch(text,/\d{1,2}[:：]\d{2}/u)
    const [{answerEvidence:p}]=rows.filter(r=>r.answerEvidence.status==='supported')
    assert.deepEqual(p.answers.map(a=>[a.precision,a.value,a.rule.daypart,a.sources[0].quote]),[['daypart',events.A,'下午',events.A]])
  }
  const exact=await ask('功能 A 计划具体几点上线？')
  assert.match(exact.text,/12月11日下午上线。原话没有说明具体几点/u)
  assert.doesNotMatch(exact.text,/\d{1,2}[:：]\d{2}/u)
  assert.ok(exact.rows.every(row=>row.answerEvidence.status!=='supported' && !row.answerEvidence.answers.length))
  assert.equal(exact.rows[0].answerEvidence.planContext.missingPrecision,'clock')
  assert.equal(exact.rows[0].answerEvidence.planContext.time.sources[0].quote,events.A)
  const dateOnly=await ask('功能 D 计划哪个时段上线？')
  assert.match(dateOnly.text,/12月11日上线。原话没有说明具体时段/u)
  assert.match((await ask('功能 C 计划几点上线？')).text,/12月11日 15:00/u)
  const joint=await ask('功能 A 和功能 C 分别计划几点上线？')
  assert.match(joint.text,/功能 A」计划在2026年12月11日下午上线。原话没有说明具体几点/u)
  assert.match(joint.text,/功能 C」计划在2026年12月11日 15:00/u)
  assert.match((await ask('功能 E 计划哪天上线？')).text,/没有足以确认/u)
  for (const [when,names] of [['12月11日',['A','B','C','D']],['12月11日下午',['A','C']],['12月11日上午',['B']],['12月11日15:00',['C']]]) {
    const {rows}=await ask(when+'有哪些功能计划上线？')
    assert.deepEqual(rows.filter(r=>r.answerEvidence.status==='supported').map(r=>r.answerEvidence.answers[0].value).sort(),names.map(n=>'功能 '+n))
  }
  const pass='calendar-backup-test'
  const dir=await restoreBackup(await exportBackup(w.service,pass),pass,w.directory)
  const restored=createPartnerServer({apiKey:'restored-calendar',serviceOptions:{clock:()=>w.now,dataDirectory:dir,modelDirectory:join(dir,'offline')}})
  try {
    const memory=restored.service.memory, owner=restored.service.owner('fish')
    const options={queryAt:w.now,timeZone:zone,refine:false}
    const {results}=await memory.searchForTurn(owner,'功能 A 计划哪天上线？',options)
    const [time]=results[0].answerEvidence.answers
    assert.deepEqual([time.precision,time.startMs,time.rule.daypart,time.sources[0].quote],['daypart',midnight('2026-12-11'),'下午',events.A])
    const fine=await memory.searchForTurn(owner,'功能 A 计划几点上线？',options)
    assert.deepEqual([fine.results[0].answerEvidence.answers,fine.results[0].answerEvidence.planContext.missingPrecision],[[],'clock'])
  } finally {
    restored.channels.close()
    restored.service.close()
  }
})

test('群里周五中午十一点半的排期在桌宠回答中是 11:30，MCP 仅在原话对应时刻命中', {timeout:30000},async t=>{
  const at=Date.parse('2026-12-03T10:00:00+08:00')
  const cases=[['A','周五中午十一点半','十一点半','04','11:30'],['B','周五晚上十二点','十二点','05','00:00'],
    ['C','周五凌晨十二点','十二点','04','00:00']]
  const facts=new Map(cases.map(([name,clock,part])=>['功能 '+name+' '+clock+'上线。',[name,part]]))
  const w=await calendarService(t,at,root=>{
    const fact=facts.get(root?.body)
    return fact ? [op(root,'功能 '+fact[0],root.body,0,fact[1])] : []
  })
  for (const [text,[name]] of facts) await w.send(w.meeting,'announce-'+name,text)
  for (const [name,raw,,day,clock] of cases) {
    const q='功能 '+name+' 什么时候上线？'
    assert.match(await w.send(w.pet,'when-'+name,q),new RegExp('12月'+Number(day)+'日 '+clock,'u'))
    const support=w.reads.get(q).find(r=>r.answerEvidence.status==='supported')
    const answer=support.answerEvidence.answers[0]
    assert.deepEqual([answer.value,answer.sources[0].quote,answer.startMs],
      [raw,raw,Date.parse('2026-12-'+day+'T'+clock+':00+08:00')])
    const reverse='12月'+Number(day)+'日 '+clock+' 有哪些功能计划上线？'
    assert.match(await w.send(w.pet,'find-'+name,reverse),new RegExp('功能 '+name,'u'))
    const matches=w.reads.get(reverse).filter(row=>row.answerEvidence.status==='supported')
    assert.deepEqual(matches.map(row=>row.id),[support.id])
  }
  const wrong='12月4日 23:30 有哪些功能计划上线？'
  assert.doesNotMatch(await w.send(w.pet,'wrong',wrong),/功能 [ABC]/u)
  assert.equal(w.reads.get(wrong).some(row=>row.answerEvidence.status==='supported'),false)
})

test('群内周期和截止原话经桌宠及 MCP 仍保留时间性质，按当地时间列举、推算与结果核对', {timeout:30000},async t=>{
  const at=Date.parse('2026-12-03T10:00:00+08:00')
  const dates={A:'每周五',B:'每周五下午四点',C:'周五前',D:'周五前（含当天）',E:'周五前（不含当天）',F:'下周五',G:'三到五天后',H:'12月7日至12月9日'}
  const w=await calendarService(t,at,root=>{
    const match=/^功能 ([A-H]) 计划(.+)上线。$/u.exec(root?.body)
    return match ? [op(root,'功能 '+match[1],root.body,0,match[2].includes('周五')?'周五':match[2])] : []
  })
  for (const [name,raw] of Object.entries(dates)) await w.send(w.meeting,'rule-'+name,'功能 '+name+' 计划'+raw+'上线。')
  let n=0
  const ask=async text=>{
    const reply=await w.send(w.pet,'ask-rule-'+ ++n,text)
    return {reply,rows:w.reads.get(text).filter(row=>row.answerEvidence.status==='supported')}
  }
  for (const [name,pattern] of [['A',/每周五上线/u],['B',/每周五下午四点上线/u],['C',/截止.*周五前.*12月4日.*未说明是否包含当天/u],
    ['D',/截止.*不晚于.*12月4日.*含当天/u],['E',/截止.*12月4日之前.*不含当天/u],['G',/12月6日至2026年12月8日上线/u],['H',/12月7日至2026年12月9日上线/u]]) {
    const {reply,rows}=await ask('功能 '+name+' 计划哪天上线？')
    assert.match(reply,pattern)
    const [answer]=rows[0].answerEvidence.answers
    assert.equal(answer.value,dates[name])
    assert.equal(answer.sources[0].quote,dates[name])
    if (name==='A' || name==='B') assert.deepEqual([answer.resolution,answer.startMs,answer.rule.isoWeekday],['recurring',null,5])
    if ('CDE'.includes(name)) assert.equal(answer.role,'deadline')
  }
  assert.match((await ask('功能 C 最迟哪天上线？')).reply,/截止.*未说明是否包含当天/u)
  for (const [q,date] of [['功能 B 下次计划哪天上线？','04'],['下周功能 B 计划哪天上线？','11']]) {
    const {reply,rows}=await ask(q)
    assert.match(reply,new RegExp('12月'+Number(date)+'日 16:00','u'))
    const [proof]=rows[0].answerEvidence.answers
    assert.equal(proof.occurrence.startMs,Date.parse('2026-12-'+date+'T16:00+08:00'))
    assert.equal(proof.value,dates.B)
  }
  assert.match((await ask('功能 A 每周几上线？')).reply,/每周五上线/u)
  assert.match((await ask('功能 A 计划周五上线吗？')).reply,/12月4日上线/u)
  assert.equal((await ask('功能 A 计划周六上线吗？')).rows.length,0)
  assert.equal((await ask('功能 A 下次几点上线？')).rows.length,0)
  const friday=await ask('12月4日有哪些功能计划上线？')
  assert.deepEqual(friday.rows.map(r=>r.answerEvidence.answers[0].value).sort(),['功能 A','功能 B'])
  assert.match(friday.reply,/12月4日/u)
  const fridayClock=await ask('12月4日 16:00 有哪些功能计划上线？')
  assert.deepEqual(fridayClock.rows.map(r=>r.answerEvidence.answers[0].value),['功能 B'])
  const bounds=await ask('周五前（含当天）有哪些功能计划上线？')
  assert.deepEqual(bounds.rows.map(r=>r.answerEvidence.answers[0].value),['功能 D'])
  assert.match(bounds.reply,/截止.*不晚于/u)
  assert.equal((await ask('12月5日有哪些功能计划上线？')).rows.length,0)
  const actual=await ask('功能 A 实际哪天上线？')
  assert.equal(actual.rows.length,0)
  assert.match(actual.reply,/尚无|没有足以确认实际结果/u)
})

test('由同版本原话补查周期或截止界限时，核对完整引文、时间角色、有效期及提问时刻',()=>{
  const at=Date.parse('2026-12-03T10:00+08:00')
  const plan=queryPlan('功能 A 计划哪天上线？',{queryAt:at,timeZone:zone})
  const row={kind:'plan',id:'a',version:1,slots:[],times:[],sources:[{id:'source',at}],reasons:[],
    answerEvidence:{status:'unknown',missing:['date'],contradicted:[],answers:[],conditions:[]}}
  const check=(raw,role,text=raw,query=plan)=>{
    const body='功能 A 计划'+raw+'上线。'
    const source={id:'source',body,start:0,end:body.length,at,timezone:zone,calendarSpans:calendarSpans(body)}
    const judgment={id:'a',version:1,status:'supported',evidence:[{field:'date',role,sourceId:'source',quote:body,timeText:text}]}
    return verifiedJudgment(judgment,row,query,[source])?.answers?.at(-1)
  }
  assert.equal(check('每周五','target_time').rule.isoWeekday,5)
  assert.equal(check('每周五','target_time','周五'),undefined)
  assert.equal(check('后年12月4日','target_time').startMs,midnight('2028-12-04'))
  assert.equal(check('后年12月4日','target_time','12月4日'),undefined)
  assert.equal(check('下个月的十五号','target_time').startMs,midnight('2027-01-15'))
  assert.equal(check('某年的十二月四日','target_time','十二月四日'),undefined)
  const period=check('下周五下午','target_time')
  assert.deepEqual([period.startMs,period.precision,period.rule.daypart],[midnight('2026-12-11'),'daypart','下午'])
  assert.equal(check('下周五下午','target_time','下周五'),undefined)
  assert.equal(check('下周五下午','target_time','下周五下午',{...plan,asksClock:true}),undefined)
  assert.equal(check('周五前','target_time'),undefined)
  assert.equal(check('周五前','deadline').rule.inclusive,null)
  assert.equal(check('截至周五（不含当日）','deadline').rule.inclusive,false)
  assert.equal(check('最迟周五','deadline').rule.inclusive,true)
  assert.equal(check('12月4日至12月8日','target_time','12月4日'),undefined)
  assert.equal(check('从12月4日至12月8日','target_time').endMs,midnight('2026-12-09'))
  assert.deepEqual([check('12月4日至12月8日','target_time').startMs,check('12月4日至12月8日','target_time').endMs],
    [midnight('2026-12-04'),midnight('2026-12-09')])
  const weekly={...resolveMemoryTime('每周五下午四点',at,zone),role:'target_time',timezone:zone,anchorSource:'source'}
  const next={...plan,nextOccurrence:true,at:Date.parse('2026-12-04T17:00+08:00')}
  const launch=temporalAnswer(weekly,row,next).occurrence.startMs
  assert.equal(launch,Date.parse('2026-12-11T16:00+08:00'))
  const future={...resolveMemoryTime('12月17日',at,zone),role:'valid_from',evidence:[{derivation:'direct'}]}
  assert.equal(temporalAnswer(weekly,{...row,times:[future]},next).occurrence.startMs,Date.parse('2026-12-18T16:00+08:00'))
  assert.equal(temporalAnswer(weekly,{...row,validUntil:launch},next),null)
  assert.equal(temporalAnswer(weekly,{...row,slots:[{slot:'exception'}]},next),null)
  const fridayOnly={...weekly,...resolveMemoryTime('每周五',at,zone)}
  assert.equal(temporalAnswer(fridayOnly,row,next),null)
})
