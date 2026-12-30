import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { check } from './config.mjs'
import { redact } from './services.mjs'

// Keep the dedupe key after delivery. Trim acknowledged result bodies rather than
// forgetting whether an action ran when its final packet or connection was lost.
export class Journal {
  constructor(file) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS job(
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, kind TEXT NOT NULL,
        response TEXT, ack INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL
      );
      UPDATE job SET response='{"error":"设备进程中断，执行结果未知，请核对状态"}' WHERE response IS NULL;
    `)
    this.db.prepare("UPDATE job SET response='{}' WHERE ack=1 AND at<? AND response<>'{}'").run(Date.now()-86400000)
    this.queue = new Map()
  }
  close() { this.db.close() }
  ack(id) { this.db.prepare('UPDATE job SET ack=1 WHERE id=? AND response IS NOT NULL').run(id) }
  *pending() {
    for (const row of this.db.prepare("SELECT id,response FROM job WHERE ack=0 AND response IS NOT NULL AND kind='service' ORDER BY at").iterate())
      yield {type:'result',id:row.id,...JSON.parse(row.response)}
  }
  async execute({id,op,payload}, work) {
    const digest = createHash('sha256').update(JSON.stringify([op,payload])).digest('hex')
    const prior = this.db.prepare('SELECT * FROM job WHERE id=?').get(id)
    if (prior) {
      check(prior.digest === digest,'相同任务标识对应不同内容')
      check(prior.response && prior.response !== '{}','任务已领取，禁止重复执行')
      return JSON.parse(prior.response)
    }
    const durable = op === 'service' || op === 'run'
    if (durable) this.db.prepare('INSERT INTO job(id,digest,kind,at) VALUES(?,?,?,?)').run(id,digest,op,Date.now())
    const invoke = async () => {
      let response
      try {
        response = {result:await work()}
      } catch (error) {
        const status = Number(error.status ?? error.statusCode)
        const prefix = [401,402,403].includes(status) ? 'HTTP ' + status + ' ' : ''
        const message = error.name === 'AbortError' ? '任务已取消，已开始的操作请核对实际状态'
          : op === 'service' && error.code ? '设备服务管理器操作失败，请在本机检查服务状态'
          : prefix + redact(String(error.message)).slice(0,800)
        response = {error:op === 'run' ? {message,code:error.code} : message}
      }
      if (durable) {
        // Never persist prompts, thought text, tokens or native CLI responses.
        const saved = op === 'service' ? response : {error:'推理任务已处理，禁止重复调用'}
        this.db.prepare('UPDATE job SET response=?,ack=? WHERE id=?').run(JSON.stringify(saved),op === 'service' ? 0 : 1,id)
      }
      return response
    }
    if (op !== 'service') return invoke()
    const key = payload.resourceId
    const task = (this.queue.get(key) || Promise.resolve()).then(invoke,invoke)
    this.queue.set(key,task)
    try { return await task } finally { if (this.queue.get(key) === task) this.queue.delete(key) }
  }
}
