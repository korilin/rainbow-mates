import { turnAddressees } from './dialogue-intent.mjs'
import { sourceScene } from './source-scene.mjs'
import { durationParts, durationPattern, relativeDayOffsets, relativeDayPattern, shortDaypart, trailingCalendarRule } from './relative-calendar.mjs'
import { calendarChild, civilMillis, namedCalendarDate, resolveNamedDate, startsWithMonth, validCivilDate } from './civil-date.mjs'
import { calendarZoneGroup, calendarZoneMarker, clockOffsetZone, explicitCalendarZone } from './calendar-zone.mjs'

// Move through civil dates first. Adjacent local midnights may be 23 or 25 hours apart.
const day = 86_400_000
const calendars = new Map()
function calendar(zone) {
  if (!calendars.has(zone)) calendars.set(zone, new Intl.DateTimeFormat('en-US', {
    timeZone: zone, calendar: 'iso8601', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }))
  return calendars.get(zone)
}
function local(ms, zone) {
  const parts = Object.fromEntries(calendar(zone).formatToParts(ms).map(p => [p.type, p.value]))
  return { date: civilMillis(+parts.year, +parts.month - 1, +parts.day), hour: +parts.hour, minute: +parts.minute }
}
function firstInstant(date, zone) {
  let lo = date - 2 * day
  let hi = date + 2 * day
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (local(mid, zone).date < date) lo = mid
    else hi = mid
  }
  return hi
}
const unsure = (resolution = 'unresolved') => ({ startMs: null, endMs: null, precision: 'unknown', resolution })
const weekdays = '一二三四五六日'
const weekday = c => weekdays.indexOf(c.replace('天', '日'))
export const normalizeSlot = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').trim()

// Scan the original string so every match has UTF-16 coordinates in the immutable source.
// The resolver parses these same captures, including the surrounding calendar modifiers.
const digit = '[0-9０-９]'
const count = digit+'{1,2}'
const shift = '(?:上上|下下|上|下|本|这)'
const weekUnit = '(?:星期|礼拜|周)'
const dayName = '[一二三四五六日天]'
const weekdayWithinWeek = '(?:\\s*(?:(?:的\\s*)?'+weekUnit+'\\s*)?'+dayName+')'
const weekDate = '(?:(?:'+shift+'|每)\\s*(?:个\\s*)?'+weekUnit+weekdayWithinWeek+'?|'+weekUnit+'\\s*'+dayName+')'
const weekendCount='(?:第|未来|过去|接下来(?:的)?|每隔|隔)?[0-9０-９一二两三四五六七八九十几数]{1,12}'
const weekendDate = '(?:(?:大约|大概|大致|差不多)\\s*)?(?:(?:上{1,8}|下{1,8}|本|这|每逢|每到|每|某|那|哪|隔)\\s*(?:一?个\\s*)?|'+weekendCount+'\\s*个\\s*)?(?:'+weekUnit+'\\s*(?:的\\s*)?)?周末(?:(?:以|之)?后)?'
const numericDate = digit+'{4}[-/.／．－]'+count+'[-/.／．－]'+count
const calendarDate = '(?:'+numericDate+'|'+namedCalendarDate+'(?:\\s*(?:的\\s*)?'+weekendDate+')?|'+weekendDate+'|'+weekDate+'|'+relativeDayPattern+')'
export const independentDuration=new RegExp('^'+durationPattern(calendarDate,false)+'$','u')
// A day period narrows the possible clock readings. 24 denotes the end of the
// named civil day. 半夜 and 午夜 alone leave the side of midnight unspecified.
const periodHours = {
  凌晨:[0,5], 清晨:[4,8], 清早:[4,8], 早晨:[4,11], 早上:[4,11], 早间:[4,11], 上午:[5,12],
  中午:[11,14], 午间:[11,14], 正午:[12,12], 下午:[12,18], 傍晚:[16,19], 黄昏:[16,19],
  晚上:[18,24], 晚间:[18,24], 夜晚:[18,24], 深夜:[22,24], 半夜:null, 午夜:null, 夜里:null,
  早:[4,11], 晚:[18,24], 夜:null,
}
const periodWord='(?:'+Object.keys(periodHours).filter(word=>word.length>1).join('|')+')'
const daypart = '(?:'+periodWord+'|[早晚夜](?=\\s*[0-9０-９零〇一二两三四五六七八九十]))'
export const daypartChoice=new RegExp(periodWord+'\\s*还是\\s*'+periodWord,'u')
export function clockFitsDaypart(period, ms, zone) {
  const hours=periodHours[period]
  if (!hours) return false
  const {hour}=local(ms,zone)
  return hour>=hours[0] && hour<=hours[1]
}
const chineseNumber = '[零〇一二两三四五六七八九十]{1,3}'
const clockNumber = '(?:'+count+'|'+chineseNumber+')'
const clockText = '(?:'+daypart+'\\s*)?(?:'+count+'[:：]'+digit+'{2}(?:[:：]'+digit+'{2}(?:[.．]'+digit+'{1,3})?)?|'+
  clockNumber+'\\s*[点时](?:\\s*(?:一刻|三刻|半|整|'+clockNumber+'\\s*分?(?:\\s*'+clockNumber+'\\s*秒)?))?)'
const zoneText = '(?:[Zz]|[+-]'+digit+'{2}[:：]?'+digit+'{2})'
const wallClock = clockText+'(?:\\s*'+zoneText+')?'
const zoneBefore='(?:(?<zoneBefore>'+calendarZoneGroup+')\\s*(?:[的，,：:]\\s*)?)?'
const zoneBetween='(?:(?<zoneBetween>'+calendarZoneGroup+')\\s*)?'
const zoneAfter='(?:\\s*(?<zoneAfter>'+calendarZoneGroup+'))?'
function calendarPattern(before,between,after) {
  return new RegExp('(?<!'+digit+')(?:(?<limit>截至|截止(?:至|到)?|不晚于|最晚(?:于|在)?|最迟(?:于|在)?)\\s*)?'+before+'(?:(?:(?<relative>'+durationPattern(calendarDate)+')(?!\\s*(?:的\\s*)?'+calendarChild+')|(?<date>'+calendarDate+'))(?:\\s*(?:[Tt的]\\s*)?'+between+'(?<clock>'+wallClock+'|'+daypart+'|'+shortDaypart+'))?|'+
  '(?<clockOnly>'+wallClock+'))'+after+'(?<periodAlternative>\\s*(?:还是|或者是?|抑或|或是?)\\s*(?='+periodWord+')(?:'+wallClock+'|'+periodWord+'))?(?<approx>\\s*(?:左右|上下|前后|或更[早晚]))?(?<bound>\\s*(?:之前|以前|为止|截止|到期|前(?!天)))?(?<inclusion>\\s*[（(]?\\s*(?:不含|含|不包括|包括)(?:当天|当日)\\s*[）)]?)?(?<calendarRule>'+trailingCalendarRule+')?(?!'+digit+')','gu')
}
export const timePhrase=calendarPattern(zoneBefore,zoneBetween,zoneAfter)
const unzonedTimePhrase=calendarPattern('','','')
export const calendarMatches=text=>text.matchAll(calendarZoneMarker.test(text) ? timePhrase : unzonedTimePhrase)

const rangeLink=/^\s*(?:至|到|[~～—–])\s*$/u
const calendarBreak=/[。；;！？!?]/u

export function calendarSpans(body, start=0, end=body.length) {
  // Scan the complete enclosing clauses so a clipped quotation cannot omit a
  // zone or a range endpoint. A calendar expression never crosses these stops.
  let left=start, right=end
  while (left>0 && !calendarBreak.test(body[left-1])) left--
  while (right<body.length && !calendarBreak.test(body[right])) right++
  const spans=[]
  for (const match of calendarMatches(body.slice(left,right))) {
    const at=left+match.index, finish=at+match[0].length
    const previous=spans.at(-1)
    if (previous && rangeLink.test(body.slice(previous.end,at))) {
      const prefix=/(?:从|自)\s*$/u.exec(body.slice(Math.max(0,previous.start-8),previous.start))
      if (prefix) previous.start-=prefix[0].length
      previous.end=finish
    } else spans.push({start:at,end:finish})
  }
  return spans.filter(span=>span.start>=start && span.end<=end).map(span=>({start:span.start-start,end:span.end-start}))
}

