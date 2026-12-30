import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { cachedModel, modelWeights } from '../partner-server/memory/encoder.mjs'
import { runWorkerJob, workerCatalog, closeWorker } from '../partner-server/runtime/worker.mjs'
import { credential, home, workspaces, check, readConfig, saveJSON } from './config.mjs'
import { createServices } from './services.mjs'
import { Journal } from './journal.mjs'
const WebSocket = createRequire(new URL('../partner-server/package.json', import.meta.url))('ws')
const maximum = 8 * 1024 * 1024

export async function connect({config,token,catalogs,journal,services,resolveWorkspace,signal,report}) {
  const ws = new WebSocket(config.base.replace(/^http/,'ws')+'/v3/agent', {
    perMessageDeflate:false,handshakeTimeout:12000,maxPayload:maximum,followRedirects:false,
  })
  const jobs = new Map(), calls = new Map()
  let ready = false, last = Date.now()
  function send(frame) {
    if (ws.readyState !== WebSocket.OPEN) return false
    const data = JSON.stringify(frame)
    if (Buffer.byteLength(data) > maximum || ws.bufferedAmount > 4 * maximum) {
      ws.terminate()
      return false
    }
    ws.send(data)
    return true
  }
  const finish = () => ws.terminate()
  signal.addEventListener('abort', finish, {once:true})
  const heartbeat = setInterval(() => {
    if (Date.now()-last >= 60000 || !ready) ws.terminate()
    else send({type:'heartbeat'})
  },20000)
  function request(id,method,params) {
    return new Promise((resolve,reject) => {
      const callId = randomUUID()
      const complete = (value,error) => {
        clearTimeout(timer)
        calls.delete(callId)
        if (error) reject(new Error(String(error)))
        else resolve(value)
      }
      const timer = setTimeout(() => complete(null,'工具调用超时'),90000)
      calls.set(callId,{id,complete})
      if (!send({type:'call',id,callId,method,params})) complete(null,'连接中断')
    })
  }
  async function perform(msg) {
    const {id,op,payload} = msg
    if (jobs.has(id)) return
    if (jobs.size >= 24) return send({type:'result',id,error:'设备当前任务过多'})
    const ctl = new AbortController()
    jobs.set(id,ctl)
    try {
      const response = await journal.execute(msg, async () => {
        ctl.signal.throwIfAborted()
        check(!payload.deviceId || payload.deviceId === config.deviceId,'任务目标设备不匹配')
        check(!payload.accountId || payload.accountId === config.accountId,'任务所属用户不匹配')
        if (op === 'service') {
          check(payload.executionId === id && payload.deviceId === config.deviceId,'设备操作编号无效')
          check(payload.roleId === 'user' ? !!payload.userDevice : !!(payload.taskId && payload.attemptId && payload.stepId),
            '缺少用户或任务授权')
          return services.perform(payload,ctl.signal)
        }
        return runWorkerJob(op,payload,{
          config,signal:ctl.signal,
          resolveWorkspace:(workspaceId,write) => {
            const resource = config.workspaces.find(w => w.id === workspaceId)
            check(!resource?.roles || resource.roles.includes(payload.roleId),'工作区未授权此角色')
            return resolveWorkspace(workspaceId,write)
          },
          send:(event,data) => send({type:'event',id,event,data}),
          request:(method,params) => request(id,method,params),
        })
      })
      send({type:'result',id,...response})
    } catch (e) {
      send({type:'result',id,error:e.code ? '设备任务记录不可用' : e.message})
    } finally {
      jobs.delete(id)
      for (const call of calls.values()) if (call.id === id) call.complete(null,'任务已结束')
    }
  }
  ws.on('open', () => {
    const capabilities = Object.keys(catalogs)
    if (config.encoder === true && existsSync(join(config.modelDirectory || cachedModel(),modelWeights))) capabilities.push('encoder')
    send({type:'hello',token,capabilities,resources:services.resources,catalogs})
  })
  ws.on('error', () => ws.terminate())
  ws.on('message',(raw,binary) => {
    if (binary) return ws.terminate()
    let frame
    try { frame = JSON.parse(raw) } catch { return ws.terminate() }
    if (!frame || typeof frame !== 'object') return ws.terminate()
    const {type,id} = frame
    last = Date.now()
    if (!ready) {
      if (type !== 'ready' || frame.deviceId !== config.deviceId) return ws.terminate()
      ready = true
      report('online')
      for (const response of journal.pending()) if (!send(response)) break
    } else if (type === 'pong') report('online')
    else if (type === 'ack') {
      if (typeof id === 'string') journal.ack(id)
    } else if (type === 'cancel') {
      jobs.get(id)?.abort()
      for (const call of calls.values()) if (call.id === id) call.complete(null,'任务取消')
    } else if (type === 'reply') {
      const call = calls.get(frame.callId)
      if (call && call.id === id) call.complete(frame.result,frame.error)
    } else if (type === 'job' && typeof id === 'string' && id.length > 0 && id.length < 256 && frame.payload &&
      ['service','skills','run','encode','steer'].includes(frame.op)) {
      void perform(frame).catch(finish)
    }
  })
  const code = await new Promise(resolve => ws.once('close',resolve))
  clearInterval(heartbeat)
  signal.removeEventListener('abort', finish)
  for (const ctl of jobs.values()) ctl.abort()
  for (const call of calls.values()) call.complete(null,'连接中断')
  while (jobs.size) await delay(40)
  report('offline')
  return {code,ready}
}

export async function runAgent() {
  const config = readConfig()
  const services = createServices(config)
  const journal = new Journal(join(home, 'execution-' + config.deviceId + '.sqlite'))
  const resolveWorkspace = workspaces(config)
  const token = credential(config)
  const ctl = new AbortController()
  const stop = () => ctl.abort()
  const report = state => saveJSON(join(home,'state.json'), {deviceId:config.deviceId,state,at:Date.now()})
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  let pause = 1000
  try {
    const catalogs = await workerCatalog(config)
    while (!ctl.signal.aborted) {
      const {code,ready} = await connect({config,token,catalogs,journal,services,resolveWorkspace,signal:ctl.signal,report})
      if (ctl.signal.aborted) break
      if ([1008,4001,4003,4401,4403].includes(code)) {
        report('unauthorized')
        break
      }
      pause = ready ? 1000 : Math.min(60000,pause*2)
      await delay(pause + Math.random()*500, null, {signal:ctl.signal}).catch(()=>{})
    }
  } finally {
    closeWorker()
    journal.close()
  }
}
