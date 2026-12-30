import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { LifeScheduler } from './companion/life.mjs'
import { PartnerError } from './service.mjs'
import { taskObservationText } from './memory/task-state.mjs'
import { recordDeliveryReceipt } from './task-receipt.mjs'
import { taskCheckpoint, checkpointContext } from './task-checkpoint.mjs'
import { checkpointInstructions } from './task-checkpoint-instructions.mjs'
import { chatActionInstructions } from './chat-action.mjs'
import { boundedText, ids, timeValue, token } from './companion/protocol.mjs'
import { messageText } from '../shared/message-text.mjs'
import { matchesInlineReference, validReferenceOffsets } from '../shared/composer-references.mjs'

const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const encode = JSON.stringify
const decode = JSON.parse
const check = (condition, message, status = 400) => {
  if (!condition) throw new PartnerError(message, status)
}
const human = (id) => id === 'user' || /^human:[A-Za-z0-9_.-]{1,90}$/.test(id)
const topicOf = (message, independentRoot) => ({
  topic: independentRoot ?? message.topicId ?? message.id ?? message.anchorId,
  depth: independentRoot ? 0 : message.chainDepth ?? 0
})
const leaseMs = 30000
const pumpInterval = 1000
const groups = new Set(['direct', 'group'])
const profileId = (id) => token(id, '渠道 ID', 100)

export class Channels {
  constructor(service, secret) {
    this.service = service
    this.core = service.companion
    this.secret = secret
    this.worker = randomUUID()
    this.events = new EventEmitter()
    this.events.setMaxListeners(0)
    this.active = new Map()
    this.core.db.exec(`
      CREATE TABLE IF NOT EXISTS channel(id TEXT PRIMARY KEY, client TEXT NOT NULL, space TEXT NOT NULL, config TEXT NOT NULL, UNIQUE(client,space));
      CREATE TABLE IF NOT EXISTS channel_retirement(id TEXT PRIMARY KEY,client TEXT NOT NULL,space TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_version(id TEXT PRIMARY KEY,channel TEXT NOT NULL REFERENCES channel(id),config TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recorded_observation(channel TEXT NOT NULL REFERENCES channel(id),message_id TEXT NOT NULL,
        version TEXT NOT NULL REFERENCES channel_version(id),actor TEXT NOT NULL,actor_name TEXT NOT NULL,at INTEGER NOT NULL,
        PRIMARY KEY(channel,message_id));
      CREATE TABLE IF NOT EXISTS channel_human_name(channel TEXT NOT NULL,actor TEXT NOT NULL,at INTEGER NOT NULL,
        name TEXT NOT NULL,PRIMARY KEY(channel,actor,at));
      CREATE TABLE IF NOT EXISTS channel_origin(id TEXT PRIMARY KEY,channel TEXT NOT NULL REFERENCES channel(id),kind TEXT NOT NULL,
        at INTEGER NOT NULL,humans TEXT NOT NULL,binding_version TEXT REFERENCES channel_version(id));
      CREATE TABLE IF NOT EXISTS channel_registration(channel TEXT PRIMARY KEY REFERENCES channel(id),origin TEXT NOT NULL REFERENCES channel_origin(id));
      CREATE TABLE IF NOT EXISTS registration_delivery(origin TEXT PRIMARY KEY REFERENCES channel_origin(id),projected INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS channel_message(id TEXT PRIMARY KEY, channel TEXT NOT NULL REFERENCES channel(id), envelope TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_messages ON channel_message(channel);
      CREATE INDEX IF NOT EXISTS channel_topic ON channel_message(channel,json_extract(envelope,'$.topicId'));
      CREATE TABLE IF NOT EXISTS channel_receipt(seq INTEGER PRIMARY KEY, message TEXT NOT NULL REFERENCES channel_message(id), role TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', enacted INTEGER NOT NULL DEFAULT 0, draft TEXT, draft_origin TEXT REFERENCES channel_origin(id), scene_retries INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0, last_error TEXT, projected INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0, UNIQUE(message,role));
      CREATE TABLE IF NOT EXISTS channel_peer_clock(role TEXT PRIMARY KEY,next_at INTEGER NOT NULL,last_external INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS channel_role_lease ON channel_receipt(role,lease_until);
      CREATE INDEX IF NOT EXISTS channel_ready ON channel_receipt(state,due,seq);
      CREATE TABLE IF NOT EXISTS channel_recall_notice(receipt INTEGER PRIMARY KEY REFERENCES channel_receipt(seq));
      CREATE TABLE IF NOT EXISTS channel_effect(id TEXT PRIMARY KEY,role TEXT NOT NULL,payload TEXT NOT NULL, projected INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS channel_output(seq INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL REFERENCES channel(id), data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_replay ON channel_output(channel,seq);
      CREATE TABLE IF NOT EXISTS channel_task(id TEXT PRIMARY KEY, channel TEXT NOT NULL REFERENCES channel(id), role TEXT NOT NULL, source TEXT NOT NULL,
        status TEXT NOT NULL, version INTEGER NOT NULL, config TEXT NOT NULL, session TEXT, checkpoint TEXT, error TEXT,lease TEXT,lease_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS task_choice(task TEXT NOT NULL REFERENCES channel_task(id),version INTEGER NOT NULL,
        choice_event TEXT NOT NULL,anchor TEXT NOT NULL REFERENCES channel_origin(id),audience_origin TEXT NOT NULL REFERENCES channel_origin(id),acceptance TEXT,reply_event TEXT REFERENCES channel_origin(id),PRIMARY KEY(task,version),UNIQUE(task,choice_event));
      CREATE TABLE IF NOT EXISTS channel_work_receipt(role TEXT NOT NULL,choice_event TEXT NOT NULL,
        task TEXT NOT NULL,version INTEGER NOT NULL,operation TEXT NOT NULL,channel TEXT NOT NULL REFERENCES channel(id),
        source TEXT NOT NULL REFERENCES channel_origin(id),topic TEXT NOT NULL,depth INTEGER NOT NULL,at INTEGER NOT NULL,
        PRIMARY KEY(role,choice_event),UNIQUE(task,version),FOREIGN KEY(task,version) REFERENCES task_choice(task,version));
      CREATE INDEX IF NOT EXISTS work_topic ON channel_work_receipt(channel,topic);
      CREATE TABLE IF NOT EXISTS task_attempt(task TEXT NOT NULL,version INTEGER NOT NULL,attempt TEXT NOT NULL,
        started INTEGER NOT NULL,finished INTEGER,status TEXT NOT NULL,checkpoint TEXT,error TEXT,PRIMARY KEY(task,version,attempt),
        FOREIGN KEY(task,version) REFERENCES task_choice(task,version));
      CREATE TABLE IF NOT EXISTS task_delivery(task TEXT NOT NULL,version INTEGER NOT NULL,attempt TEXT NOT NULL,message TEXT NOT NULL REFERENCES channel_message(id),
        verification TEXT NOT NULL,reviewer TEXT,verdict TEXT,reviewed INTEGER,PRIMARY KEY(task,version,attempt),
        FOREIGN KEY(task,version,attempt) REFERENCES task_attempt(task,version,attempt));
      CREATE TABLE IF NOT EXISTS task_revision(task TEXT NOT NULL REFERENCES channel_task(id), version INTEGER NOT NULL, source TEXT NOT NULL,
        body TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(task,version), UNIQUE(task,source));
    `)
    this.life = new LifeScheduler(this)
    this.timer = setInterval(() => this.pump(), pumpInterval)
    this.timer.unref()
    this.kick()
  }

  retirement(channelId) {
    return this.core.one('SELECT at FROM channel_retirement WHERE id=?',channelId)
  }

  requireActive(channelId) {
    if (this.retirement(channelId)) throw new PartnerError('该会话已删除。',410,'CHANNEL_RETIRED')
  }

  checkRecordedTime(channelId,at) {
    const ended=this.retirement(channelId)
    if (ended && at>ended.at) throw new PartnerError('原发时间晚于会话删除。',410,'CHANNEL_RETIRED')
    return Boolean(ended)
  }

  retire(input) {
    check(input && Object.keys(input).every(key=>['serverId','clientId','spaceIds','at'].includes(key)),'会话退役请求无效。')
    if (input.serverId!==this.service.data.id) throw new PartnerError('会话退役请求属于其他服务。',403,'SERVER_ID_MISMATCH')
    const client=token(input.clientId,'客户端',100), at=timeValue(input.at)
    check(at!==null && at<=this.service.clock(),'删除时刻无效。')
    check(Array.isArray(input.spaceIds) && input.spaceIds.length>0,'请提供应删除的会话。')
    const spaces=[...new Set(input.spaceIds.map(id=>token(id,'会话',120)))]
    const rooms=spaces.map(spaceId=>({spaceId,channelId:hash(client,spaceId)}))
    const channelIds=encode(rooms.map(room=>room.channelId))
    const {retirements,wakes}=this.core.transaction(()=>{
      if (this.core.one(`SELECT 1 FROM channel_task WHERE channel IN (SELECT value FROM json_each(?))
          AND status IN ('queued','running') LIMIT 1`,channelIds))
        throw new PartnerError('会话中还有正在执行或排队的任务。',409,'CHANNEL_HAS_ACTIVE_TASKS')
      for (const {spaceId,channelId} of rooms)
        this.core.run('INSERT OR IGNORE INTO channel_retirement VALUES(?,?,?,?)',channelId,client,spaceId,at)
      // Keep original registrations, observer receipts, task results and source events as evidence.
      this.core.run('DELETE FROM channel_registration WHERE channel IN (SELECT value FROM json_each(?))',channelIds)
      this.core.run(`UPDATE channel_receipt SET state='archived',draft=NULL,draft_origin=NULL,lease=NULL,lease_until=0
        WHERE state='pending' AND message IN (SELECT id FROM channel_message WHERE channel IN (SELECT value FROM json_each(?)))`,channelIds)
      return {wakes:this.life.retire(channelIds),retirements:rooms.map(room=>({...room,retiredAt:this.retirement(room.channelId).at}))}
    })
    const ended=new Set(rooms.map(room=>room.channelId))
    for (const entry of this.active.values()) if (ended.has(entry.channelId)) {
      entry.cancelled=true
      if (entry.turn) this.service.cancelTurn(entry.turn)
    }
    this.life.abortWakes(wakes)
    for (const id of ended) this.events.emit(id)
    this.kick()
    return {retirements}
  }

