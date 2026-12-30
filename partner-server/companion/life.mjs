import { createHash } from 'node:crypto'
import { witnessedReminder, reminderDelivered } from './due-reminder.mjs'
import { quiet } from './core.mjs'
import { timeValue } from './protocol.mjs'
import { parseChatAction } from '../chat-action.mjs'

const minute = 60000
const day = 1440 * minute
const later = (when, now) => Math.max(now + 5 * minute, Math.min(timeValue(when) ?? now + 60 * minute, now + day))
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const included = (current, previous) => current.every(id => previous.includes(id))
const kinds = new Set(['speak','ask','listen','reflect','defer','work'])
const outward = new Set(['speak','ask','work'])
const lease = 90000

// Scheduling claims, the next heartbeat, and its observable effect survive a process restart.
export class LifeScheduler {
  constructor(channels) {
    this.channels = channels
    this.service = channels.service
    this.core = channels.core
    this.clock = this.service.clock
    this.active = new Map()
    this.core.db.exec(`
      CREATE TABLE IF NOT EXISTS life_clock(role TEXT PRIMARY KEY,next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS life_wake(
        id TEXT PRIMARY KEY, role TEXT NOT NULL, at INTEGER NOT NULL, due INTEGER NOT NULL,
        action_id TEXT, source TEXT, snapshot TEXT, draft TEXT, memory_pending INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
        lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, finished INTEGER, result TEXT, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS life_ready ON life_wake(state,due,lease_until);
      CREATE INDEX IF NOT EXISTS life_role ON life_wake(role,finished);
    `)
  }

  awake(role,now) {
    const identity=this.core.identity(role)
    return identity.initiativeEnabled && !quiet(identity,now)
  }

  enroll(now) {
    const roles = this.service.roles().filter(role => role.model && this.awake(role.id,now))
    const routine=roles.filter(role=>this.core.identity(role.id).routineEnabled)
    for (const { id } of routine) {
      // Stagger first pulses. Starting a server alone does not open a conversation.
      const jitter = parseInt(hash(id).slice(0,4),16) % (10 * minute)
      this.core.run('INSERT OR IGNORE INTO life_clock VALUES(?,?)', id, now + 30 * minute + jitter)
    }
    const roleIds = roles.map(role => role.id)

    for (const row of this.core.rows('SELECT * FROM life_clock WHERE next_at<=? AND role IN (SELECT value FROM json_each(?)) ORDER BY next_at,role LIMIT 24',
      now, JSON.stringify(routine.map(role=>role.id)))) {
      this.core.transaction(() => {
        const pending = this.core.one("SELECT id FROM life_wake WHERE role=? AND action_id IS NULL AND state='waiting'",row.role)
        if (!pending) this.enqueue(row.role, row.next_at)
        this.core.run('UPDATE life_clock SET next_at=? WHERE role=? AND next_at=?', now + 60 * minute,row.role,row.next_at)
      })
    }
    // Being unable to speak changes the outcome of reflection, not whether a commitment becomes due.
    this.core.run("UPDATE action SET status='expired',finished_at=? WHERE status='pending' AND expires_at<=?",now,now)
    const due=this.core.rows(`WITH scheduled AS (
      SELECT a.id,a.role AS roleId,a.due_at AS dueAt,anchor.event_id AS anchorId,
        row_number() OVER(PARTITION BY a.role ORDER BY a.due_at,a.rowid) AS priority FROM action a
      LEFT JOIN action_anchor anchor ON anchor.action_id=a.id
      WHERE a.status='pending' AND a.due_at<=? AND a.role IN (SELECT value FROM json_each(?))
        AND NOT EXISTS(SELECT 1 FROM life_wake w WHERE w.action_id=a.id AND w.state='waiting'))
      SELECT * FROM scheduled WHERE priority=1 ORDER BY dueAt,roleId LIMIT 32`,now,JSON.stringify(roleIds))
    for (const action of due) {
      const last=this.core.one('SELECT finished FROM life_wake WHERE action_id=? ORDER BY rowid DESC LIMIT 1',action.id)
      this.enqueue(action.roleId,action.dueAt,action,last?.finished)
    }
    // Returning from sleep can make both a heartbeat and a promise due. Let the
    // role decide once with the promise's actual delivery receipt attached.
    const replaced=this.core.rows(`UPDATE life_wake AS w SET state='done',result='superseded',
      reason='本次例行检查由到期承诺的唤醒接替。',finished=?,draft=NULL,lease=NULL,lease_until=0
      WHERE state='waiting' AND action_id IS NULL AND EXISTS(
        SELECT 1 FROM action a WHERE a.role=w.role AND a.status='pending' AND a.due_at<=? AND a.expires_at>?)
      RETURNING id,role`,now,now,now)
    this.abortWakes(replaced)
  }

