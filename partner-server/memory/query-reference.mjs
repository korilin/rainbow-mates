// A reference identifies the subject the speaker is asking about. The answer
// still needs its own event, version, field and audience-authorized evidence.
import { normalizeSlot } from './event.mjs'
import { actionWords, namedEntity, quoteBasis, slotMatches } from './query-plan.mjs'

const pointing = /(?:你(?:刚才)?指的|(?:我|你)(?:刚才)?(?:引用|选中)的)?(?:这|那)(?:一)?(?:条|段|句|份|项|件|个|款)?(?:消息|发言|话|排期|计划|安排|说法|功能|项目|模块|版本|事项|任务|产品|事件)|它(?:自己)?|该(?:功能|项目|模块|版本|事项|任务)/gu
const stated = /(?:这|那)(?:一)?(?:条|段|句|份|次)(?:消息|发言|话|排期|计划|安排|说法)|(?:这|那)(?:个)?(?:消息|发言|说法)/u
const fresh = /现在|目前|当前|最新|现行|后来|改期后|原计划|原定|最初|原先|实际|最终|已经|究竟|到底/u

export function referenceMode(plan, sameQuestion) {
  const text=plan.query
  if (plan.stateReport && !stated.test(text)) return
  const phrases=[...text.matchAll(pointing)].map(m=>m[0])
  const object=plan.cues.some(c=>c.slot==='object' && c.hard && !c.category && !phrases.some(p=>p.includes(c.label)))
  if (plan.expected==='report' && (stated.test(text) || sameQuestion && !phrases.length))
    return {exact:true,report:true,phrases}
  if (text.match(quoteBasis)?.length) return {exact:true,phrases}
  if (object && !stated.test(text) || plan.list || plan.taskStart || plan.delivery) return
  const exact=(plan.expected==='report' || stated.test(text)) && !fresh.test(text) && !['outcome','occurred_at'].includes(plan.expected)
  const implicit=sameQuestion && !object && ['date','target_time','deadline','outcome','occurred_at','spoken_at'].includes(plan.expected)
  if (phrases.length || implicit) return {exact,phrases}
}

const citation = (sourceId,quote,start,end) => ({sourceId,quote,start,end,derivation:'direct'})
const referenceValue = (slot,value,sources) => ({slot,rawValue:value,normalizedValue:normalizeSlot(value),sources})
const generic = /^(?:它|(?:这|那|该)(?:个|项|件)?(?:功能|项目|模块|版本|事项|任务)?|功能|项目|模块|版本)$/u
const unique = values => [...new Map(values.filter(v=>!generic.test(v.rawValue)).map(v=>[v.normalizedValue,v])).values()]
const versions = /(?:\bv\d+(?:\.\d+)*\b|第\s*[\d一二三四五六七八九十]+\s*版)/giu

function namedIn(source,text,offset,pattern,slot) {
  return [...text.matchAll(pattern)].map(match=>{
    const start=offset+match.index,end=start+match[0].length
    return referenceValue(slot,match[0],[citation(source.id,match[0],start,end)])
  })
}

function fieldsFrom(row, source) {
  const report=row.report
  const passage=citation(source.id,report.quote,report.start,report.end)
  return row.slots.filter(s=>['object','action','version'].includes(s.slot) && ['direct','context'].includes(s.derivation))
    .flatMap(s=>{
      const evidence=s.evidence.filter(e=>['direct','context'].includes(e.derivation) && normalizeSlot(e.quote).includes(normalizeSlot(s.rawValue)) &&
        (e.sourceId===source.id ? report.quote.includes(e.quote) : e.derivation==='context' && row.sources.some(src=>src.id===e.sourceId)))
      return evidence.length ? [{...s,sources:[{...passage,memoryId:row.id,version:row.version},...evidence]}] : []
    })
}

export function referencedSubject(plan, mode, source, rows) {
  if (!source) return null
  if (mode.report) return {sourceId:source.id,fields:[]}
  const events=[]
  for (const row of rows) {
    const fields=fieldsFrom(row,source), {quote,start}=row.report
    const objects=unique([...namedIn(source,quote,start,namedEntity,'object'),...fields.filter(s=>s.slot==='object')])
    events.push({objects,actions:fields.filter(s=>s.slot==='action'),versions:fields.filter(s=>s.slot==='version'),
      start,end:row.report.end})
  }
  // The selected message can name a subject even when it was never a plan (e.g.
  // a question). Also count any names omitted by the organizer before choosing.
  const allNames=namedIn(source,source.body,0,namedEntity,'object')
  const onlySubject=unique([...allNames,...events.flatMap(e=>e.objects)])
  for (const section of source.body.matchAll(/[^，,。；;！？?!\n]+/gu)) {
    const names=namedIn(source,section[0],section.index,namedEntity,'object')
    const mentionedVersions=namedIn(source,section[0],section.index,versions,'version')
    const unindexed=names.filter(name=>!events.some(event=>event.start<=name.sources[0].start && event.end>=name.sources[0].end &&
      event.objects.some(o=>o.normalizedValue===name.normalizedValue)))
    const clauseEnd=section.index+section[0].length
    const parsed=events.filter(event=>event.start<clauseEnd && event.end>section.index)
    const actions=actionWords.flatMap(group=>{
      const word=group.find(item=>section[0].includes(item))
      if (!word) return []
      const start=section.index+section[0].indexOf(word)
      return [referenceValue('action',word,[citation(source.id,word,start,start+word.length)])]
    })
    const unindexedActions=actions.filter(action=>!parsed.some(e=>e.actions.some(a=>a.normalizedValue===action.normalizedValue)))
    if (unindexed.length || unindexedActions.length || !names.length && mentionedVersions.length) {
      const objects=names.length ? names : onlySubject.length===1 ? onlySubject : []
      events.push({objects,actions:names.length>1 ? [] : actions,versions:mentionedVersions})
    }
    for (const event of events) {
      if (event.start>=section.index && event.end<=section.index+section[0].length && !event.versions.length)
        event.versions=mentionedVersions
    }
  }
  const explicit=plan.cues.filter(c=>c.hard && ['action','object','version'].includes(c.slot) && !c.category && !mode.phrases.some(p=>p.includes(c.label)))
  const usableEvents=events.filter(event=>explicit.every(c=>{
    const values=event[c.slot==='object'?'objects':c.slot==='action'?'actions':'versions']
    return !values.length || values.some(v=>slotMatches(c,v))
  }))
  // A question may name a new action on the same unique object. An explicit new
  // subject always belongs to the question, not to the surrounding conversation.
  const candidates=usableEvents.length ? usableEvents : mode.exact ? [] : events
  const objects=unique(candidates.flatMap(c=>c.objects)), actions=unique(candidates.flatMap(c=>c.actions))
  const versionValues=unique(candidates.flatMap(c=>c.versions))
  const asksVersion=/版本/u.test(plan.query)
  if (!candidates.length || candidates.some(c=>!c.objects.length && !c.versions.length) || objects.length>1 || !objects.length && !(asksVersion && versionValues.length===1) ||
      !explicit.some(c=>c.slot==='action') && actions.length>1 || asksVersion && versionValues.length>1) return null
  const fields=[...objects,...(actions.length===1 ? actions : []),...(asksVersion ? versionValues : [])]
    .filter(field=>explicit.filter(c=>c.slot===field.slot).every(c=>slotMatches(c,field)))
  return {sourceId:source.id,fields}
}