// Every candidate occurrence of the cited words must identify the same complete
// calendar expression. Spans can come from the original source before cropping.
export function citedCalendarTime(body, raw, quote, spans=calendarSpans(body)) {
  if (!raw || !quote.includes(raw)) return null
  let candidate, index=0
  for (let at=body.indexOf(quote); at>=0; at=body.indexOf(quote,at+quote.length)) {
    for (let inside=quote.indexOf(raw); inside>=0; inside=quote.indexOf(raw,inside+raw.length)) {
      const start=at+inside
      while (index<spans.length && spans[index].end<=start) index++
      const span=spans[index]
      if (!span || span.start>start || span.end<start+raw.length) return null
      const text=body.slice(span.start,span.end)
      if (candidate && candidate.text!==text) return null
      candidate={text,quote:quote.includes(text)?quote:text}
    }
  }
  return candidate ?? null
}

function normalizeClock(value) {
  return normalizeSlot(value).replace(/([点时])(?:三刻|一刻|半|整)/gu, part => part[0]+({三刻:'45',一刻:'15',半:'30',整:'00'})[part.slice(1)]+'分')
    .replace(/[零〇一二两三四五六七八九十]{1,3}/gu,word=>{
      const digits=word.replace(/[〇两]/gu,c=>c==='〇'?'零':'二').replace(/[零一二三四五六七八九]/gu,c=>'零一二三四五六七八九'.indexOf(c))
      if (/^(?:\d|0\d)$/u.test(digits)) return digits
      const tens=/^([1-9]?)十([1-9]?)$/u.exec(digits)
      return tens ? String(10*Number(tens[1] || 1)+Number(tens[2])) : '?'
    })
}

const wallTimePattern = new RegExp('^(?<period>'+daypart+')?(?<hour>\\d{1,2})'+
  '(?::(?<minute>\\d{2})(?::(?<second>\\d{2})(?:\\.(?<fraction>\\d{1,3}))?)?|'+
  '(?<clockUnit>[点时])(?:(?<spokenMinute>\\d{1,2})分?(?:(?<spokenSecond>\\d{1,2})秒)?)?)'+
  '(?<zone>z|(?<sign>[+-])(?<zoneHour>\\d{2}):?(?<zoneMinute>\\d{2}))?$','u')

function readWallClock(text) {
  const value=wallTimePattern.exec(text)?.groups
  if (!value) return null
  const rawHour=Number(value.hour), minute=Number(value.minute ?? value.spokenMinute ?? 0)
  const seconds=value.second ?? value.spokenSecond, second=Number(seconds ?? 0)
  const ms=Number((value.fraction ?? '').padEnd(3,'0'))
  if (rawHour>24 || minute>59 || second>59 || rawHour===24 && (minute || second || ms)) return null

  // A bare spoken 约会三点 does not distinguish 03:00 from 15:00.
  if (value.clockUnit==='点' && !value.period && rawHour>=1 && rawHour<=12 && !value.zone) return null
  let hour=rawHour
  if (value.period) {
    const bounds=periodHours[value.period]
    if (!bounds) return null
    let readings=[rawHour]
    if (rawHour===12) readings=[0,12,24]
    else if (rawHour===0) readings=[0,24]
    else if (rawHour<12) readings.push(rawHour+12)
    const possible=readings.filter(n=>n>=bounds[0] && n<=bounds[1])
    if (possible.length!==1) return null
    hour=possible[0]
  }
  const offsetHour=Number(value.zoneHour ?? 0), offsetMinute=Number(value.zoneMinute ?? 0)
  if (offsetHour>23 || offsetMinute>59) return null
  return {hour:hour%24, minute, second, ms, nextDay:hour===24 ? 1 : 0,
    precision:value.fraction ? 'millisecond' : seconds ? 'second' : 'minute',
    durationMs:value.fraction ? 10**(3-value.fraction.length) : seconds ? 1000 : 60_000,
    offset:value.zone ? (value.sign==='-' ? -1 : 1)*(offsetHour*60+offsetMinute) : null}
}

const shifts = {上上:-2,上:-1,本:0,这:0,下:1,下下:2}

function timeZones({zoneBefore,zoneBetween,zoneAfter,clock,clockOnly}) {
  return {stated:explicitCalendarZone(zoneBefore,zoneBetween,zoneAfter),offset:clockOffsetZone(clock || clockOnly)}
}

export function eventDateDirection(raw,sentence,role,direction) {
  if (!startsWithMonth(calendarMatches(raw).next().value?.groups.date)) return direction
  if (role==='occurred_at') return 'past'
  if (!['target_time','deadline'].includes(role)) return direction
  const at=sentence.indexOf(raw)
  if (at<0 || sentence.indexOf(raw,at+raw.length)>=0) return direction
  const before=sentence.slice(0,at).split(/[，,。；;！？!?\n]/u).at(-1).trimEnd()
  if (/(?:过去|刚过去|之前|先前)的\s*$/u.test(before)) return 'past'
  if (!/原(?:先|来|本|定|计划)|曾|过去|当时|一度|此前|之前/u.test(before) &&
      /(?:计划|预计|安排|打算|将|定)(?:在|于)?\s*$/u.test(before)) return 'future'
  return direction
}

export function resolveMemoryTime(rawText, anchorMs, timezone, { direction = 'future' } = {}) {
  if (typeof rawText !== 'string' || !Number.isSafeInteger(anchorMs) || !timezone) return unsure()
  const text = rawText.trim().normalize('NFKC')
  const tokens=calendarMatches(text)
  const match=tokens.next().value
  if (match && match[0]!==text) {
    const next=tokens.next().value
    if (next && !tokens.next().value && /^(?:(?:从|自)\s*)?$/u.test(text.slice(0,match.index)) && next.index+next[0].length===text.length &&
        rangeLink.test(text.slice(match.index+match[0].length,next.index))) {
      const prefix=timeZones(match.groups),suffix=timeZones(next.groups)
      const firstZone=suffix.stated ?? suffix.offset ?? timezone,lastZone=prefix.stated ?? prefix.offset ?? timezone
      const firstMonth=startsWithMonth(match.groups.date), lastMonth=startsWithMonth(next.groups.date)
      let first,last
      // A named endpoint without a year belongs to the ordered interval. For
      // past intervals work back from their end, for future ones from their start.
      if (firstMonth && !next.groups.clockOnly && (direction==='past' || !lastMonth)) {
        last=resolveMemoryTime(next[0],anchorMs,lastZone,{direction})
        first=resolveMemoryTime(match[0],last.startMs,firstZone,{direction:'past'})
      } else {
        first=resolveMemoryTime(match[0],anchorMs,firstZone,{direction})
        last=resolveMemoryTime(next[0],lastMonth || next.groups.clockOnly ? first.startMs : anchorMs,lastZone,{direction:lastMonth?'future':direction})
      }
      // The containing civil days cannot stand in for two named intraday endpoints.
      if (first.precision==='daypart' || last.precision==='daypart') return unsure()
      if (first.resolution==='resolved' && last.resolution==='resolved' && first.startMs<=last.startMs)
        return {resolution:'resolved',precision:'range',startMs:first.startMs,endMs:last.endMs,
          ...(['month','year'].includes(first.precision) && ['month','year'].includes(last.precision) &&
            (first.timezone ?? firstZone)===(last.timezone ?? lastZone) && {rule:{startPrecision:first.precision,endPrecision:last.precision}}),
          ...((first.timezone || last.timezone) && {timezone:first.timezone ?? last.timezone})}
    }
  }
  if (!match || match[0] !== text || match.groups.approx || match.groups.calendarRule || match.groups.periodAlternative) return unsure()
  const {stated,offset}=timeZones(match.groups)
  if (stated===null || offset===null) return {...unsure('ambiguous'),timezone:null}
  const zone=stated ?? offset ?? timezone
  const result=resolveCivilTime(match,anchorMs,zone,direction)
  if (stated && offset && result.startMs!=null) {
    const named=local(result.startMs,stated), fixed=local(result.startMs,offset)
    if (named.date!==fixed.date || named.hour!==fixed.hour || named.minute!==fixed.minute) return {...unsure('ambiguous'),timezone:null}
  }
  return stated || offset ? {...result,timezone:zone} : result
}

