// Zone words bind to a calendar expression at its beginning, between the civil
// date and clock, or at its end. Unsupported names remain part of the quotation.
const cities={北京:'Asia/Shanghai',上海:'Asia/Shanghai',香港:'Asia/Hong_Kong',台北:'Asia/Taipei',
  东京:'Asia/Tokyo',纽约:'America/New_York',洛杉矶:'America/Los_Angeles',旧金山:'America/Los_Angeles',
  伦敦:'Europe/London',柏林:'Europe/Berlin',巴黎:'Europe/Paris',悉尼:'Australia/Sydney',新加坡:'Asia/Singapore'}
export const calendarCity=Object.keys(cities).join('|')
const known='(?:(?:'+calendarCity+')(?:当地)?(?:时间|时区)|中国标准时间)'
const offset='(?:UTC|GMT)(?:\\s*[+-]\\s*[0-9０-９]{1,2}(?:[:：]?[0-9０-９]{2})?)?'
const iana='[A-Za-z_]{1,32}(?:/[A-Za-z_0-9+-]{1,48}){1,2}'
const abbreviation='(?<![A-Za-z])(?:CST|EST|EDT|PST|PDT|MST|MDT|CDT|BST|IST|CET|CEST|JST|AEST|AEDT)(?![A-Za-z])'
export const calendarZoneMarker=new RegExp('时间|时区|UTC|GMT|[A-Za-z_]/[A-Za-z_0-9+-]|'+abbreviation,'u')
// A predicate ending in 时间 (“上线时间”, “请说明时间”) is not a place.
const unknownChar='(?!(?:'+known+'|[的在于按以成划定排为是说上线布问和或较]|明天|今天|昨天|明日|今日|昨日|周末|下周|本周))\\p{Script=Han}'
const unknown='(?:(?=\\p{Script=Han}{1,10}(?:时间|时区))(?:'+unknownChar+'){1,8}(?:当地)?(?:时间|时区)|[A-Za-z]{2,24}(?:时间|时区)|当地时间|本地时间)'
const label='(?:'+known+'|'+offset+'|'+iana+'|'+abbreviation+'|'+unknown+')'
const marker='(?:[（(]\\s*'+label+'\\s*[）)]|'+label+')'
export const calendarZoneGroup=marker+'(?:\\s*(?:[/、]|或者?|和)?\\s*'+marker+'){0,3}'
const labels=new RegExp(label,'gu')
const normalized=new Map()

function canonical(raw) {
  const name=raw.normalize('NFKC').replace(/\s+/gu,'')
  if (normalized.has(name)) return normalized.get(name)
  const city=name.replace(/(?:当地)?(?:时间|时区)$/u,'')
  const shift=/^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::?(\d{2}))?)?$/u.exec(name)
  const candidate=cities[city] ?? (name==='中国标准时间'?'Asia/Shanghai':
    shift ? shift[1] ? shift[1]+shift[2].padStart(2,'0')+':'+(shift[3] ?? '00') : 'UTC' : name.includes('/') ? name : null)
  if (!candidate) return null
  let zone=null
  try {zone=new Intl.DateTimeFormat('en',{timeZone:candidate}).resolvedOptions().timeZone} catch {}
  if (zone) normalized.set(name,zone)
  return zone
}

export function explicitCalendarZone(...groups) {
  const names=groups.filter(Boolean).flatMap(g=>[...g.matchAll(labels)].map(m=>canonical(m[0])))
  return !names.length ? undefined : names.every(z=>z && z===names[0]) ? names[0] : null
}

export function clockOffsetZone(clock) {
  const offset=/(Z|[+-]\d{2}:?\d{2})$/iu.exec(clock?.normalize('NFKC') ?? '')?.[0]
  return offset ? canonical(/^z$/iu.test(offset)?'UTC':'UTC'+offset) : undefined
}

const displayZone=new RegExp('(?:换算(?:成|为|到)?|折(?:合|算)(?:成|为)?|转换(?:为|成|到)?|按(?:照)?|以)\\s*('+calendarZoneGroup+')(?:\\s*(?:来算|来看|为准|显示|表示))?|('+calendarZoneGroup+')(?=\\s*(?:是|为)?(?:几点|几号|哪天|什么时候))','gu')
export function requestedDisplayZone(query,bound) {
  const requests=[...query.matchAll(displayZone)].filter(m=>/^(?:换算|折合|折算|转换)/u.test(m[0]) ||
    !bound.some(t=>t.index<=m.index+m[0].indexOf(m[1] ?? m[2]) && t.index+t[0].length>=m.index+m[0].length &&
      !/^[\s，,：:]*[，,：:]/u.test(query.slice(m.index+m[0].length))))
  if (!requests.length) return
  const filters=requests.filter(m=>/^(?:按|以)/u.test(m[0]))
  const projection=requests.filter(m=>!filters.includes(m))
  const selected=items=>explicitCalendarZone(...items.map(m=>m[1] ?? m[2]))
  return {zone:selected(projection.length ? projection : filters),quotes:requests.map(m=>m[0]),
    ...(filters.length && {filterZone:selected(filters)})}
}

const regionNames=Object.fromEntries(Object.entries(cities).map(([name,id])=>[id,name+'时间']))
export const zoneLabel=zone=>regionNames[zone] ? regionNames[zone]+'，'+zone : zone
