import { AsyncLocalStorage } from 'node:async_hooks'

const defaults = Object.freeze({ day:96, month:960, role:60, background:36, wake:6, event:12, peerTopic:24, promptBytes:256000 })
const stopped = message => Object.assign(new Error(message), {code:'INFERENCE_STOPPED',status:429})
const fatal = error => /\b40[123]\b|insufficient[_ ](?:balance|quota)|余额不足|invalid_api_key/i.test(
  [error.status,error.statusCode,error.code,error.message].join(' '))

// Reserve before dispatch. A crashed, cancelled or failed invocation still costs a slot.
export class Inference {
  context = new AsyncLocalStorage()
  constructor(core, execute, overrides={}) {
    this.core=core
    this.execute=execute
    this.limits={...defaults,...overrides}
    for (const [key,n] of Object.entries(this.limits)) {
      if (!Object.hasOwn(defaults,key) || !Number.isSafeInteger(n) || n<0) throw Error('无效的推理限额 '+key)
    }
    core.db.exec(`
      CREATE TABLE IF NOT EXISTS inference_log(
        id INTEGER PRIMARY KEY, day TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL,
        purpose TEXT NOT NULL, event TEXT, peer_topic TEXT, background INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS inference_day ON inference_log(day);
      CREATE INDEX IF NOT EXISTS inference_event ON inference_log(role,event);
      CREATE TABLE IF NOT EXISTS inference_stop(provider TEXT PRIMARY KEY,reason TEXT NOT NULL);
    `)
  }
  scope(metadata,fn) { return this.context.run(metadata,fn) }
  day() { return new Date(this.core.clock()).toISOString().slice(0,10) }
  status() {
    const day=this.day()
    return {day,limits:this.limits,stops:this.core.rows('SELECT * FROM inference_stop'),
      monthCount:this.core.one('SELECT count(*) n FROM inference_log WHERE day>=?',day.slice(0,7)).n,
      usage:this.core.rows('SELECT role,provider,purpose,background,count(*) n FROM inference_log WHERE day=? GROUP BY role,provider,purpose,background',day)}
  }
  resume(provider) {
    if (typeof provider!=='string') throw Object.assign(Error('缺少运行时名称'),{status:400})
    this.core.run('DELETE FROM inference_stop WHERE provider=?',provider)
    return this.status()
  }
  async invoke(role,purpose,options) {
    options.signal?.throwIfAborted()
    const {core,limits}=this
    const provider=options.type
    const writing=purpose==="extract" || purpose==="organize"
    const {event=null,wake=false,peerTopic=null}=writing ? {} : this.context.getStore()??{}
    const background=Number(wake || writing)
    if (Buffer.byteLength(options.prompt??'')>limits.promptBytes) throw stopped('推理输入过长，已停止。')
    core.transaction(()=>{
      if (core.one('SELECT 1 FROM inference_stop WHERE provider=?',provider)) throw stopped(provider+' 已停用，请在管理页解除。')
      const {day,monthCount,usage}=this.status()
      const count=filter=>usage.filter(filter).reduce((n,r)=>n+r.n,0)
      if (monthCount>=limits.month || count(()=>true)>=limits.day || count(r=>r.role===role)>=limits.role ||
          background && count(r=>r.background)>=limits.background || wake && count(r=>r.purpose==='wake')>=limits.wake ||
          peerTopic && core.one('SELECT count(*) n FROM inference_log WHERE day=? AND peer_topic=?',day,peerTopic).n>=limits.peerTopic ||
          event && core.one('SELECT count(*) n FROM inference_log WHERE role=? AND event=?',role,event).n>=limits.event)
        throw stopped('已达到推理启动次数上限，本次处理停止。')
      core.run('INSERT INTO inference_log(day,role,provider,purpose,event,peer_topic,background) VALUES(?,?,?,?,?,?,?)',
        day,role,provider,wake?'wake':purpose,event,peerTopic,background)
    })
    try { return await this.execute(options) }
    catch(error) {
      if (fatal(error)) {
        core.run('INSERT OR REPLACE INTO inference_stop VALUES(?,?)',provider,'认证、权限或余额异常')
        throw stopped(provider+' 已因认证、权限或余额异常停用。')
      }
      throw error
    }
  }
}