export function localCalendarTimes(text,anchorMs,timezone) {
  return calendarSpans(text).map(({start,end})=>{
    const raw=text.slice(start,end), time=resolveMemoryTime(raw,anchorMs,timezone)
    return {start,end,raw,time,timeZone:time.timezone ?? timezone}
  })
}

function resolveCivilTime(match,anchorMs,timezone,direction) {
  let anchor
  try { anchor = local(anchorMs, timezone).date } catch { return unsure() }
  const dateText = normalizeSlot(match.groups.date ?? '').replace(/星期|礼拜/gu,'周').replace(/(?<=[上下本这每])一?个(?=周)/gu,'').replace(/周的?周/u,'周')
  const clock = normalizeClock(match.groups.clock || match.groups.clockOnly || '')
  const weekly = /^每周([一二三四五六日天])$/u.exec(dateText)
  const boundedTime=Boolean(match.groups.limit || match.groups.bound || match.groups.inclusion)
  const weekend=/^(上上|下下|上|下|本|这|每)?周末$/u.exec(dateText)
  if (weekend && (clock || boundedTime)) return unsure()
  if (weekend?.[1]==='每') return {...unsure('recurring'),precision:'range',rule:{frequency:'weekly',isoWeekday:6,spanDays:2}}
  if (weekly && boundedTime) return unsure()
  if (weekly && !clock && !match.groups.bound) return {...unsure('recurring'),precision:'week',rule:{frequency:'weekly',isoWeekday:weekday(weekly[1])+1}}
  const civil = new Date(anchor)
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/u.exec(dateText)
  const named=resolveNamedDate(dateText,anchor,direction)
  const offsets=relativeDayOffsets(dateText)
  const week = /^(上上|下下|上|这|本|下)?周([一二三四五六日天])?$/u.exec(dateText)
  let date = anchor, nextDate, precision = 'day'
  if (match.groups.relative) {
    const step = durationParts(match.groups.relative)
    if (!step || step.unknown) return unsure()
    if (step.anchor) {
      const base = resolveMemoryTime(step.anchor, anchorMs, timezone, {direction})
      if (base.resolution !== 'resolved' || base.precision !== 'day') return unsure()
      // A stated civil day supplies a calendar anchor, but no exact hour.
      if (['hour','minute','second'].includes(step.unit)) return unsure()
      anchor = local(base.startMs,timezone).date
    }
    const [lower,upper] = step.offsets
    const scale = {hour:3_600_000,minute:60_000,second:1000}[step.unit]
    if (scale) {
      if (clock || boundedTime) return unsure()
      const startMs = anchorMs + lower*scale, endMs = anchorMs + upper*scale + 1
      return {startMs,endMs,precision:lower===upper?'instant':'range',resolution:'resolved'}
    }
    const shiftDate = delta => {
      if (step.unit === 'day' || step.unit === 'week') return anchor+delta*day*(step.unit==='week'?7:1)
      const base = new Date(anchor)
      const month = new Date(civilMillis(base.getUTCFullYear(), base.getUTCMonth()+delta*(step.unit==='year'?12:1), 1))
      return validCivilDate(month.getUTCFullYear(), month.getUTCMonth()+1, base.getUTCDate())
    }
    date = shiftDate(lower)
    if (lower!==upper) {
      nextDate = shiftDate(upper)+day
      if (!Number.isFinite(nextDate)) return unsure()
      precision = 'range'
    }
  } else if (iso) date = validCivilDate(+iso[1],+iso[2],+iso[3])
  else if (named) ({date,nextDate,precision}=named)
  else if (offsets) {
    const [first,last]=offsets
    date=anchor+first*day
    if (first!==last) {
      nextDate=anchor+(last+1)*day
      precision='range'
    }
  }
  else if (weekend) {
    const dow=(civil.getUTCDay()+6)%7
    if (!weekend[1] && dow<5 && direction==='unknown') return unsure('ambiguous')
    const weeks=shifts[weekend[1]] ?? (!weekend[1] && dow<5 && direction==='past' ? -1 : 0)
    date+=(7*weeks+5-dow)*day
    nextDate=date+2*day
    precision='range'
  }
  else if (week) {
    const dow = (civil.getUTCDay()+6)%7
    const target = week[2] ? weekday(week[2]) : 0
    if (!week[1] && direction==='unknown' && target!==dow) return unsure('ambiguous')
    let offset = (shifts[week[1]] ?? 0)*7+target-dow
    if (!week[1] && week[2] && direction==='future' && offset<0) offset += 7
    if (!week[1] && week[2] && direction==='past' && offset>0) offset -= 7
    date += offset*day
    if (!week[2]) { precision='week'; nextDate=date+7*day }
  } else if (!weekly && (dateText || !clock)) return unsure()
  if (!Number.isFinite(date)) return unsure()
  let result
  const namedPeriod=Object.hasOwn(periodHours,clock)
  if (namedPeriod && !periodHours[clock]) return unsure('ambiguous')
  if (namedPeriod && precision!=='day') return unsure()
  if (namedPeriod && weekly) return {...unsure('recurring'),precision:'daypart',
    rule:{frequency:'weekly',isoWeekday:weekday(weekly[1])+1,daypart:clock}}
  if (clock && !namedPeriod) {
    if (precision!=='day') return unsure()
    const reading=readWallClock(clock)
    if (!reading) return unsure()
    const {hour,minute,second,ms,nextDay,durationMs,offset}=reading
    precision=reading.precision
    if (weekly) {
      if (offset!==null || match.groups.bound) return unsure()
      const isoWeekday=(weekday(weekly[1])+nextDay)%7+1
      const localClock=[hour,minute,second].map(n=>String(n).padStart(2,'0')).join(':')+'.'+String(ms).padStart(3,'0')
      return {...unsure('recurring'),precision,rule:{frequency:'weekly',isoWeekday,localClock,durationMs}}
    }
    date+=nextDay*day
    const nominal=date+(hour*60+minute)*60_000+second*1000+ms
    let startMs
    if (offset!==null) {
      startMs=nominal-offset*60_000
    } else {
      // A wall clock can be missing or repeated at a DST transition.
      const candidates = new Set()
      for (const delta of [-day,0,day]) {
        const probe = date+(hour*60+minute)*60_000+delta
        const p = local(probe, timezone)
        const instant = nominal-(p.date+(p.hour*60+p.minute)*60_000-probe)
        const observed = local(instant,timezone)
        if (observed.date===date && observed.hour===hour && observed.minute===minute) candidates.add(instant)
      }
      if (candidates.size!==1) return unsure('ambiguous')
      startMs=candidates.values().next().value
    }
    result = {startMs,endMs:startMs+durationMs,precision,resolution:'resolved'}
  } else {
    const startMs=firstInstant(date,timezone)
    if (local(startMs,timezone).date!==date) return unsure()
    result={startMs,endMs:firstInstant(nextDate ?? date+day,timezone),precision,resolution:'resolved'}
    // These bounds index the named civil day. The source supplies a period label,
    // not clock endpoints (or an appointment at the start of that day).
    if (namedPeriod) Object.assign(result,{precision:'daypart',rule:{daypart:clock}})
  }
  if (!boundedTime) return result
  const inclusive=match.groups.inclusion ? !/不含|不包括/u.test(match.groups.inclusion) : /^(?:不晚于|最[晚迟])/u.test(match.groups.limit ?? '') ? true : null
  return {...result,resolution:'deadline',rule:{...result.rule,inclusive}}
}

export const eventKinds = ['plan', 'result', 'preference', 'procedure', 'state', 'fact', 'experience']
export const slotNames = ['object', 'action', 'actor', 'speaker', 'place', 'event_place', 'result', 'condition', 'step', 'exception',
  'relation', 'value', 'status', 'version', 'path', 'error', 'amount', 'unit', 'alias', 'recipient']
export const timeRoles = ['spoken_at', 'occurred_at', 'target_time', 'valid_from', 'valid_to', 'deadline']

const derivations = new Set(['direct', 'context', 'inferred'])
const invalid = reason => { throw new Error('事件提案证据无效：' + reason) }
const bounded = (value, max) => typeof value === 'string' && value.trim() && value.length <= max