  enqueue(role, at, action, prior) {
    const id = 'wake-' + hash(role, action?.id ?? 'rhythm', at, prior ?? 0)
    this.core.run("INSERT OR IGNORE INTO life_wake(id,role,at,due,action_id,source,state) VALUES(?,?,?,?,?,?,'waiting')",
      id,role,at,this.clock(),action?.id ?? null,action?.anchorId ?? null)
  }

  retire(channelIds) {
    const now=this.clock()
    // Only an accepted reminder carries an original request that fixes its delivery room.
    const cancelled=this.core.rows(`UPDATE action SET status='cancelled',finished_at=?,reason='提醒未送达，原会话已删除。'
      WHERE status='pending' AND id IN (
        SELECT a.id FROM action a JOIN entry g ON g.role=a.role AND g.type='goal' AND g.key=a.goal_key AND g.subject=a.role AND g.event_id=a.event_id
        JOIN event request ON request.id=json_extract(g.body,'$.reminder.sourceId')
        WHERE a.status='pending' AND request.space_id IN (SELECT value FROM json_each(?))) RETURNING id,role`,now,channelIds)
    const actionIds=JSON.stringify(cancelled.map(row=>row.id))
    // The original goal entry remains a record of what the role agreed to at the time.
    this.core.run(`INSERT OR IGNORE INTO reminder_retirement(goal_entry,at)
      SELECT g.seq,? FROM action a JOIN entry g ON g.role=a.role AND g.type='goal' AND g.key=a.goal_key AND g.subject=a.role AND g.event_id=a.event_id
      WHERE a.id IN (SELECT value FROM json_each(?))`,now,actionIds)
    for (const role of new Set(cancelled.map(row=>row.role))) this.core.bump(role)
    // Other personal intentions can still be reconsidered privately on a later wake.
    return this.core.rows(`UPDATE life_wake SET state='done',result='cancelled',reason='目标会话已删除。',finished=?,
      draft=NULL,lease=NULL,lease_until=0 WHERE state='waiting' AND
      (json_extract(snapshot,'$.spaceId') IN (SELECT value FROM json_each(?))
       OR action_id IN (SELECT value FROM json_each(?))) RETURNING id,role`,now,channelIds,actionIds)
  }

  abortWakes(wakes) {
    for (const {id,role} of wakes) {
      const active=this.active.get(role)
      if (active?.id===id) active.controller.abort()
    }
  }

  channelObservation(role, source) {
    const frame = payload => {
      const event=JSON.parse(payload)
      return {event,channel:this.channels.channel(event.spaceId)}
    }
    if (source) {
      const row=this.core.one(`SELECT e.payload FROM observation o JOIN event e ON e.id=o.event_id
        JOIN channel_registration r ON r.channel=e.space_id WHERE o.role=? AND e.id=?`,role,source)
      return row ? frame(row.payload) : null
    }
    // Select the latest observed scene in each room and prefer one that currently permits contact.
    const rows=this.core.rows(`WITH scenes AS (
      SELECT e.payload,e.kind,e.at,o.seq,row_number() OVER(PARTITION BY c.id ORDER BY (e.kind='message') DESC,e.at DESC,o.seq DESC) AS rank
      FROM observation o JOIN event e ON e.id=o.event_id JOIN channel c ON c.id=e.space_id
      JOIN channel_registration r ON r.channel=c.id JOIN channel_origin binding ON binding.id=r.origin
      WHERE o.role=? AND e.at<=? AND (e.kind='message' AND e.actor<>o.role AND e.at>=binding.at OR e.id=r.origin)
        AND EXISTS(SELECT 1 FROM json_each(c.config,'$.members') WHERE value=?))
      SELECT payload FROM scenes WHERE rank=1 ORDER BY (kind='message') DESC,at DESC,seq DESC`,role,this.clock(),role)
    const candidates=rows.map(row=>frame(row.payload))
    return candidates.find(candidate=>this.allowed(role,candidate)) ?? candidates[0] ?? null
  }

