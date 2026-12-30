import { clockFitsDaypart, resolveMemoryTime } from './event.mjs'

const day=86_400_000
const localDay=(ms,zone)=>Date.parse(new Intl.DateTimeFormat('sv-SE',{timeZone:zone,dateStyle:'short',calendar:'iso8601'}).format(ms)+'T00:00Z')
export const isClock=precision=>['minute','second','millisecond','instant','hour'].includes(precision)
const finite=time=>Number.isFinite(time.startMs) && Number.isFinite(time.endMs) && time.startMs<time.endMs

export function timeMeaning(time) {
  if (time.resolution==='recurring' && time.rule?.frequency==='weekly' && time.timezone &&
      Number.isInteger(time.rule.isoWeekday) && time.rule.isoWeekday>=1 && time.rule.isoWeekday<=7) return 'recurring'
  if (!finite(time)) return null
  if (time.resolution==='deadline' || time.role==='deadline' && time.resolution==='resolved') return 'deadline'
  return time.resolution==='resolved' ? 'resolved' : null
}

export const timeIdentity=time=>JSON.stringify([timeMeaning(time),time.startMs,time.endMs,time.timezone,time.precision,time.rule ?? null])

function weeklyDay(civil,weekday) {
  const current=(new Date(civil).getUTCDay()+6)%7+1
  return civil+(weekday-current+7)%7*day
}

function instance(time,civil) {
  const date=new Date(civil).toISOString().slice(0,10)
  const {localClock,durationMs,daypart}=time.rule
  const value=resolveMemoryTime(date+(localClock?'T'+localClock:''),civil,time.timezone)
  if (!finite(value)) return null
  if (time.rule.spanDays>1) {
    const lastDate=new Date(civil+(time.rule.spanDays-1)*day).toISOString().slice(0,10)
    const last=resolveMemoryTime(lastDate,civil,time.timezone)
    if (!finite(last)) return null
    return {...value,endMs:last.endMs,precision:'range',timezone:time.timezone}
  }
  if (localClock) {
    value.endMs=value.startMs+durationMs
    value.precision=time.precision
  }
  if (daypart) Object.assign(value,{precision:'daypart',rule:{daypart}})
  return {...value,timezone:time.timezone}
}

function contains(window,term) {
  return term.startMs>=window.startMs && term.endMs<=window.endMs
}

function fitsWeekend(time) {
  if (time.resolution==='recurring') return time.rule.isoWeekday>=6 && time.rule.isoWeekday+(time.rule.spanDays ?? 1)<=8
  const first=localDay(time.startMs,time.timezone), last=localDay(time.endMs-1,time.timezone)
  const weekday=(new Date(first).getUTCDay()+6)%7
  return weekday>=5 && last-first<=(6-weekday)*day
}

// A named period uses its day for indexing. Test the actual evidence before
// treating the candidate as a member of a narrower schedule.
const periodNames={早:'早上',早间:'早上',早晨:'早上',清早:'清晨',午间:'中午',黄昏:'傍晚',晚:'晚上',晚间:'晚上',夜晚:'晚上'}
const periodName=raw=>periodNames[raw] ?? raw
export function fitsDaypart(time,window) {
  const period=window.rule?.daypart
  if (!period) return true
  if (time.precision==='daypart') return time.timezone===window.timezone && periodName(time.rule?.daypart)===periodName(period)
  return isClock(time.precision) && clockFitsDaypart(period,time.startMs,window.timezone) &&
    clockFitsDaypart(period,time.endMs-1,window.timezone)
}

export function missingTimePrecision(time,plan) {
  if (plan.asksMonth) {
    if (!finite(time) || !time.timezone) return 'month'
    const format=new Intl.DateTimeFormat('en',{timeZone:plan.display?.zone ?? time.timezone,year:'numeric',month:'numeric'})
    if (format.format(time.startMs)!==format.format(time.endMs-1)) return 'month'
  }
  if (isClock(time.precision)) return null
  if (plan.asksClock) return 'clock'
  if (plan.asksDay && (time.rule?.spanDays>1 || finite(time) && time.timezone &&
      localDay(time.startMs,time.timezone)!==localDay(time.endMs-1,time.timezone))) return 'day'
  return plan.asksDaypart && !time.rule?.daypart ? 'daypart' : null
}

