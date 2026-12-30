import { normalizeSlot, slotNames, timeRoles } from './event.mjs'
import { resolveTime, timeGrammar } from './time.mjs'

// The model interprets language. The service owns the clock, the allowed fields
// and the difference between relevance and an explicit, verifiable constraint.
export const queryInstructions = [
  '分析问题在现场的含义。interpretation 格式 {want:"memory|date|outcome|report",cues:[{slot,values:["概念","同义表述"]}],restrict:[],list:false}。',
  '每个概念单独一项，cues 是软线索。动作、对象和近义词都不能作为必查键。仅在上下文支持时合并同义项。slot 可选 ' + slotNames.join('/') + '。',
  'want=outcome 询问实际执行结果，报告或计划不证明已完成。问日期时用 answerRole 指明要回答的时间字段，日期是未知答案，不是限制。list=true 表示枚举。',
  'restrict 只允许问题中明确且无歧义的限制。每项 quote 必须逐字取自问题。说话人或频道限定为 {field:"speaker|place",quote,values:["原文名称"]}。',
  '时间限制用 {field,quote,expr,op:"overlaps|before|after"}，field=' + timeRoles.join('/') + ' 或 asOf（回看当时已知版本）。发言日期用 spoken_at，计划日期用 target_time。',
  timeGrammar
].join('\n')

const strings = value => Array.isArray(value)
  ? [...new Set(value.filter(s=>typeof s==='string' && s.trim() && s.length<=300).map(normalizeSlot))].slice(0,8) : []

export function queryPlan(query,{queryAt,timeZone,interpretation}={}) {
  const input=interpretation ?? {}
  const plan={
    want:['date','outcome','report'].includes(input.want) ? input.want : 'memory',
    answerRole:timeRoles.includes(input.answerRole) ? input.answerRole : null,
    list:input.list===true, cues:[], fields:[], times:[], asOf:null, unresolved:false
  }
  const unique=new Set()
  for (const cue of Array.isArray(input.cues) ? input.cues.slice(0,24) : []) {
    const values=strings(cue?.values)
    if (!values.length || !slotNames.includes(cue.slot)) continue
    const key=JSON.stringify([cue.slot,[...values].sort()])
    if (!unique.has(key)) plan.cues.push({slot:cue.slot,values})
    unique.add(key)
  }
  if (input.restrict != null && (!Array.isArray(input.restrict) || input.restrict.length>12)) {
    plan.unresolved=true
    return plan
  }
  for (const item of input.restrict ?? []) {
    if (typeof item?.quote!=='string' || !item.quote.trim() || item.quote.length>300 || !query.includes(item.quote)) {
      plan.unresolved=true
      continue
    }
    if (item.field==='speaker' || item.field==='place') {
      const values=strings(item.values)
      if (values.length && values.every(value=>normalizeSlot(item.quote).includes(value))) plan.fields.push({slot:item.field,values})
      else plan.unresolved=true
      continue
    }
    const op=item.op ?? 'overlaps'
    if ((!timeRoles.includes(item.field) && item.field!=='asOf') || !['overlaps','before','after'].includes(op)) {
      plan.unresolved=true
      continue
    }
    let resolved
    try { resolved=resolveTime(item.expr,queryAt,timeZone) } catch {}
    if (resolved?.resolution!=='resolved' || !(resolved.startMs<resolved.endMs)) {
      plan.unresolved=true
      continue
    }
    if (item.field==='asOf') {
      if (plan.asOf!==null || op!=='overlaps' || resolved.startMs>queryAt) plan.unresolved=true
      else plan.asOf=Math.min(queryAt,resolved.endMs-1)
    } else plan.times.push({role:item.field,startMs:resolved.startMs,endMs:resolved.endMs,op})
  }
  return plan
}
