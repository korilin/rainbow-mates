// Recognize the whole duration, including qualifiers which prevent it from
// proving a particular date. All matches retain offsets in the original text.
const digits = '[0-9０-９]'
const han = '[零〇一二两兩三四五六七八九十百千万萬]'
const amount = '(?:' + digits + '{1,8}(?:[.．]' + digits + '{1,4})?|' + han + '{1,10}|半|几|数|好几)'
const unit = '(?:个?\\s*(?:自然日|日历日|工作日|交易日|营业日|星期|礼拜|小时|钟头|分钟|秒钟|周(?!末)|月)|天|日|年|秒)'
const quantity = amount + '\\s*(?:个?半|多|来|余|几个)?\\s*' + unit + '(?:半)?'
const span = '(?:(?:' + quantity + '|' + amount + ')\\s*(?:到|至|[~～—–－-])\\s*)?' + quantity
const fuzzy = '(?:大约|大概|大致|约莫|差不多|约|大致在|至少|至多|最早|最迟|最晚|不早于|不晚于|不足|超过|不到|接近)'
const suffix = '(?:前后|之后|以前|以后|之前|之内|以内|内|后|前)'
const lag = '(?:(?:再过|再等|过了|过)\\s*' + span + '(?:\\s*' + suffix + ')?|' + span + '\\s*' + suffix + ')'
// Explicit grammatical references and common event anchors keep their own
// scope. The source timestamp cannot substitute for an unstated event date.
const eventName = '(?:考试|毕业|出生|入住|退房|搬家|撤回|登记|浇水|种植|手术|出院|入院|签字|生效|封板|解封|复工|结项|落地|审批|试用期|公示期|上线|下线|开工|完工|开学|开幕|发布|发版|部署|交付|签约|签收|收货|发货|付款|验收|开会|会议|比赛|开赛|出发|抵达|到达|入职|离职|开业|结束|完成|启动|批准|获批|通过|完毕|发生|生日|截止)'
const eventWord=new RegExp(eventName,'u')
export const referencesEventDate=text=>eventWord.test(text)
// Each entry describes an inclusive window of civil days relative to the source.
// Tokenization and resolution use the same spellings, including contracted ranges.
const dayNames=[
  [-3,-3,['大前天','大前日']], [-2,-2,['前天','前日']], [-1,-1,['昨天','昨日','昨']],
  [0,0,['今天','今日','今']], [1,1,['明天','明日','明']], [2,2,['后天','后日']], [3,3,['大后天','大后日']],
  [-1,0,['昨今两天','昨今两日']], [0,1,['今明天','今明两天','今明两日','今明日']],
  [1,2,['明后天','明后两天','明后两日','明后日']],
]
const dayOffsets=new Map(dayNames.flatMap(([first,last,names])=>names.map(name=>[name,[first,last]])))
export const relativeDayOffsets=text=>dayOffsets.get(text)
const spellings=[...dayOffsets.keys()].sort((a,b)=>b.length-a.length)
const shortDay='(?:'+spellings.filter(word=>word.length===1).join('|')+')'
export const shortDaypart='(?<='+shortDay+')[早晚夜]'
// In “说明日期” or “目前日均”, 日 starts a different word.
function daySpelling(word) {
  if (word==='前日') return '(?<!目|当)前日'
  const noun='(?:期|程|历|志|报|记|均|常|用|益|语|文|本)'
  if (word==='明日') return '明日(?!(?<=[说表注证写指列标阐查]明日)'+noun+')'
  if (word==='后日') return '后日(?!(?<=[之以随最今往然]后日)'+noun+')'
  return word
}
const datedWord='(?:'+spellings.filter(word=>word.length>1).map(daySpelling).join('|')+'|'+shortDay+'(?=[早晚夜]))'
const holiday='(?:(?:清明|端午|中秋|国庆|劳动|元宵|重阳)节|春节|元旦|(?:法定)?节假日)(?:的?(?:当[天日]|[前后]一?[天日]|之日))?'
const indefiniteDay='(?:近日(?:内)?|近(?:几|些)[天日]|前(?:几|些|两)[天日]|清明[天日]|'+holiday+'|(?:'+eventName+'|节|假期)(?:的)?[前后]日)'
export const relativeDayPattern='(?:'+indefiniteDay+'|(?:(?:大约|大概|大致|约莫|差不多)\\s*)?'+datedWord+'(?:(?:之|以)后|后(?![天日]))?)'
const eventBoundary = '(?:之后|之前|以后|以前|后|前)(?:的)?'
const eventReference = '(?:(?:从|自|以)[^，,。；;！？!?\\n]{1,24}?(?:之日起|之日|之时|当天|那天|为起点|算起|起算|开始算|算|起)|'+
  '(?:[\\p{Script=Han}a-zA-Z0-9]{1,16})(?:之后|之前|以后|以前)(?:的)?|' +
  eventName + '(?:当天|之日|之时|的|'+eventBoundary+')?(?:算起|起算|起)?|(?:届时|那时|当时|彼时|那天|当天|次日)(?:算起|起)?)'
const today=spellings.filter(word=>word.length>1 && dayOffsets.get(word).every(n=>n===0)).join('|')
const explicitStart = '(?:(?:从|自)?(?:'+today+'|现在|此刻)(?:开始算|算起|起算|起|开始)?)'
const sourceInstant=new RegExp('^'+explicitStart+'$','u')
const holidayRule = '(?:(?:仅按|只按|仅算|只算|按|以)(?:法定)?(?:工作日|交易日|营业日)(?:来)?(?:计算|计数|计|算)?|(?:不含|不计|排除|跳过|扣除)(?:周末|节假日|假日)|遇(?:周末|节假日|假日)(?:顺延|提前))'
export const trailingCalendarRule = '(?:[\\p{Script=Han}]{0,8}\\s*[（(，,]\\s*|\\s*)' + holidayRule + '(?:[)）])?'
const compact = s => s.normalize('NFKC').replace(/\s+/gu,'').replaceAll('兩','两').replaceAll('萬','万')