// Enumerate in civil time. At a DST fold or gap, the rule supplies no unique instant.
export function weeklyInstances(time,window,limit=2,includePartial=false) {
  if (!finite(window)) return []
  const first=localDay(window.startMs,time.timezone), last=localDay(window.endMs-1,time.timezone)
  const hits=[]
  const earliest=first-((time.rule.spanDays ?? 1)-1)*day
  for (let date=weeklyDay(earliest,time.rule.isoWeekday);date<=last;date+=7*day) {
    const term=instance(time,date)
    if (term && fitsDaypart(term,window) && (!includePartial && (isClock(window.precision) || !time.rule.localClock) ? contains(window,term) :
      term.startMs<window.endMs && window.startMs<term.endMs)) hits.push(term)
    if (hits.length>=limit) break
  }
  return hits
}

function nextInstance(time,at) {
  const earliest=localDay(at,time.timezone)-((time.rule.spanDays ?? 1)-1)*day
  const date=weeklyDay(earliest,time.rule.isoWeekday)
  let term=instance(time,date)
  if (term && term.endMs<=at) term=instance(time,date+7*day)
  // A weekday-only rule gives no hour. During that weekday, its next launch
  // could still be today or could already have passed.
  return term && term.startMs>=at ? term : null
}

function validity(time,row) {
  if (row.slots?.some(s=>['condition','exception'].includes(s.slot))) return null
  const source=row.sources?.find(s=>s.id===time.anchorSource)
  let after=-Infinity, before=row.validUntil ?? Infinity
  if (source) {
    const date=new Date(localDay(source.at,time.timezone)).toISOString().slice(0,10)
    after=time.rule.localClock ? source.at : resolveMemoryTime(date,source.at,time.timezone).startMs
  }
  for (const bound of row.times ?? []) {
    if (!['valid_from','valid_to'].includes(bound.role)) continue
    if (bound.resolution!=='resolved' || !finite(bound) || !bound.evidence?.some(e=>e.derivation!=='inferred')) return null
    if (bound.role==='valid_from') after=Math.max(after,bound.precision==='daypart' ? bound.endMs : bound.startMs)
    else before=Math.min(before,bound.precision!=='daypart' && bound.rule?.inclusive===true ? bound.endMs : bound.startMs)
  }
  return {after,before}
}

// Keep the source's rule as the evidence. A concrete occurrence is a derived
// field, and only exists when the requested window or next date identifies it.
export function temporalAnswer(time,row,plan,windows=[]) {
  const meaning=timeMeaning(time)
  if (!meaning || meaning!=='resolved' && (row.kind!=='plan' || !['target_time','deadline'].includes(time.role))) return null
  if (plan.weeklySchedule && meaning!=='recurring' || missingTimePrecision(time,plan) || plan.asksWeekend && !fitsWeekend(time)) return null
  if (meaning==='deadline' || time.role==='deadline') return plan.nextOccurrence ? null : time
  if (meaning!=='recurring') return plan.nextOccurrence && time.role==='target_time' && time.startMs<(plan.asOf ?? plan.at) ? null : time
  const finiteWindows=windows.filter(finite)
  if (!plan.nextOccurrence && !finiteWindows.length) return time
  const bounds=validity(time,row)
  if (!bounds) return null
  let occurrence
  if (plan.nextOccurrence) {
    occurrence=nextInstance(time,Math.max(plan.asOf ?? plan.at,bounds.after))
    if (!occurrence || occurrence.endMs>bounds.before || finiteWindows.length && !finiteWindows.some(w=>contains(w,occurrence))) return null
  } else {
    const options=new Map()
    for (const w of finiteWindows) {
      const inside={...w,startMs:Math.max(w.startMs,bounds.after),endMs:Math.min(w.endMs,bounds.before)}
      for (const term of weeklyInstances(time,inside)) if (contains(inside,term)) options.set(term.startMs,term)
    }
    if (!options.size) return null
    if (options.size===1) occurrence=options.values().next().value
  }
  return occurrence ? {...time,occurrence} : time
}