  binding(input, { activate = true } = {}) {
    const client = token(input.clientId, '客户端', 100)
    const space = token(input.spaceId, '会话', 120)
    const channelId = hash(client, space)
    if (activate) this.requireActive(channelId)
    const members = ids(input.members, '会话成员')
    check(
      groups.has(input.visibility) && (input.visibility !== 'direct' || members.length === 1),
      '会话成员与类型不符。'
    )
    const knownRoles=activate ? this.service.roles() : this.service.data.roles
    check(members.every(id=>knownRoles.some(role=>role.id===id)),'角色不存在。',404)
    const timeZone = token(input.timeZone, '时区', 100)
    try {
      new Intl.DateTimeFormat('zh', { timeZone })
    } catch {
      throw new PartnerError('时区无效。')
    }
    const actorId = token(input.actorId ?? 'user', '连接发言者', 100)
    check(human(actorId) || members.includes(actorId), '角色发言连接必须绑定本会话成员。')
    const previous = this.core.one('SELECT config FROM channel WHERE id=?', channelId)
    const previousConfig = previous && decode(previous.config)
    if (!activate) {
      check(previous || this.retirement(channelId), '请先绑定当前渠道。', 409)
      check(Array.isArray(input.humanIds) && input.disclosure !== undefined && Array.isArray(input.acceptanceChecks),
        '消息现场必须提供在场真人、披露范围和验收检查。')
    }
    check(!previous || previousConfig.visibility === input.visibility, '渠道类型已改变，请使用新的会话 ID。', 409)
    let directPeerId
    if (input.visibility === 'direct') {
      directPeerId = human(actorId) ? actorId : input.directPeerId ?? previousConfig?.directPeerId ?? 'user'
      check(human(directPeerId) && (!previous || previousConfig.directPeerId === directPeerId), '私聊属于其他对话者。', 403)
    }
    const humanIds = input.humanIds === undefined
      ? directPeerId ? [directPeerId] : [...new Set([...(previousConfig?.humanIds ?? []), ...(human(actorId) ? [actorId] : [])])].sort()
      : ids(input.humanIds, '在场真人')
    check(humanIds.every(human) && (!human(actorId) || humanIds.includes(actorId)), '连接发言者与真人成员不匹配。')
    check(!directPeerId || humanIds.length === 1 && humanIds[0] === directPeerId, '私聊只能绑定同一位真人。')
    const disclosure=input.disclosure ?? previousConfig?.disclosure ?? 'public'
    check(['public','participants'].includes(disclosure), '渠道披露范围无效。')
    // An adapter registering an offline room can attest the labels that were
    // visible there. A fresh historical registration cannot reconstruct them
    // from the current role catalogue.
    const labels=input.memberNames ?? []
    check(Array.isArray(labels) && labels.length<=256,'原会话成员名称无效。')
    const names=new Map()
    const participants=[...members,...humanIds]
    for (const entry of labels) {
      if (!participants.includes(entry?.id)) continue
      check(!names.has(entry.id),'原会话成员名称重复。')
      names.set(entry.id,token(entry.name,'现场成员名称',100))
    }
    const memberNames=participants.flatMap(id=> {
      const name=names.get(id) ?? (!human(id) && (activate ? knownRoles.find(role=>role.id===id).name : id))
      return name ? [{id,name}] : []
    })
    const requestedChecks=input.acceptanceChecks ?? previousConfig?.acceptanceChecks ?? []
    check(Array.isArray(requestedChecks) && requestedChecks.length<=32,'验收检查配置无效。')
    const acceptanceChecks=requestedChecks.map(rule=>({id:token(rule.id,'检查 ID',80),command:boundedText(rule.command,1500,'验收命令')}))
    check(new Set(acceptanceChecks.map(rule=>rule.id)).size===acceptanceChecks.length,'重复的验收检查。')
    const config = {
      acceptanceChecks,
      disclosure,
      humanIds,
      ...(directPeerId && { directPeerId }),
      clientId: client,
      spaceId: space,
      spaceName: boundedText(input.spaceName || space, 200, '会话名称'),
      members,
      memberNames,
      timeZone,
      visibility: input.visibility,
      template: boundedText(input.template, 12000, '渠道约定'),
      cwd: this.service.workingDirectory(input.cwd),
      writeAccess: this.service.allowWrite && input.writeAccess === true,
      quiet: input.quiet === true
    }
    const channelVersion = hash(channelId, config)
    const actorName = boundedText(human(actorId) ? input.actorName || names.get(actorId) || actorId : memberNames.find(p=>p.id===actorId).name,100,'发言者名称')
    const binding = {channelId,channelVersion,actorId}
    const proof = (origin, observation) => this.signedScope(['outbox', channelId, channelVersion, actorId, actorName, origin, observation])
    if (!activate) {
      const id=token(input.observation?.id,'离线原文 ID',140)
      const at=timeValue(input.observation?.at)
      check(at!==null && at<=this.service.clock(),'登记离线现场须提供这条原文的有效原发时刻。')
      this.core.transaction(()=>{
        this.checkRecordedTime(channelId,at)
        // A desktop may delete an entirely offline room before its first upload.
        this.core.run('INSERT OR IGNORE INTO channel VALUES(?,?,?,?)',channelId,client,space,encode(config))
        const accepted=this.core.one('SELECT envelope FROM channel_message WHERE id=?',hash(channelId,id))
        if (accepted) {
          const saved=decode(accepted.envelope)
          check(saved.timingSource==='author' && saved.bindingOrigin===null && saved.channelVersion===channelVersion &&
            saved.actorId===actorId && saved.actorName===actorName && saved.at===at,'这条原文已登记其他现场。',409)
        }
        this.core.run('INSERT OR IGNORE INTO channel_version VALUES(?,?,?)',channelVersion,channelId,encode(config))
        this.core.run('INSERT OR IGNORE INTO recorded_observation VALUES(?,?,?,?,?,?)',channelId,id,channelVersion,actorId,actorName,at)
        const observed=this.core.one('SELECT * FROM recorded_observation WHERE channel=? AND message_id=?',channelId,id)
        check(observed.version===channelVersion && observed.actor===actorId && observed.actor_name===actorName && observed.at===at,
          '这条原文已登记其他现场。',409)
      })
      return {...binding, authorProof:proof(null,{id,at})}
    }
    const revoked=[]
    this.core.transaction(() => {
      this.requireActive(channelId)
      if (human(actorId) && (input.actorName || names.has(actorId))) {
        const last=this.core.one('SELECT name FROM channel_human_name WHERE channel=? AND actor=? ORDER BY at DESC LIMIT 1',channelId,actorId)
        if (last?.name!==actorName) this.core.run('INSERT OR REPLACE INTO channel_human_name VALUES(?,?,?,?)',channelId,actorId,this.service.clock(),actorName)
      }
      this.core.run(
        'INSERT INTO channel VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config',
        channelId,
        client,
        space,
        encode(config)
      )
      this.core.run('INSERT OR IGNORE INTO channel_version VALUES(?,?,?)', channelVersion, channelId, encode(config))
      const registration=this.core.one('SELECT binding_version FROM channel_registration r JOIN channel_origin o ON o.id=r.origin WHERE r.channel=?',channelId)
      if (registration?.binding_version!==channelVersion) {
        const origin='binding-'+randomUUID()
        this.core.run("INSERT INTO channel_origin VALUES(?,?,'binding',?,?,?)",origin,channelId,this.service.clock(),encode(humanIds),channelVersion)
        this.core.run('INSERT INTO channel_registration VALUES(?,?) ON CONFLICT(channel) DO UPDATE SET origin=excluded.origin',channelId,origin)
        this.core.run('INSERT INTO registration_delivery(origin) VALUES(?)',origin)
      }
      if (previous) {
        for (const row of this.core.rows("SELECT id,role,config FROM channel_task WHERE channel=? AND status IN ('queued','running')",channelId)) {
          if (members.includes(row.role) && this.taskAudience(row,config) && (!decode(row.config).writeAccess || config.writeAccess)) continue
          this.core.run("UPDATE channel_task SET status='interrupted',lease=NULL,lease_until=0,error=? WHERE id=?",'执行权限已变化。',row.id)
          this.interruptAttempts(row.id,'interrupted','执行权限已变化。')
          this.taskOutput(row.id)
          revoked.push(row)
        }
      }
    })
    this.flushRegistrations()
    for (const row of revoked) {
      const entry=this.active.get('task:'+row.role)
      if (entry?.task===row.id) {
        entry.cancelled=true
        if (entry.turn) this.service.cancelTurn(entry.turn)
      }
    }
    const {origin} = this.core.one('SELECT origin FROM channel_registration WHERE channel=?',channelId)
    return { ...binding, authorProof:proof(origin,null), credential:this.credential(channelId,actorId,actorName) }
  }

  credential(channelId,actorId,actorName) {
    const registration=this.core.one('SELECT origin FROM channel_registration WHERE channel=?',channelId).origin
    return this.signedScope(['session',channelId,actorId,actorName,registration])
  }

  signedScope(parts) {
    const scope = Buffer.from(encode(parts)).toString('base64url')
    return scope + '.' + createHmac('sha256', this.secret).update(scope).digest('hex')
  }

  verifyScope(value, kind) {
    check(typeof value === 'string' && value.length < 2048, '缺少渠道凭据。', 401)
    const [scope, signature, extra] = value.split('.')
    check(extra === undefined,'渠道凭据无效。',401)
    const expected = createHmac('sha256', this.secret).update(scope).digest('hex')
    check(
      signature?.length === 64 &&
        /^[a-f0-9]+$/.test(signature) &&
        timingSafeEqual(Buffer.from(expected), Buffer.from(signature)),
      '渠道凭据无效。',
      401
    )
    const [purpose,...parts] = decode(Buffer.from(scope, 'base64url').toString())
    check(purpose === kind,'渠道凭据用途不匹配。',401)
    return parts
  }

