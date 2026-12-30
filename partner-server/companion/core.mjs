import { nextReminder } from './reminder.mjs'
import { readMind, setupAppraisal } from './appraisal.mjs'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { canonicalEvent, decisionInstructions, defaults, ids, limitOf, patchIdentity, problem, sceneOf, timeValue, token } from './protocol.mjs'

import { mayExpress, relationshipView, setupSocial, socialInstructions, updateRelationship, updateSelfStory } from './social.mjs'

export { hideCompanionDraft } from './protocol.mjs'
const hour = 3600000
const day = 24 * hour
function distinctUpdates(input,max,fields) {
  if (!Array.isArray(input)) return []
  const rows = new Map()
  for (const item of input.slice(0,max)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    rows.set(JSON.stringify(fields.map(key=>pick(item[key],key==='subject'?160:120))),item)
  }
  return rows.values()
}
const pick = (v,max=600) => typeof v==='string' ? v.trim().slice(0,max) : ''
const eventFrom = row => row ? JSON.parse(row.payload) : null
const audience = e => e.visibility === 'direct' ? e.actorId : 'group'

function publicEntry(row) {
  return {...JSON.parse(row.body),...(row.retired_at!=null && {status:'cancelled',statusAt:row.retired_at}),eventId:row.event_id,at:row.at,sourceIds:JSON.parse(row.sources),
    visibility:row.visibility,spaceId:row.space_id}
}
export function quiet(identity,ts) {
  if (identity.quietStart===identity.quietEnd) return false
  const h = Number(new Intl.DateTimeFormat('en-GB',{hour:'2-digit',hourCycle:'h23',timeZone:identity.timeZone}).format(ts))
  return identity.quietStart<identity.quietEnd ? h>=identity.quietStart && h<identity.quietEnd : h>=identity.quietStart || h<identity.quietEnd
}
function normalizeScene(scene,roleId) {
  if (!scene || !['direct','group'].includes(scene.visibility)) throw problem('缺少可见范围。')
  const observerIds = ids(scene.observerIds,'观察者')
  if (!observerIds.includes(roleId) || (scene.visibility==='direct' && observerIds.length!==1)) throw problem('角色不在本次观察范围内。',403)
  return {...scene,spaceId:token(scene.spaceId,'空间'),observerIds}
}

