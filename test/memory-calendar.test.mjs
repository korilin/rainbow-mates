import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTime, overlapsRecurrence } from '../partner-server/memory/time.mjs'

const zone='Asia/Shanghai'
const anchor=Date.parse('2026-12-03T10:00:00+08:00')
const friday={op:'weekday',isoDay:5,weekOffset:0}
const absolute=(date,clock)=>({op:'absolute',date,...(clock && {clock})})

test('same weekday expression resolves against the specific source, not process time',()=>{
  const next=Date.parse('2026-12-08T10:00:00+08:00')
  const original=resolveTime(friday,anchor,zone)
  assert.equal(original.startMs,Date.parse('2026-12-03T16:00:00Z'))
  assert.equal(original.endMs,Date.parse('2026-12-04T16:00:00Z'))
  assert.equal(original.precision,'day')
  assert.equal(resolveTime(friday,next,zone).localStart,'2026-12-11T00:00:00')
  assert.equal(resolveTime({...friday,weekOffset:-1},next,zone).startMs,original.startMs)
  assert.equal(resolveTime({op:'weekday',isoDay:1,weekOffset:1},anchor,zone).localStart,'2026-12-07T00:00:00')
  assert.equal(resolveTime({...friday,weekOffset:1},Date.parse('2026-12-30'),zone).localStart,'2027-01-08T00:00:00')
  assert.equal(resolveTime({op:'offset',days:1},Date.parse('2028-02-28'),zone).localStart,'2028-02-29T00:00:00')
  assert.equal(resolveTime({op:'offset',days:1},Date.parse('2026-12-31'),zone).localStart,'2027-01-01T00:00:00')
})

test('DST changes alter day length and repeated clock readings require an offset',()=>{
  const date=(expr)=>resolveTime(expr,anchor,'America/New_York')
  const spring=date(absolute('2026-03-08')),fall=date(absolute('2026-11-01'))
  assert.equal(spring.endMs-spring.startMs,23*3600000)
  assert.equal(fall.endMs-fall.startMs,25*3600000)
  assert.equal(date(absolute('2026-03-08','02:30')).resolution,'ambiguous')
  const repeated=absolute('2026-11-01','01:30')
  assert.equal(date(repeated).startMs,null)
  const first=date({...repeated,offset:'-04:00'}),second=date({...repeated,offset:'-05:00'})
  assert.equal(second.startMs-first.startMs,3600000)
  assert.equal(first.endMs-first.startMs,60000)
  assert.equal(date({...repeated,offset:'-06:00'}).startMs,null)
})

test('range boundaries, unknown zone, multiple alternatives and invalid model data stay distinct',()=>{
  const start=absolute('2026-12-05'),end=absolute('2026-12-07')
  const weekend=resolveTime({op:'range',start,end},anchor,zone)
  assert.equal(weekend.precision,'range')
  assert.equal(weekend.endMs,resolveTime(end,anchor,zone).startMs)
  assert.equal(resolveTime(friday,anchor,null).resolution,'unknown')
  assert.equal(resolveTime(friday,anchor,'Mars/Olympus').resolution,'unknown')
  assert.equal(resolveTime({op:'unknown',alternatives:[start,end]},anchor,zone).resolution,'ambiguous')
  for (const expr of [absolute('2026-02-29'),{...friday,isoDay:0},{...friday,clock:'24:01'},
    {op:'range',start:end,end:start},{op:'range',start,end:{op:'unknown'}},{...friday,startMs:0},{op:'eval'}])
    assert.throws(()=>resolveTime(expr,anchor,zone))
})

test('recurrence lookup preserves wall clock across DST and skips absent calendar dates',()=>{
  const ny='America/New_York'
  const time=resolveTime({op:'recurrence',frequency:'week',interval:2,start:absolute('2026-03-01','09:00')},anchor,ny)
  assert.equal(time.resolution,'recurring')
  const lookup=(date,clock)=>overlapsRecurrence(time,resolveTime(absolute(date,clock),anchor,ny))
  assert.equal(lookup('2026-02-15'),false)
  assert.equal(lookup('2026-03-08'),false)
  assert.equal(lookup('2026-03-15','09:00'),true)
  assert.equal(lookup('2026-03-15','10:00'),false)
  const monthly=resolveTime({op:'recurrence',frequency:'month',interval:1,start:absolute('2026-01-31')},anchor,zone)
  assert.equal(overlapsRecurrence(monthly,resolveTime(absolute('2026-02-28'),anchor,zone)),false)
  assert.equal(overlapsRecurrence(monthly,resolveTime(absolute('2026-03-31'),anchor,zone)),true)
})