  allowed(role, frame) {
    if (!frame?.channel) return false
    const {event,channel} = frame
    const who = this.core.identity(role)
    if (!who.initiativeEnabled || quiet(who,this.clock()) || channel.quiet || !channel.members.includes(role)) return false
    if (event.kind==='channel_binding' && this.registrationId(channel.id)!==event.id) return false
    if (!included(channel.members,event.observerIds) || (event.disclosure ?? 'public')!==channel.disclosure) return false
    if (channel.visibility==='group') {
      if (channel.members.length===1 && channel.humanIds.length===0) return false
    }
    if (channel.visibility === 'direct') return Boolean(event.directPeerId && channel.directPeerId===event.directPeerId &&
      channel.humanIds.length===1 && channel.humanIds[0]===event.directPeerId && event.humanIds?.length===1 && event.humanIds[0]===event.directPeerId)
    return included(channel.humanIds, event.humanIds ?? [])
  }

  registrationId(channelId) {
    return this.core.one('SELECT origin FROM channel_registration WHERE channel=?',channelId)?.origin
  }

  context(row) {
    const now = this.clock()
    if (!this.service.roles().some(role=>role.id===row.role && role.model)) return null
    if (!this.awake(row.role,now) || !row.action_id && !this.core.identity(row.role).routineEnabled) return null
    if (!row.action_id && this.core.one("SELECT 1 FROM action WHERE role=? AND status='pending' AND due_at<=? AND expires_at>?",row.role,now,now)) return null
    const original=row.action_id && !row.source ? null : this.channelObservation(row.role,row.source)
    const action=row.action_id && this.core.one('SELECT * FROM action WHERE id=?',row.action_id)
    const goal=action && this.core.current(row.role,'goal',action.goal_key,row.role)
    if (row.action_id && (!action || action.status!=='pending' || action.expires_at<=now || goal?.status!=='open')) return null
    const reminder=witnessedReminder(goal,original?.event)
    const canContact=this.allowed(row.role,original) && (!goal?.reminder || Boolean(reminder &&
      (original.channel.members.includes(reminder.requesterId) || original.channel.humanIds.includes(reminder.requesterId))))
    // A commitment can still be privately considered when its intended
    // recipient is gone or the original evidence cannot be shared.
    const frame=row.action_id && !canContact ? null : original
    const {event,channel}=frame ?? {}
    const spaceId = channel?.id ?? 'self:'+row.role
    const latest = this.core.one(`SELECT max(o.seq) AS seq FROM observation o JOIN event e ON e.id=o.event_id
      WHERE o.role=? AND e.space_id=? AND e.kind='message'`,row.role,spaceId).seq
    return {
      id:row.id, at:now, scheduledAt:row.at, roleId:row.role, timeZone:channel?.timeZone ?? this.core.identity(row.role).timeZone,
      spaceId, spaceName:channel?.spaceName ?? '独处', visibility:channel?.visibility ?? 'direct', observerIds:channel?.members ?? [row.role],
      disclosure:channel?.disclosure, directPeerId:event?.directPeerId, humanIds:channel?.humanIds ?? [], sourceId:event?.id, sourceKind:event?.kind==='channel_binding'?'binding':event?.kind, actionId:row.action_id ?? undefined,
      channelRules:channel?.template, goal:goal || undefined,...(canContact && reminder && {reminder}), reason:action ? '承诺已到复核时间' : '日常自主检查', canPublish:canContact, canWork:canContact, canReply:canContact,
      recent:channel ? this.core.history(row.role,channel.id,6).map(({id,actorId,at,text})=>({id,actorId,at,text:text.slice(0,600)})) : [],
      tasks:channel ? this.core.rows("SELECT id,version,status,json_extract(config,'$.title') AS title FROM channel_task WHERE role=? AND channel=? AND json_extract(config,'$.writeAccess')=0 AND status IN ('queued','running','interrupted') ORDER BY rowid DESC",row.role,channel.id).filter(row=>this.channels.taskAudience(row,channel)) : [],
      audienceVersion:channel ? this.registrationId(channel.id) : '',
      goalVersion:action ? goal.eventId : this.core.one("SELECT max(seq) AS seq FROM entry WHERE role=? AND type='goal'",row.role).seq,
      actionDue:action?.due_at,observationSeq:latest
    }
  }