// Store UTF-16 offsets into the immutable original message. A follow-up question may
// recover a missing field only inside the passage assigned to this event/version.
export const operationsPerPage = 8

// Only starts in [start,end) belong to this page. An event may finish outside
// it. Cap the excerpt for languages or long clauses with no sentence breaks.
export function extractionPage(root, progress) {
  const {cursor:start,generation}=progress
  let end=Math.min(root.body.length,start+2400)
  // Do not cut a surrogate pair at the character window boundary.
  if (end<root.body.length && /[\uD800-\uDBFF]/u.test(root.body[end-1])) end--
  // Output pagination follows actual events (more / operationsPerPage).
  // Blank lines and punctuation must never multiply inference requests.
  return {start,end,generation}
}

export function eventPassage(root, eventQuote, occurrence, fields, page) {
  const quotes = fields.filter(field => field.source.id === root.id && ['direct','context'].includes(field.derivation))
    .map(field => field.quote)
  const within=index=>!page || index>=page.start && index<page.end
  const clauses = [...root.body.matchAll(/[^，,。；;！？!?\r\n]+[，,。；;！？!?\r\n]*/gu)]
    .filter(match => within(match.index) && quotes.every(quote => match[0].includes(quote)))
  const clauseRange = clause => ({start:clause.index, end:clause.index+clause[0].length})
  if (eventQuote === undefined) return quotes.length && clauses.length === 1 ? clauseRange(clauses[0]) : null
  if (!bounded(eventQuote,64000)) invalid('eventQuote 需要原文片段')
  const offsets = []
  for (let start = root.body.indexOf(eventQuote); start >= 0; start = root.body.indexOf(eventQuote,start+eventQuote.length)) if (within(start)) offsets.push(start)
  if (!offsets.length || occurrence !== undefined && (!Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > offsets.length)) {
    invalid('eventQuote 或其 eventOccurrence 不属于根消息')
  }
  const chosen = occurrence !== undefined ? offsets[occurrence-1] : offsets.length === 1 ? offsets[0] : null
  if (chosen !== null && quotes.every(quote => eventQuote.includes(quote))) return {start:chosen,end:chosen+eventQuote.length}
  // Repeated verbs can still identify a unique clause when the event names its own object.
  const containing = []
  for (const match of clauses) {
    for (const start of offsets) {
      if ((chosen === null || chosen === start) && match.index <= start &&
          start + eventQuote.length <= match.index + match[0].length) containing.push(match)
    }
  }
  if (containing.length === 1) return clauseRange(containing[0])
  invalid('eventQuote 需由根来源中的逐字字段引文定位，重复原文请用 1 起始的 eventOccurrence 指明位置')
}

// A group can itself host an event. The words around each mention distinguish
// where something was announced from where the activity was held.
export function statedPlaceRoles(phrase, label) {
  const text=normalizeSlot(phrase), value=normalizeSlot(label), roles=new Set()
  if (!value) return roles
  for (let at=text.indexOf(value);at>=0;at=text.indexOf(value,at+value.length)) {
    const before=text.slice(Math.max(0,at-16),at),after=text.slice(at+value.length)
    if (/^(?:里|中|内)?(?:讨论|说|提到|提过|发(?:言|消息|布的)|公布|宣布|聊|讲|通知)/u.test(after)
      || /(?:消息来自|发在|在群聊|在频道|发言时在|说话时在)$/u.test(before)) roles.add('place')
    else if (/(?:不在|不选|不安排在|取消在|排除)$/u.test(before) ||
      /^(?:已|已经)?(?:被排除|不再考虑)/u.test(after)) roles.add('excluded')
    else if (/^(?:里|中|内)?(?:同时|线上|正式|将会|将)?(?:举办|举行|集合|召开|见面|会合|演出|比赛)/u.test(after) ||
      /^(?:作为|定为|被选为).{0,16}(?:会场|举办地|活动地点)/u.test(after) ||
      /(?:定在|安排在|改在|设在|地点(?:定为|[为是：:])|场地[为是：:]|会场[为是：:]|会址在|集合(?:在|于)|held(?:at|in)|hosted(?:at|in))$/iu.test(before)) roles.add('event_place')
  }
  return roles
}

function validateVenues(root,slots,eventQuote) {
  for (const venue of slots.filter(s=>s.slot==='event_place' && s.derivation!=='inferred')) {
    if (/^(?:待定|未知|未定|不详|尚未确定|tbd|unknown)$/iu.test(venue.normalizedValue)) invalid('地点未定时写状态，不能写成已明确的事件地点')
    const isChannel=[venue.source.space_id,venue.source.space_name].filter(Boolean)
      .some(label=>normalizeSlot(label)===venue.normalizedValue)
    const text=normalizeSlot(venue.quote)
    const boundText=venue.source.id===root.id ? eventQuote || root.body : venue.source.body
    const explicit=statedPlaceRoles(text,venue.normalizedValue)
    const use=statedPlaceRoles(boundText,venue.normalizedValue)
    if (isChannel && !explicit.has('event_place')) invalid('频道名用于 event_place 时，须引明确在那里举行活动的原话')
    if (!use.has('event_place') && (use.has('place') || use.has('excluded'))) invalid('该引文只说明发言地点或排除的场地')
    if (venue.source.id!==root.id) {
      const names=slots.filter(s=>s.slot==='object' && s.derivation!=='inferred').map(s=>s.normalizedValue)
      const clauses=text.split(/[，,。；;！？!?\n]/u).filter(clause=>clause.includes(venue.normalizedValue))
      const projects=str=>[...normalizeSlot(str).matchAll(/(?:项目|功能|模块|feature)[a-z0-9_-]+/giu)].map(m=>m[0])
      const sameObject=clauses.some(clause=>names.some(name=>projects(name).length
        ? projects(name).every(id=>projects(clause).includes(id)) : clause.includes(name)))
      const directReply=root.reply_to===venue.source.id
      const anotherPlace=new Set(projects(venue.source.body)).size>1 || /另一个地点|两个地点|两处|二选一|或者|还是/u.test(venue.source.body)
      if (venue.derivation!=='context' || !sameObject && (!directReply || anotherPlace)) {
        invalid('跨来源地点须用 context，引用同一对象的场地说明或可唯一解指的直接回复')
      }
    }
  }
}

const subjectId = /(?:功能|项目|模块|feature)\s*([a-z\d][a-z\d_-]*)/giu
const subjectNames = text => [...new Set([...text.matchAll(subjectId)].map(([name])=>normalizeSlot(name)))]
export const scheduleActions=/部署上线|上线|下线|发布|发版|交付|部署|测试|验收|复盘|开工|交稿|开会|培训|举办|举行|出发|到达/gu
const topicSwitch=/换个话题|另一个话题|另外一件事|说点别的/u
const scheduleQuestion=/(?:哪天|何时|什么时候|几[日号点]|怎么排|排期|安排|时间|多久|when\b)/iu
const refersBack=/(?:回(?:答|复|应)?|答复?|接着|说回|针对|关于).{0,45}(?:问|提到的|说的|排期|安排)|(?:刚才|刚刚|之前|前面|方才|上面).{0,18}(?:问|提).{0,12}(?:事|题|的)|(?:about|answer(?:ing)?|regarding) (?:your|the earlier) (?:question|schedule)/iu
const canonAction = action => /^(?:部署上线|上线|发布|发版)$/u.test(action) ? '上线' : action
const questionActions = text => {
  const words=[...new Set(text.match(scheduleActions) || [])]
  if (words.length) return words
  const verb=/(?:哪天|何时|什么时候|几号)(?:会|能|可以)?([\p{Script=Han}]{1,8}?)(?:呢|呀|啊)?[？?]/u.exec(text)?.[1]
  return verb ? [verb] : []
}
const isScheduleQuestion=text=>scheduleQuestion.test(text) && /[？?]|哪天|何时|什么时候|几号|怎么排/u.test(text)
// Interrogative syntax scopes the search. The names of the requested properties
// and the possible values are open vocabulary and come from the two messages.
export function dialogueQuestion(text) {
  return typeof text==='string' && /[?？]|什么|为何|怎么|怎样|如何|多少|哪[个种位些款家里儿]|谁|是啥|(?:的|其)[^。！？?!]{1,32}呢[？?]?|\b(?:what|which|why|how|who|where)\b/iu.test(text) &&
    !/(?:哪天|几月|几号|何时|什么时候|几点|哪一天|怎么排(?!查|除|列))|\bwhen\b/iu.test(text)
}

