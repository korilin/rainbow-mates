import { canonicalDelivery,receiptText } from '../task-receipt.mjs'
import { messageText } from '../../shared/message-text.mjs'
const opening = '<companion-decision>'
export function hideCompanionDraft(value) {
  const text = String(value ?? '')
  const start = text.indexOf(opening)
  if (start >= 0) return text.slice(0, start).trimEnd()
  for (let length = Math.min(opening.length - 1, text.length); length > 0; length--) {
    if (text.endsWith(opening.slice(0, length))) return text.slice(0, -length).trimEnd()
  }
  return text
}

export const decisionInstructions = [
  '你有自己的经历、偏好和长期目标。先考虑是谁对谁说话、自己有什么兴趣或承诺。@ 可能在提问，也可能在抄送。',
  '普通观点可以只倾听。有充分依据时可直接与同伴讨论、提出自己的意见或调整本人任务。安静也可发生学习。按时间、发言人和来源区分亲历、别人的转述和自己的推断。',
  '可选 affect 表示效价 valence 与唤醒水平 arousal 的有界变化。可选 goals 为 [{key,kind,text,status,dueAt,expiresAt,followUpText}]。kind 为 interest/commitment/goal，status 为 open/done/cancelled。明确已有承诺时沿用它的 key。followUpText 描述待重新考虑的后续意图，时间用带时区 ISO 或毫秒数。',
  '在 audience 字段指定 group、当前谈话中的真人 ID 或同伴 ID。社会判断、个人目标与回忆留在私有策划材料中。'
].join('\n')

export function problem(message, status = 400) {
  return Object.assign(new Error(message), { status })
}
export function token(value, label, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/u.test(value)) throw problem(label + '无效。')
  return value
}
export function boundedText(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw problem(label + '无效。')
  return value.trim()
}
export function ids(value, label, max = 128) {
  if (!Array.isArray(value) || value.length > max) throw problem(label + '无效。')
  return [...new Set(value.map(id => token(id, label)))].sort()
}
export function canonicalEvent(input) {
  if (!input || !['group','direct'].includes(input.visibility) || !['message','outcome','task_state','task_receipt','heartbeat','channel_binding'].includes(input.kind)) throw problem('未知的角色观察格式。')
  const receipt=input.kind==='task_receipt' ? canonicalDelivery(input.receipt) : null
  if (receipt && (input.actorId!=='system' || input.text!==receiptText(receipt) || input.at!==receipt.at || input.visibility!=='direct')) throw problem('无效的服务端交付记录。')
  if (input.kind === 'channel_binding' && input.actorId !== 'system') throw problem('渠道观察必须来自服务端。')
  if (input.disclosure !== undefined && !['public','participants'].includes(input.disclosure)) throw problem('消息披露范围无效。')
  if ((input.sceneSourceId!==undefined && input.kind!=='heartbeat') || (input.replyToId!==undefined && input.kind!=='message'))
    throw problem('现场来源和公开引用与事件类型不符。')
  if (input.replyIntent!==undefined && (input.kind!=='message' || input.replyIntent!==(input.replyToId ? 'reply' : 'independent')))
    throw problem('公开引用与所选发言方式不符。')
  if (input.audienceSource !== undefined && (!input.audience || !['explicit','reply','channel'].includes(input.audienceSource))) throw problem('发言对象来源无效。')
  const observerIds = ids(input.observerIds, '观察者')
  const humanIds=input.humanIds && ids(input.humanIds,'在场真人')
  let membersAtSend
  if (input.kind==='message') {
    const actors=[...observerIds,...(humanIds ?? [])]
    const declared=input.membersAtSend
    if (declared!==undefined && (!Array.isArray(declared) || declared.length!==actors.length)) throw problem('发言现场成员与渠道不符。')
    const roster=new Map(declared?.map(person=>[person?.id,person]) ?? [])
    membersAtSend=actors.map(id=>{
      const kind=observerIds.includes(id)?'role':'human', person=roster.get(id)
      if (declared && person?.kind!==kind) throw problem('发言现场成员身份不符。')
      return {id,name:token(person?.name ?? (id===input.actorId ? input.actorName ?? id : id),'现场成员名称',100),kind}
    })
  }
  if (!observerIds.length || (input.visibility === 'direct' && observerIds.length !== 1)) throw problem('受众不匹配。')
  if (!Number.isSafeInteger(input.at) || input.at < 0) throw problem('观察时间无效。')
  const timeZone=input.timeZone ?? defaults.timeZone
  try { token(timeZone,'时区',100); new Intl.DateTimeFormat('en',{timeZone}) } catch { throw problem('消息时区无效。') }
  return { timeZone, clientId:token(input.clientId ?? 'partner','客户端'),
    actorName:token(input.actorName ?? input.actorId,'发言者名称'), spaceName:token(input.spaceName ?? input.spaceId,'空间名称'),
    id:token(input.id,'事件 ID'), spaceId:token(input.spaceId,'空间 ID'), visibility:input.visibility,
    kind:input.kind, actorId:token(input.actorId,'发言者'), text:messageText(input.text),
    ...(input.disclosure !== undefined ? {disclosure:input.disclosure} : {}),
    mentionIds:ids(input.mentionIds ?? [],'提及对象'), observerIds, at:input.at,
    ...(input.choiceEventId ? {choiceEventId:token(input.choiceEventId,'发起选择')} : {}),
    ...(input.audience ? {audience:token(input.audience,'发言对象')} : {}),
    ...(input.audienceSource ? {audienceSource:input.audienceSource} : {}),
    ...(['role','group','human'].includes(input.audienceKind) ? {audienceKind:input.audienceKind} : {}),
    ...(input.directPeerId ? {directPeerId:token(input.directPeerId,'私聊对方')} : {}),
    ...(humanIds && {humanIds}),
    ...(membersAtSend && {membersAtSend}),
    ...(receipt && {receipt,readers:ids(input.readers,'交付收件成员',256)}),
    ...(input.kind==='outcome' && input.outcome ? {outcome:canonicalOutcome(input.outcome)} : {}),
    ...(input.kind==='heartbeat' && input.sceneSourceId ? {sceneSourceId:token(input.sceneSourceId,'自主判断的现场来源')} : {}),
    ...(input.kind==='message' && input.replyIntent && {replyIntent:input.replyIntent}),
    ...(input.kind==='message' && input.replyToId ? {replyToId:token(input.replyToId,'引用消息')} : {}) }
}
function canonicalOutcome(value) {
  if (!['task','tool'].includes(value.domain) || !['success','failure'].includes(value.status)) throw problem('行动结果格式错误。')
  if (value.version !== undefined && (!Number.isSafeInteger(value.version) || value.version < 1)) throw problem('行动版本无效。')
  return {...(value.version !== undefined ? {version:value.version} : {}),
    ...(value.attemptId !== undefined ? {attemptId:token(value.attemptId,'行动尝试 ID')} : {}),
    ...(value.domain==='task' && value.attestation==='recipient_review' && {attestation:'recipient_review'}),
    domain:value.domain,status:value.status,actorId:token(value.actorId,'行动者'),
    evidenceId:token(value.evidenceId,'行动结果 ID'),choiceEventId:token(value.choiceEventId,'产生行动的决定')}
}
// Memory sources carry the message: prefix; decisions and receipt ledgers use the observed event ID.
export function observedSource(core, role, reference) {
  if (typeof reference !== 'string' || !reference) return null
  const direct = core.eventFor(role, reference)
  if (direct) return direct
  return reference.startsWith('message:') ? core.eventFor(role, reference.slice(8)) : null
}
export const sceneOf = e => ({eventId:e.id, spaceId:e.spaceId, visibility:e.visibility, actorId:e.actorId,
  mentionIds:e.mentionIds, observerIds:e.observerIds, directPeerId:e.directPeerId, humanIds:e.humanIds, audience:e.audience, disclosure:e.disclosure})
