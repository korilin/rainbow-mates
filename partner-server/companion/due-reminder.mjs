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

export function reminderDelivered(reminder,published) {
  if (!reminder || !published || !(published.humanIds.includes(reminder.requesterId) || published.channel.members.includes(reminder.requesterId)) ||
      !['group',reminder.requesterId].includes(published.audience)) return false
  return published.text.trim()===reminderWords(reminder)
}
