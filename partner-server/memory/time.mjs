import { Temporal } from '@js-temporal/polyfill'

// A closed, data-only grammar shared by observation, lookup and goal scheduling.
// The caller must supply the timestamp and trusted zone of the cited source.
export const timeGrammar = [
  '时间表达式 expr 为以下对象之一。发生日与发言日不同，依据语义选锚点，不自行按当前系统日期换算。',
  '{op:"absolute",date:"YYYY-MM-DD"} 或 {op:"weekday",isoDay:1至7,weekOffset:整数}（周一为1，当周为0）或 {op:"offset",days:整数}。',
  '以上可附 clock:"HH:mm" 或 "HH:mm:ss"（24小时），夏令时重复时刻须明确 offset:"±HH:mm" 才能消歧。',
  '{op:"range",start:表达式,end:表达式} 为左闭右开，end 指结束边界。{op:"recurrence",start:表达式,frequency:"day"|"week"|"month"|"year",interval:正整数}。',
  '无法唯一解释时给 {op:"unknown"}，存在多个周次等歧义时可附 alternatives 数组。禁止猜测。',
].join('\n')

const fail = () => { throw new TypeError('时间表达式无效。') }
const integer = (v, min, max) => Number.isSafeInteger(v) && min <= v && v <= max
const fields = { absolute:['date'], weekday:['isoDay','weekOffset'], offset:['days'] }
function validate(expr, leaf=false) {
  if (!expr || typeof expr !== 'object' || Array.isArray(expr)) fail()
  const {op} = expr
  const check = allowed => {
    if (Object.keys(expr).some(k=>k!=='op' && !allowed.includes(k))) fail()
  }
  if (Object.hasOwn(fields,op)) {
    check([...fields[op], 'clock','offset'])
    if (expr.clock !== undefined && (typeof expr.clock!=='string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(expr.clock))) fail()
    if (expr.offset !== undefined && (!expr.clock || typeof expr.offset!=='string' || !/^[+-](?:[01]\d|2[0-3]):[0-5]\d$/.test(expr.offset))) fail()
    if (op==='weekday' && (!integer(expr.isoDay,1,7) || !integer(expr.weekOffset,-5200,5200))) fail()
    if (op==='offset' && !integer(expr.days,-36525,36525)) fail()
    if (op==='absolute') {
      if (typeof expr.date!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(expr.date)) fail()
      Temporal.PlainDate.from(expr.date)
    }
  } else if (leaf) fail()
  else if (op==='unknown') {
    check(['alternatives'])
    if (expr.alternatives !== undefined) {
      if (!Array.isArray(expr.alternatives) || !integer(expr.alternatives.length,2,8)) fail()
      expr.alternatives.forEach(x=>validate(x,true))
    }
  } else if (op==='range') {
    check(['start','end'])
    validate(expr.start,true)
    validate(expr.end,true)
  } else if (op==='recurrence') {
    check(['start','frequency','interval'])
    validate(expr.start,true)
    if (!integer(expr.interval,1,366) || !['day','week','month','year'].includes(expr.frequency)) fail()
  } else fail()
}

function point(expr,anchor) {
  let date=anchor.toPlainDate()
  if (expr.op==='absolute') date=Temporal.PlainDate.from(expr.date)
  if (expr.op==='weekday') date=date.add({days:expr.weekOffset*7+expr.isoDay-date.dayOfWeek})
  if (expr.op==='offset') date=date.add({days:expr.days})
  const zone=anchor.timeZoneId
  if (!expr.clock) {
    const start=date.toZonedDateTime(zone)
    if (!start.toPlainDate().equals(date)) return null
    return {start,end:date.add({days:1}).toZonedDateTime(zone),precision:'day'}
  }
  const local=date.toPlainDateTime(expr.clock)
  const precision=expr.clock.length===5 ? 'minute' : 'second'
  try {
    const start=expr.offset ?
      Temporal.ZonedDateTime.from(local.toString()+expr.offset+'['+zone+']',{offset:'reject'}) :
      local.toZonedDateTime(zone,{disambiguation:'reject'})
    return {start,end:start.add({[precision+'s']:1}),precision}
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

export function resolveTime(expr, atMs, zone) {
  validate(expr)
  const base={startMs:null,endMs:null,precision:'unknown',timezone:zone || null,resolution:'unknown',
    rule:expr,calendar:'iso8601',localStart:null,localEnd:null}
  if (expr.op==='unknown') return expr.alternatives ? {...base,resolution:'ambiguous'} : base
  if (typeof zone!=='string' || !zone || !Number.isSafeInteger(atMs)) return base
  let anchor
  try { anchor=Temporal.Instant.fromEpochMilliseconds(atMs).toZonedDateTimeISO(zone) }
  catch { return base }
  const first=point(expr.start ?? expr,anchor)
  const last=expr.end ? point(expr.end,anchor) : first
  if (!first || !last) return {...base,resolution:'ambiguous'}
  const start=first.start, end=expr.end ? last.start : first.end
  if (Temporal.ZonedDateTime.compare(start,end)>=0) fail()
  return {...base,timezone:anchor.timeZoneId,resolution:expr.op==='recurrence'?'recurring':'resolved',
    startMs:start.epochMilliseconds,endMs:end.epochMilliseconds,precision:expr.end?'range':first.precision,
    localStart:start.toPlainDateTime().toString(),localEnd:end.toPlainDateTime().toString()}
}

// Jump to the relevant calendar period, then advance by civil units rather
// than elapsed hours. Invalid occurrences (e.g. the 31st of February) are skipped.
export function overlapsRecurrence(time, window) {
  if (time.resolution!=='recurring' || !Number.isSafeInteger(time.startMs) ||
      !Number.isSafeInteger(window.startMs) || !Number.isSafeInteger(window.endMs) ||
      window.endMs<=time.startMs || window.endMs<=window.startMs) return false
  const {rule,timezone}=time
  validate(rule)
  if (rule.op!=='recurrence') return false
  const {frequency,interval}=rule
  const base=Temporal.Instant.fromEpochMilliseconds(time.startMs).toZonedDateTimeISO(timezone)
  const target=Temporal.Instant.fromEpochMilliseconds(window.startMs).toZonedDateTimeISO(timezone)
  const end=Temporal.Instant.fromEpochMilliseconds(window.endMs).toZonedDateTimeISO(timezone)
  const unit=frequency+'s'
  const date=base.toPlainDate()
  const distance=day=>date.until(day.toPlainDate(),{largestUnit:frequency})[unit]/interval
  const limit=Math.ceil(distance(end))+1
  for (let i=Math.max(0,Math.floor(distance(target))-1);i<=limit;i++) {
    let occurrence
    try { occurrence=date.add({[unit]:interval*i},{overflow:'reject'}) }
    catch (error) { if (error instanceof RangeError) continue; throw error }
    const instant=point({op:'absolute',date:occurrence.toString(),clock:rule.start.clock,
      offset:i===0 ? rule.start.offset : undefined},base)
    if (instant && instant.start.epochMilliseconds<window.endMs && instant.end.epochMilliseconds>window.startMs) return true
  }
  return false
}
