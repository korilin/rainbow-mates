import { resolveTime } from './time.mjs'

export const normalizeSlot = value => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '').trim()
export const eventKinds = ['plan', 'result', 'preference', 'procedure', 'state', 'fact', 'experience']
export const slotNames = ['object','action','actor','speaker','place','event_place','result','condition','step','exception',
  'relation','value','status','version','path','error','amount','unit','alias','recipient']
export const timeRoles = ['spoken_at','occurred_at','target_time','valid_from','valid_to','deadline']
export const operationsPerPage = 8

const invalid = reason => { throw new Error('事件提案证据无效：'+reason) }
const bounded = (v,n) => typeof v==='string' && v.trim() && v.length<=n
const boundary = (text,n) => !(/[\uD800-\uDBFF]/u.test(text[n-1]) && /[\uDC00-\uDFFF]/u.test(text[n]))

export function extractionPage(root,{cursor:start,generation}) {
  let end=Math.min(root.body.length,start+2400)
  if (!boundary(root.body,end)) end--
  return {start,end,generation}
}

// Offsets always refer to the owner's original UTF-16 text, never the model's
// normalized rendering or the truncated excerpt provided for this request.
export function eventPassage(root,quote,occurrence,page) {
  if (!bounded(quote,64000)) invalid('需要逐字 eventQuote')
  const startAt=page?.start ?? 0, limit=page?.end ?? root.body.length
  const hits=[]
  for(let i=root.body.indexOf(quote,startAt);i>=0 && i<limit;i=root.body.indexOf(quote,i+1)) hits.push(i)
  if (occurrence===undefined && hits.length===1) occurrence=1
  if (!Number.isSafeInteger(occurrence) || occurrence<1 || occurrence>hits.length)
    invalid('eventQuote 不在本段或有重复，请指定从 1 开始的 eventOccurrence')
  const start=hits[occurrence-1], end=start+quote.length
  if (!boundary(root.body,start) || !boundary(root.body,end)) invalid('原文偏移拆开了字符')
  return {start,end}
}

export function structureEvent(item,sources,page) {
  const byId=new Map(sources.map(s=>[s.id,s]))
  const root=byId.get(item.root)
  if (!root || !eventKinds.includes(item.kind) || !Number.isSafeInteger(item.eventIndex) || item.eventIndex<0 ||
      !Array.isArray(item.slots) || item.slots.length>48 || !Array.isArray(item.times) || item.times.length>12)
    invalid('缺少种类、根来源、序号或字段列表')
  const passage=eventPassage(root,item.eventQuote,item.eventOccurrence,page)
  const cite=field=>{
    const source=byId.get(field?.source)
    if (!source || !bounded(field.quote,500) || !['direct','context','inferred'].includes(field.derivation)) invalid('来源或引文')
    if (field.derivation==='direct' && source!==root || field.derivation==='context' && source===root)
      invalid('direct 应来自根消息，context 应来自上下文')
    const body=source.originalBody ?? source.body
    const window=source===root ? passage : {start:body.length-source.body.length,end:body.length}
    const start=field.start ?? body.indexOf(field.quote,window.start), end=start+field.quote.length
    if (!Number.isSafeInteger(start) || start<window.start || end>window.end ||
        !boundary(body,start) || !boundary(body,end) || body.slice(start,end)!==field.quote)
      invalid('原文范围或引用不匹配')
    if (field.start===undefined && body.slice(start+1,window.end).includes(field.quote)) invalid('重复引文须指定绝对 start')
    return {source,quote:field.quote,start,end,derivation:field.derivation}
  }
  const slots=item.slots.map(field=>{
    if (!slotNames.includes(field?.slot) || ['speaker','place'].includes(field.slot) || !bounded(field.value,300))
      invalid('未知字段或篡改发言人、场合')
    const evidence=cite(field)
    const normalizedValue=normalizeSlot(field.value)
    if (field.derivation!=='inferred' && !normalizeSlot(field.quote).includes(normalizedValue)) invalid('字段值未出现在引文中')
    return {...evidence,slot:field.slot,rawValue:field.value.trim(),normalizedValue}
  })
  const metadata=(slot,id,label)=>{
    if (id) slots.push({slot,rawValue:label || id,normalizedValue:normalizeSlot(id),source:root,quote:label || id,derivation:'metadata'})
  }
  metadata('speaker',root.speaker,root.speaker_name)
  metadata('place',root.space_id,root.space_name)
  const times=item.times.map(field=>{
    if (!timeRoles.includes(field?.role) || field.role==='spoken_at' || !bounded(field.text,160)) invalid('时间角色或原文')
    const evidence=cite(field)
    if (!field.quote.includes(field.text) || field.derivation==='inferred' && field.expr?.op!=='unknown') invalid('时间缺少直接证据')
    const anchor=field.anchorSource===undefined ? evidence.source : byId.get(field.anchorSource)
    if (!anchor || anchor.space_id!==root.space_id) invalid('时间锚点须为引用的同场来源')
    if (field.zone!==undefined && (!bounded(field.zone,100) || !bounded(field.zoneQuote,100) || !field.quote.includes(field.zoneQuote)))
      invalid('显式时区必须引用原话')
    const time=resolveTime(field.expr,anchor.at,field.zone ?? anchor.timezone)
    return {...time,...evidence,role:field.role,rawText:field.text,anchorSource:anchor.seq}
  })
  const iso=new Date(root.at).toISOString()
  times.push({role:'spoken_at',rawText:iso,anchorSource:root.seq,timezone:root.timezone ?? null,startMs:root.at,endMs:root.at+1,
    precision:'instant',resolution:'resolved',source:root,quote:iso,derivation:'metadata'})
  return {kind:item.kind,root,eventIndex:item.eventIndex,passage,slots,times}
}

export function contextualBody(body,times) {
  const details=times.filter(t=>t.localStart && t.resolution==='resolved')
    .map(t=>[t.role,t.rawText,t.localStart,t.timezone].join(' '))
  return [body,...details].join('\n')
}