export class CompanionCore {
  constructor({filename,clock=Date.now}) {
    this.clock=clock
    this.db=new DatabaseSync(filename)
    const version=this.db.prepare('PRAGMA user_version').get().user_version
    if (version!==4 && (version!==0 || this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get())) {
      this.db.close()
      throw problem('角色库版本不匹配。请使用空白数据目录启动第 4 版服务，不可直接打开旧库。',409)
    }
    if (filename!==':memory:') chmodSync(filename,0o600)
    this.db.exec(`
      PRAGMA user_version=4;
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS identity_version(role TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL,at INTEGER NOT NULL, PRIMARY KEY(role,version));
      CREATE TABLE IF NOT EXISTS epoch(role TEXT PRIMARY KEY,value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS event(id TEXT PRIMARY KEY,space_id TEXT NOT NULL,visibility TEXT NOT NULL,observers TEXT NOT NULL,
        actor TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL,payload TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS event_space ON event(space_id,at DESC);
      CREATE TABLE IF NOT EXISTS observation(seq INTEGER PRIMARY KEY,role TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),
        UNIQUE(role,event_id));
      CREATE TABLE IF NOT EXISTS decision(role TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),participation TEXT NOT NULL,
        audience TEXT NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(role,event_id));
      CREATE INDEX IF NOT EXISTS decision_time ON decision(role,at DESC);
      CREATE TABLE IF NOT EXISTS entry(seq INTEGER PRIMARY KEY,role TEXT NOT NULL,type TEXT NOT NULL,key TEXT NOT NULL,
        subject TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),at INTEGER NOT NULL,
        body TEXT NOT NULL,sources TEXT NOT NULL,UNIQUE(role,type,key,subject,event_id));
      CREATE INDEX IF NOT EXISTS entry_role ON entry(role,type,at DESC,seq DESC);
      CREATE INDEX IF NOT EXISTS entry_key ON entry(role,type,key,subject,at DESC,seq DESC);
      CREATE TABLE IF NOT EXISTS reminder_retirement(goal_entry INTEGER PRIMARY KEY REFERENCES entry(seq),at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS turn_result(role TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),
        body TEXT NOT NULL,PRIMARY KEY(role,event_id));
      CREATE TABLE IF NOT EXISTS action(id TEXT PRIMARY KEY,role TEXT NOT NULL,space_id TEXT NOT NULL,event_id TEXT NOT NULL REFERENCES event(id),
        goal_key TEXT NOT NULL,text TEXT NOT NULL,reason TEXT NOT NULL,due_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
        at INTEGER NOT NULL,status TEXT NOT NULL,finished_at INTEGER);
      CREATE INDEX IF NOT EXISTS action_due ON action(status,due_at);
      CREATE TABLE IF NOT EXISTS action_anchor(action_id TEXT PRIMARY KEY REFERENCES action(id), event_id TEXT NOT NULL REFERENCES event(id));
    `)
    setupSocial(this)
    setupAppraisal(this)
  }
  one(sql,...args) { return this.db.prepare(sql).get(...args) }
  rows(sql,...args) { return this.db.prepare(sql).all(...args) }
  run(sql,...args) { return this.db.prepare(sql).run(...args) }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result=fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  close() { this.db.close() }
  backup(filename) { this.db.prepare('VACUUM INTO ?').run(filename); chmodSync(filename,0o600) }
  observe(input, receivedIds) {
    const event=canonicalEvent(input)
    const recipients=ids(receivedIds ?? event.observerIds,'实际收件角色')
    if (recipients.some(role=>!event.observerIds.includes(role))) throw problem('收件角色不属于消息成员。',403)
    const payload=JSON.stringify(event)
    return this.transaction(()=>{
      const previous=this.one('SELECT payload FROM event WHERE id=?',event.id)
      if (previous && previous.payload!==payload) throw problem('相同事件 ID 对应不同的观察。',409)
      if (!previous) {
        this.run('INSERT INTO event VALUES(?,?,?,?,?,?,?,?)',event.id,event.spaceId,event.visibility,JSON.stringify(event.observerIds),event.actorId,event.kind,event.at,payload)
      }
      let added=0
      for (const role of recipients) {
        const inserted=this.run('INSERT OR IGNORE INTO observation(role,event_id) VALUES(?,?)',role,event.id)
        if (inserted.changes) {
          this.onObservation?.(role,event)
          added++
        }
      }
      return {id:event.id,duplicate:Boolean(previous) && added===0,observerIds:event.observerIds}
    })
  }
  turnResult(role,eventId) {
    const row=this.one('SELECT body FROM turn_result WHERE role=? AND event_id=?',role,eventId)
    return row && JSON.parse(row.body)
  }
  eventFor(roleId,eventId) {
    return eventFrom(this.one('SELECT e.payload FROM event e JOIN observation o ON o.event_id=e.id WHERE o.role=? AND e.id=?',roleId,eventId))
  }
  sceneFor(roleId,eventId) {
    const e=this.eventFor(roleId,eventId)
    return e ? sceneOf(e) : null
  }
  history(roleId,spaceId,limit=100) {
    return this.rows(`SELECT e.payload FROM observation o JOIN event e ON e.id=o.event_id WHERE o.role=?
      AND e.space_id=? AND e.kind='message' ORDER BY e.at DESC,o.seq DESC LIMIT ?`,roleId,spaceId,limitOf(limit,100,500)).reverse().map(eventFrom)
  }
  identity(roleId) {
    const row=this.one('SELECT body,version FROM identity_version WHERE role=? ORDER BY version DESC LIMIT 1',roleId)
    return row ? {...JSON.parse(row.body),version:row.version} : {...structuredClone(defaults),version:0}
  }
  bump(roleId) { this.run('INSERT INTO epoch VALUES(?,1) ON CONFLICT(role) DO UPDATE SET value=value+1',roleId) }
  contextEpoch(roleId) {
    const rev=this.one('SELECT value FROM epoch WHERE role=?',roleId)?.value || 0
    // Moving past an expiry must also invalidate a model session which saw the old evidence.
    const expired=this.one(`SELECT COUNT(*) AS n FROM entry WHERE role=? AND type='goal'
      AND json_extract(body,'$.expiresAt') IS NOT NULL AND json_extract(body,'$.expiresAt')<=?`,roleId,this.clock()).n
    const expiredHypotheses=this.one(`SELECT COUNT(*) AS n FROM social_evidence
      WHERE role=? AND expires_at<=?`,roleId,this.clock()).n
    return rev+expired+expiredHypotheses
  }
  updateIdentity(roleId,patch) {
    token(roleId,'角色')
    return this.transaction(()=>{
      const old=this.identity(roleId)
      const next=patchIdentity(old,patch)
      if (JSON.stringify(old)===JSON.stringify(next)) return old
      next.version++
      this.run('INSERT INTO identity_version VALUES(?,?,?,?)',roleId,next.version,JSON.stringify(next),this.clock())
      this.bump(roleId)
      return next
    })
  }
  entries(role,type,limit=30,latest=true) {
    const order=type==='goal' ? 'at DESC,seq DESC' : 'seq DESC'
    const rows=this.rows(`SELECT * FROM (SELECT t.*, e.visibility,e.space_id,closure.at AS retired_at,
      row_number() OVER(PARTITION BY t.key,t.subject ORDER BY ${type==='goal'?'t.at DESC,':''}t.seq DESC) AS newest
      FROM entry t JOIN event e ON e.id=t.event_id LEFT JOIN reminder_retirement closure ON ?=1 AND closure.goal_entry=t.seq
      WHERE t.role=? AND t.type=?) WHERE (?=0 OR newest=1) ORDER BY ${order} LIMIT ?`,+latest,role,type,+latest,limit)
    return rows.map(row=>type==='relationship' && latest ? relationshipView(this,role,publicEntry(row)) : publicEntry(row))
  }
  current(role,type,key,subject) {
    const order=type==='goal' ? 't.at DESC,t.seq DESC' : 't.seq DESC'
    const row=this.one(`SELECT t.*,e.visibility,e.space_id,closure.at AS retired_at FROM entry t JOIN event e ON e.id=t.event_id
      LEFT JOIN reminder_retirement closure ON closure.goal_entry=t.seq
      WHERE t.role=? AND t.type=? AND t.key=? AND t.subject=?
      ORDER BY ${order} LIMIT 1`,role,type,key,subject)
    if (!row) return null
    return type==='relationship' ? relationshipView(this,role,publicEntry(row)) : publicEntry(row)
  }
  put(role,type,key,subject,e,body,sources) {
    this.run('INSERT INTO entry(role,type,key,subject,event_id,at,body,sources) VALUES(?,?,?,?,?,?,?,?)',
      role,type,key,subject,e.id,e.at,JSON.stringify(body),JSON.stringify(sources))
  }
  affect(role,identity) {
    return readMind(this,role,identity).affect
  }
  decisions(role,limit) {
    return this.rows('SELECT event_id AS eventId,participation,audience,reason,at FROM decision WHERE role=? ORDER BY at DESC,rowid DESC LIMIT ?',role,limit)
  }
  recentObservations(role,scene) {
    const anchor=scene.eventId && this.eventFor(role,scene.eventId)
    const pinned=new Map()
    for (let e=anchor; e && !pinned.has(e.id) && pinned.size<8 && e.spaceId===scene.spaceId;
      e=e.replyToId && this.eventFor(role,e.replyToId)) pinned.set(e.id,e)
    const recent=this.rows(`SELECT e.payload FROM observation o JOIN event e ON e.id=o.event_id
      WHERE o.role=? AND e.space_id=? AND e.at<=? ORDER BY e.at DESC,o.seq DESC LIMIT 32`,
      role,scene.spaceId,anchor?.at ?? this.clock()).map(eventFrom)
    const events=new Map()
    let remaining=16000
    for (const event of [...pinned.values(),...recent]) {
      if (!remaining || events.has(event.id)) continue
      const {id,actorId,text,kind,at,replyToId,mentionIds}=event
      const excerpt=text.slice(0,Math.min(remaining,pinned.has(id) ? 4000 : 1400))
      events.set(id,{id,actorId,text:excerpt,kind,at,replyToId,mentionIds,truncated:excerpt.length<text.length})
      remaining-=excerpt.length
    }
    return [...events.values()].reverse().sort((a,b)=>a.at-b.at)
  }
  context(role,scene) {
    const view=normalizeScene(scene,role)
    const event=view.eventId ? this.eventFor(role,view.eventId) : null
    if (view.eventId && (!event || event.spaceId!==view.spaceId || event.visibility!==view.visibility)) throw problem('该角色未在此空间观察到这个事件。',404)
    const identity=this.identity(role)
    const affect=this.affect(role,identity)
    const now=this.clock()
    return {roleId:role,at:new Date(now).toISOString(),identity,affect,workingMemory:this.recentObservations(role,view),
      relationships:this.entries(role,'relationship',16),
      goals:this.entries(role,'goal',30).filter(i=>i.status==='open' && (!i.expiresAt || i.expiresAt>now)),
      habits:this.entries(role,'habit',16).filter(i=>i.active), narrative:this.entries(role,'narrative',5).filter(i=>i.active)}
  }
  expressionScene(role,scene) {
    const view=normalizeScene(scene,role)
    if (!view.eventId) return view
    const source=this.eventFor(role,view.eventId)
    if (!source || source.spaceId!==view.spaceId || source.visibility!==view.visibility) throw problem('表达现场与已观察事件不符。',403)
    return source
  }