export function possibleAnswer(text) {
  if (typeof text!=='string' || !text.trim() || !/[^。！？?!；;\n\s][^。！？?!；;\n]*(?:[。！!；;\n]|$)/u.test(text) || topicSwitch.test(text)) return false
  const datedPlan=/^[^，,。！？!?\n]{0,48}(?:上线|发布|交付|部署|开会|验收|复盘)[。！.!]?$/u.test(text.trim()) && calendarSpans(text).length
  return !datedPlan
}

const asksPastResult=text=>/实际|已经|已(?:经)?(?:于|在|完成|上线|发布)|曾经|上次|当时|回忆|之前是|何时.{0,8}(?:的|了)|(?:哪天|什么时候|几号).{0,12}(?:的|了)(?:呢)?[？?]|(?:上线|发布|交付|举行|部署)(?:过|了)/u.test(text)
// A named answer can address a different person's question. The short form
// ("B 周五上线") identifies a subject only through a matching witnessed name.
const shortSubject=/^(?:关于\s*)?([a-z][a-z\d_-]*)\s*(?=计划|预计|安排|定于|在|周|下周|本周|这周|明天|后天|\d)/iu
function answerSubjects(text) {
  const names=subjectNames(text)
  const short=!names.length && shortSubject.exec(text.trim())
  return short ? [normalizeSlot(short[1])] : names
}
const identifies=(names,id)=>names.includes(id) || names.some(name=>name.replace(/^(?:功能|模块|项目|feature)/u,'')===id)

export function needsReplyHistory(text) {
  if (refersBack.test(text)) return true
  return text.split(/[。！？?!；;\n]+/u).some(sentence=>{
    if (sentence.length>400 || isScheduleQuestion(sentence) || !/[周日月时点号天]|星期|礼拜|\d[-/]/u.test(sentence) ||
      subjectNames(sentence).length && /计划|安排|定于|预计|排期/u.test(sentence)) return false
    const remainder=sentence.replace(subjectId,'').replace(shortSubject,'').trim()
    const spans=calendarSpans(remainder)
    if (spans.length!==1) return false
    const [{start,end}]=spans
    return /^(?:我(?:们)?(?:预计|计划)|计划|预计|安排|定)?(?:在|于)?$/u.test(remainder.slice(0,start).trim()) &&
      /^[\p{Script=Han}a-z]{0,16}[。.!！\s]*$/iu.test(remainder.slice(end).trim())
  })
}

// Keep a second, explicitly separate remark in its own span. A qualification
// such as “还是周一” or “我不确定” stays attached to the date.
function independentRemarks(text,offset) {
  const ranges=[]
  let start=0
  for (const cut of text.matchAll(/[，,]\s*(?=(?:(?:另外|此外|顺便说)[，,:：]?\s*)?(?:另有一件事|我(?:也|还)?(?:喜欢|偏好|负责|要去|要做)))/gu)) {
    ranges.push({start:offset+start,end:offset+cut.index})
    start=cut.index+cut[0].length
  }
  ranges.push({start:offset+start,end:offset+text.length})
  return ranges
}

function replyBounds(body,passage) {
  if (!passage) return {start:0,end:body.length}
  const quote=body.slice(passage.start,passage.end)
  const start=passage.start-body.slice(0,passage.start).split(/[。；;！？!?\n]/u).at(-1).length
  const end=passage.end+(/[。；;！？!?\n]$/u.test(quote)?0:body.slice(passage.end).match(/^[^。；;！？!?\n]*[？?]?/u)[0].length)
  const overlap=independentRemarks(body.slice(start,end),start).filter(r=>r.start<passage.end && r.end>passage.start)
  return overlap.length===1 ? overlap[0] : {start,end}
}

export function replySentence(body,passage) {
  const {start,end}=replyBounds(body,passage)
  return body.slice(start,end)
}

// A bare date can answer an earlier scheduling question. Check the date clause
// separately from a topic lead so “回上线问题，三天后我休假” is never its launch date.
export function scheduleAnswer(text,question) {
  if (!isScheduleQuestion(question) || asksPastResult(question) || topicSwitch.test(text) || /[？?]|可能|听说|如果|或许|待定|不确定|取消|暂缓|回忆|已经|曾经|当时/u.test(text)) return
  if (/[。;；！!\n]/u.test(text.trim().replace(/[。;；！!]+$/u,''))) return
  const actions=questionActions(question)
  if (new Set(actions.map(canonAction)).size>1) return
  const lead=refersBack.test(text)
  const parts=text.trim().split(/[，,：:]/u)
  const clause=parts.at(-1).trim()
  const subjects=answerSubjects(clause)
  if (subjects.some(name=>!identifies(subjectNames(question),name))) return
  const answer=clause.replace(subjectId,'').replace(shortSubject,'').trim()
  if (parts.length>1 && !lead) return
  const dates=calendarSpans(answer)
  if (dates.length!==1) return
  const [{start,end}]=dates
  const bare=(answer.slice(0,start)+'#'+answer.slice(end)).replace(/[。.!！\s]/gu,'')
  const supplied=questionActions(answer)
  const action=actions[0] ?? (/(?:怎么排|排期|安排|计划)/u.test(question) && supplied.length===1 ? supplied[0] : undefined)
  if (!action) return
  const verb=questionActions(answer).find(word=>canonAction(word)===canonAction(action)) ?? action
  const residual=bare.replace(verb,'').replace(/^(?:我(?:们)?(?:预计|计划)|(?:时间|日期|排期)(?:是|定在|为)?|计划|安排|定|预计|应该|是)?(?:在|于)?/u,'')
  if (residual!=='#') return
  const topicActions=questionActions(parts.slice(0,-1).join('，'))
  if (topicActions.length && !topicActions.every(word=>canonAction(word)===canonAction(action))) return
  return {action,date:answer.slice(start,end),actionInAnswer:!actions.length}
}

// A source may state a complete schedule even when the extractor assigns a broad
// event kind. Establish each role from one witnessed, affirmative proposition.
function statedSchedule(root,text,slots) {
  if (!['user','role'].includes(root.kind)) return
  const sentence=text.trim().replace(/[。.!！]+$/u,'')
  if (/[。；;？！?!，,\n「」“”]|如果|假如|倘若|是否|能否|会不会|可能|或许|吗|听说|据说|据称|转述|转告|按照|根据|告诉我|有人说|他说|她说|取消|暂缓|撤销|待定|未定|尚未|没有|不再|不确定|不(?:会|是|计划|安排|打算|定于)|已经|实际上|实际上线|还是|或者|\bmaybe\b/iu.test(sentence)) return
  const spans=calendarSpans(sentence)
  if (spans.length!==1) return
  const {start,end}=spans[0]
  const date=sentence.slice(start,end)
  const withoutDate=sentence.slice(0,start)+sentence.slice(end)
  // “上线前复盘” mentions two activities. A clock on that clause alone
  // cannot choose which one is being scheduled.
  const witnessed=slot=>slots.filter(s=>s.slot===slot && s.source.id===root.id && s.derivation==='direct' &&
    withoutDate.includes(s.quote)).map(s=>s.rawValue)
  const names=[...sentence.matchAll(subjectId)].map(m=>m[0])
  const objects=[...new Set(names.length ? names : witnessed('object'))]
  const actions=[...new Set(withoutDate.match(scheduleActions) ?? witnessed('action'))]
  if (objects.length!==1 || actions.length!==1 || !withoutDate.includes(actions[0])) return
  const object=objects[0], action=actions[0]
  if (!sentence.includes(object)) return
  // A date belonging to a separate state ("周五有一份上线计划") gives
  // a day on which the plan existed, without establishing its target day.
  const before=normalizeSlot(sentence.slice(0,start)), after=normalizeSlot(sentence.slice(end))
  const objectName=normalizeSlot(object), verb=normalizeSlot(action)
  const scheduleBeforeDate=/(?:计划|预计|安排|排期|原定|定于|定在|拟于|预定)(?:于|在|为|是|到|至|定为|定在|安排在|:)?$/u.test(before)
  const activityAfterDate=after.replace(/^(?:正式|开始|进行|将)/u,'')
  const mentionsActivity=scheduleBeforeDate && (activityAfterDate===verb || activityAfterDate===objectName+verb)
  const verbAt=before.lastIndexOf(verb)
  const namesItsDate=!after && verbAt>=0 && /^(?:的)?(?:排期|计划|安排|日期|时间|日)(?:为|是|定为|定在|安排在|于|在|:)?$/u.test(before.slice(verbAt+verb.length))
  if (/(?:计划|排期|安排|原定|定于|定在|拟于|预定|预计)/u.test(sentence) && (mentionsActivity || namesItsDate))
    return {objects,action,date}
  // An unqualified declaration can also establish a schedule. The subject, date and
  // action must form the complete statement, and its source-local date must still be ahead.
  const declarative=(before===objectName || before===objectName+'于' || before===objectName+'在') && activityAfterDate===verb ||
    !before && after===objectName+verb
  if (declarative && sentence.match(scheduleActions)?.includes(action)) {
    const time=resolveMemoryTime(date,root.at,root.timezone,{direction:'unknown'})
    if (time.resolution==='resolved' && time.startMs>root.at) return {objects,action,date}
  }
}