  authenticate(value) {
    const [channelId, actorId, actorName, registration, deviceId, webSession] = this.verifyScope(value,'session')
    if(webSession)check(this.webSessionActive?.(webSession),'网页登录已失效。',401)
    if(deviceId) check(this.fleet?.active(deviceId),'设备授权已撤销。',401)
    check(typeof registration==='string','原连接登记不存在，请重新绑定。',401)
    return {...this.currentActor(channelId, actorId, actorName, registration),...(deviceId && {deviceId})}
  }

  currentActor(channelId, actorId, actorName, registration) {
    this.requireActive(channelId)
    const channel = this.channel(channelId)
    check((human(actorId) ? channel.humanIds : channel.members).includes(actorId), '发言者已离开会话。', 403)
    check(!channel.directPeerId || !human(actorId) || channel.directPeerId === actorId, '私聊属于其他对话者。', 403)
    const path=human(actorId) ? '$.humanIds' : '$.members'
    const valid=this.core.one(`SELECT 1 FROM channel_origin initial JOIN channel_version first ON first.id=initial.binding_version
      WHERE initial.id=? AND initial.channel=? AND EXISTS(SELECT 1 FROM json_each(first.config,?) WHERE value=?)
      AND NOT EXISTS(SELECT 1 FROM channel_origin o JOIN channel_version v ON v.id=o.binding_version
        WHERE o.channel=initial.channel AND o.rowid>initial.rowid
        AND NOT EXISTS(SELECT 1 FROM json_each(v.config,?) WHERE value=?))`,registration ?? null,channelId,path,actorId,path,actorId)
    check(valid,'原连接登记无效或发言者已离开过会话，请重新绑定。',403)
    return { ...channel, actorId, actorName, registration }
  }

  channel(id) {
    const row = this.core.one('SELECT config FROM channel WHERE id=?', profileId(id))
    check(row, '渠道不存在。', 404)
    return { ...decode(row.config), id }
  }

  accept(sender, input) {
    // Authentication may precede an asynchronous read of the message body.
    const channel = this.currentActor(sender.id, sender.actorId, sender.actorName, sender.registration)
    check(input && typeof input==='object' && !Array.isArray(input),'即时消息格式无效。')
    check(!Object.hasOwn(input,'at'),'带原发时刻的消息须凭发送现场证明交给 /v2/channel-deliveries。')
    check(!Object.hasOwn(input,'channelVersion') && !Object.hasOwn(input,'authorProof') && !Object.hasOwn(input,'channelId') &&
      !Object.hasOwn(input,'message'),'原发现场信封须交给 /v2/channel-deliveries。',403)
    const messageId=Object.hasOwn(input,'id') ? token(input.id,'消息 ID',140) : randomUUID()
    const message={...input,id:messageId}
    const {id,actorId,actorName,registration,...config} = channel
    const prior=this.core.one('SELECT envelope FROM channel_message WHERE id=?',hash(id,messageId))
    const saved=prior && decode(prior.envelope)
    if (saved?.origin==='ingress') {
      check(saved.timingSource==='server' && saved.actorId===actorId,'相同消息 ID 已对应其他来源。',409)
      // An identical acknowledged send keeps its accepted roster and original timestamp.
      // A new login after an absence cannot speak as that earlier registration.
      this.currentActor(id,actorId,actorName,saved.bindingOrigin)
      return this.ingest({id,actorId,actorName},message,saved.channel,saved.channelVersion,false,saved.bindingOrigin)
    }
    const origin=this.core.one('SELECT origin FROM channel_registration WHERE channel=?',id).origin
    return this.ingest({id,actorId,actorName},message,{...config,id},hash(id,config),false,origin)
  }

  // Only the integration-authenticated HTTP endpoint can attest a recorded envelope.
  // The author proof identifies its historical actor and roster, but grants no read or write access.
  deliver(envelope) {
    check(envelope && Object.keys(envelope).every(key => ['channelId','authorProof','message'].includes(key)), '待投递信封字段无效。')
    const {channelId,authorProof,message} = envelope
    const [bound,version,actorId,actorName,origin,observation] = this.verifyScope(authorProof,'outbox')
    check(message && typeof message==='object' && !Array.isArray(message),'缺少待投递消息。')
    const fields = ['id','channelVersion','from','spaceId','text','at','timeZone','mentionIds','audience','replyToId',
      'references','inlineReferences','taskId','acceptanceCheckId']
    check(Object.keys(message).every(key => fields.includes(key)) && message.from &&
      Object.keys(message.from).every(key => key==='id'),'待投递消息字段无效。')
    check(channelId===bound && message.channelVersion===version && message.from.id===actorId,
      '待投递信封与渠道、版本或作者证明不符。',403)
    const at = timeValue(message.at)
    check(at!==null && at<=this.service.clock(),'待投递消息必须携带有效的原发时间。')
    this.checkRecordedTime(bound,at)
    if (origin) {
      const period = this.core.one(`SELECT o.at AS start,
        (SELECT n.at FROM channel_origin n WHERE n.channel=o.channel AND n.kind='binding' AND n.rowid>o.rowid
          ORDER BY n.rowid LIMIT 1) AS end FROM channel_origin o WHERE o.id=? AND o.channel=? AND o.binding_version=?`,origin,bound,version)
      check(period && at>=period.start && (period.end===null || at<=period.end),'原发时间不在已登记的渠道现场内。',403)
    } else {
      check(observation?.id===message.id && observation.at===at && this.core.one(`SELECT 1 FROM recorded_observation
        WHERE channel=? AND message_id=? AND version=? AND actor=? AND actor_name=? AND at=?`,bound,message.id,version,actorId,actorName,at),
        '消息与集成登记的原文或原发时刻不符。',403)
    }
    token(message.timeZone,'原发时区',100)
    const revision=this.core.one('SELECT config FROM channel_version WHERE channel=? AND id=?',bound,version)
    check(revision,'未登记该渠道的发言现场。',409)
    return this.ingest({id:bound,actorId,actorName},message,{...decode(revision.config),id:bound},version,true,origin)
  }

  ingest(channel, input, cfg, version, recorded, bindingOrigin) {
    const messageId = token(input.id, '消息 ID', 140)
    if (bindingOrigin) check(!this.core.one('SELECT 1 FROM recorded_observation WHERE channel=? AND message_id=?',channel.id,messageId),
      '这条原文已登记独立的离线现场。',409)
    const prior = this.core.one('SELECT envelope FROM channel_message WHERE id=?', hash(channel.id,messageId))
    const saved = prior && decode(prior.envelope)
    if (saved?.origin==='ingress') check(saved.channelVersion===version,'相同消息 ID 已对应其他渠道版本。',409)
    if (recorded) check(!saved || saved.origin==='ingress','该消息 ID 已用于服务端发言。',409)
    check((human(channel.actorId) ? cfg.humanIds : cfg.members).includes(channel.actorId), '发言者不在原会话中。', 403)
    const timeZone = token(input.timeZone ?? saved?.timeZone ?? cfg.timeZone, '发言时区', 100)
    try {
      new Intl.DateTimeFormat('zh', { timeZone })
    } catch {
      throw new PartnerError('发言时区无效。')
    }
    const at = timeValue(input.at ?? saved?.at ?? this.service.clock())
    check(at !== null, '消息时间无效。')
    const mentions = ids(input.mentionIds ?? [], '提及对象')
    // Membership in the sending version determines every observer. Transport routing hints confer no authority.
    check(!input.from || input.from.id === channel.actorId, '发言者与渠道凭据不匹配。', 403)
    check(!input.spaceId || input.spaceId === cfg.spaceId, '消息与渠道空间不匹配。', 403)
    const ref = input.replyToId ? token(input.replyToId, '引用消息 ID', 140) : null
    const quoted = ref && this.origin(hash(channel.id,ref))
    if (ref) {
      check(quoted?.anchorKind==='message','引用消息不属于本会话。')
      if (recorded) check(quoted.at<=at,'引用消息晚于原发时间。')
    }
    const present = id => cfg.members.includes(id) || cfg.humanIds.includes(id)
    check(mentions.every(present),'提及对象不属于原会话。')
    const replyAudience = quoted && quoted.actorId!==channel.actorId && present(quoted.actorId) ? quoted.actorId : null
    if (ref && human(channel.actorId)) {
      const referenced = this.core.one("SELECT 1 FROM channel_message m,json_each(m.envelope,'$.humanIds') h WHERE m.id=? AND h.value=?",
        hash(channel.id,ref),channel.actorId)
      check(referenced, '发言者没有收到被引用的消息。', 403)
    }
    if (ref && !human(channel.actorId)) {
      const referenced = this.core.one('SELECT 1 FROM channel_receipt WHERE message=? AND role=?',hash(channel.id,ref),channel.actorId)
      check(referenced, '角色没有收到被引用的消息。', 403)
    }
    if (input.taskId) {
      const task = this.visibleTask(channel,input.taskId)
      check(task, '任务不属于本会话。')
      if (recorded) {
        const receipt = this.core.one('SELECT at FROM channel_work_receipt WHERE task=? AND version=1',task.id)
        check(receipt && receipt.at<=at, '引用的任务晚于原发时间。')
      }
    }
    const references = input.references ?? []
    check(Array.isArray(references) && references.length <= 8 && encode(references).length <= 48000, '引用过多。')
    if(this.files) for(const ref of references) this.files.check(ref)
    const text = messageText(input.text)
    const inlineReferences = input.inlineReferences ?? []
    check(
      Array.isArray(inlineReferences) && inlineReferences.length <= 8 && encode(inlineReferences).length < 4000 &&
        validReferenceOffsets(text, inlineReferences) &&
        inlineReferences.every(span => matchesInlineReference(text, span, references.find(item => item?.id === span.id))),
      '行内引用无效。'
    )
    const acceptanceCheckId=input.acceptanceCheckId
    if (acceptanceCheckId!==undefined)
      check(human(channel.actorId) && cfg.acceptanceChecks.some(rule=>rule.id===acceptanceCheckId),'验收检查须由该条消息的真人发送者从已授权配置中指定。')
    const parent=quoted && !human(channel.actorId) && cfg.visibility==='group' ? quoted : null
    const message = {
      origin: 'ingress',
      timingSource:recorded ? 'author' : 'server',
      bindingOrigin,
      channelVersion: version,
      ...(parent && {topicId:parent.topicId ?? parent.id,chainDepth:(parent.chainDepth ?? 0)+1}),
      ...(acceptanceCheckId && {acceptanceCheckId}),
      humanIds: cfg.humanIds,
      disclosure: cfg.disclosure,
      ...this.address(cfg, input.audience ?? replyAudience, channel.actorId),
      audienceSource:input.audience != null ? 'explicit' : replyAudience ? 'reply' : 'channel',
      id: messageId,
      actorId: channel.actorId,
      actorName: recorded ? channel.actorName : saved?.actorName || channel.actorName,
      membersAtSend:saved?.membersAtSend ?? this.membersAt(cfg,channel.actorId,channel.actorName,at),
      text,
      at,
      timeZone,
      mentionIds: mentions,
      replyToId: ref,
      references,
      inlineReferences,
      taskId: input.taskId ?? null,
      channel: cfg
    }
    if (saved?.origin === 'role') {
      // A client may echo the role's own published message after reconnecting.
      check(
        saved.actorId === message.actorId &&
          saved.text === message.text &&
          saved.at === message.at &&
          (!ref || saved.replyToId === ref),
        '相同消息 ID 已对应其他内容。',
        409
      )
      this.core.transaction(() => this.record(saved))
    } else this.core.transaction(() => this.record(message))
    this.flushObservations()
    this.kick()
    return { id: messageId, accepted: true }
  }