  pump() {
    if (this.closed) return
    const now = this.clock()
    this.enroll(now)
    // The enacted choice is already durable in social.sqlite. A separate
    // acknowledgement permits idempotent recovery of memory-use receipts.
    for (const row of this.core.rows("SELECT id,role FROM life_wake WHERE memory_pending=1 AND due<=? LIMIT 32",now)) {
      try {
        this.service.deliberation.committed(row.role,row.id,true)
        this.core.run('UPDATE life_wake SET memory_pending=0 WHERE id=?',row.id)
      } catch (error) {
        this.core.run('UPDATE life_wake SET due=? WHERE id=?',now+minute,row.id)
        this.service.memory.issue('context',error)
      }
    }
    this.core.run("UPDATE life_wake SET lease_until=? WHERE lease=? AND state='waiting' AND lease_until>?",
      now+lease,this.channels.worker,now)
    const enabled=this.service.roles().filter(r=>r.model && !this.service.waitingWorker?.(r.id) && this.awake(r.id,now))
    if (!enabled.length) return
    const rows = this.core.rows(`SELECT * FROM life_wake w WHERE state='waiting' AND due<=? AND lease_until<=?
      AND NOT EXISTS(SELECT 1 FROM life_wake held WHERE held.role=w.role AND held.lease_until>?)
      AND role IN (SELECT value FROM json_each(?))
      AND (action_id IS NOT NULL OR role IN (SELECT value FROM json_each(?)))
      ORDER BY due,at,id LIMIT 32`, now,now,now,JSON.stringify(enabled.map(r=>r.id)),
      JSON.stringify(enabled.filter(r=>this.core.identity(r.id).routineEnabled).map(r=>r.id)))
    for (const row of rows) {
      if (this.active.size>=2) break
      if (this.active.has(row.role) || this.channels.active.has('chat:'+row.role)) continue
      if (!this.core.run(`UPDATE life_wake SET lease=?,lease_until=? WHERE id=? AND state='waiting' AND lease_until<=?
        AND NOT EXISTS(SELECT 1 FROM life_wake WHERE role=? AND lease_until>?)`, this.channels.worker,now+lease,row.id,now,row.role,now).changes) continue
      const controller = new AbortController()
      this.active.set(row.role,{id:row.id,controller})
      void this.evaluate(row,controller).catch(error => {
        if (this.closed || controller.signal.aborted) return
        if (error.code==='WAITING_WORKER') {
          this.core.run("UPDATE life_wake SET lease=NULL,lease_until=0,due=? WHERE id=? AND state='waiting' AND lease=?",this.clock()+1000,row.id,this.channels.worker)
          return
        }
        const attempts=row.tries+1
        const exhausted=attempts>=2 || ['INFERENCE_STOPPED','INFERENCE_UNCERTAIN'].includes(error.code)
        this.core.transaction(()=>{
          const updated=this.core.run(`UPDATE life_wake SET state=?,tries=?,due=?,reason=?,finished=?,lease=NULL,lease_until=0 WHERE id=? AND state='waiting' AND lease=? AND lease_until>?`,
            exhausted?'failed':'waiting',attempts,this.clock()+Math.min(60*minute,minute*2**attempts),String(error.message).slice(0,400),
            exhausted?this.clock():null,row.id,this.channels.worker,this.clock())
          if (updated.changes && exhausted && row.action_id) this.core.run("UPDATE action SET status='failed',finished_at=? WHERE id=? AND status='pending' AND due_at=?",this.clock(),row.action_id,row.at)
        })
      }).finally(()=>{this.active.delete(row.role);this.channels.kick()})
    }
  }

  async evaluate(row, controller) {
    const live=this.context(row)
    const wake=row.snapshot ? JSON.parse(row.snapshot) : live
    if (wake && !row.snapshot) this.core.run('UPDATE life_wake SET snapshot=? WHERE id=? AND lease=?',JSON.stringify(wake),row.id,this.channels.worker)
    const held=()=>!this.closed && !controller.signal.aborted && Boolean(this.core.one(
      "SELECT 1 FROM life_wake WHERE id=? AND state='waiting' AND lease=? AND lease_until>?",row.id,this.channels.worker,this.clock()))
    const matches=current=>Boolean(current && wake && wake.spaceId===current.spaceId && wake.sourceId===current.sourceId &&
      wake.observationSeq===current.observationSeq && wake.audienceVersion===current.audienceVersion &&
      wake.goalVersion===current.goalVersion && wake.actionDue===current.actionDue && wake.canPublish===current.canPublish)
    const receipt={
      draft:row.draft && JSON.parse(row.draft),
      commitment:row.action_id && wake && {id:row.action_id,key:wake.goal.key,anchor:row.source,reminder:wake.goal.reminder},
      isCurrent:()=>held() && matches(this.context(row)),
      prepare:draft=>{
        if (!receipt.isCurrent()) return false
        this.core.run('UPDATE life_wake SET draft=? WHERE id=?',JSON.stringify(draft),row.id)
        return true
      },
      enact:response=>this.enact(row,wake,response)
    }
    if (matches(live)) {
      try { await this.service.deliberateWake(row.role,{...wake,signal:controller.signal},receipt) }
      catch (error) {
        if (!held()) return
        if (matches(this.context(row))) throw error
      }
    }
    // A successful decision already settled the wake under the same transaction.
    // A different source, cancelled goal, lost permission or expired lease cannot
    // publish a prepared choice. Leave unrelated or replacement actions untouched.
    if (!held()) return
    this.core.transaction(()=>{
      if (!held()) return
      const current=this.context(row)
      if (matches(current)) throw new Error('本次自主判断尚未提交。')
      this.finish(row,current?'defer':'cancelled',current?'判断期间现场或承诺已变化。':'承诺已取消或过期。',null,false)
    })
  }