  mayDiscloseEvent(role,sourceId,scene) {
    if (typeof sourceId!=='string') return false
    const target=this.expressionScene(role,scene)
    const source=this.eventFor(role,sourceId)
    return Boolean(source && mayExpress(source,target,role,(recipient,id)=>Boolean(this.eventFor(recipient,id))))
  }

  canQuote(role,id,scene) {
    const source=this.eventFor(role,id)
    const target=this.expressionScene(role,scene)
    // A public fact can travel farther than a link to the message. Every reader
    // of this new message must also be able to open the original in this room.
    if (target.visibility==='group' && (!Array.isArray(target.humanIds) || !Array.isArray(source?.humanIds))) return false
    return source?.kind==='message' && source.spaceId===target.spaceId &&
      mayExpress(source,target,role) && target.observerIds.every(id=>source.observerIds.includes(id)) &&
      (target.humanIds ?? [target.directPeerId].filter(Boolean)).every(id=>
        (source.humanIds ?? [source.directPeerId].filter(Boolean)).includes(id))
  }

  disclosableSources(role,sourceIds,scene) {
    return Array.isArray(sourceIds) && sourceIds.length>0 && sourceIds.every(id=>this.mayDiscloseEvent(role,id,scene))
  }

  expressionContext(role,scene,trigger) {
    const target=this.expressionScene(role,scene)
    const source=trigger ?? target
    const disclose=event=>mayExpress(event,target,role,(recipient,id)=>Boolean(this.eventFor(recipient,id)))
    const recent=this.history(role,target.spaceId,32)
    const events=recent.filter(event=>event.at<=(source.at ?? this.clock()) && disclose(event)).slice(-8)
    let event=source.kind==='message' && disclose(source) ? source : null
    if (event?.replyToId) {
      if (!this.canQuote(role,event.replyToId,scene)) {
        const {replyToId,...visible}=event
        event=visible
      }
    }
    return {event,workingMemory:events.map(({id,actorId,actorName,audience,mentionIds,text,at})=>({id,actorId,actorName,audience,mentionIds,text:text.slice(0,1400),at}))}
  }