  membersAt(channel,speaker,speakerName,at) {
    const names=new Map(channel.memberNames.map(person=>[person.id,person.name]))
    if (speakerName) names.set(speaker,speakerName)
    const roles=channel.members.map(id=>({id,name:names.get(id),kind:'role'}))
    const humans=channel.humanIds.map(id=>{
      const name=names.get(id) ?? this.core.one('SELECT name FROM channel_human_name WHERE channel=? AND actor=? AND at<=? ORDER BY at DESC LIMIT 1',channel.id,id,at)?.name
      return {id,name:name ?? id,kind:'human'}
    })
    return [...roles,...humans]
  }

  address(channel, requested, speaker) {
    const target = requested ?? (channel.visibility === 'direct'
      ? human(speaker) ? channel.members[0] : channel.directPeerId
      : 'group')
    if (target === 'group' && channel.visibility === 'group') return { audience: target, audienceKind: 'group' }
    if (channel.members.includes(target)) return { audience: target, audienceKind: 'role' }
    if (human(target) && channel.humanIds.includes(target)) {
      return { audience: target, audienceKind: 'human' }
    }
    throw new PartnerError('发言对象不属于该会话。')
  }

  record(message) {
    const channel = message.channel
    const archived=message.timingSource==='author' ? this.checkRecordedTime(channel.id,message.at) : false
    if (message.timingSource!=='author') this.requireActive(channel.id)
    const id = hash(channel.id, message.id)
    const previous = this.core.one('SELECT envelope FROM channel_message WHERE id=?', id)
    if (previous) check(previous.envelope === encode(message), '相同消息 ID 已对应其他内容。', 409)
    else {
      this.core.run("INSERT INTO channel_origin VALUES(?,?,'message',?,?,NULL)",id,channel.id,message.at,encode(message.humanIds))
      this.core.run('INSERT INTO channel_message(id,channel,envelope) VALUES(?,?,?)', id, channel.id, encode(message))
      const { channel: cfg, origin, ...body } = message
      this.output(channel.id, { type: 'message', ...body, spaceId: cfg.spaceId, observerIds: cfg.members })
    }
    for (const role of channel.members) {
      const state=archived?'archived':role===message.actorId?'sent':'pending'
      this.core.run('INSERT OR IGNORE INTO channel_receipt(message,role,state) VALUES(?,?,?)',id,role,state)
    }
  }

  output(channelId, data, humanIds = data.humanIds ?? this.channel(channelId).humanIds) {
    if (this.retirement(channelId)) return
    this.core.run('INSERT INTO channel_output(channel,data) VALUES(?,?)', channelId, encode({ ...data, humanIds }))
    queueMicrotask(() => this.events.emit(channelId))
  }

  read(channel, after = 0) {
    this.requireActive(channel.id)
    check(Number.isSafeInteger(after) && after >= 0, '游标无效。')
    const actor = channel.actorId
    const outputs =
      human(actor)
        ? this.core.rows(
            `SELECT seq,data FROM channel_output o WHERE channel=? AND seq>?
             AND EXISTS(SELECT 1 FROM json_each(o.data,'$.humanIds') WHERE value=?) ORDER BY seq LIMIT 150`,
            channel.id, after, actor
          )
        : !actor ? this.core.rows(
            'SELECT seq,data FROM channel_output WHERE channel=? AND seq>? ORDER BY seq LIMIT 150',
            channel.id,
            after
          )
        : this.core.rows(
            `SELECT seq,data FROM channel_output o WHERE o.channel=? AND o.seq>? AND (
        json_extract(data,'$.roleId')=? OR json_extract(data,'$.task.roleId')=? OR
        (json_extract(data,'$.type') IN ('received','recalling','issue') AND EXISTS (SELECT 1 FROM channel_message m WHERE m.channel=o.channel
         AND json_extract(m.envelope,'$.id')=json_extract(o.data,'$.messageId') AND json_extract(m.envelope,'$.actorId')=?)) OR
        (json_extract(data,'$.type')='message' AND EXISTS (SELECT 1 FROM channel_message m JOIN channel_receipt r ON r.message=m.id
          WHERE m.channel=o.channel AND json_extract(m.envelope,'$.id')=json_extract(o.data,'$.id') AND r.role=?)))
        ORDER BY seq LIMIT 150`,
            channel.id,
            after,
            actor,
            actor,
            actor,
            actor
          )
    return outputs.map((row) => ({ ...decode(row.data), seq: row.seq }))
  }

  kick() {
    if (this.scheduled || this.closed) return
    this.scheduled = true
    setImmediate(() => {
      this.scheduled = false
      this.pump()
    }).unref()
  }

  project(id, message) {
    const cfg = message.channel
    const missing = this.core
      .rows('SELECT role FROM channel_receipt WHERE message=? AND projected=0 ORDER BY role', id)
      .map((r) => r.role)
    if (missing.length) {
      const actorName = message.actorName
      this.service.observe(
        {
          id,
          spaceId: cfg.id,
          spaceName: cfg.spaceName,
          clientId: cfg.clientId,
          actorId: message.actorId,
          actorName,
          text: message.text,
          at: message.at,
          timeZone: message.timeZone,
          visibility: cfg.visibility,
          kind: 'message',
          observerIds: cfg.members,
          mentionIds: message.mentionIds,
          membersAtSend:message.membersAtSend,
          audience: message.audience,
          audienceSource: message.audienceSource,
          audienceKind: message.audienceKind,
          disclosure: cfg.disclosure,
          ...(message.origin === 'role' && message.choiceEventId && {choiceEventId:message.choiceEventId}),
          humanIds: message.humanIds,
          ...(cfg.directPeerId && { directPeerId: cfg.directPeerId }),
          ...(message.replyIntent && {replyIntent:message.replyIntent}),
          ...(message.replyToId && { replyToId: hash(cfg.id, message.replyToId) })
        },
        missing
      )
      this.core.run(
        "UPDATE channel_receipt SET projected=1,state=CASE WHEN state='sent' THEN 'done' ELSE state END WHERE message=? AND role IN(SELECT value FROM json_each(?))",
        id,encode(missing)
      )
    }
  }

  origin(id) {
    const row=this.core.one(`SELECT o.id,o.kind,o.channel,o.at,v.config,m.envelope FROM channel_origin o
      LEFT JOIN channel_version v ON v.id=o.binding_version LEFT JOIN channel_message m ON m.id=o.id WHERE o.id=?`,id)
    if (!row) return null
    if (row.kind==='message') return {...decode(row.envelope),anchorKind:'message',anchorId:row.id}
    const channel={...decode(row.config),id:row.channel}
    return {anchorKind:'binding',anchorId:row.id,channel,humanIds:channel.humanIds,timeZone:channel.timeZone,at:row.at}
  }

  flushRegistrations() {
    for (const row of this.core.rows('SELECT origin FROM registration_delivery WHERE projected=0 ORDER BY rowid LIMIT 100')) {
      const origin=this.origin(row.origin)
      const channel=origin.channel
      if (channel.members.length) {
        const event={id:origin.anchorId,spaceId:channel.id,spaceName:channel.spaceName,kind:'channel_binding',
          clientId:channel.clientId,visibility:channel.visibility,at:origin.at,timeZone:origin.timeZone,
          actorId:'system',actorName:'渠道服务',observerIds:channel.members,humanIds:channel.humanIds,
          directPeerId:channel.directPeerId,disclosure:channel.disclosure,text:'渠道服务已登记本次成员和授权范围。'}
        this.service.observe(event,channel.members)
      }
      this.core.run('UPDATE registration_delivery SET projected=1 WHERE origin=?',row.origin)
    }
  }

  flushObservations() {
    this.flushRegistrations()
    for (const row of this.core.rows(`SELECT DISTINCT m.id,m.envelope FROM channel_message m JOIN channel_receipt r
      ON r.message=m.id WHERE r.projected=0 ORDER BY m.rowid LIMIT 200`)) {
      try {
        this.project(row.id, decode(row.envelope))
      } catch (error) {
        console.error('角色观察投递未完成', row.id, error.message)
      }
    }
  }

