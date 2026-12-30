import { randomUUID } from 'node:crypto'
import { waitingWorker, uncertain } from './runtime/remote.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'

const defaults = Object.freeze({ day:96, month:960, role:60, background:36, wake:6, event:12, peerTopic:24, promptBytes:256000 })
const stopped = message => Object.assign(new Error(message), {code:'INFERENCE_STOPPED',status:429})
const fatal = error => /\b40[123]\b|insufficient[_ ](?:balance|quota)|余额不足|invalid_api_key/i.test(
  [error.status,error.statusCode,error.code,error.message].join(' '))

// Reserve before dispatch. A crashed, cancelled or failed invocation still costs a slot.
export class Inference {
  context = new AsyncLocalStorage()
  constructor(core, execute, overrides={}, remote) {
    this.remote = remote
    this.core=core
    this.execute=execute
    this.limits={...defaults,...overrides}
    for (const [key,n] of Object.entries(this.limits)) {
      if (!Object.hasOwn(defaults,key) || !Number.isSafeInteger(n) || n<0) throw Error('无效的推理限额 '+key)
    }
    core.db.exec(`
      CREATE TABLE IF NOT EXISTS inference_policy(id INTEGER PRIMARY KEY CHECK(id=1),paused INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inference_log(
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL,
        purpose TEXT NOT NULL, event TEXT, peer_topic TEXT, background INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS inference_day ON inference_log(day);
      CREATE INDEX IF NOT EXISTS inference_event ON inference_log(role,event);
      CREATE TABLE IF NOT EXISTS inference_dispatch(
        job_id TEXT PRIMARY KEY, log_id INTEGER UNIQUE NOT NULL, worker TEXT NOT NULL,
        deadline INTEGER NOT NULL, state TEXT NOT NULL);
      UPDATE inference_dispatch SET state='unknown' WHERE state='reserved';
      CREATE TABLE IF NOT EXISTS inference_stop(provider TEXT PRIMARY KEY,reason TEXT NOT NULL);
    `)
  }
  scope(metadata,fn) { return this.context.run(metadata,fn) }
  day() { return new Date(this.core.clock()).toISOString().slice(0,10) }
  paused(){return !!this.core.one('SELECT paused FROM inference_policy WHERE id=1')?.paused}
  setPaused(paused){
    this.core.run('INSERT OR REPLACE INTO inference_policy VALUES(1,?)',Number(paused))
    return this.status()
  }
  status() {
    const day=this.day()
    return {day,paused:this.paused(),limits:this.limits,stops:this.core.rows('SELECT * FROM inference_stop'),
      monthCount:this.core.one('SELECT count(*) n FROM inference_log WHERE day>=?',day.slice(0,7)).n,
      usage:this.core.rows('SELECT role,provider,purpose,background,count(*) n FROM inference_log WHERE day=? GROUP BY role,provider,purpose,background',day)}
  }
  suspended(role,provider) {
    if(this.paused()) return true
    if (this.core.one('SELECT 1 FROM inference_stop WHERE provider=?',provider)) return true
    const day = this.day()
    const row = this.core.one(`SELECT count(*) AS total,
      count(*) FILTER (WHERE day=?) AS today,
      count(*) FILTER (WHERE day=? AND role=?) AS personal
      FROM inference_log WHERE day>=?`,day,day,role,day.slice(0,7))
    return row.total >= this.limits.month || row.today >= this.limits.day || row.personal >= this.limits.role
  }
  resume(provider) {
    if (typeof provider!=='string') throw Object.assign(Error('缺少运行时名称'),{status:400})
    this.core.run('DELETE FROM inference_stop WHERE provider=?',provider)
    return this.status()
  }
  async invoke(role,purpose,options) {
    options.signal?.throwIfAborted()
    if(this.paused()) throw waitingWorker()
    const {core,limits}=this
    const provider=options.type
    // Selection and reservation occur in the same event-loop turn. A lost
    // connection after delivery is charged exactly once, never replayed.
    const jobId = this.remote && randomUUID()
    if (jobId && (!options.deviceId || this.remote.select(provider,options.deviceId) !== options.deviceId)) throw waitingWorker()
    const writing=purpose==="extract" || purpose==="organize"
    const {event=null,wake=false,peerTopic=null}=writing ? {} : this.context.getStore()??{}
    const background=Number(wake || writing)
    if (Buffer.byteLength(options.prompt??'')>limits.promptBytes) throw stopped('推理输入过长，已停止。')
    core.transaction(()=>{
      if (jobId && event && core.one(`SELECT 1 FROM inference_log l JOIN inference_dispatch d ON d.log_id=l.id
        WHERE l.role=? AND l.event=? AND l.purpose<>'lookup' AND d.state='unknown'`,role,event)) throw uncertain()
      if (core.one('SELECT 1 FROM inference_stop WHERE provider=?',provider)) throw stopped(provider+' 已停用，请在管理页解除。')
      const {day,monthCount,usage}=this.status()
      const count=filter=>usage.filter(filter).reduce((n,r)=>n+r.n,0)
      if (monthCount>=limits.month || count(()=>true)>=limits.day || count(r=>r.role===role)>=limits.role ||
          background && count(r=>r.background)>=limits.background || wake && count(r=>r.purpose==='wake')>=limits.wake ||
          peerTopic && core.one('SELECT count(*) n FROM inference_log WHERE day=? AND peer_topic=?',day,peerTopic).n>=limits.peerTopic ||
          event && core.one('SELECT count(*) n FROM inference_log WHERE role=? AND event=?',role,event).n>=limits.event)
        throw stopped('已达到推理启动次数上限，本次处理停止。')
      const row = core.run('INSERT INTO inference_log(day,role,provider,purpose,event,peer_topic,background) VALUES(?,?,?,?,?,?,?)',
        day,role,provider,wake?'wake':purpose,event,peerTopic,background)
      if (jobId) core.run("INSERT INTO inference_dispatch VALUES(?,?,?,?,'reserved')",
        jobId,row.lastInsertRowid,options.deviceId,core.clock()+(options.timeoutMs || 900000))
    })
    try {
      const result = await this.execute(jobId ? {...options,jobId,roleId:role,purpose} : options)
      if (jobId && (core.db.isOpen === false || !core.run("UPDATE inference_dispatch SET state='done' WHERE job_id=? AND state='reserved'",jobId).changes)) throw uncertain()
      return result
    } catch(error) {
      if (jobId) {
        if (core.db.isOpen === false) throw uncertain()
        if (error.code === 'WAITING_WORKER') {
          // This code is reserved for a transport refusal before send.
          core.transaction(()=>{
            const row = core.one("DELETE FROM inference_dispatch WHERE job_id=? AND state='reserved' RETURNING log_id",jobId)
            if (row) core.run('DELETE FROM inference_log WHERE id=?', row.log_id)
          })
          throw error
        }
        const unknown = error.code === 'INFERENCE_UNCERTAIN' || options.signal?.aborted
        core.run("UPDATE inference_dispatch SET state=? WHERE job_id=? AND state='reserved'",unknown?'unknown':'failed',jobId)
        if (unknown) throw uncertain()
      }
      if (fatal(error)) {
        core.run('INSERT OR REPLACE INTO inference_stop VALUES(?,?)',provider,'认证、权限或余额异常')
        throw stopped(provider+' 已因认证、权限或余额异常停用。')
      }
      throw error
    }
  }
}
