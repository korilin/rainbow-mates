// A recipient may discuss the status of a delivery. Its work log and checkpoint
// remain a separate, private observation. Build this projection from ledger columns only.
import { createHash } from 'node:crypto'

const statuses = {
  unverified: ['submission', '已交付，等待验收', null],
  accepted: ['recipient_review', '收件人已验收通过', 'success'],
  rejected: ['recipient_review', '收件人已退回', 'failure'],
  done: ['execution_check', '执行器指定检查已通过', 'success'],
  error: ['execution_failure', '执行尝试失败', 'failure']
}
const identifier = /^[A-Za-z0-9_.:-]{1,128}$/u

export function deliveryStatus(state) {
  return Object.hasOwn(statuses,state) ? statuses[state] : null
}

function displayTitle(value, task) {
  // This is the user-facing title that was actually delivered. Never take a
  // title from a checkpoint, command, path, output body or generated summary.
  const title = typeof value === 'string' && value.trim()
  if (!title || title.length > 96 || !/^[\p{L}\p{N} _（）()·-]+$/u.test(title)
    || /(?:^|\s)(?:cd|ls|pwd|cat|echo|bash|sh|zsh|node|npm|git|curl|python3?|sudo|rm)(?:\s|$)/iu.test(title)) return '任务 ' + task.slice(0,12)
  return title
}

export function receiptText(receipt) {
  const [origin,label] = deliveryStatus(receipt.state)
  return '任务「' + receipt.title + '」，第' + receipt.version + '版。' + label + '。' +
    (origin==='recipient_review' ? '验收人 ' + receipt.reviewer + '。' : '') +
    '回执时间 ' + new Date(receipt.at).toISOString() + '。任务编号 ' + receipt.taskId + '，第' + receipt.attemptNumber + '次尝试 ' + receipt.attemptId + '。'
}

export function canonicalDelivery(raw) {
  const rule=deliveryStatus(raw?.state)
  if (!rule || !Number.isSafeInteger(raw.attemptNumber) || raw.attemptNumber<1 || ![raw.taskId,raw.attemptId,raw.deliveryId].every(v=>typeof v==='string' && identifier.test(v))
    || !Number.isSafeInteger(raw.version) || raw.version<1 || !Number.isSafeInteger(raw.at) || raw.at<0
    || rule[0]==='recipient_review' && (typeof raw.reviewer!=='string' || !identifier.test(raw.reviewer))) throw new Error('交付回执字段无效。')
  return {taskId:raw.taskId, version:raw.version, attemptId:raw.attemptId, attemptNumber:raw.attemptNumber, deliveryId:raw.deliveryId,
    title:displayTitle(raw.title,raw.taskId), at:raw.at, state:raw.state, origin:rule[0],
    ...(rule[0]==='recipient_review' && {reviewer:raw.reviewer})}
}

export function recordDeliveryReceipt(channels, row, attempt, title) {
  if (!deliveryStatus(attempt?.status)) return
  const {core}=channels
  const delivery=core.one(`SELECT d.*,m.envelope FROM task_delivery d JOIN channel_message m ON m.id=d.message
    WHERE d.task=? AND d.version=? AND d.attempt=?`,row.id,attempt.version,attempt.attemptId)
  if (!delivery) return
  const review=['accepted','rejected'].includes(attempt.status)
  if (attempt.status !== (review ? delivery.verdict : delivery.verification)) return
  const message=JSON.parse(delivery.envelope)
  const original=[...message.humanIds,...message.channel.members]
  const scenes=core.rows('SELECT audience_origin FROM task_choice WHERE task=? AND version<=? ORDER BY version',row.id,attempt.version)
    .map(({audience_origin})=>channels.origin(audience_origin))
  const readers=original.filter(id=>scenes.every(s=>s.humanIds.includes(id) || s.channel.members.includes(id) && Boolean(core.eventFor(id,s.anchorId))))
  const {attemptNumber}=core.one(`SELECT count(*) AS attemptNumber FROM task_attempt
    WHERE task=? AND version=? AND rowid<=(SELECT rowid FROM task_attempt WHERE task=? AND version=? AND attempt=?)`,
    row.id,attempt.version,row.id,attempt.version,attempt.attemptId)
  const receipt=canonicalDelivery({attemptNumber,taskId:row.id,version:attempt.version,attemptId:attempt.attemptId,deliveryId:delivery.message,
    title,at:review?delivery.reviewed:message.at,state:attempt.status,reviewer:delivery.reviewer})
  const id=createHash('sha256').update(JSON.stringify(['delivery-receipt',row.id,receipt.version,receipt.attemptId,receipt.state])).digest('hex')
  const payload={id,kind:'task_receipt',actorId:'system',actorName:'交付登记处',spaceId:'delivery:'+row.id,spaceName:'任务交付记录',
    visibility:'direct',observerIds:[row.role],mentionIds:[],at:receipt.at,timeZone:message.timeZone,receipt,readers,text:receiptText(receipt)}
  core.run('INSERT OR IGNORE INTO channel_effect(id,role,payload) VALUES(?,?,?)',id,row.role,JSON.stringify(payload))
}