  renewLeases() {
    const now = this.service.clock()
    this.core.run(
      "UPDATE channel_receipt SET lease_until=? WHERE state='pending' AND lease=? AND lease_until>?",
      now + leaseMs,
      this.worker,
      now
    )
    this.core.run(
      "UPDATE channel_task SET lease_until=? WHERE status='running' AND lease=? AND lease_until>?",
      now + leaseMs,
      this.worker,
      now
    )
    for (const row of this.core.rows("SELECT * FROM channel_task WHERE status='running' AND lease_until<=?", now)) {
      const write = decode(row.config).writeAccess
      this.core.transaction(() => {
        if (
          this.core.run(
            "UPDATE channel_task SET status=?,error=?,lease=NULL,lease_until=0 WHERE id=? AND status='running' AND lease_until<=?",
            write ? 'interrupted' : 'queued',
            write ? '服务执行中断，继续前请核对上次执行造成的改动。' : null,
            row.id,
            now
          ).changes
        ) {
          this.interruptAttempts(row.id,'interrupted','执行租约已过期。')
          this.taskOutput(row.id)
        }
      })
    }
    for (const entry of this.active.values())
      if (entry.task) {
        const task = this.core.one('SELECT lease,status FROM channel_task WHERE id=?', entry.task)
        if (task.lease !== this.worker || task.status !== 'running') {
          entry.cancelled = true
          this.service.cancelTurn(entry.turn)
        } else if (entry.turn && !entry.steering) void this.steer(entry)
      }
  }

  pump() {
    if (this.closed || this.service.closed) return
    this.renewLeases()
    this.flushObservations()
    for (const effect of this.core.rows('SELECT * FROM channel_effect WHERE projected=0 ORDER BY rowid LIMIT 100')) {
      try {
        this.service.observe(decode(effect.payload), [effect.role])
        this.core.run('UPDATE channel_effect SET projected=1 WHERE id=?', effect.id)
      } catch (error) {
        console.error('任务结果尚未记入观察', effect.id, error.message)
      }
    }
    const now = this.service.clock()
    // A second or later hop inside a group is scheduled at most once per role per pump interval.
    // Among ready receipts, alternate external and peer messages for each role, FIFO in each class.
    // Neither a busy group nor a fresh flood of client messages can monopolize that role's queue.
    const jobs = this.core.rows(`WITH candidates AS (
      SELECT r.*,m.envelope, json_extract(m.envelope,'$.origin')='ingress' AS external,
        (json_extract(m.envelope,'$.origin')='role' AND json_extract(m.envelope,'$.channel.visibility')='group'
        AND json_extract(m.envelope,'$.chainDepth')>1) AS paced
      FROM channel_receipt r JOIN channel_message m ON m.id=r.message
      WHERE r.state='pending' AND r.projected=1 AND r.due<=? AND r.lease_until<=?
        AND NOT EXISTS(SELECT 1 FROM channel_receipt held WHERE held.role=r.role AND held.lease_until>?)
    ), ready AS (
      SELECT c.*,row_number() OVER(PARTITION BY c.role ORDER BY
        (c.external=coalesce(clock.last_external,0)), c.seq) AS position
      FROM candidates c LEFT JOIN channel_peer_clock clock ON clock.role=c.role
      WHERE NOT c.paced OR coalesce(clock.next_at,0)<=?
    ) SELECT * FROM ready WHERE position=1 ORDER BY seq LIMIT 32`, now, now, now, now)
    for (const job of jobs) {
      if (this.active.size >= 12) break
      if (!this.service.roles().some((role) => role.id === job.role)) {
        this.core.run("UPDATE channel_receipt SET state='archived' WHERE seq=?", job.seq)
        continue
      }
      if (this.service.waitingWorker?.(job.role) || this.active.has('chat:' + job.role)) continue
      const claimed = this.core.transaction(() => {
        if (job.paced && this.core.one('SELECT 1 FROM channel_peer_clock WHERE role=? AND next_at>?',job.role,now)) return false
        const lease = this.core.run(`UPDATE channel_receipt SET lease=?,lease_until=? WHERE seq=? AND state='pending'
          AND due<=? AND lease_until<=? AND NOT EXISTS(SELECT 1 FROM channel_receipt WHERE role=? AND lease_until>?)`,
          this.worker,now+leaseMs,job.seq,now,now,job.role,now)
        if (lease.changes) this.core.run(`INSERT INTO channel_peer_clock(role,next_at,last_external) VALUES(?,?,?)
          ON CONFLICT(role) DO UPDATE SET next_at=max(next_at,excluded.next_at),last_external=excluded.last_external`,
          job.role,job.paced ? now+pumpInterval : 0,job.external)
        return lease.changes
      })
      if (!claimed) continue
      this.launch('chat:' + job.role, async (entry) => {
        try {
          await this.decide(job, entry)
        } catch (error) {
          if (this.closed) return
          if (error.code==='WAITING_WORKER') {
            this.core.run("UPDATE channel_receipt SET due=?,lease=NULL,lease_until=0 WHERE seq=? AND lease=? AND state='pending'",this.service.clock()+5000,job.seq,this.worker)
            return
          }
          if (error.code === 'MEMORY_PENDING') {
            // Filed observations are processing independently. The question remains a live receipt.
            const due = Math.max(this.service.clock()+1000,error.retryAt || 0)
            this.core.transaction(() => {
              const pending = this.core.run("UPDATE channel_receipt SET due=?,lease=NULL,lease_until=0 WHERE seq=? AND lease=? AND state='pending'",
                due,job.seq,this.worker)
              if (!pending.changes || !this.core.run('INSERT OR IGNORE INTO channel_recall_notice(receipt) VALUES(?)',job.seq).changes) return
              const message = decode(job.envelope)
              if (!this.channel(message.channel.id).members.includes(job.role)) return
              this.output(message.channel.id,{type:'recalling',roleId:job.role,messageId:message.id},message.humanIds)
            })
            return
          }
          const tries = job.tries + 1
          const failed=tries>=2 || ["INFERENCE_STOPPED","INFERENCE_UNCERTAIN"].includes(error.code)
          const due = this.service.clock() + Math.min(600_000, 1000 * 2 ** Math.min(tries, 10))
          const reason = String(error.message || error).slice(0, 500)
          this.core.transaction(() => {
            const updated = this.core.run(
              "UPDATE channel_receipt SET state=?,tries=?,due=?,last_error=?,lease=NULL,lease_until=0 WHERE seq=? AND lease=? AND state='pending'",
              failed?"failed":"pending",tries, due, reason, job.seq, this.worker
            )
            if (!updated.changes || !failed && job.last_error === reason) return
            const message = decode(job.envelope)
            if (this.channel(message.channel.id).members.includes(job.role)) {
              this.output(message.channel.id, { type:'issue', roleId:job.role, messageId:message.id,
                error:reason + (failed?'\n本条消息已停止处理。':'\n服务端将重试一次。') }, this.channel(message.channel.id).humanIds.filter(id=>message.humanIds.includes(id)))
            }
          })
        }
      })
    }
    this.runTasks()
    this.life.pump()
  }

  launch(key, fn) {
    const entry = {}
    this.active.set(key, entry)
    void fn(entry)
      .catch((error) => {
        if (!this.closed) console.error('渠道作业失败', error)
      })
      .finally(() => {
        this.active.delete(key)
        this.kick()
      })
  }

  async turn(entry, input, onEvent = () => {}, environment) {
    const turn = this.service.openTurn(input)
    entry.turn = turn.id
    return this.service.execute(turn, input, onEvent,environment)
  }

  pacePeer(role) {
    this.core.run('UPDATE channel_peer_clock SET next_at=max(next_at,?) WHERE role=?',this.service.clock()+pumpInterval,role)
  }


  canAct(role, source, current) {
    const original=source.channel
    if (this.retirement(current.id) || !current.members.includes(role) || !original.members.includes(role) || original.disclosure==='participants' && current.disclosure!=='participants' ||
        current.visibility!==original.visibility) return false
    if (current.visibility==='direct') return current.directPeerId===original.directPeerId
    return original.disclosure==='public' || current.members.every(id=>original.members.includes(id)) &&
      current.humanIds.every(id=>source.humanIds.includes(id))
  }

