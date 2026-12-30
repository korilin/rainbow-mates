// A quoted utterance is evidence of words spoken. It need not have produced a memory card.
import { normalizeSlot } from './event.mjs'
import { sourceScene } from './source-scene.mjs'
import { namedEntity } from './query-plan.mjs'

export const deicticQuote=/(?:这|那)(?:一)?(?:条|段|句|则|篇|份)(?:消息|发言|话|内容|原文|原话|信息|留言)|(?:我|你)?(?:刚才)?(?:引用|选中|回复)的(?:消息|发言|原话|那条|这条)/u

export function sourceVocabulary(source,request,query) {
  const members=[...(sourceScene(source)?.members ?? []),...(sourceScene(request)?.members ?? [])]
  const names=new Set([source.speaker_name,source.speaker,...members.flatMap(p=>[p.name,p.id])].filter(Boolean))
  // A participant ID such as b is a speaker clue only outside a named object
  // like 功能 B. A second occurrence in “b 关于功能 B” can still name the author.
  const outsideObjects=normalizeSlot(query.replace(namedEntity,' '))
  return [...names].filter(name=>outsideObjects.includes(normalizeSlot(name)))
    .map(name=>({slot:'speaker',raw_value:name,value:name}))
}

const wholeRequest=/整(?:条|段|篇)|全文|完整(?:的)?(?:内容|原文|消息|原话)|一字不漏/u

export function originalQuote(plan,source,options,reports) {
  if (plan.scopeUnresolved || plan.referenceUnresolved || plan.delivery || plan.asOf!=null && plan.asOf<source.at) return
  const authorNames=[source.speaker,source.speaker_name].filter(Boolean).map(normalizeSlot)
  const q=plan.query.trim().replace(/^(?:请问|请你|请告诉我|我想知道)[，,\s]*/u,'')
  const withoutDates=plan.times.reduce((text,t)=>text.replace(t.raw,''),q)
  const named=/^([\p{L}\p{N}_:-]{1,32}?)(?:当时|刚才|之前)?(?:关于|(?:是)?怎么说|(?:说|写|提|发|讲)(?:过|了|的|到|起)|的(?:原话|发言|原文|留言))/u.exec(withoutDates)?.[1]
  if (named && !deicticQuote.test(named) && ![...named.matchAll(namedEntity)].length && !/^(?:这|那|他|她|你|我|关于|所引用|引用|选中)/u.test(named) &&
      !authorNames.includes(normalizeSlot(named))) return
  const conditions=plan.cues.filter(c=>c.hard)
  const speakers=conditions.filter(c=>c.slot==='speaker')
  if (speakers.some(c=>!(c.boundId ? normalizeSlot(source.speaker)===c.boundId : c.values.some(v=>authorNames.includes(v))))) return
  const self=/(?:^|[，,。\s])(?:请问)?(我|你)(?:当时|刚才|之前|原来)?(?:说|讲|发|的原)/u.exec(plan.query)?.[1]
  if (self && source.speaker!==(self==='我'?options.speakerId:options.listener?.id)) return
  const places=conditions.filter(c=>c.slot==='place')
  if (places.some(c=>!c.values.some(v=>[source.space_id,source.space_name].filter(Boolean).map(normalizeSlot).includes(v)))) return
  const words=conditions.filter(c=>!['speaker','place'].includes(c.slot))
  const residual=plan.remaining.filter(term=>!['里','中','里面','讲','时','他','她','本人','我','你'].includes(term))
  const names=[...plan.query.matchAll(namedEntity)].map(([name])=>normalizeSlot(name))
  // Preserve identifier boundaries (功能 A is a different subject from 功能 A1).
  const exactIdentifiers=new Set(names)
  const mentions=(passage,term)=>exactIdentifiers.has(term)
    ? [...passage.matchAll(namedEntity)].some(([name])=>normalizeSlot(name)===term)
    : normalizeSlot(passage).includes(term)
  const subjectMatches=passage=>words.every(c=>c.values.some(v=>mentions(passage,v))) && residual.every(t=>mentions(passage,t))
  if (plan.times.some(t=>{
    const datedAuthor=named && q.indexOf(t.raw)>=0 && q.indexOf(t.raw)<q.indexOf(named)
    return t.role==='spoken_at' || datedAuthor ? !(t.startMs!=null && source.at>=t.startMs && source.at<t.endMs) :
      !mentions(source.body,normalizeSlot(t.raw))
  })) return
  const qualified=Boolean(words.length || residual.length)
  const passages=new Map(reports.filter(r=>r.sourceId===source.id && source.body.slice(r.start,r.end)===r.quote)
    .map(r=>[r.start+':'+r.end,r]))
  if (!subjectMatches(source.body) && !passages.size) return
  let start=0,end=source.body.length
  if (qualified && !wholeRequest.test(plan.query)) {
    if (passages.size===1) {
      const report=passages.values().next().value
      start=report.start
      end=report.end
    } else {
      // Without a published alignment use complete original sentences. The
      // returned range always indexes this exact message, including punctuation.
      const hits=[...source.body.matchAll(/[^。！？!?；;\n]+(?:[。！？!?；;]+|(?=\n|$))/gu)].filter(([text])=>subjectMatches(text))
      if (!hits.length) return
      start=hits[0].index
      end=hits.at(-1).index+hits.at(-1)[0].length
    }
  }
  return {sourceId:source.id,sourceKind:source.kind,speakerId:source.speaker,speakerName:source.speaker_name || source.speaker,
    quote:source.body.slice(start,end),start,end}
}
