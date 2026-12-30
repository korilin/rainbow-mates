import { normalizeSlot } from './event.mjs'

// The full checkpoint remains attached to this version and attempt in the task ledger.
// Preserve the outer fields and complete JSON values, including when its report exceeds the observation budget.
const limit = 16_000
export function taskObservationText(observation) {
  const full = JSON.stringify(observation)
  if (full.length <= limit) return full
  const {checkpoint, error, ...event} = observation
  if (checkpoint) {
    const {schemaVersion,version,revision,attemptId,at,outcome} = checkpoint
    event.checkpoint = {schemaVersion,version,revision,attemptId,at,outcome}
    event.checkpointExcerpt = true
  } else if (checkpoint === null) event.checkpoint = null
  if (error !== undefined) event.error = error
  if (JSON.stringify(event).length > limit && typeof error === 'string') {
    event.errorExcerpt = true
    let lo=0, hi=error.length
    while (lo<hi) {
      const mid=Math.ceil((lo+hi)/2)
      event.error=error.slice(0,mid)
      if (JSON.stringify(event).length<=limit) lo=mid
      else hi=mid-1
    }
    event.error=error.slice(0,lo).replace(/[\uD800-\uDBFF]$/u,'')
  }
  if (JSON.stringify(event).length > limit) throw new Error('任务执行器状态的必要字段超过观察预算。')
  if (checkpoint) {
    let omitted=false
    for (const [key,value] of Object.entries(checkpoint)) {
      if (Object.hasOwn(event.checkpoint,key)) continue
      event.checkpoint[key]=value
      if (JSON.stringify(event).length>limit) {
        delete event.checkpoint[key]
        omitted=true
      }
    }
    if (!omitted) delete event.checkpointExcerpt
  }
  return JSON.stringify(event)
}

const labels = new Map(Object.entries({
  queued:'已排队', running:'执行中', unverified:'已提交，待核实', superseded:'该次执行已被新版本取代',
  interrupted:'执行已中断', stopped:'已停止', accepted:'收件人已通过交付', rejected:'收件人已退回交付',
  done:'指定检查已通过', error:'执行失败'
}))

// Match the server's private executor observation, never a message with a JSON-looking body.
export function taskObservationSource(source) {
  const space = source?.space_id ?? source?.spaceId
  return ['task_state','task'].includes(source?.kind) && source.speaker==='system' && /^task:[a-f0-9]{64}$/u.test(space)
}

function observationHeader(root) {
  try { return JSON.parse(root.body) } catch {
    throw new Error('任务执行器的观察缺少可核对的完整状态字段。')
  }
}

export function taskObservationOperation(root) {
  const data = observationHeader(root)
  const label = labels.get(data?.status)
  const receipt = root.kind === 'task'
  const expected = {done:'success',error:'failure'}[data?.status]
  if (!label || root.scope !== root.space_id || data.task!==root.space_name || !Number.isSafeInteger(data.version) || data.version<1
    || data.attemptId!==undefined && (typeof data.attemptId!=='string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(data.attemptId))
    || (receipt ? !expected || root.receipt_status!==expected : Boolean(expected))) {
    throw new Error('任务执行器的观察与任务范围、版本或结果回执不符。')
  }

  const citation = (key) => JSON.stringify({[key]:data[key]}).slice(1,-1)
  const slot = (name,value,key) => ({slot:name,rawValue:value,normalizedValue:normalizeSlot(value),source:root,
    quote:citation(key),derivation:'direct'})
  const slots = [slot('object',data.task,'task'),slot('version',String(data.version),'version'),slot('status',data.status,'status')]
  if (data.attemptId) slots.push(slot('condition',data.attemptId,'attemptId'))
  for (const field of slots) if (!root.body.includes(field.quote)) throw new Error('任务执行器的观察缺少字段原文。')
  const iso = new Date(root.at).toISOString()
  const time = {role:'spoken_at',rawText:iso,timezone:root.timezone,anchorSource:root.seq,startMs:root.at,endMs:root.at+1,
    precision:'instant',resolution:'resolved',source:root,quote:iso,derivation:'metadata'}
  return {op:'add',targets:[],sources:[root],root,eventIndex:0,kind:receipt?'result':'state',
    body:'任务「'+data.task+'」第'+data.version+'版，'+label+'（'+data.status+'）。',
    factKey:'task_status',subject:root.scope,scope:root.scope,cardinality:'multiple',evidence:receipt?'task':'task_state',
    validUntil:null,importance:7,complexity:1,aliases:['任务状态','执行记录',label],slots,times:[time,{...time,role:'occurred_at'}],
    passage:{start:0,end:root.body.length},claim:receipt ? {source:root,basis:'verified_receipt',quote:citation('status')} : null}
}
