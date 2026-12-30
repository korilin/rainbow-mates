// Public wording comes from the original request whose goal is due. The
// requester's participant ID is independent of anyone later joining the room.
export function witnessedReminder(goal,source) {
  const r=goal?.reminder
  if (!r || source?.kind!=='message' || r.sourceId!==source.id || r.requesterId!==source.actorId ||
      typeof r.task!=='string' || !r.task.trim() || !source.text.includes(r.task) ||
      r.message!=null && (typeof r.message!=='string' || !r.message.trim() || !source.text.includes(r.message))) return
  return {sourceId:r.sourceId,requesterId:r.requesterId,task:r.task,...(r.message && {message:r.message})}
}

export const reminderWords=r=>r.message ?? '到约定的时间了，记得'+r.task+'。'

const spokenPart=text=>text.trim().replace(/[。！.!]+$/u,'').trim()
export function reminderDelivered(reminder,published) {
  if (!reminder || !published || !(published.humanIds.includes(reminder.requesterId) || published.channel.members.includes(reminder.requesterId)) ||
      !['group',reminder.requesterId].includes(published.audience)) return false
  const text=published.text.trim()
  if (text===reminderWords(reminder)) return true
  const clauses=text.split(/[，,。.!！；;\n]/u).map(s=>s.trim())
  if (reminder.message) return spokenPart(text)===spokenPart(reminder.message)
  return clauses.some(clause=>clause.includes(reminder.task) &&
    /^(?:(?:现在|现在是时候|时间到了|到时间了|已经)?(?:该|要记得|记得|别忘(?:了|记)?|请(?:记得)?|提醒你|可以)|到了?你)/u.test(clause) &&
    !/提醒(?:我|你)(?:的事|这件事)|[？?]|稍后|一会儿|等会|待会|到时候|下次/u.test(clause))
}