  async decide(job, entry) {
    const msg = decode(job.envelope)
    if (job.role === msg.actorId) return
    const cfg = msg.channel
    entry.channelId=cfg.id
    const live=this.channel(cfg.id)
    const canAct = this.canAct(job.role, msg, live)
    const taskAccess=canAct && this.service.allowWrite && cfg.writeAccess && live.writeAccess && cfg.cwd===live.cwd ? 'write' : 'read'
    const tasks = canAct && cfg.cwd===live.cwd ? this.core.rows(
      'SELECT id,version,status,config FROM channel_task WHERE channel=? AND role=? ORDER BY rowid DESC',cfg.id,job.role)
      .filter(row=>this.taskAudience(row,live) && (!decode(row.config).writeAccess || taskAccess==='write'))
      .map(row=>({id:row.id,version:row.version,status:row.status,title:decode(row.config).title})) : []
    const scene=this.core.sceneFor(job.role,job.message)
    const context=topicOf(msg)
    const replies=this.core.one("SELECT count(*) n FROM channel_message WHERE channel=? AND json_extract(envelope,'$.topicId')=?",cfg.id,context.topic).n
    const work=this.core.one('SELECT count(*) n FROM channel_work_receipt WHERE channel=? AND topic=?',cfg.id,context.topic).n
    const registration=this.life.registrationId(cfg.id)

    const choice={role:job.role,message:job.message,audienceOrigin:registration}
    const held=()=>this.core.one("SELECT enacted FROM channel_receipt WHERE seq=? AND lease=? AND state='pending' AND lease_until>?",
      job.seq,this.worker,this.service.clock())
    const current=()=>!this.closed && !entry.cancelled && Boolean(held()) && registration===this.life.registrationId(cfg.id)
    const referencesAllowed=canAct && live.cwd===cfg.cwd && live.members.every(id=>cfg.members.includes(id)) &&
      live.humanIds.every(id=>msg.humanIds.includes(id))
    const prompt=[
      live.template,chatActionInstructions,'收到的原文保留发言时的称呼和引用；当前可送达的对象见 availableAudiences。',
      encode({tasks,selected:tasks.some(t=>t.id===msg.taskId)?msg.taskId:undefined,
        references:referencesAllowed ? msg.references : []})
    ].join('\n')
    const adjudication={
      scene:canAct ? this.core.sceneFor(job.role,registration) : scene,
      members:canAct ? this.membersAt(live,null,null,this.service.clock()) : [],
      isCurrent:current,
      draft:job.draft_origin===registration && job.draft ? decode(job.draft) : null,
      prepare:draft=>{
        if (!current()) return false
        this.core.run('UPDATE channel_receipt SET draft=?,draft_origin=? WHERE seq=?',encode(draft),registration,job.seq)
        return true
      },
      enact:result=>{
        // The selected alternative, personal learning, work/speech and a replay
        // marker are written under the same social.sqlite transaction.
        if (canAct) this.publishChoice(choice,msg,result,hash(job.message,job.role,'reply'))
        this.core.run('UPDATE channel_receipt SET enacted=1 WHERE seq=?',job.seq)
      }
    }
    try {
      await this.turn(entry,{id:hash(job.message,job.role),roleId:job.role,scene,prompt,
        peerTopic:msg.origin==="role" ? hash(cfg.id,context.topic) : undefined,
        cwd:canAct && live.cwd===cfg.cwd ? live.cwd : undefined,writeAccess:false,
        socialPressure:{consecutivePeerTurns:context.depth,topicReplies:replies,topicWork:work,
          canWork:canAct && live.cwd===cfg.cwd,canReply:canAct,taskAccess,tasks}
      },undefined,adjudication)
    } catch (error) {
      // A failed draft for an obsolete audience carries neither a valid
      // diagnostic for the current room nor a reason to delay its first retry.
      if (this.closed || registration===this.life.registrationId(cfg.id)) throw error
    }
    if (this.closed || entry.cancelled) return
    this.core.transaction(()=>{
      const receipt=held()
      if (!receipt) return
      if (!receipt.enacted) {
        // A registration ID changes even across leave/rejoin with the same
        // final roster. Persist the backoff across restarts to bound churn.
        const wait=job.scene_retries ? Math.min(30_000,250*2**Math.min(job.scene_retries-1,7)) : 0
        this.core.run("UPDATE channel_receipt SET draft=NULL,draft_origin=NULL,scene_retries=scene_retries+1,due=?,lease=NULL,lease_until=0 WHERE seq=?",
          this.service.clock()+wait,job.seq)
        return
      }
      if (job.paced) this.pacePeer(job.role)
      this.core.run("UPDATE channel_receipt SET state='done',draft=NULL,draft_origin=NULL,due=0,last_error=NULL,lease=NULL,lease_until=0 WHERE seq=?",job.seq)
      if (this.channel(cfg.id).members.includes(job.role))
        this.output(cfg.id,{type:'received',roleId:job.role,messageId:msg.id,observationId:job.message},msg.humanIds)
    })
  }

  quotedMessage(role,id,channel) {
    if (!id) return null
    const quote=this.origin(id)
    if (quote?.anchorKind!=='message' || quote.channel.id!==channel.id) return null
    const scene={spaceId:channel.id,visibility:channel.visibility,observerIds:channel.members,
      humanIds:channel.humanIds,directPeerId:channel.directPeerId}
    return this.core.canQuote(role,id,scene) ? quote : null
  }

  // Called within the receipt/wake transaction. A revision and its accompanying words share one commit.
  publishChoice(job, source, result, messageId) {
    const channel = this.channel(source.channel.id)
    const work = result.kind === 'work'
    if (!this.canAct(job.role, source, channel)) {
      if (work) this.rejectWork(job,source,'成员或披露范围已变化。')
      return null
    }
    const workQuote=work && this.quotedMessage(job.role,result.replyToId,channel)
    const accepted = work && (result.action && (!result.replyToId || workQuote)
      ? this.applyTask({...job,reportQuote:workQuote}, source, result.action)
      : this.rejectWork(job,source,'缺少可执行的任务参数或可见的交付引用。'))
    const actual = accepted ? 'work' : null
    const speech = work ? result.speech : result
    if (work && !accepted && speech?.when==='work_accepted') return null
    if (!['speak','ask'].includes(speech?.kind) || typeof speech.text!=='string' || !speech.text.trim()) return actual
    const quoted=this.quotedMessage(job.role,speech.replyToId,channel)
    if (speech.replyToId && !quoted) return actual
    const context = topicOf(source, job.independentRoot)
    const audience = speech.audience
    if (audience === 'group' && channel.visibility !== 'group') return actual
    if (audience && audience !== 'group' && !channel.members.includes(audience) && !channel.humanIds.includes(audience)) return actual
    this.speak(channel, job.role, speech.text, {
      id: messageId,
      replyToId: quoted?.id ?? null,
      audience,
      audienceSource:speech.audienceSource,
      choiceEventId: job.choiceEventId ?? job.message,
      topicId: quoted ? topicOf(quoted).topic : messageId,
      chainDepth: context.depth + 1
    })
    return actual ?? speech.kind
  }

  speak(channel, actorId, text, { id, replyToId = null, audience, audienceSource = audience ? 'explicit' : 'channel', taskId = null, chainDepth = 0, choiceEventId, topicId } = {}) {
    this.requireActive(channel.id)
    const at=this.service.clock(), actorName=this.service.activeRole(actorId).name
    const message = {
      origin: 'role',
      replyIntent:replyToId ? 'reply' : 'independent',
      humanIds: channel.humanIds,
      disclosure: channel.disclosure,
      ...this.address(channel, audience, actorId),
      audienceSource,
      chainDepth,
      ...(topicId && { topicId }),
      ...(choiceEventId && { choiceEventId }),
      timeZone: channel.timeZone,
      id: id || randomUUID(),
      actorId,
      actorName,
      membersAtSend:this.membersAt(channel,actorId,actorName,at),
      text,
      at,
      mentionIds: channel.members.includes(audience) || channel.humanIds.includes(audience) ? [audience] : [],
      taskId,
      replyToId,
      references: [],
      channel
    }
    this.record(message)
    if (choiceEventId) this.service.brain.recordPublication(actorId,choiceEventId,
      {messageId:hash(channel.id,message.id),spaceId:channel.id,at:message.at,delivery:Boolean(taskId)})
  }

  visibleTask(channel, id) {
    return this.core.one(`SELECT t.* FROM channel_task t WHERE t.id=? AND t.channel=?
      AND (t.role=? OR NOT EXISTS(SELECT 1 FROM task_choice c JOIN channel_origin o ON o.id=c.audience_origin
        WHERE c.task=t.id AND NOT EXISTS(SELECT 1 FROM json_each(o.humans) WHERE value=?)))`,
      token(id, '任务 ID'),channel.id,channel.actorId,channel.actorId)
  }

  taskView(row) {
    const cfg = decode(row.config)
    const source = this.origin(row.source)
    const acceptedWork=this.core.one(`SELECT operation,choice_event AS choiceEventId,source AS sourceId,topic AS topicId,
      depth AS chainDepth,at AS acceptedAt FROM channel_work_receipt WHERE task=? AND version=?`,row.id,row.version)
    const delivery=this.core.one(`SELECT d.*,json_extract(m.envelope,'$.id') AS message_id FROM task_delivery d
      JOIN channel_message m ON m.id=d.message WHERE d.task=? AND d.version=? ORDER BY d.rowid DESC LIMIT 1`,row.id,row.version)
    return {
      ...(acceptedWork && {acceptedWork}),
      ...(delivery && {delivery:{version:delivery.version,attemptId:delivery.attempt,messageId:delivery.message_id,
        verification:delivery.verification,...(delivery.verdict && {review:{verdict:delivery.verdict,reviewer:delivery.reviewer,at:delivery.reviewed}})}}),
      id: row.id,
      roleId: row.role,
      origin:{kind:source.anchorKind,eventId:source.anchorId,choiceEventId:cfg.choiceEventId,initiatedBy:cfg.initiatedBy},
      ...(source.anchorKind==='message' && {sourceMessageId:source.id}),
      title: cfg.title,
      instructions: cfg.instructions,
      access: cfg.writeAccess ? 'write' : 'read',
      status: row.status,
      version: row.version,
      at: source.at,
      createdAt: source.at,
      error: row.error,
      checkpoint: row.checkpoint && decode(row.checkpoint),
      revisions: this.core
        .rows('SELECT source,body,version,delivered FROM task_revision WHERE task=? ORDER BY version', row.id)
        .map((r) => ({
          id: r.source,
          instructions: r.body,
          version: r.version,
          delivered: Boolean(r.delivered)
        }))
    }
  }

  taskHumans(id) {
    const windows=this.core.rows('SELECT o.humans FROM task_choice c JOIN channel_origin o ON o.id=c.audience_origin WHERE c.task=? ORDER BY c.version',id)
      .map(row=>decode(row.humans))
    return windows[0].filter(person=>windows.every(window=>window.includes(person)))
  }

  taskOutput(id, receipt) {
    const row = this.core.one('SELECT * FROM channel_task WHERE id=?', id)
    const task = this.taskView(row)
    const source = this.origin(row.source)
    this.output(row.channel,{type:'task',task},this.taskHumans(id))
    const version=receipt?.version ?? row.version
    const attemptId=receipt?.attemptId
    const state=receipt?.status ?? row.status
    if (receipt) recordDeliveryReceipt(this,row,receipt,task.title)
    const authoritative=receipt && ['done','error','accepted','rejected'].includes(state)
    const idempotencyKey=hash('task-effect',id,version,attemptId ?? '',state)
    const payload = {
      id: idempotencyKey,
      spaceId: 'task:' + id,
      spaceName: task.title,
      actorId: 'system',
      actorName: '任务执行器',
      visibility: 'direct',
      kind:authoritative ? 'outcome' : 'task_state',
      ...(authoritative && {outcome:{choiceEventId:receipt.choiceEventId,actorId:row.role,
        status:['done','accepted'].includes(state)?'success':'failure',...(['accepted','rejected'].includes(state) && {attestation:'recipient_review'}),domain:'task',evidenceId:idempotencyKey,version,attemptId}}),
      observerIds: [row.role],
      mentionIds: [],
      at: this.service.clock(),
      timeZone: source.timeZone,
      text: taskObservationText({
        task: task.title,
        status:state,version,attemptId,choiceEventId:receipt?.choiceEventId,
        checkpoint:receipt?.checkpoint,reviewer:receipt?.reviewer,error:receipt?.error ?? row.error
      })
    }
    this.core.run(
      'INSERT OR IGNORE INTO channel_effect(id,role,payload) VALUES(?,?,?)',
      idempotencyKey,
      row.role,
      encode(payload)
    )
  }

