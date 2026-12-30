export const planning = p=>p.startsWith('角色私有决策。')
export const drafting = p=>p.startsWith('角色公开表达。')
export const reviewing = p=>p.startsWith('核验公开表达。')
export const understanding = p=>p.startsWith('角色理解现场。')
export const json = value=>({text:JSON.stringify(value)})
export const line = (p,key)=>JSON.parse(p.split('\n').find(l=>l.startsWith('{"'+key+'":')))
export function modelPlan(prompt,kind,updates={}) {
  const {intent,...changes}=updates
  const {defaultAudience,replyTargets}=line(prompt,'self')
  const {event}=line(prompt,'members')
  return json({...changes,intent:{kind,reason:'根据现场选择'+kind,expectation:'获得后续反馈',confidence:.6,effort:.3,
    ...(kind==='work' && {operation:'start'}),audience:defaultAudience,purpose:kind==='work'?'task':kind==='ask'?'clarify':'discuss',
    replyToId:replyTargets.some(t=>t.id===event.id)?event.id:null,...intent}})
}
export function expressionReply(primary,speech) {
  const part=value=>({topic:value.action?.title ?? '当前交流',skill:'交流',...value})
  return json({primary:part(primary),speech:speech && part(speech)})
}
export function modelReply(prompt,{kind,audience,text,action,used,updates}) {
  if (understanding(prompt)) return json({questions:[]})
  if (reviewing(prompt)) return json({valid:true})
  if (planning(prompt)) return modelPlan(prompt,kind,{...updates,intent:{...(audience && {audience}),...(action && {operation:action.kind,taskId:action.taskId,version:action.version}),...updates?.intent}})
  if (drafting(prompt)) return expressionReply({text,action,used:used?.map(r=>r.id ?? r)})
  throw Error('Unexpected model stage: '+prompt.slice(0,40))
}