export function durationPattern(baseDate,withEventAnchor=true) {
  const anchor = '(?:(?:从|自)?(?:' + baseDate + ')(?:开始算|算起|起算|起|的|之后(?=再过)|后(?=再过)|(?<=[日号]))|' + explicitStart + (withEventAnchor?'|' + eventReference:'') + ')'
  // Consume unsupported compound and approximate amounts in one token as well.
  const compound = quantity + '(?:\\s*(?:又|加|零)?\\s*' + quantity + '){1,3}'
  const window = '(?:未来|过去|接下来的?|往后的?|此前的?|今后的?|第)\\s*' + span + '(?:\\s*' + suffix + ')?'
  const anchoredInterval = eventName + eventBoundary + '\\s*' + span
  const offset = '(?:' + fuzzy + '\\s*)?(?:' + anchor + '\\s*)?(?:' + fuzzy + '\\s*)?' +
    '(?:' + lag + '|' + compound + suffix + ')'
  const chain = '(?:\\s*(?:再过|再等)\\s*' + span + '(?:\\s*'+suffix+')?)?'
  const qualified = '(?:' + holidayRule + '(?:[，,]\\s*)?)?(?:' + window + '|' + offset + chain + (withEventAnchor?'|' + anchoredInterval:'') + ')'
  return qualified + '(?:\\s*(?:左右|上下|前后|或更[早晚]|以上|以下))?'
}

export function quantityNumber(text) {
  if (/^\d+$/u.test(text)) return Number(text)
  if (!/^[零〇一二两三四五六七八九十百千万]+$/u.test(text)) return NaN
  const numerals = '零一二三四五六七八九'
  const ranks = {十:10, 百:100, 千:1000, 万:10000}
  let total=0, section=0, digit=null, lastRank=Infinity
  let afterZero=false, qualifiedRemainder=false
  for (const character of text.replaceAll('〇','零').replaceAll('两','二')) {
    if (character==='零') {
      if (digit!==null) return NaN
      afterZero=true
      continue
    }
    const rank=ranks[character]
    if (rank===undefined) {
      if (digit!==null) return NaN // 两三天 is an estimate.
      digit=numerals.indexOf(character)
      qualifiedRemainder=afterZero
    } else if (rank===10000) {
      if (total || !(section+digit)) return NaN
      total=(section+(digit ?? 0))*rank
      section=0
      digit=null
      lastRank=Infinity
    } else {
      if (rank>=lastRank || digit===null && (rank!==10 || section || total)) return NaN
      section+=(digit ?? 1)*rank
      lastRank=rank
      digit=null
    }
    afterZero=false
  }
  if (afterZero && text.length>1) return NaN
  // 一百二 / 一万三 omit a place value. Preserve that ambiguity until clarified.
  if ((section || total) && digit!==null && lastRank>10 && !qualifiedRemainder) return NaN
  return total+section+(digit ?? 0)
}

const endingQuantity = new RegExp('(' + amount + ')(?:(' + unit + ')?(?:到|至|[~～—–－-])(' + amount + '))?(' + unit + ')$','u')
const units = {天:'day',日:'day',自然日:'day',日历日:'day',周:'week',星期:'week',礼拜:'week',
  月:'month',年:'year',小时:'hour',钟头:'hour',分钟:'minute',秒钟:'second',秒:'second'}
const normalUnit = text => units[text?.replace(/^个/u,'')]
const uncertain = /前后|左右|上下|约|大概|大致|差不多|至少|至多|最[早迟晚]|不[足到早晚]|接近|超过|以上|以下|多|余|来|工作日|营业日|交易日|周末|节假日|假日/u

export function durationParts(value) {
  let text = compact(value)
  if (uncertain.test(text) || /过了|^(?:未来|过去|接下来|往后|此前|今后|第)/u.test(text)) return {unknown:true}
  const ending=/(之后|之前|后|前)$/u.exec(text)
  let direction=1
  if (ending) {
    direction=ending[1].endsWith('前') ? -1 : 1
    text=text.slice(0,-ending[1].length)
  } else if (!/(?:再过|再等|过)/u.test(text)) return {unknown:true}

  // Match the final quantity. An absolute date in the anchor is separate evidence.
  const parts=endingQuantity.exec(text)
  if (!parts) return {unknown:true}
  let anchor=text.slice(0,parts.index).replace(/(?:再过|再等|过)$/u,'')
  if (sourceInstant.test(anchor)) anchor=''
  else if (anchor) {
    const marker=/(?:开始算|算起|起算|起|的|之后|后)$/u.exec(anchor)
    if (marker) anchor=anchor.slice(0,-marker[0].length)
    else if (!/[日号號]$/u.test(anchor)) return {unknown:true}
    anchor=anchor.replace(/^(?:从|自)/u,'')
  }
  const unitName=normalUnit(parts[4])
  const lower=quantityNumber(parts[1])
  const upper=parts[3] ? quantityNumber(parts[3]) : lower
  if (!unitName || parts[2] && normalUnit(parts[2])!==unitName) return {unknown:true}
  if (!Number.isSafeInteger(lower) || !Number.isSafeInteger(upper) || lower>upper || upper>10000) return {unknown:true}
  // Bare numeric years and months (2026年后 / 12月后) may refer to calendar periods.
  if (parts[4]==='年' && lower>=1000 || parts[4]==='月' && lower>=1 && lower<=12) return {unknown:true}
  return {anchor,unit:unitName,offsets:direction===1 ? [lower,upper] : [-upper,-lower]}
}