  enact(row,wake,response) {
    if (!kinds.has(response?.kind)) throw new Error('角色的自主判断没有可识别的选择。')
    let result=response.kind
    let reason=String(response.reason ?? '').slice(0,400)
    if (outward.has(result)) {
      if (wake.canPublish) {
        result=this.publish(row,wake,response) || 'defer'
        if (result==='defer') reason='选定事项的当前版本或权限已变化。'
        else if (response.kind==='work' && result!=='work') reason='工作未获准，仅送达了独立发言。'
      } else {
        result='defer'
        reason='当前渠道或主动联系设置不允许对外行动。'
        if (response.kind==='work' && wake.sourceId) this.channels.rejectWork(
          {role:row.role,choiceEventId:row.id},this.channels.origin(wake.sourceId),reason)
      }
    }
    let unfinished=response.kind==='work' && result!=='work'
    if (wake.goal?.reminder) {
      // An accepted task or a greeting does not establish that the requester
      // received this reminder. Inspect the actual published envelope.
      const message=outward.has(result) && this.channels.origin(hash(wake.spaceId,row.id))
      unfinished=!(message?.origin==='role' && message.actorId===row.role && message.choiceEventId===row.id &&
        reminderDelivered(wake.reminder,message))
      if (unfinished && outward.has(result)) reason+=' 约定的提醒尚未送达。'
    }
    return this.finish(row,result,reason,response.nextAt,unfinished)
  }

  finish(row,result,reason,nextAt,unfinished) {
    const now=this.clock(), retry=result==='defer' || unfinished, completed=outward.has(result) && !unfinished
    if (row.action_id) {
      if (retry) this.core.run("UPDATE action SET due_at=? WHERE id=? AND status='pending' AND due_at=?",later(nextAt,now),row.action_id,row.at)
      else this.core.run("UPDATE action SET status=?,finished_at=? WHERE id=? AND status='pending' AND due_at=?",
        completed?'delivered':'cancelled',now,row.action_id,row.at)
    } else this.core.run('UPDATE life_clock SET next_at=? WHERE role=?',later(nextAt,now),row.role)
    this.core.run("UPDATE life_wake SET state='done',draft=NULL,memory_pending=?,due=?,result=?,reason=?,finished=?,lease=NULL,lease_until=0 WHERE id=?",
      this.service.memory && outward.has(result)?1:0,now,result,reason,now,row.id)
    return {completed,retry}
  }

  publish(row,wake,response) {
    const original=this.channels.origin(wake.sourceId)
    if (!original) return false
    const choice = { ...response }
    if (choice.kind==='work') {
      const {action}=parseChatAction('<rainbow-action>'+JSON.stringify(choice.action)+'</rainbow-action>')
      choice.action = action
    }
    const speech = choice.kind === 'work' ? choice.speech : choice
    if (speech && (typeof speech.text !== 'string' || !speech.text.trim() || speech.text.length > 64000))
      throw new Error('缺少有效的主动发言正文。')
    return this.channels.publishChoice({
      role:row.role, message:wake.sourceId, audienceOrigin:wake.audienceVersion, choiceEventId:row.id, independentRoot:row.action_id ? undefined : row.id
    }, original, choice, row.id)
  }

  close() {
    this.closed=true
    for (const {controller} of this.active.values()) controller.abort()
    if (!this.service.closed) this.core.run("UPDATE life_wake SET lease=NULL,lease_until=0 WHERE lease=?",this.channels.worker)
  }
}