  rejectWork(job,source,reason,notify=false) {
    const choice = job.choiceEventId ?? job.message
    const id = hash('work-not-accepted',job.role,choice)
    const payload = {id,kind:'task_state',spaceId:source.channel.id,spaceName:source.channel.spaceName,
      visibility:'direct',disclosure:'participants',observerIds:[job.role],actorId:'system',actorName:'任务调度器',
      choiceEventId:choice,at:this.service.clock(),timeZone:source.timeZone,
      text:encode({status:'not_accepted',choiceEventId:choice,reason})}
    const inserted = this.core.run('INSERT OR IGNORE INTO channel_effect(id,role,payload) VALUES(?,?,?)',id,job.role,encode(payload))
    if (notify && inserted.changes)
      this.output(source.channel.id,{type:'issue',roleId:job.role,messageId:source.id,error:reason},source.humanIds)
    return false
  }

  applyTask(job, msg, action) {
    const cfg = msg.channel
    const current = this.channel(cfg.id)
    if(this.fleet && (msg.actorId!=='user'||this.service.clock()-msg.at>600000) &&
       (action.access==='write'||action.kind!=='start'))
      return this.rejectWork(job,msg,'改变设备状态需要当前用户授权。',true)
    if (current.cwd !== cfg.cwd || !this.canAct(job.role, msg, current)) return this.rejectWork(job,msg,'工作区、成员或披露范围已变化。')
    const choiceEventId=job.choiceEventId ?? job.message
    if (this.core.one('SELECT 1 FROM channel_work_receipt WHERE role=? AND choice_event=?',job.role,choiceEventId)) return true
    const budget=topicOf(msg,job.independentRoot)
    budget.topic=job.reportQuote ? topicOf(job.reportQuote).topic : choiceEventId
    const rule=!job.choiceEventId && msg.acceptanceCheckId ? cfg.acceptanceChecks.find(rule=>rule.id===msg.acceptanceCheckId &&
      current.acceptanceChecks.some(check=>check.id===rule.id && check.command===rule.command)) : null
    if (!job.choiceEventId && msg.acceptanceCheckId && !rule) return this.rejectWork(job,msg,'选定的验收检查已经变化。',true)
    const acceptance=rule ? encode(rule) : null
    if (action.kind === 'start') {
      if (action.access === 'write' && (job.choiceEventId || !this.service.allowWrite || !cfg.writeAccess || !current.writeAccess))
        return this.rejectWork(job,msg,'此会话未授权写入。',true)
      const id = hash(choiceEventId, job.role, 'task')
      const inserted=this.core.run(
        "INSERT OR IGNORE INTO channel_task(id,channel,role,source,status,version,config) VALUES(?,?,?,?, 'queued',1,?)",
        id,
        cfg.id,
        job.role,
        job.message,
        encode({
          choiceEventId,
          initiatedBy:job.choiceEventId?'heartbeat':'conversation',
          title: action.title,
          instructions: action.instructions,
          cwd: cfg.cwd,
          writeAccess: action.access === 'write'
        })
      )
      if (inserted.changes) {
        this.recordTaskChoice(id,1,job,choiceEventId,acceptance,budget)
        this.taskOutput(id)
      }
      return true
    }
    const task = this.core.one(
      'SELECT * FROM channel_task WHERE id=? AND channel=? AND role=?',
      action.taskId,
      cfg.id,
      job.role
    )
    if (task && this.core.one('SELECT 1 FROM task_choice WHERE task=? AND choice_event=?',task.id,choiceEventId)) return true
    if (task && (!this.taskAudience(task,current) || decode(task.config).writeAccess && (job.choiceEventId || !this.service.allowWrite || !cfg.writeAccess || !current.writeAccess)))
      return this.rejectWork(job,msg,'此任务的工作区、受众或写入授权已变化。')
    if (!task || task.version !== action.version)
      return this.rejectWork(job,msg,'任务版本或归属已改变，请核对当前任务。',true)
    const version = task.version + 1
    this.recordTaskChoice(task.id,version,job,choiceEventId,acceptance,budget)
    this.core.run(
      'INSERT INTO task_revision(task,version,source,body) VALUES(?,?,?,?)',
      task.id,
      version,
      choiceEventId,
      action.instructions
    )
    this.core.run(
      "UPDATE channel_task SET version=?,status=CASE WHEN status='running' THEN 'running' ELSE 'queued' END,error=NULL WHERE id=?",
      version,
      task.id
    )
    this.taskOutput(task.id)
    const entry = this.active.get('task:' + job.role)
    if (entry?.task === task.id) queueMicrotask(() => this.steer(entry))
    return true
  }

  recordTaskChoice(task,version,job,choice,acceptance,budget) {
    this.core.run('INSERT INTO task_choice VALUES(?,?,?,?,?,?,?)',task,version,choice,job.message,job.audienceOrigin,acceptance,job.reportQuote?.anchorId ?? null)
    this.core.run(`INSERT INTO channel_work_receipt(role,choice_event,task,version,operation,channel,source,topic,depth,at)
      SELECT ?,?,id,?,?,channel,?,?,?,? FROM channel_task WHERE id=?`,job.role,choice,version,version===1?'start':'update',
      job.message,budget.topic,budget.depth+1,this.service.clock(),task)
    this.service.brain.recordWork(job.role,choice)
  }

  taskAudience(task,channel) {
    const sources=this.core.rows('SELECT audience_origin FROM task_choice WHERE task=?',task.id)
    return sources.every(row=>{
      const {channel:original}=this.origin(row.audience_origin)
      return channel.cwd===original.cwd && channel.disclosure===original.disclosure && channel.members.every(id=>original.members.includes(id)) &&
        channel.humanIds.every(id=>original.humanIds.includes(id))
    })
  }

  taskAttribution(task,version,attemptId) {
    const choice=this.core.one('SELECT c.choice_event,c.anchor,c.audience_origin,c.acceptance,c.reply_event,w.topic,w.depth FROM task_choice c JOIN channel_work_receipt w USING(task,version) WHERE c.task=? AND c.version=?',task,version)
    return {task,version,attemptId,choiceEventId:choice.choice_event,sourceId:choice.anchor,replyEventId:choice.reply_event,audienceOrigin:choice.audience_origin,topic:choice.topic,depth:choice.depth,acceptance:choice.acceptance && decode(choice.acceptance)}
  }

  claimAttempt(task,version,attemptId=randomUUID()) {
    const attribution=this.taskAttribution(task,version,attemptId)
    this.core.run("INSERT INTO task_attempt(task,version,attempt,started,status) VALUES(?,?,?,?,'running')",
      task,version,attemptId,this.service.clock())
    return attribution
  }

  finishAttempt(attribution,status,checkpoint,error) {
    if (!attribution) return
    const {task,version,attemptId}=attribution
    const closed=this.core.run(`UPDATE task_attempt SET status=?,finished=?,checkpoint=coalesce(?,checkpoint),error=?
      WHERE task=? AND version=? AND attempt=? AND finished IS NULL`,status,this.service.clock(),checkpoint?encode(checkpoint):null,
      error ?? null,task,version,attemptId)
    if (closed.changes) this.taskOutput(task,{...attribution,status,checkpoint,error})
  }

  interruptAttempts(task,status,error) {
    for (const row of this.core.rows('SELECT version,attempt FROM task_attempt WHERE task=? AND finished IS NULL',task))
      this.finishAttempt(this.taskAttribution(task,row.version,row.attempt),status,null,error)
  }

  async steer(entry) {
    if (!entry.turn || entry.steering || !entry.attribution || entry.ended || this.closed) return
    entry.steering=true
    try {
      for (const row of this.core.rows('SELECT * FROM task_revision WHERE task=? AND version>? AND delivered=0 ORDER BY version',
        entry.task,entry.attribution.version)) {
        const attributed=this.taskAttribution(entry.task,row.version,entry.attribution.attemptId)
        const instruction=attributed.acceptance ? row.body+'\n本版验收命令：'+encode(attributed.acceptance) : row.body
        if (!(await this.service.steer(entry.turn,{id:row.source,text:instruction}))) return
        if (this.closed || entry.cancelled || entry.ended || !this.taskLease(entry.task)) return
        this.core.transaction(()=>{
          this.finishAttempt(entry.attribution,'superseded',entry.checkpoint)
          entry.attribution=this.claimAttempt(entry.task,row.version,entry.attribution.attemptId)
          entry.checkpoint=null
          this.core.run('UPDATE task_revision SET delivered=1 WHERE task=? AND version=?',entry.task,row.version)
        })
      }
    } catch (error) {
      if (!this.closed && !entry.cancelled && !entry.ended)
        console.error('任务更新尚未送达',entry.task,error.message)
    } finally {entry.steering=false}
  }

  taskLease(id) {
    return this.core.one("SELECT * FROM channel_task WHERE id=? AND lease=? AND status='running' AND lease_until>?",id,this.worker,this.service.clock())
  }

