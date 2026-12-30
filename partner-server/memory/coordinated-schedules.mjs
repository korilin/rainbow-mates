import { calendarSpans, normalizeSlot, scheduleActions } from './event.mjs'

const separator=/\s*(?:以及|和|与|及|、|[,，]|&)\s*/gu
const listGap=/^\s*(?:以及|和|与|及|、|[,，]|&|或(?:者)?|还是)\s*$/u
const predicateWord=/均|都|一起|共同|统一|同时|一并|分别|依次|各自|各|将|会|于|在|定于|定在|定为|定到|原定|原计划|原先|原本|之前|最初|原来|原|新|最新|现在|目前|改期|改到|改为|改至|调整|推迟|提前|延期|到|至|拟|预计|计划|安排|排期|日期|时间|是|为|的|正式|进行|开始|：|:|\s/uy
// Locate a consecutive run of predicate words at the end of a string. A
// failed match advances by one character, independent of the source length.
function predicateStart(text,start=0) {
  let suffix=start
  for (let pos=start;pos<text.length;) {
    predicateWord.lastIndex=pos
    if (predicateWord.test(text)) pos=predicateWord.lastIndex
    else suffix=++pos
  }
  return suffix
}
const tailWords=/^(?:正式|一起|统一|共同|同时|一并|进行|开始|的|了|[。！!.\s])*$/u
const noAssertion=/[？?「」『』“”"]|是否|二选一|不确定|待定|没定|如果|假如|可能|据说|听说|转述|已(?:经|于|在)|实际|取消|不再|不会|没有|不打算|并非|尚未|不计划|也许/u
const heading=/^\s*(?:(?:更新后|原来|原先|原本|最初|目前|现在|今天|这次|原定|最新|原计划|新安排|新排期|旧排期|原排期|排期更新|排期|计划|安排|我们计划|我们将|我们把|把|将)[：:，,\s]*)*/u
const field=(start,end)=>({start,end})

export function alignedObject(body,{object,category}) {
  return (category ? body.slice(category.start,category.end) : '')+body.slice(object.start,object.end)
}

// Establish the correspondence from the original grammar, independently of
// which subjects and dates an extractor proposed or in which order.
function sentenceLayout(body,start,end) {
  const text=body.slice(start,end)
  const verbs=[...text.matchAll(scheduleActions)].filter(m=>!text.slice(m.index+m[0].length).startsWith('会'))
  if (verbs.length!==1 || noAssertion.test(text)) return
  const dates=calendarSpans(text)
  if (!dates.length) return
  const action=verbs[0], first=dates[0], last=dates.at(-1)
  const leading=text.slice(0,first.start)
  const before=action.index<first.start
  const middle=before ? leading.slice(action.index+action[0].length) : ''
  if (middle && predicateStart(middle)!==0 || action.index>=first.start && action.index<last.end) return
  const ending=text.slice(last.end)
  if (!tailWords.test(before ? ending : ending.replace(action[0],''))) return
  const prefix=before ? leading.slice(0,action.index) : leading
  const scopeStart=heading.exec(prefix)[0].length
  let scopeEnd=predicateStart(prefix,scopeStart)
  // A comma before “分别/都” may separate the list from its predicate.
  if (scopeEnd<prefix.length) scopeEnd=prefix.slice(0,scopeEnd).replace(/[，,]\s*$/u,'').length
  const subjects=prefix.slice(scopeStart,scopeEnd)
  const objects=[], names=new Set()
  let pos=0
  for(const delimiter of [...subjects.matchAll(separator),{index:subjects.length,0:''}]) {
    const part=subjects.slice(pos,delimiter.index), name=part.trim()
    if (!name || !/^[\p{L}\p{N}][\p{L}\p{N}\s_.-]{0,95}$/u.test(name) || /的|以及|属于|负责/u.test(name) || names.has(normalizeSlot(name))) return
    const from=start+scopeStart+pos+part.indexOf(name)
    objects.push(field(from,from+name.length))
    names.add(normalizeSlot(name))
    pos=delimiter.index+delimiter[0].length
  }
  if (objects.length<2 || !dates.every((d,i)=>!i || listGap.test(text.slice(dates[i-1].end,d.start)))) return
  const distribution=text.slice(scopeEnd,first.start)
  const ordered=/分别|依次/u.test(distribution) && !/或|还是/u.test(text.slice(first.end,last.start))
  // Bare sentence commas can introduce an acknowledgement or new clause.
  // They are a list delimiter only when a distribution marker says so.
  if (/[,，]/u.test(subjects) && !ordered && !/均|都|一起|共同|统一|一并|同时/u.test(distribution) &&
      !/[、和与及&]/u.test(subjects)) return
  const statement=field(start,end), verb=field(start+action.index,start+action.index+action[0].length)
  let category
  const bindings=objects.map((object,i)=>{
    const raw=body.slice(object.start,object.end)
    const qualified=/^((?:项目|功能|模块|feature)\s*)[a-z\d][a-z\d_-]*$/iu.exec(raw)
    const inherited=!qualified && /^[a-z\d][a-z\d_-]*$/iu.test(raw) && category
    if (!inherited) category=qualified && field(object.start,object.start+qualified[1].length)
    const date=dates.length===1 && !ordered ? dates[0] : ordered && dates.length===objects.length ? dates[i] : null
    return {object,...(inherited && {category:inherited}),action:verb,date:date && field(start+date.start,start+date.end)}
  })
  if (new Set(bindings.map(b=>normalizeSlot(alignedObject(body,b)))).size!==bindings.length) return
  return {statement,bindings}
}

export function coordinatedSchedules(root,page) {
  if (!['role','user'].includes(root?.kind) || !root.body) return []
  const groups=[]
  // Inspect the enclosing sentence across a page boundary, but never re-parse
  // the whole transcript for every extraction page.
  const sentences=/[^。！？?!；;\n]+[。！？?!；;]*/gu
  let start=page?.start ?? 0
  while (start && !/[。！？?!；;\n]/u.test(root.body[start-1])) start--
  sentences.lastIndex=start
  for (let match;(match=sentences.exec(root.body)) && match.index<(page?.end ?? Infinity);) {
    if (!/[和与及、，,&]/u.test(match[0])) continue
    const group=sentenceLayout(root.body,match.index,match.index+match[0].length)
    if (group) groups.push(group)
  }
  return groups
}