export const clamp = (n,min,max) => Math.max(min,Math.min(max,n))
export const limitOf = (n,initial,max) => Number.isSafeInteger(n) ? clamp(n,1,max) : initial
export function timeValue(v) {
  const n = typeof v === 'string' && /(?:Z|[+-]\d\d:\d\d)$/iu.test(v) ? Date.parse(v) : v
  return Number.isSafeInteger(n) && n >= 0 && n <= 8640000000000000 ? n : null
}
export const defaults = { selfDescription:'', principles:[], interests:[], longTermGoals:[], publicLongTermGoals:[], baselineValence:0,
  temperament:{sociability:0.5,openness:0.5,persistence:0.5},baselineArousal:0.35, initiativeEnabled:true, routineEnabled:false, quietStart:22, quietEnd:8, timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone }
export function patchIdentity(previous, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw problem('请输入角色档案。')
  if (patch.expectedVersion !== undefined && patch.expectedVersion !== previous.version) throw problem('档案已更新，请刷新。',409)
  const next={...previous}
  for (const [key,value] of Object.entries(patch)) {
    if (key === 'expectedVersion') continue
    if (!Object.hasOwn(defaults,key)) throw problem('未知档案字段。')
    if (key === 'selfDescription') {
      if (typeof value !== 'string' || value.length>8000) throw problem('自我描述过长。')
      next[key]=value.trim()
    } else if (['principles','interests','longTermGoals','publicLongTermGoals'].includes(key)) {
      if (!Array.isArray(value) || value.length>30) throw problem('档案列表过长。')
      next[key]=[...new Set(value.map(item=>boundedText(item,500,'档案条目')))]
    } else if (key === 'temperament') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem('个性倾向无效。')
      const patch = Object.entries(value)
      if (patch.some(([trait,n])=>!Object.hasOwn(defaults.temperament,trait) || !Number.isFinite(n) || n<0 || n>1)) throw problem('个性倾向范围为 0 至 1。')
      next.temperament={...defaults.temperament,...previous.temperament,...value}
    } else if (key === 'timeZone') {
      try { token(value,'时区',100); new Intl.DateTimeFormat('en',{timeZone:value}) } catch { throw problem('时区无效。') }
      next[key]=value
    } else if (key === 'initiativeEnabled' || key === 'routineEnabled') {
      if (typeof value !== 'boolean') throw problem('主动发言开关无效。')
      next[key]=value
    } else {
      const isHour=key.startsWith('quiet')
      if (!Number.isFinite(value) || (isHour && !Number.isInteger(value)) ||
        value < (key==='baselineValence' ? -1 : 0) || value > (isHour ? 23 : 1)) throw problem('角色数值无效。')
      next[key]=value
    }
  }
  if ((next.publicLongTermGoals ?? []).some(goal=>next.longTermGoals.includes(goal))) throw problem('同一长期目标须选定公开或私下其中一种范围。')
  return next
}