function confirmedReply(root,text,parent,slots) {
  if (!parent || !['user','role'].includes(root.kind) || !['user','role'].includes(parent.kind)) return
  const question=parent.originalBody ?? parent.body
  const link=scheduleAnswer(text,question)
  if (!link) return
  const time=resolveMemoryTime(link.date,root.at,root.timezone,{direction:'future'})
  if (time.resolution!=='resolved' || time.endMs<=root.at) return
  const named=[...question.matchAll(subjectId)].map(([value])=>value)
  const subjects=named.length ? named : slots.filter(s=>s.slot==='object' && s.source.id===parent.id && s.derivation!=='inferred').map(s=>s.rawValue)
  const objects=[...new Set(subjects)].filter(name=>objectInReply(name,text,question))
  if (objects.length) return {...link,objects}
}

function witnessedPeople(root,prior) {
  const people=new Map()
  for (const source of [root,...prior]) {
    if (source.speaker && source.speaker_name) people.set(JSON.stringify([source.speaker,source.speaker_name]),
      {id:source.speaker,name:source.speaker_name})
  }
  return [...people.values()]
}

export function questionRecipients(source,people) {
  const scene=sourceScene(source)
  const directed=scene?.audience && scene.audience!=='group'
  if (directed && scene.audienceSource==='explicit') return [scene.audience]
  const roster=scene?.members ?? people
  const words=source.originalBody ?? source.body
  const recipients=turnAddressees(words,roster)
  if (recipients!==undefined) return recipients
  if (directed && scene.audienceSource==='reply') return [scene.audience]
  // A named addressee not identified by this observation cannot be assumed to
  // be its respondent. A general room audience or a copied @mention is open.
  if (/^(?:转问|请教|问一下|@)[^，,：: ]+[，,：: ]/u.test(words) && !/抄送|\bcc\b/iu.test(words)) return [null]
  return []
}

export function semanticAsker(root,text,prior) {
  const scene=sourceScene(root)
  if (scene?.audienceSource==='explicit' && scene.audience && scene.audience!=='group') return [scene.audience]
  const people=scene?.members ?? witnessedPeople(root,prior)
  const named=people.filter(({name})=>name && ['回复','回答','答复','回应','回','答'].some(v=>text.includes(v+name)))
  if (!named.length) return []
  const ids=[...new Set(named.map(p=>p.id))]
  return ids.length===1 ? ids : [null]
}

export function namedReply(text) {
  return text.split(/[。！？?!；;\n]/u).some(sentence=>answerSubjects(sentence).length>0)
}

export function replyPairAllowed(root,parent,text,people=witnessedPeople(root,[parent])) {
  if (sourceScene(root)?.replyIntent==='independent') return false
  if (root.reply_to) return root.reply_to===parent.id
  const named=answerSubjects(text)
  if (named.length) return named.every(name=>identifies(subjectNames(parent.originalBody ?? parent.body),name))
  const recipients=questionRecipients(parent,people)
  return !recipients.length || recipients.includes(root.speaker)
}

// The antecedent must identify one witnessed, compatible question. Recency
// alone cannot pick between two open questions that this speaker could answer.
export function selectAntecedent(root,history,text=root.body) {
  if (sourceScene(root)?.replyIntent==='independent') return
  const same=(history.rows ?? history).filter(s=>s.id!==root.id && s.space_id===root.space_id)
  const binding=history.binding
  if (binding?.answerId===root.id && (text===root.body || text.includes(binding.passage.text)))
    return same.find(s=>s.id===binding.parent.id)
  if (root.reply_to) return same.find(s=>s.id===root.reply_to)
  const prior=same.filter(s=>s.at<=root.at)
  const last=prior.filter(s=>s.at<root.at).at(-1)
  if (!prior.length || topicSwitch.test(text)) return
  if (!needsReplyHistory(text)) {
    const previous=prior.filter(s=>s.at<root.at || s.seq<root.seq).at(-1)
    if (previous && !dialogueQuestion(previous.originalBody ?? previous.body)) return previous
    return
  }
  if (history.complete===false) return
  const people=witnessedPeople(root,prior)
  const asker=semanticAsker(root,text,prior)
  const named=answerSubjects(text)
  const choices=[]
  for (const source of prior) {
    const question=source.originalBody ?? source.body
    if (!['role','user'].includes(source.kind) || source.at<history.since || !question ||
      !scheduleAnswer(text,question) || asker.length && !asker.includes(source.speaker) ||
      !replyPairAllowed(root,source,text,people)) continue
    const recipients=questionRecipients(source,people)
    if (source.answered && !named.length) continue
    // A receipt sequence records delivery, not the order two people spoke
    // within the same timestamp. An explicit backward reference supplies causality.
    const ordered=source.at<root.at || refersBack.test(text)
    choices.push({source,linked:ordered && (named.length || refersBack.test(text) ||
      recipients.includes(root.speaker) || source.id===last?.id || asker.length)})
  }
  if (choices.length===1 && choices[0].linked) return choices[0].source
}

const coordinated = /(?:和|与|及|以及|或者|还是|或|、|[/／＆&])/u
const collectiveReply = text => /^(?:都|均)(?:定|将|计划|安排|在|于|要|周|星期|下|本|这|明|同)/u.test(text.trim()) ||
  /(?:两者|两项|两个(?:功能|项目|模块)|这几项|这些(?:功能|项目|模块)|它们|所有(?:功能|项目|模块)).{0,8}(?:都|均|一起|共同|统一|同时|一并)|^(?:这)?两个都|\bboth\b/iu.test(text.trim())

// The antecedent is an entire witnessed message. Quoting just the first name
// from "A and B?" does not make that name the subject of an elliptical reply.
export function objectInReply(value,rootText,antecedent) {
  if (!value || !rootText || !antecedent) return false
  const object=normalizeSlot(value), reply=normalizeSlot(rootText), parent=normalizeSlot(antecedent)
  if (!parent.includes(object)) return false
  const names=subjectNames(antecedent), inReply=subjectNames(rootText)
  const named=subjectNames(value)
  if (named.some(name=>!names.includes(name))) return false
  if (inReply.length) return named.length ? named.every(name=>inReply.includes(name)) : reply.includes(object)
  if (reply.includes(object)) return true
  const code=/^(?:功能|项目|模块|feature)([a-z][a-z\d_-]*)$/iu.exec(object)?.[1]
  // A short answer may explicitly choose "A" from "功能 A 和功能 B".
  if (code && names.filter(name=>name.replace(/^(?:功能|项目|模块|feature)/u,'')===code).length===1) {
    const ids=rootText.match(/[a-z\d][a-z\d_-]*/giu)?.map(normalizeSlot) ?? []
    if (ids.some(id=>names.some(name=>name.replace(/^(?:功能|项目|模块|feature)/u,'')===id))) return ids.includes(code)
  }
  if (collectiveReply(rootText) && !/还是|或者|二选一/u.test(antecedent)) return true
  const position=parent.indexOf(object), before=parent.slice(0,position), after=parent.slice(position+object.length)
  if (names.length>1 || /(?:和|与|及|或|还是|、|[/／＆&])$/u.test(before) ||
      /^(?:和|与|及|或|还是|、|[/／＆&])/u.test(after) || coordinated.test(object)) return false
  return !/另一个话题|另外一件事|换个话题|另说/u.test(rootText)
}