  runTasks() {
    const tasks=this.core.rows("SELECT * FROM channel_task WHERE status='queued' ORDER BY rowid")
    for (const task of tasks) {
      if (this.active.size>=12) break
      const key='task:'+task.role
      if (this.active.has(key)) continue
      const config=decode(task.config)
      const channel=this.channel(task.channel)
      if (!this.taskAudience(task,channel) || !channel.members.includes(task.role) || !this.service.roles().some(role=>role.id===task.role) || config.writeAccess && !channel.writeAccess) {
        this.core.transaction(()=>{
          this.core.run("UPDATE channel_task SET status='interrupted',error=? WHERE id=? AND status='queued'",'执行权限已变化。',task.id)
          this.taskOutput(task.id)
        })
        continue
      }
      if(this.service.waitingWorker?.(task.role,config.cwd,task.session)) continue
      const attribution=this.core.transaction(()=>{
        const claimed=this.core.run(`UPDATE channel_task SET status='running',lease=?,lease_until=? WHERE id=? AND version=? AND status='queued'
          AND NOT EXISTS(SELECT 1 FROM channel_task held WHERE held.status='running' AND (held.role=? OR ?=1 OR json_extract(held.config,'$.writeAccess')=1))`,
          this.worker,this.service.clock()+leaseMs,task.id,task.version,task.role,Number(config.writeAccess))
        if (!claimed.changes) return null
        const attempt=this.claimAttempt(task.id,task.version)
        this.taskOutput(task.id,{...attempt,status:'running'})
        return attempt
      })
      if (attribution) this.launch(key,entry=>this.executeTask(task,config,attribution,entry))
    }
  }

  async executeTask(task,config,attribution,entry) {
    Object.assign(entry,{task:task.id,channel:task.channel,writeAccess:config.writeAccess,attribution})
    let activity=new Map()
    const checkpoint=(status,result={})=>{
      const active=entry.attribution
      const observed=[...activity.values()].filter(item=>item.version===active.version)
      // The task may have received a newer revision while the original execution was still streaming.
      const state=this.taskView(task)
      entry.checkpoint=taskCheckpoint(state,{id:active.attemptId,text:result.text,error:result.error,activity:observed},
        {now:this.service.clock(),outcome:status,revisions:active.version,proposed:result.checkpoint,previous:entry.checkpoint,acceptance:active.acceptance})
      return entry.checkpoint
    }
    const scene=this.core.sceneFor(task.role,attribution.sourceId)
    const recipientScene=this.core.sceneFor(task.role,attribution.audienceOrigin)
    const state=this.taskView(task)
    const input={
      id:attribution.attemptId,roleId:task.role,purpose:'task',choiceEventId:attribution.choiceEventId,taskAttribution:()=>({...entry.attribution}),
      scene,cwd:config.cwd,writeAccess:config.writeAccess,sessionId:task.session ?? undefined,
      prompt:['在本任务会话执行已授权工作，完成后给出公开结果。',config.instructions,checkpointInstructions,checkpointContext(state),
        ...(attribution.acceptance ? ['本版由发起人在来源消息选定的验收命令：'+encode(attribution.acceptance)] : []),
        '补充要求：'+encode(state.revisions)].filter(Boolean).join('\n')
    }
    const emit=event=>{
      if (this.closed || entry.cancelled || entry.ended || !this.taskLease(task.id)) return
      if (event.type==='steer') void this.steer(entry)
      if (event.type==='delivered') this.core.run('UPDATE task_revision SET delivered=1 WHERE task=? AND version<=?',task.id,entry.attribution.version)
      if (event.type!=='activity') return
      const item=event.event,previous=activity.get(item.id)
      activity.set(item.id,{...previous,...item,version:previous?.version ?? entry.attribution.version})
      this.core.transaction(()=>{
        const point=encode(checkpoint('running'))
        this.core.run('UPDATE channel_task SET checkpoint=? WHERE id=? AND lease=?',point,task.id,this.worker)
        this.core.run('UPDATE task_attempt SET checkpoint=? WHERE task=? AND version=? AND attempt=? AND finished IS NULL',
          point,task.id,entry.attribution.version,entry.attribution.attemptId)
        this.output(task.channel,{type:'activity',taskId:task.id,roleId:task.role,event:item},this.taskHumans(task.id))
      })
    }
    try {
      let result
      try {result=await this.turn(entry,input,emit,{scene:recipientScene})}
      catch(error) {
        if (error.code!=='RDS_SESSION_MISSING' || !input.sessionId || this.closed || entry.cancelled || !this.taskLease(task.id)) throw error
        this.core.transaction(()=>{
          this.finishAttempt(entry.attribution,'interrupted',checkpoint('interrupted'),String(error.message))
          entry.attribution=this.claimAttempt(task.id,entry.attribution.version)
        })
        activity=new Map()
        entry.checkpoint=null
        input.id=entry.attribution.attemptId
        delete input.sessionId
        result=await this.turn(entry,input,emit,{scene:recipientScene})
      }
      entry.ended=true
      if (entry.cancelled || this.closed) return
      this.core.transaction(()=>{
        const current=this.taskLease(task.id)
        if (!current) return
        const point=checkpoint('finished',result)
        const pending=current.version>entry.attribution.version
        this.core.run('UPDATE channel_task SET session=?,status=?,checkpoint=?,error=NULL,lease=NULL,lease_until=0 WHERE id=?',
          result.sessionId ?? null,pending?'queued':point.outcome,encode(point),task.id)
        if (!pending) this.deliverTask(task,entry.attribution,point)
        this.finishAttempt(entry.attribution,point.outcome,point)
      })
    } catch(error) {
      entry.ended=true
      if (entry.cancelled || this.closed) return
      this.core.transaction(()=>{
        const current=this.taskLease(task.id)
        if (!current) return
        if(error.code==='WAITING_WORKER') {
          this.core.run("UPDATE channel_task SET status='queued',lease=NULL,lease_until=0 WHERE id=?",task.id)
          this.finishAttempt(entry.attribution,'interrupted',null,'等待执行节点')
          this.taskOutput(task.id)
          return
        }
        const reason=String(error.message).slice(0,2000)
        const point=checkpoint('error',{error:reason})
        this.core.run('UPDATE channel_task SET status=?,checkpoint=?,error=?,lease=NULL,lease_until=0 WHERE id=?',
          current.version>entry.attribution.version?'queued':'error',encode(point),reason,task.id)
        if (current.version===entry.attribution.version) this.deliverTask(task,entry.attribution,point)
        this.finishAttempt(entry.attribution,'error',point,reason)
      })
    }
  }

  deliverTask(task,attribution,point) {
    const channel=this.channel(task.channel)
    if (!channel.members.includes(task.role) || !this.taskAudience(task,channel)) return
    const quoted=this.quotedMessage(task.role,attribution.replyEventId,channel)
    const id=hash(task.id,attribution.version,attribution.attemptId,'delivery')
    const text=point.outcome==='done' ? point.result || '指定的验收检查已通过。'
      : point.outcome==='error' ? '本次执行失败，任务记录中已保存阻塞原因。'
      : ['任务交付（待核实）',point.result,...point.blockers.map(item=>'阻塞：'+item),...point.remaining.map(item=>'待办：'+item)].filter(Boolean).join('\n')
    this.speak(channel,task.role,text,{id,replyToId:quoted?.id ?? null,taskId:task.id,choiceEventId:attribution.choiceEventId,
      topicId:attribution.topic,chainDepth:attribution.depth+1})
    this.core.run('INSERT INTO task_delivery(task,version,attempt,message,verification) VALUES(?,?,?,?,?)',
      task.id,attribution.version,attribution.attemptId,hash(channel.id,id),point.outcome)
  }

  reviewTask(channel,{taskId,version,attemptId,verdict}) {
    check(Number.isSafeInteger(version) && version>0 && ['accepted','rejected'].includes(verdict),'交付回执格式无效。')
    const task=token(taskId,'任务 ID'),attempt=token(attemptId,'尝试 ID')
    return this.core.transaction(()=>{
      const row=this.core.one(`SELECT d.*,t.role,m.envelope FROM task_delivery d JOIN channel_task t ON t.id=d.task
        JOIN channel_message m ON m.id=d.message WHERE d.task=? AND d.version=? AND d.attempt=? AND t.channel=?`,task,version,attempt,channel.id)
      check(row && row.role!==channel.actorId,'只能验收自己收到的他人交付。',403)
      const received=human(channel.actorId)?decode(row.envelope).humanIds.includes(channel.actorId):
        this.core.one('SELECT 1 FROM channel_receipt WHERE message=? AND role=? AND projected=1',row.message,channel.actorId)
      check(received,'未收到这份交付。',403)
      check(row.verification==='unverified','此交付已有执行器核验结果。',409)
      if (row.verdict) {
        check(row.verdict===verdict && row.reviewer===channel.actorId,'交付已由收件人验收。',409)
        return {taskId:task,version,attemptId:attempt,verdict}
      }
      this.core.run('UPDATE task_delivery SET verdict=?,reviewer=?,reviewed=? WHERE task=? AND version=? AND attempt=?',
        verdict,channel.actorId,this.service.clock(),task,version,attempt)
      this.core.run("UPDATE channel_task SET status=? WHERE id=? AND version=? AND status='unverified'",
        verdict==='accepted'?'done':'error',task,version)
      this.taskOutput(task,{...this.taskAttribution(task,version,attempt),status:verdict,reviewer:channel.actorId})
      this.kick()
      return {taskId:task,version,attemptId:attempt,verdict}
    })
  }

  stop(channel, taskId) {
    const row = this.visibleTask(channel,taskId)
    check(row, '没有此任务。', 404)
    const entry = this.active.get('task:' + row.role)
    if (entry?.task === row.id) {
      entry.cancelled = true
      this.service.cancelTurn(entry.turn)
    }
    if (['queued', 'running', 'interrupted'].includes(row.status)) {
      this.core.transaction(()=>{
        this.core.run("UPDATE channel_task SET status='stopped',version=version+1,lease=NULL,lease_until=0 WHERE id=?",row.id)
        this.interruptAttempts(row.id,'stopped','任务已停止。')
        this.taskOutput(row.id)
      })
    }
    return { id: row.id, status: this.core.one('SELECT status FROM channel_task WHERE id=?', row.id).status }
  }

  close() {
    if (this.closed) return
    this.closed = true
    if(!this.service.closed) {
      this.core.run('UPDATE channel_receipt SET lease=NULL,lease_until=0 WHERE lease=?', this.worker)
      this.core.run('UPDATE channel_task SET lease_until=0 WHERE lease=?', this.worker)
    }
    this.life.close()
    clearInterval(this.timer)
    for (const entry of this.active.values()) if (entry.turn) this.service.cancelTurn(entry.turn)
    this.events.removeAllListeners()
  }
}
