// Scan calendar fields as a hierarchy. Incomplete/unsupported qualifiers are
// part of the same token, so their numeric suffix cannot acquire a new year.
import { quantityNumber } from './relative-calendar.mjs'

const digits='[0-9０-９〇○零一二两兩三四五六七八九十百千万萬廿卅]'
const number='(?<!'+digits+')'+digits+'{1,12}(?!'+digits+')'
const join='\\s*(?:的\\s*)?'
const shift='(?:上{1,8}|下{1,8}|本|这)(?:\\s*(?:一\\s*个|个|一)\\s*)?'
const unknown='(?:某(?:一?个|一)?|那(?:一?个|一)?|今明(?:两)?|明后(?:两)?|若干|几|数|同|当|次|翌|隔|闰|财|学)'
const year='(?:'+number+'\\s*年|(?:大{0,8}[前后]|去|今|明|来|'+shift+'|'+unknown+')\\s*年)(?:度|份)?'
const month='(?:闰?'+number+'\\s*月|(?:'+shift+'|'+unknown+')\\s*月)(?:份)?'
const day=number+'(?:\\s*[日号號]|(?!\\s*(?:小时|工作日|自然日|日历日|星期|礼拜|[:：年月周天点时分秒个份人项倍成折届])))'
const calendarStyle='(?:农历|阴历|旧历|農曆|陰曆|公历|阳历|公曆|陽曆|公元前|西元前|公元|西元|民国|民國)'
const gregorianStyles=new Set(['公历','阳历','公曆','陽曆','公元','西元'])
const innerQualifier='(?:'+calendarStyle+'|(?:第?'+number+'|[上中下])季度|[上下]半年|年[初中末底]|[春夏秋冬]季)'
const yearJoin=join+'(?:'+innerQualifier+join+')?'
const markedDay=number+'\\s*[日号號]'
const offsetEnd='(?:以|之)?[前后]'
// A bare structural 年/月 catches unfamiliar prefixes (e.g. a named era).
// Require a child so an unrelated 年 or 月 in prose cannot bind on its own.
const orphanYear='年(?:度|份)?(?:'+offsetEnd+')?(?='+yearJoin+month+')'
const orphanMonth='月(?:份)?(?:'+offsetEnd+')?(?='+join+markedDay+')'
const offsetMonth=number+'\\s*个月\\s*'+offsetEnd+'(?='+join+markedDay+')'
const yearToken='(?:'+year+'(?:\\s*'+offsetEnd+'(?='+yearJoin+month+'))?|'+orphanYear+')'
const monthToken='(?:'+offsetMonth+'|'+month+'(?:\\s*'+offsetEnd+'(?='+join+markedDay+'))?|'+orphanMonth+')'
const monthFields=monthToken+'(?:'+join+day+')?'
export const namedCalendarDate='(?:'+calendarStyle+join+')?(?:'+yearToken+'(?:'+yearJoin+'(?:'+monthFields+'|'+markedDay+'))?|'+monthFields+')'
export const calendarChild='(?:'+month+'|'+markedDay+')'
const fields=new RegExp('^(?<style>'+calendarStyle+')?(?:的)?(?:(?<year>'+yearToken+')'+join+'(?:(?<qualifier>'+innerQualifier+')'+join+')?)?(?:(?<month>'+monthToken+')(?:'+join+'(?<day>'+day+'))?)?$','u')
const digitValues='零一二三四五六七八九'
const yearOffsets={大前年:-3,前年:-2,去年:-1,上上年:-2,上年:-1,今年:0,本年:0,这年:0,明年:1,来年:1,下年:1,后年:2,下下年:2,大后年:3}
const monthOffsets={上上月:-2,上月:-1,本月:0,这月:0,下月:1,下下月:2}
const offsetNumber=new RegExp('^('+number+')(年|个月)(?:以|之)?([前后])$','u')

function offsetOf(field,names) {
  const name=field.replace(/(?:一?个|一)(?=[年月])/u,'').replace(/[份度]$/u,'')
  if (Object.hasOwn(names,name)) return names[name]
  const parts=offsetNumber.exec(field)
  if (!parts) return null
  const amount=quantityNumber(parts[1])
  // A four-digit year followed by 后 could denote a calendar boundary.
  if (!Number.isSafeInteger(amount) || amount>=1000) return NaN
  return parts[3]==='后' ? amount : -amount
}

function calendarNumber(raw,unit) {
  const text=raw.replace(/[〇○]/gu,'零').replace(/[兩两]/gu,'二').replace('廿','二十').replace('卅','三十')
  if (unit==='year' && /^[零一二三四五六七八九]{4}$/u.test(text))
    return Number([...text].map(c=>digitValues.indexOf(c)).join(''))
  if (/^\d+$/u.test(text)) return (unit==='year' ? text.length===4 : text.length<=2) ? Number(text) : NaN
  // 二三月 / 两三日 denote alternatives. Only conventional Chinese cardinal
  // numbers or four spoken year digits identify a single field.
  const value=quantityNumber(text)
  return unit!=='year' || value>=1000 ? value : NaN
}

export function civilMillis(year,monthIndex,date) {
  const civil=new Date(0)
  civil.setUTCFullYear(year,monthIndex,date)
  return civil.getTime()
}

export function validCivilDate(year,month,date) {
  const ms=civilMillis(year,month-1,date), civil=new Date(ms)
  return year>=1 && civil.getUTCFullYear()===year && civil.getUTCMonth()+1===month && civil.getUTCDate()===date ? ms : NaN
}

export function resolveNamedDate(text,anchor,direction) {
  const parts=fields.exec(text)?.groups
  if (!parts || !(parts.year || parts.month)) return null
  const invalid={date:NaN}
  if ([parts.style,parts.qualifier].some(q=>q && !gregorianStyles.has(q))) return invalid
  const base=new Date(anchor)
  let year=base.getUTCFullYear(), month=1
  if (parts.year) {
    const offset=offsetOf(parts.year,yearOffsets)
    if (offset!==null) year+=offset
    else year=calendarNumber(parts.year.replace(/年[份度]?$/u,''),'year')
    if (!Number.isFinite(year)) return invalid
  }
  if (parts.month) {
    const offset=offsetOf(parts.month,monthOffsets)
    if (offset!==null) {
      if (parts.year) return invalid
      const first=new Date(civilMillis(year,base.getUTCMonth()+offset,1))
      year=first.getUTCFullYear()
      month=first.getUTCMonth()+1
    } else month=calendarNumber(parts.month.replace(/月份?$/u,''),'month')
  }
  const day=parts.day ? calendarNumber(parts.day.replace(/[日号號]$/u,''),'day') : 1
  if (!parts.year && startsWithMonth(parts.month)) {
    // Compare civil fields before validating a possible leap day in the selected
    // year. The whole current month contains the anchor, even after its first day.
    const monthDelta=month-(base.getUTCMonth()+1)
    const delta=monthDelta || (parts.day ? day-base.getUTCDate() : 0)
    if (direction==='future' && delta<0 || direction==='schedule' && monthDelta<0) year++
    if (direction==='past' && delta>0) year--
    if (direction==='unknown' && delta!==0) return invalid
  }
  const date=validCivilDate(year,month,day)
  if (!parts.day) {
    const nextDate=parts.month ? civilMillis(year,month,1) : civilMillis(year+1,0,1)
    return {date,precision:parts.month?'month':'year',nextDate}
  }
  return {date,precision:'day'}
}

const numberMonth=new RegExp('^'+number+'\\s*月','u')
export const startsWithMonth=text=>Boolean(text && numberMonth.test(text))