// A skipped extraction can still retain the literal answer to a scheduling
// question. Recognize only a single bare calendar expression and optional verb.
function scheduleFromReply(root,context,page,passage) {
  const text=root.body.slice(passage.start,passage.end)
  const parent=selectAntecedent(root,context,text)
  const confirmed=confirmedReply(root,text,parent,[])
  const frame={kind:'plan',root:root.id,eventIndex:0,slots:[],eventQuote:text}
  if (confirmed) return structureEvent({...frame,times:[]},[root,parent],page,context,passage)
  if (!parent && needsReplyHistory(text)) {
    const heard=[...(context.rows ?? context),...(context.formerQuestions ?? [])].filter(s=>s.space_id===root.space_id && s.id!==root.id && s.at<=root.at)
      .map(q=>scheduleAnswer(text,q.originalBody ?? q.body)).find(Boolean)
    if (heard) return structureEvent({...frame,
      times:[{role:'target_time',text:heard.date,source:root.id,quote:heard.date,derivation:'direct',direction:'future'}]},[root],page,context,passage)
  }
  if (!root.reply_to) return
  if (!parent || asksPastResult(parent.body) || !/排期|计划|安排|哪天|何时|什么时候/u.test(parent.body) || subjectNames(parent.body).length<2) return
  const dates=calendarSpans(text)
  if (dates.length!==1) return
  const [{start,end}]=dates, date=text.slice(start,end)
  if (!/^\s*(?:计划|定|安排)?(?:在|于)?\s*$/u.test(text.slice(0,start))) return
  const verb=/^\s*(上线|发布|发版|交付|部署|测试|验收|复盘|开工|交稿)?[。.!！\s]*$/u.exec(text.slice(end))
  if (!verb) return
  const source=root.id
  return structureEvent({...frame,
    slots:verb[1]?[{slot:'action',value:verb[1],source,quote:verb[1],derivation:'direct'}]:[],
    times:[{role:'target_time',text:date,source,quote:date,derivation:'direct',direction:'future'}]},[root],page,context,passage)
}

export function schedulesFromReply(root,context,page) {
  if (!root || !['user','role'].includes(root.kind)) return []
  const results=[], sentences=/[^。；;！？!?\n]+[。；;！？!?\n]*/gu
  sentences.lastIndex=page?.start ?? 0
  for (let match; (match=sentences.exec(root.body)) && match.index<(page?.end ?? Infinity);) {
    if (match.index && !/[。；;！？!?\n]/u.test(root.body[match.index-1]) || match[0].length>400 || !calendarSpans(match[0]).length) continue
    for (const range of independentRemarks(match[0],match.index)) {
      if (range.start>=(page?.end ?? Infinity)) break
      const event=scheduleFromReply(root,context,page,range)
      if (event) results.push(event)
    }
  }
  return results
}

