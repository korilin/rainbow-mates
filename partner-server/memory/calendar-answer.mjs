// Only a complete question about a calendar value takes this path. A date
// inside a quotation, an appointment or a question about a person is a cue
// for the ordinary event lookup, even when its words resemble this grammar.
import { calendarMatches, independentDuration, resolveMemoryTime } from './event.mjs'
import { calendarCity, calendarZoneGroup, explicitCalendarZone, zoneLabel } from './calendar-zone.mjs'
import { referencesEventDate } from './relative-calendar.mjs'
import { isClock } from './schedule-time.mjs'

const askWeek='(?:星期几|周几|礼拜几|什么星期)'
const askDate='(?:几月几[日号]|几[日号]|哪(?:一)?[天日]|什么日期|什么日子)'
const askClock='(?:几点(?:钟|几分)?|几时)'
const question=new RegExp('^(.*?)(?:(?:的)?(?:日期|时间|日子)(?:是(?:什么|多少)?|为(?:何|多少)?|是多少)?|(?:对应(?:的)?|落在|算来)?(?:是|为)?('+askDate+'|'+askWeek+'|'+askClock+'|什么时间))$','u')
const zoneOnly=new RegExp('^(?:按(?:照)?|以)?('+calendarZoneGroup+')(?:为准|来算|来看)?$','u')
const zoneEdge=new RegExp('^(?:按(?:照)?|以)?('+calendarZoneGroup+')(?:为准|来算|来看)?[，,：:]?','u')
const zoneTail=new RegExp('(?:按(?:照)?|以)?('+calendarZoneGroup+')(?:为准|来算|来看)?$','u')
const cityAtPresent=new RegExp('^('+calendarCity+')(?:当地|的)?(?=现在|目前|当前|今天|今日|此刻|$)','u')
const conversion=new RegExp('(?:换算(?:为|成|到)?|折合(?:成|为)?|转换(?:成|为|到)?)('+calendarZoneGroup+')[，,：:]?','u')
const dateAndWeek=new RegExp('('+askDate+')(?:\\s*[,，、]?\\s*(?:和|及|又是|是)?'+askWeek+')$','u')
const currentClock=/^(?:现在|当前|目前|此刻|眼下)$/u
const today=/^(?:今天|今日)(?:现在|此刻)?$/u

export function calendarQuestion(raw,conditions=[]) {
  if (!raw || raw.length>400 || referencesEventDate(raw)) return
  const text=raw.normalize('NFKC').trim().replace(/^(?:(?:请问|请告诉我|麻烦告诉我|帮我算(?:一下|算)?|我想知道)[，,：:\s]*)+/u,'')
    .replace(/[？?。.!！\s]+$/u,'').replace(/[了呢啊呀吗]+$/u,'').trim()
    .replace(/(?:的)?日期[和与及]星期(?:是(?:什么)?|为(?:何)?)?$/u,'是几号')
    .replace(dateAndWeek,'$1')
  const match=question.exec(text)
  if (!match) return
  let base=match[1].trim()
  const ask=match[2] ?? text.slice(match[1].length)
  const field=/几点|几时|时间/u.test(ask) ? 'clock' : /星期|礼拜几|周几/u.test(ask) ? 'weekday' : 'date'
  const zones=[]
  for (const condition of conditions) {
    const z=zoneOnly.exec(condition.text)
    if (condition.unresolved || !z || condition.topic || condition.fields?.length) return
    zones.push(z[1])
  }
  // Isolate an explicit display conversion; otherwise a prefix or suffix
  // states the calendar in which the person's original date is to be read.
  const display=conversion.exec(base)
  if (display) base=(base.slice(0,display.index)+base.slice(display.index+display[0].length)).trim()
  const named=zoneEdge.exec(base)
  if (named) {zones.push(named[1]);base=base.slice(named[0].length).trim()}
  const city=cityAtPresent.exec(base)
  if (city) {zones.push(city[1]+'时间');base=base.slice(city[0].length).trim()}
  const tail=zoneTail.exec(base)
  if (tail) {zones.push(tail[1]);base=base.slice(0,tail.index).trim()}
  if (!base && !zones.length && !display && !(field==='clock' && /几点(?:钟)?了/u.test(raw))) return
  const zone=explicitCalendarZone(...zones), displayZone=display && explicitCalendarZone(display[1])
  if (!base && zones.length && zone===null) return
  const clockNow=field==='clock' && (!base || currentClock.test(base) || today.test(base))
  const term=base && !currentClock.test(base) && !today.test(base) ? base : '今天'
  const token=calendarMatches(term).next().value
  if (!token || token[0]!==term) return
  if (token.groups.relative && !independentDuration.test(token.groups.relative)) return
  return {field,term,clockNow,zone,...(display && {displayZone})}
}

export function calendarReply(request,{queryAt,timeZone}) {
  const sourceZone=request.zone===undefined ? timeZone : request.zone
  const timezone=Object.hasOwn(request,'displayZone') ? request.displayZone : sourceZone
  const basis={source:'delivery_clock',queryAt:queryAt ?? null,queryTimezone:timeZone ?? null,timezone:timezone ?? null,
    sourceTimezone:sourceZone ?? null,field:request.field,term:request.term}
  const unknown=(text,time)=>({...basis,status:'unknown',text,startMs:time?.startMs ?? null,endMs:time?.endMs ?? null,
    precision:time?.precision ?? 'unknown'})
  if (!Number.isSafeInteger(queryAt) || !timeZone) return unknown('这条提问缺少可核对的发言时间或时区。')
  if (!timezone || !sourceZone) return unknown('这条提问的时区不明确，无法确定当地日期或钟点。')
  try {
    const time=request.clockNow ? {startMs:queryAt,endMs:queryAt+1,precision:'instant',resolution:'resolved'} :
      resolveMemoryTime(request.term,queryAt,sourceZone,{direction:'calendar'})
    if (time.resolution!=='resolved') return unknown('这组日历条件无法确定唯一日期或钟点。')
    if (request.zone && time.timezone && request.zone!==time.timezone)
      return unknown('这条提问给出的时区互相冲突，无法确定当地日期或钟点。')
    basis.sourceTimezone=time.timezone ?? sourceZone
    basis.timezone=request.displayZone ?? basis.sourceTimezone
    const display={timeZone:basis.timezone}
    const [city,region]=zoneLabel(basis.timezone).split('，')
    const label='按'+city+(region?'（'+region+'）':'')+'，'
    const date=new Intl.DateTimeFormat('zh-CN',{...display,year:'numeric',month:'long',day:'numeric'})
    const first=date.format(time.startMs), last=date.format(time.endMs-1)
    const week=new Intl.DateTimeFormat('zh-CN',{...display,weekday:'long'})
    let text
    if (request.field==='clock') {
      if (!isClock(time.precision)) return unknown(label+request.term+'没有指定具体钟点。',time)
      const clock=new Intl.DateTimeFormat('zh-CN',{...display,hour:'2-digit',minute:'2-digit',hourCycle:'h23',
        ...(['second','millisecond'].includes(time.precision) && {second:'2-digit'})}).format(time.startMs)
      text=label+first+' '+clock+'。'
    } else if (first===last) text=label+first+'是'+week.format(time.startMs)+'。'
    else text=label+first+'（'+week.format(time.startMs)+'）至'+last+'（'+week.format(time.endMs-1)+'），包含多个日期。'
    return {...basis,status:'supported',text,precision:time.precision,startMs:time.startMs,endMs:time.endMs}
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return unknown('这条提问的时区或日历日期无法确定。')
  }
}
