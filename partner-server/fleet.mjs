import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { problem, token } from './companion/protocol.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
export function requireThat(ok, reason, status = 400) {
  if (!ok) throw problem(reason, status)
}
const waiting = () => Object.assign(problem('等待有权限的设备上线。',409), {code:'WAITING_WORKER'})
const lost = () => Object.assign(problem('执行结果待核实，不会自动重试。',409), {code:'INFERENCE_UNCERTAIN'})
function send(ws, data) {
  const json = JSON.stringify(data)
  if (ws.readyState !== 1 || ws.bufferedAmount > 8*1024*1024 || Buffer.byteLength(json) > 8*1024*1024)
    throw problem('设备连接不可用或请求过大。',409)
  ws.send(json)
}
export class Fleet {
  peers = new Map()
  jobs = new Map()
  sockets = new WebSocketServer({noServer:true,perMessageDeflate:false,maxPayload:8*1024*1024})
  init(service,channels) {
    this.db = service.companion
    this.channels = channels
    this.accountId = service.data.id
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS device(id TEXT PRIMARY KEY, name TEXT NOT NULL,kind TEXT NOT NULL,
        digest TEXT UNIQUE NOT NULL,resources TEXT DEFAULT '[]',seen INTEGER NOT NULL,revoked INTEGER);
      CREATE TABLE IF NOT EXISTS pairing(digest TEXT PRIMARY KEY,kind TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS execution(id TEXT PRIMARY KEY,device TEXT NOT NULL,request TEXT NOT NULL,
        state TEXT NOT NULL,result TEXT,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_event(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,state TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inference_job(id TEXT PRIMARY KEY,device TEXT NOT NULL,op TEXT NOT NULL,
        state TEXT NOT NULL,started INTEGER NOT NULL,finished INTEGER);
      UPDATE inference_job SET state='unknown' WHERE state='sent';
      UPDATE execution SET state='unknown' WHERE state='dispatched';
    `)
    this.timer=setInterval(()=>{
      const now=Date.now()
      for(const [id,peer] of this.peers) {
        if(now-peer.seen>60000) peer.ws.terminate()
        else if(peer.ws.readyState===1) peer.ws.ping()
      }
      this.db.run('DELETE FROM pairing WHERE expires<=?',now)
    },20000).unref()
    this.sockets.on('connection',ws=>this.connect(ws))
  }
  close() {
    clearInterval(this.timer)
    for(const ws of this.sockets.clients) ws.terminate()
    for(const job of this.jobs.values()) job.fail(lost())
    this.sockets.close()
  }
  code(kind) {
    requireThat(['client','agent'].includes(kind),'请选择配对类型。')
    const code=randomBytes(10).toString('hex'),expiresAt=Date.now()+600000
    this.db.run('INSERT INTO pairing VALUES (?,?,?)',hash(code),kind,expiresAt)
    return {code,expiresAt}
  }
  pair({code,name,kind}) {
    const id=randomUUID(),key=secret(),now=Date.now()
    token(name,'设备名称',80)
    return this.db.transaction(()=>{
      requireThat(this.db.run('DELETE FROM pairing WHERE digest=? AND kind=? AND expires>?',hash(token(code,'配对码',128).trim()),token(kind,'类型',12),now).changes,'配对码错误、过期或已使用。',403)
      this.db.run('INSERT INTO device(id,name,kind,digest,seen) VALUES(?,?,?,?,?)',id,name.trim(),kind,hash(key),now)
      return {accountId:this.accountId,deviceId:id,token:key}
    })
  }
  auth(key,kind) {
    const row=typeof key==='string' && this.db.one('SELECT id,kind,seen FROM device WHERE digest=? AND revoked IS NULL',hash(key))
    requireThat(row && row.kind===kind,'设备未授权或已移除。',401)
    if(row.seen<Date.now()-15000) this.db.run('UPDATE device SET seen=? WHERE id=?',Date.now(),row.id)
    return row
  }
  active(id) { return !!this.db.one('SELECT 1 FROM device WHERE id=? AND revoked IS NULL',id) }
  revoke(id) {
    this.db.run('UPDATE device SET revoked=? WHERE id=?',Date.now(),id)
    this.peers.get(id)?.ws.terminate()
    this.channels.events.emit('revoke',id)
    return {removed:true}
  }
  devices() {
    return this.db.rows('SELECT id,name,kind,resources,seen FROM device WHERE revoked IS NULL ORDER BY rowid').map(d=>{
      const p=this.peers.get(d.id)
      return {...d,resources:JSON.parse(d.resources),online:d.kind==='agent'?!!p:d.seen>Date.now()-60000,
        capabilities:p?.capabilities || [],seen:p?.seen ?? d.seen}
    })
  }
  select(capability,id) {
    for(const [key,p] of this.peers) if((!id||key===id) && p.ws.readyState===1 &&
      (!capability || p.capabilities.includes(capability==='encode'?'encoder':capability))) return key
    return null
  }
  available(capability,id) { return !!this.select(capability,id) }
  catalog(type,id) {return this.peers.get(this.select(type,id))?.catalogs?.[type] ?? null}
  connect(ws) {
    let peer
    const timer=setTimeout(()=>ws.terminate(),7000)
    ws.on('error',()=>ws.terminate())
    ws.on('pong',()=>{if(peer)peer.seen=Date.now()})
    ws.on('close',()=>{
      clearTimeout(timer)
      if(!peer) return
      if(this.peers.get(peer.id)===peer) this.peers.delete(peer.id)
      for(const job of this.jobs.values()) if(job.peer===peer) job.fail(lost())
    })
    ws.on('message',(raw,binary)=>{
      try {
        if(binary) throw Error()
        const m=JSON.parse(raw)
        if(!peer) {
          if(m.type!=='hello') throw Error()
          const {id}=this.auth(m.token,'agent')
          const resources=m.resources || []
          if(!Array.isArray(resources) || resources.length>256 || raw.length>1024*1024) throw Error()
          const safe=resources.map(r=>{
            if(!/^[a-zA-Z0-9_.-]{1,128}$/.test(token(r.id,'资源')) || !['service','workspace'].includes(r.kind)) throw Error()
            return {id:r.id,name:token(r.name,'资源名称',120),kind:r.kind,actions:(r.actions||[]).map(a=>token(a,'能力',60)),writeAccess:r.writeAccess===true}
          })
          const capabilities=m.capabilities.filter(c=>['codex','deepseek','encoder'].includes(c))
          this.db.run('UPDATE device SET resources=?,seen=? WHERE id=?',JSON.stringify(safe),Date.now(),id)
          clearTimeout(timer)
          this.peers.get(id)?.ws.terminate()
          peer={ws,id,seen:Date.now(),capabilities,catalogs:m.catalogs}
          this.peers.set(id,peer)
          send(ws,{type:'ready',deviceId:id})
          return
        }
        if(this.peers.get(peer.id)!==peer || !this.active(peer.id)) throw Error()
        peer.seen=Date.now()
        if(m.type==='heartbeat') return send(ws,{type:'pong'})
        const job=this.jobs.get(m.id)
        if(m.type==='result' && typeof m.id==='string' && this.storeReceipt(peer.id,m)) {
          send(ws,{type:'ack',id:m.id})
        }
        if(job?.peer!==peer) return
        if(m.type==='result') {
          if(m.error) job.fail(Object.assign(problem(String(m.error.message||m.error).slice(0,1500),409),{code:m.error.code}))
          else job.done(m.result)
        }
        if(m.type==='event') {
          try { job.onEvent?.(m.event,m.data) }
          catch (error) {
            // A local receipt failure must not drop other jobs on this socket.
            console.error('Agent event failed',m.id,String(error.stack||'').split('\n').slice(1,4))
            job.fail(lost())
            send(ws,{type:'cancel',id:m.id})
          }
        }
        if(m.type==='call') {
          const reply=fields=>{if(this.jobs.get(m.id)===job) send(ws,{type:'reply',id:m.id,callId:m.callId,...fields})}
          Promise.resolve().then(()=>{
            if(!job.onCall || this.jobs.get(m.id)!==job) throw Error('无可用授权')
            return job.onCall(m.method,m.params)
          }).then(result=>reply({result}),e=>reply({error:e.message})).catch(()=>ws.terminate())
        }
      } catch {
        if (peer) ws.close(1011,'agent frame processing failed')
        else ws.close(1008,'invalid agent registration')
      }
    })
  }
  async request(op,payload,{capability,deviceId,signal,onEvent,onCall,id=randomUUID()}={}) {
    signal?.throwIfAborted()
    const peer=this.peers.get(this.select(capability,deviceId))
    if(!peer) throw waiting()
    requireThat(!this.jobs.has(id),'任务已在执行。',409)
    if(this.jobs.size>=32) throw waiting()
    if(op==='run') this.db.run("INSERT INTO inference_job VALUES(?,?,?,'sent',?,NULL)",id,peer.id,op,Date.now())
    return new Promise((resolve,reject)=>{
      const finish=(state,fn,value)=>{
        if(!this.jobs.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort',abort)
        if(op==='run') this.db.run('UPDATE inference_job SET state=?,finished=? WHERE id=?',state,Date.now(),id)
        fn(value)
      }
      const abort=()=>{
        try { send(peer.ws,{type:'cancel',id}) } catch {}
        finish('unknown',reject,signal?.reason||lost())
      }
      const timer=setTimeout(abort,op==='run'?960000:op==='encode'?50000:30000)
      signal?.addEventListener('abort',abort,{once:true})
      this.jobs.set(id,{peer,onEvent,onCall,done:value=>finish('done',resolve,value),
        fail:error=>finish(error.code==='INFERENCE_UNCERTAIN'?'unknown':'error',reject,error)})
      try { send(peer.ws,{type:'job',id,op,payload}) } catch(e){finish('error',reject,e)}
    })
  }
  storeReceipt(device,m) {
    const item=this.db.one('SELECT * FROM execution WHERE id=? AND device=?',m.id,device)
    if(!item) return false
    if(!['dispatched','unknown'].includes(item.state)) return true
    const state=m.error||m.result?.ok===false?'failed':'succeeded'
    const value=JSON.stringify(m.error?{error:String(m.error.message||m.error).slice(0,1000)}:{value:m.result})
    requireThat(Buffer.byteLength(value)<131072,'服务结果过大。')
    this.db.transaction(()=>{
      this.db.run('UPDATE execution SET state=?,result=? WHERE id=?',state,value,m.id)
      this.db.run('INSERT INTO execution_event VALUES(NULL,?,?,?)',m.id,state,Date.now())
    })
    return true
  }
  async service({deviceId,resourceId,action,roleId,taskId,attemptId,stepId,version,signal,executionId},userDevice) {
    const id=token(userDevice?executionId:stepId,'操作编号',150)
    const role=userDevice?'user':token(roleId,'角色编号')
    token(deviceId,'设备编号',128)
    token(resourceId,'资源编号',128)
    requireThat(['status','logs','ensure_running'].includes(action),'未允许的动作。',403)
    if(!userDevice) {
      const task=this.channels.taskLease(token(taskId,'任务编号'))
      requireThat(task && task.role===role && task.version===version && this.db.one(
        "SELECT 1 FROM task_attempt WHERE task=? AND version=? AND attempt=? AND status='running'",task.id,version,token(attemptId,'运行编号')),'任务已失效。',403)
      const row=this.db.one('SELECT m.envelope FROM task_choice c JOIN channel_message m ON m.id=c.anchor WHERE c.task=? AND c.version=?',taskId,version)
      const msg=row && JSON.parse(row.envelope)
      requireThat(msg?.actorId==='user' && msg.origin==='ingress' && Date.now()-msg.at<=600000 &&
        !this.channels.retirement(task.channel) && this.channels.taskAudience(task,this.channels.channel(task.channel)),
        '需要近期用户发起且仍有权操作的任务。',403)
    }
    const body={deviceId,resourceId,action,roleId:role,...(userDevice?{userDevice}:{taskId,attemptId,version,stepId})}
    const request=JSON.stringify(body)
    const prior=this.db.one('SELECT * FROM execution WHERE id=?',id)
    if(prior) {
      requireThat(prior.request===request,'操作编号已使用。',409)
      requireThat(prior.result,'等待设备核实结果，请勿重复执行。',409)
      const data=JSON.parse(prior.result)
      requireThat(!data.error,data.error,409)
      return data.value
    }
    const device=this.devices().find(d=>d.id===deviceId && d.kind==='agent')
    requireThat(device?.resources.some(r=>r.id===resourceId && r.kind==='service' && r.actions.includes(action)),'设备未授权该操作。',403)
    requireThat(device.online,'设备已离线，未发送操作。',409)
    const now=Date.now()
    this.db.transaction(()=>{
      this.db.run("INSERT INTO execution VALUES(?,?,?,'dispatched',NULL,?)",id,deviceId,request,now)
      this.db.run("INSERT INTO execution_event VALUES(NULL,?,'dispatched',?)",id,now)
    })
    try {
      return await this.request('service',{...body,executionId:id,expiresAt:now+30000},{deviceId,id,signal})
    } catch(error) {
      if(this.db.run("UPDATE execution SET state='unknown' WHERE id=? AND state='dispatched'",id).changes)
        this.db.run("INSERT INTO execution_event VALUES(NULL,?,'unknown',?)",id,Date.now())
      throw error
    }
  }
}