export function structureEvent(item, sources, page, history=[],knownPassage,alignment) {
  const byId = new Map(sources.map(s => [s.id, s]))
  const root = byId.get(item.root)
  if (!eventKinds.includes(item.kind) || !root || !Number.isSafeInteger(item.eventIndex) || item.eventIndex < 0
    || !Array.isArray(item.slots) || item.slots.length > 48 || !Array.isArray(item.times) || item.times.length > 12) invalid('缺少种类、根来源、事件序号或字段列表')
  const cite = field => {
    const source = byId.get(field?.source)
    if (!source || !bounded(field.quote, 400) || !source.body?.includes(field.quote) || !derivations.has(field.derivation)) invalid('引文不属于本事件的来源')
    return { source, quote: field.quote, derivation: field.derivation }
  }
  let slots = item.slots.map(field => {
    if (!slotNames.includes(field?.slot) || ['speaker', 'place'].includes(field.slot) || !bounded(field.value, 300)) invalid('字段类型或内容')
    const evidence = cite(field)
    let value = field.value.trim()
    const speakerAlias = field.slot === 'actor' && [evidence.source.speaker, evidence.source.speaker_name].includes(value)
      && /我|本人|\bI\b|\bme\b/iu.test(field.quote)
    if (field.derivation !== 'inferred' && !normalizeSlot(field.quote).includes(normalizeSlot(value)) && !speakerAlias) {
      invalid('字段值没有出现在所引用的文字中：'+JSON.stringify({slot:field.slot,value:value.slice(0,100),quote:field.quote.slice(0,160)})+
        '。direct/context 请保留逐字值；无法核实的可选字段可以省略。')
    }
    // First-person subjects refer to the quoted speaker, not to the role doing the extraction.
    if (field.slot === 'actor') {
      if (speakerAlias || /^(我|本人|I|me)$/iu.test(value) || value === evidence.source.speaker_name) value = evidence.source.speaker
      else {
        const ids = new Set(sources.filter(s => s.speaker_name === value).map(s => s.speaker))
        if (ids.size === 1) value = [...ids][0]
      }
    }
    return { slot: field.slot, rawValue: field.value.trim(), normalizedValue: normalizeSlot(value), ...evidence }
  })
  // Keep a full event title and its explicit project identifier searchable.
  // This is the same cited name at two granularities, e.g. 项目 A 发布会 and 项目 A.
  for (const object of slots.filter(s=>s.slot==='object' && s.derivation!=='inferred')) {
    for (const [name] of object.rawValue.matchAll(/(?:项目|功能|模块|feature)\s*[a-z0-9][a-z0-9_-]*/giu)) {
      const value=normalizeSlot(name)
      if (!slots.some(s=>s.slot==='object' && s.normalizedValue===value)) slots.push({...object,rawValue:name,normalizedValue:value})
    }
  }
  const metadata = (slot, id, label) => {
    if (!id) return
    slots.push({ slot, rawValue: label || id, normalizedValue: normalizeSlot(id), source: root, quote: label || id, derivation: 'metadata' })
  }
  metadata('speaker', root.speaker, root.speaker_name)
  metadata('place', root.space_id, root.space_name)
  let timeFields=item.times
  let timeCitations = timeFields.map(field => {
    if (!timeRoles.includes(field?.role) || field.role==='spoken_at' || !bounded(field.text,120) ||
        !['future','past','unknown'].includes(field.direction)) invalid('日期字段或上下文方向')
    const evidence=cite(field)
    if (!evidence.quote.includes(field.text)) invalid('引文未包含时间原话')
    return evidence
  })
  let passage = knownPassage ?? eventPassage(root,item.eventQuote,item.eventOccurrence,[...slots,...timeCitations],page)
  const rootText=passage ? root.body.slice(passage.start,passage.end) : root.body
  const reference=replySentence(root.body,passage)
  const antecedent=selectAntecedent(root,history,reference) || (root.reply_to && sourceScene(root)?.replyIntent!=='independent' ? byId.get(root.reply_to) : null)
  const confirmed=!alignment && confirmedReply(root,reference,antecedent,slots)
  const direct=!alignment && !confirmed && ['fact','state','experience'].includes(item.kind) && statedSchedule(root,reference,slots)
  const schedule=confirmed || direct
  const kind=schedule ? 'plan' : item.kind
  if (schedule) {
    if (passage && calendarSpans(root.body).some(({start,end})=>start<passage.end && end>passage.start &&
      (start<passage.start || end>passage.end))) invalid('须引用本事件内完整的日期时间短语及其修饰词')
    // Materialize the proved proposition even if the proposal calls it an
    // experience, omits the subject or provides only a free-text date value.
    passage=replyBounds(root.body,passage)
    slots=slots.filter(s=>!['object','action'].includes(s.slot))
    const source=direct ? root : antecedent
    for (const rawValue of schedule.objects)
      slots.push({slot:'object',rawValue,normalizedValue:normalizeSlot(rawValue),source,quote:rawValue,derivation:direct ? 'direct' : 'context'})
    const actionSource=direct || schedule.actionInAnswer ? root : antecedent
    slots.push({slot:'action',rawValue:schedule.action,normalizedValue:normalizeSlot(schedule.action),
      source:actionSource,quote:schedule.action,derivation:actionSource===root ? 'direct' : 'context'})
    timeFields=[{role:'target_time',text:schedule.date,direction:'future'}]
    timeCitations=[{source:root,quote:schedule.date,derivation:'direct'}]
  }
  const linked=confirmed || kind==='plan' && antecedent && scheduleAnswer(reference,antecedent.originalBody ?? antecedent.body)
  const wrongContext=confirmed && (sources.some(s=>s.id!==root.id && s.id!==antecedent.id) ||
    subjectNames([item.subject,item.body,...(item.aliases ?? [])].filter(Boolean).join(' ')).some(name=>!confirmed.objects.some(o=>normalizeSlot(o)===name)))
  const unsupportedTopic=!antecedent && needsReplyHistory(reference) && !answerSubjects(reference).length &&
    (kind==='plan' || sources.some(s=>s.id!==root.id) && subjectNames(item.body ?? '').length>0)
  const reviewedQuestions=new Set(sources.filter(s=>s.id!==root.id && (!confirmed || s.id!==antecedent.id) && ['user','role'].includes(s.kind) &&
    dialogueQuestion(s.originalBody ?? s.body)).map(s=>s.id))
  let unboundObject=Boolean(wrongContext || unsupportedTopic || sources.some(s=>s.id!==root.id && reviewedQuestions.has(s.id)))
  // Only source-checked dialogue bindings supply cross-question fields.
  slots=slots.filter(s=>s.slot!=='relation' && !(s.source.id!==root.id && reviewedQuestions.has(s.source.id)))
  slots=slots.filter(slot=>{
    if (kind==='plan' && slot.slot==='action' && slot.source.id!==root.id && slot.derivation!=='inferred') {
      if (antecedent?.id===slot.source.id && linked && canonAction(slot.rawValue)===canonAction(linked.action)) {
        slot.derivation='context'
        return true
      }
      unboundObject=true
      return false
    }
    if (slot.slot!=='object' || slot.source.id===root.id) return true
    if (antecedent?.id===slot.source.id && objectInReply(slot.rawValue,reference,antecedent.originalBody ?? antecedent.body)) {
      slot.derivation=slot.derivation==='inferred' ? 'inferred' : 'context'
      return true
    }
    unboundObject=true
    return false
  })
  // A reply explicitly choosing "A" or applying one date to both subjects can
  // establish a field omitted by the extractor. Cite the full name in its parent.
  const hasRootDate=timeCitations.some(t=>t.source.id===root.id && t.derivation==='direct')
  if (linked && hasRootDate && !slots.some(s=>s.slot==='action' && s.derivation!=='inferred'))
    slots.push({slot:'action',rawValue:linked.action,normalizedValue:normalizeSlot(linked.action),source:antecedent,quote:linked.action,derivation:'context'})
  if (kind==='plan' && antecedent && (linked || root.reply_to===antecedent.id && byId.has(antecedent.id) &&
      subjectNames(antecedent.body).length>1) && hasRootDate) {
    for (const [name] of antecedent.body.matchAll(subjectId)) {
      const value=normalizeSlot(name)
      if (objectInReply(name,reference,antecedent.originalBody ?? antecedent.body) &&
          !slots.some(s=>s.slot==='object' && s.normalizedValue===value && s.derivation!=='inferred'))
        slots.push({slot:'object',rawValue:name,normalizedValue:value,source:antecedent,quote:name,derivation:'context'})
    }
  }
  if (kind==='plan' && !slots.some(s=>s.slot==='object' && s.derivation!=='inferred') && antecedent && subjectNames(antecedent.originalBody ?? antecedent.body).length>1 &&
      !subjectNames(rootText).length && !collectiveReply(rootText)) unboundObject=true
  validateVenues(root,slots,item.eventQuote)
  function locatedTime(source, raw, quote) {
    const original = source.originalBody ?? source.body
    const range = source===root ? alignment?.date ?? passage : null
    const start = range?.start ?? original.length-source.body.length, end = range?.end ?? original.length
    return citedCalendarTime(original.slice(start,end),raw,quote,calendarSpans(original,start,end))
  }
  const times = timeFields.map((field,index) => {
    const evidence=timeCitations[index]
    const located=locatedTime(evidence.source,field.text,evidence.quote)
    // Unrecognized expressions (e.g. 过阵子) remain unresolved. A recognizable but
    // partial or ambiguous token must never degrade to an independently resolved date.
    if (!located && [...calendarMatches(field.text)].length) invalid('须引用本事件内完整的日期时间短语及其修饰词')
    const rawText=located?.text ?? field.text
    if (located) evidence.quote=located.quote
    if (located && evidence.source!==root && evidence.derivation!=='inferred') {
      const source=evidence.source
      const names=slots.filter(s=>s.slot==='object' && s.derivation!=='inferred').map(s=>s.normalizedValue)
      const clauses=source.body.split(/[，,。；;！？!?\n]/u)
      const related=clauses.some(clause=>clause.includes(rawText) && names.some(name=>
        /^(功能|项目|模块|feature)[a-z\d_-]+$/iu.test(name)
          ? [...normalizeSlot(clause).matchAll(/(?:功能|项目|模块|feature)[a-z\d_-]+/giu)].some(m=>m[0]===name)
          : normalizeSlot(clause).includes(name)))
      const oneDate=new Set([...calendarMatches(source.originalBody ?? source.body)].map(m=>m[0])).size===1
      if (evidence.derivation!=='context' || !related && !(root.reply_to===source.id && oneDate)) {
        invalid('跨来源日期须逐字引用同一事件的日期或单义的直接回复')
      }
    }
    const anchor = field.anchorSource ? byId.get(field.anchorSource) : evidence.source
    if (!anchor) invalid('时间锚点')
    if (anchor!==evidence.source && (root.reply_to!==anchor.id || !field.calendar && !anchor.body?.includes(rawText))) invalid('时间锚点缺少可归属的原始日期')
    let at = anchor.at, zone=anchor.timezone, calendar=null
    if (field.calendar) {
      if (!bounded(field.calendar,64)) invalid('日历背景缺少引文')
      calendar=locatedTime(anchor,field.calendar,field.calendar)?.text
      const background = resolveMemoryTime(calendar,at,anchor.timezone,{direction:'unknown'})
      if (background.resolution!=='resolved' || background.precision!=='day') invalid('日历背景不确定')
      at = background.startMs
      zone=background.timezone ?? zone
    }
    const direction=eventDateDirection(rawText,evidence.source===root ? reference : evidence.source.body,field.role,field.direction)
    const resolved = resolveMemoryTime(rawText,at,zone,{direction})
    const role=field.role==='target_time' && resolved.resolution==='deadline' ? 'deadline' : field.role
    return {role,rawText,anchorSource:anchor.seq,timezone:zone,...resolved,...evidence,calendar,
      anchorEvidence:calendar ? {source:anchor,quote:calendar,derivation:'context'}
        : anchor.id!==evidence.source.id ? {source:anchor,quote:new Date(anchor.at).toISOString(),derivation:'metadata'} : null}
  })
  times.push({ role: 'spoken_at', rawText: new Date(root.at).toISOString(), timezone: root.timezone,
    anchorSource: root.seq, startMs: root.at, endMs: root.at + 1, precision: 'instant', resolution: 'resolved', source: root,
    quote: new Date(root.at).toISOString(), derivation: 'metadata' })
  return { kind, slots, times, root, eventIndex: item.eventIndex, passage:alignment?.object ?? passage, ...(alignment && {alignment}),
    reference:antecedent && slots.some(s=>s.source.id===antecedent.id && ['object','action'].includes(s.slot) && s.derivation==='context')
      ? antecedent.seq : null, ...(unboundObject && {unboundObject}) }
}

export function contextualBody(body, times) {
  const labels = { occurred_at: '发生', target_time: '目标', deadline: '截止', valid_from: '开始适用', valid_to: '结束适用' }
  const details = []
  for (const t of times) {
    if (!labels[t.role] || t.resolution !== 'resolved') continue
    const date = new Date(local(t.startMs, t.timezone).date).toISOString().slice(0, 10)
    if (!body.includes(date)) details.push(labels[t.role] + '日期 ' + date + '（' + t.rawText + '，' + t.timezone + '）')
  }
  return details.length ? body + '\n' + details.join('。') : body
}
