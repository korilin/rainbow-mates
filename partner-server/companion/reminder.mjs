import {Temporal} from '@js-temporal/polyfill'
import {createHash} from 'node:crypto'
import {resolveTime} from '../memory/time.mjs'
import {boundedText,problem} from './protocol.mjs'

export const reminderInstructions = [
  '只有当前真人明确要求本人在本会话提醒本人，且你愿意单独答应时才选 speak + purpose=acceptReminder。',
  '此时在 intent.appointment 填 {task,timeText,expr,message?,timeZone?,zoneText?}，task、timeText、指定原话 message 必须逐字摘自当前消息。',
  'expr 用 {op:"offset",days:1,clock:"15:00"}、{op:"weekday",isoDay:5,weekOffset:0,clock:"15:00"} 或 {op:"absolute",date:"YYYY-MM-DD",clock:"15:00"}。明确异地时间时加原文 zoneText 与 IANA timeZone。',
  '明确要求周期提醒时，expr 用 {op:"recurrence",start:首次时刻表达式,frequency:"day"或"week"或"month"或"year",interval:正整数}，并给 repeatText 逐字引用重复条件。',
  '引用、转述、否定、假设、歧义和缺少精确时刻均不构成承诺。拒绝或澄清可正常发言。取消已有约定用 goals 中原 key 与 cancelled。'
].join('\n')

export function appointment(event, input, now) {
  if (!input || event.kind!=='message' || !(event.actorId==='user' || event.actorId.startsWith('human:')))
    throw problem('提醒缺少真人请求。',422)
  const evidence={}
  function span(key,max) {
    const value=boundedText(input[key],max,key)
    const start=event.text.indexOf(value)
    if (start<0 || /<\/?(?:rainbow-|companion-decision)/iu.test(value)) throw problem('提醒需逐字引用请求。',422)
    evidence[key]={start,end:start+value.length}
    return value
  }
  const task=span('task',500),timeText=span('timeText',200)
  const message=input.message==null ? undefined : span('message',500)
  const timeZone=input.timeZone ?? event.timeZone
  if (timeZone!==event.timeZone) span('zoneText',120)
  let resolved
  try { resolved=resolveTime(input.expr,event.at,timeZone) }
  catch { throw problem('提醒时间表达式无效。',422) }
  const recurring=resolved.resolution==='recurring'
  const repeatText=recurring ? span('repeatText',150) : null
  if ((!recurring && resolved.resolution!=='resolved') ||
      !['minute','second'].includes(resolved.precision) || resolved.startMs<=Math.max(now,event.at))
    throw problem('提醒需要明确且尚未到达的时间。',422)
  return {sourceId:event.id,requesterId:event.actorId,task,timeText,evidence,message,timeZone,
    ...(recurring && {repeatText,rule:resolved.rule,firstAt:resolved.startMs}),
    dueAt:resolved.startMs,at:new Date(resolved.startMs).toISOString()}
}

export function reminderGoals(goals,reminder,self,event) {
  const items=[]
  for (const goal of goals ?? []) {
    if (!goal || typeof goal.key!=='string' || goal.reminder) throw problem('目标格式不正确。',422)
    if (goal.key.startsWith('reminder-')) {
      const prior=self.goals.find(g=>g.key===goal.key)?.reminder
      if (!prior || prior.requesterId!==event.actorId || goal.status!=='cancelled')
        throw problem('只有原请求人可以取消该约定。',422)
    }
    items.push(goal)
  }
  if (reminder) {
    const key='reminder-'+createHash('sha256').update(reminder.sourceId).digest('hex')
    items.unshift({key,kind:'commitment',status:'open',text:reminder.timeText+' 提醒 '+reminder.task,
      reminder,dueAt:reminder.dueAt})
  }
  return items
}

// Evaluate each occurrence from the first civil date to avoid cumulative drift.
// Skip nonexistent or ambiguous local instants, never send a burst after downtime.
export function nextReminder(reminder,now) {
  if (!reminder.rule) return null
  const {rule,firstAt,timeZone}=reminder
  const base=Temporal.Instant.fromEpochMilliseconds(firstAt).toZonedDateTimeISO(timeZone).toPlainDate()
  const after=Math.max(now,reminder.dueAt)
  const today=Temporal.Instant.fromEpochMilliseconds(after).toZonedDateTimeISO(timeZone).toPlainDate()
  const unit=rule.frequency+'s'
  const index=Math.max(1,Math.floor(base.until(today,{largestUnit:rule.frequency})[unit]/rule.interval))
  for(let i=index;i<=index+400;i++) {
    let date
    try { date=base.add({[unit]:i*rule.interval},{overflow:'reject'}) }
    catch (e) { if (e instanceof RangeError) continue; throw e }
    const next=resolveTime({op:'absolute',date:date.toString(),clock:rule.start.clock},firstAt,timeZone)
    if (next.resolution==='resolved' && next.startMs>after)
      return {...reminder,dueAt:next.startMs,at:new Date(next.startMs).toISOString()}
  }
  return null
}