  instructions() { return [decisionInstructions,socialInstructions].join('\n') }
  profile(role) {
    const identity=this.identity(role)
    const impacts=this.rows(`SELECT source_id AS sourceId,at,superseded_by AS supersededBy,appraisal,snapshot
      FROM mind_impact WHERE role=? ORDER BY seq DESC LIMIT 24`,role).map(({appraisal,snapshot,...row})=>
        ({...row,appraisal:JSON.parse(appraisal),...JSON.parse(snapshot)}))
    return {roleId:role,identity,affect:this.affect(role,identity),impacts,relationships:this.entries(role,'relationship',40),
      goals:this.entries(role,'goal',50),habits:this.entries(role,'habit',50),
      narrative:this.entries(role,'narrative',30,false),decisions:this.decisions(role,60),
      actions:this.rows('SELECT id,role AS roleId,space_id AS spaceId,text,reason,status,due_at AS dueAt,at FROM action WHERE role=? ORDER BY at DESC,rowid DESC LIMIT 60',role),
      identityHistory:this.rows('SELECT version,at FROM identity_version WHERE role=? ORDER BY version DESC LIMIT 20',role)}
  }
  addressee(role,e,target) {
    if (target === undefined) return e.directPeerId || audience(e)
    const recipients = e.visibility === 'group'
      ? new Set(['group', ...e.observerIds, ...(e.humanIds ?? [e.actorId])])
      : new Set([e.directPeerId || e.actorId])
    if (!target || target === role || target === 'system' || !recipients.has(target))
      throw problem('指定对象不在当前受众内，请重新选择。',422)
    return target
  }
  decisionSources(role,values=[]) {
    return ids(values,'判断来源',12).map(ref=>{
      if (this.eventFor(role,ref)) return ref
      const eventId=ref.startsWith('message:') && ref.slice('message:'.length)
      if (eventId && this.eventFor(role,eventId)) return eventId
      throw problem('判断引用了角色没有收到的消息。sourceIds 只能引用 event.id 或记忆来源中的 message:事件ID。',403)
    })
  }
  applyDecision(role,scene,decision,response,onCommit,beforeWrites,recipientScene,commitment) {
    if (!decision || !['speak','listen'].includes(decision.participation)) throw problem('无效的参与判断。')
    const view=normalizeScene(scene,role)
    const e=this.eventFor(role,token(view.eventId,'观察事件'))
    if (!e || e.spaceId!==view.spaceId || e.visibility!==view.visibility || JSON.stringify(e.observerIds)!==JSON.stringify(view.observerIds)) throw problem('角色未观察到该受众范围的事件。',404)
    return this.transaction(()=>{
      const previous=this.one('SELECT participation,audience,reason FROM decision WHERE role=? AND event_id=?',role,e.id)
      if (previous) return {...previous,duplicate:true}
      if (beforeWrites && !beforeWrites()) return {stale:true}
      const sources=[...new Set([e.id,...this.decisionSources(role,decision.sourceIds)])]
      const target=recipientScene ? this.expressionScene(role,recipientScene) : e
      const addressee=this.addressee(role,target,decision.audience)
      const reason=pick(decision.reason,350)
      this.run('INSERT INTO decision VALUES(?,?,?,?,?,?)',role,e.id,decision.participation,addressee,reason,e.at)
      for (const item of distinctUpdates(decision.relationships,6,['subject'])) updateRelationship(this,role,e,item)
      const goals=[...distinctUpdates(decision.goals,6,['key'])]
      const dueGoal=commitment && goals.find(item=>pick(item.key,120)===commitment.key)
      for (const item of goals) if (item!==dueGoal) this.applyGoal(role,e,item,sources,reason)
      updateSelfStory(this,role,e,'habit',decision.habit)
      updateSelfStory(this,role,e,'narrative',decision.narrative)
      const result = response && {...response,audience:this.addressee(role,target,response.audience ?? addressee)}
      const effect=onCommit?.(e,{...decision,audience:addressee},result,sources)
      // The actual work/speech receipt settles this particular action before
      // an edit to its goal can retire it or create a different follow-up.
      if (commitment) {
        let amendment=dueGoal
        if (commitment.reminder && effect.completed) {
          const next=nextReminder(commitment.reminder,this.clock())
          amendment=next ? {key:commitment.key,status:'open',kind:'commitment',text:next.timeText+' 提醒 '+next.task,reminder:next}
            : {key:commitment.key,status:'done',reminder:commitment.reminder}
        }
        if (amendment && (amendment.status!=='done' || effect.completed))
          this.applyGoal(role,e,amendment,sources,reason,{...commitment,retry:effect.retry})
      }
      if (result) this.run('INSERT INTO turn_result VALUES(?,?,?)',role,e.id,JSON.stringify(result))
      return {participation:decision.participation,audience:addressee,reason,duplicate:false}
    })
  }
  applyGoal(role,e,item,sources,reason,commitment) {
    const key=pick(item.key,120), text=pick(item.text,item.reminder ? 2000 : 600)
    if (!key) return
    const status=['done','cancelled'].includes(item.status)?item.status:'open'
    const old=this.current(role,'goal',key,role)
    if (old && (old.at>e.at || old.at===e.at && this.one(`SELECT 1 FROM observation current JOIN observation prior ON current.role=prior.role
      WHERE current.role=? AND current.event_id=? AND prior.event_id=? AND current.seq<=prior.seq`,role,e.id,old.eventId))) return
    if (!text && (!old || status==='open')) return
    const kind=['interest','goal','commitment'].includes(item.kind)?item.kind:old?.kind || 'goal'
    const reminder=item.reminder ?? (status!=='open' ? old?.reminder : undefined)
    const dueAt=reminder?.dueAt ?? timeValue(item.dueAt), expiresAt=timeValue(item.expiresAt)
    this.put(role,'goal',key,role,e,{key,kind,text:text || old.text,status,dueAt,expiresAt,...(reminder && {reminder})},sources)
    if (old) this.bump(role)
    const followUp=item.reminder ? text : pick(item.followUpText,2000)
    const expiry=expiresAt ?? (dueAt===null?null:dueAt+7*day)
    const scheduled=!e.spaceId.startsWith('task:') && status==='open' && followUp && dueAt!==null && (!commitment || dueAt>this.clock()) && expiry>this.clock() && expiry>=dueAt
    const keep=commitment?.retry && status==='open' && !scheduled ? commitment.id : null
    this.run("UPDATE action SET status='cancelled',finished_at=? WHERE role=? AND goal_key=? AND status='pending' AND at<=? AND id IS NOT ?",
      this.clock(),role,key,e.at,keep)
    if (!scheduled) return
    const actionId=randomUUID()
    const anchorId=commitment?.anchor ?? (e.kind==='heartbeat' && e.sceneSourceId)
    const anchor=e.kind==='message' ? e : anchorId ? this.eventFor(role,anchorId) : null
    this.run('INSERT INTO action VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)',actionId,role,commitment && anchor ? anchor.spaceId : e.spaceId,e.id,key,followUp,
      reason || text,dueAt,expiry,e.at,'pending')
    if (['message','channel_binding'].includes(anchor?.kind) && (commitment || anchor.spaceId===e.spaceId))
      this.run('INSERT INTO action_anchor VALUES(?,?)',actionId,anchor.id)
  }
}
