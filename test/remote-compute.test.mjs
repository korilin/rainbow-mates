import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PartnerService } from '../partner-server/service.mjs'
import { Channels } from '../partner-server/channels.mjs'
import { RemoteEncoder, uncertain, waitingWorker } from '../partner-server/runtime/remote.mjs'
import { openToolBridge, runWorkerJob } from '../partner-server/runtime/worker.mjs'
import { encoderVersion, dimension } from '../partner-server/memory/encoder.mjs'
import { MemoryMcp } from '../partner-server/memory/mcp.mjs'
import { modelReply } from '../test-support/brain-model.mjs'

const signal = () => new AbortController().signal
const mockCatalog = {models:[{id:'model-a',label:'Mock',efforts:[]}]}
function workerPool() {
  return {
    workers: ['studio','book'],
    devices(){return this.workers.map(id=>({id,capabilities:['codex','encoder'],name:id,online:true,
      resources:[{id:'preview',kind:'service',actions:['ensure_running','status']}]}))},
    select(cap,id){return id ? this.workers.includes(id) ? id : null : this.workers[0] || null},
    catalog(cap,id){return this.select(cap,id) ? mockCatalog : null},
    async request(){throw Error('unexpected execution')},
  }
}
async function fixture(t, options={}) {
  const dataDirectory=await mkdtemp(join(tmpdir(),'rainbow-remote-'))
  const remote=workerPool()
  const service=new PartnerService({dataDirectory,remote,createMemory:null,...options})
  const role=service.saveRole('codex',{...service.roles()[0],model:'model-a'})
  t.after(async()=>{service.close();await rm(dataDirectory,{recursive:true,force:true})})
  return {service,remote,role}
}
test('offline or disabled jobs wait without logging a dispatch, native sessions do not migrate',async t=>{
  const {service,remote,role}=await fixture(t)
  const runtime=await service.runtime(role,'device:book:repo')
  assert.equal(runtime.deviceId,'book')
  assert.throws(()=>service.workingDirectory('/absolute/local/path'),/工作区/)
  service.update(data=>{data.sessions.test={deviceId:'book'}})
  remote.workers=['studio']
  assert.equal(service.waitingWorker(role.id,'','test'),true)
  assert.equal(service.waitingWorker(role.id),false)
  assert.equal(service.waitingWorker(role.id,'device:book:repo'),true)
  await assert.rejects(service.inference.invoke(role.id,'task',{...runtime,prompt:'task'}),{code:'WAITING_WORKER'})
  remote.workers=[]
  assert.equal(service.state().roles[0].status,'waiting_worker')
  await assert.rejects(service.runtime(role),{code:'WAITING_WORKER'})
  assert.equal(service.inference.status().monthCount,0)
  const disabled=await fixture(t)
  disabled.service.inference.setPaused(true)
  assert.equal(disabled.service.state().roles[0].status,'waiting_worker')
})

test('unknown paid outcome is not redispatched, unsent refusal is never billed',async t=>{
  const {service,remote,role}=await fixture(t)
  const runtime=await service.runtime(role)
  const run = ()=>service.inference.scope({event:'evt'},()=>service.inference.invoke(role.id,'chat',
    {...runtime,signal:signal(),prompt:'private prompt'}))
  remote.request=async()=>{throw waitingWorker()}
  await assert.rejects(run(),{code:'WAITING_WORKER'})
  assert.equal(service.inference.status().monthCount,0)
  let count=0
  remote.request=async()=>{count++;throw uncertain()}
  await assert.rejects(run(),{code:'INFERENCE_UNCERTAIN'})
  await assert.rejects(run(),{code:'INFERENCE_UNCERTAIN'})
  assert.equal(count,1)
  assert.equal(service.inference.status().monthCount,1)
  assert.equal(service.companion.one('SELECT state FROM inference_dispatch').state,'unknown')
})

test('a cancelled read-only memory lookup does not prevent the role from acting on that message',async t=>{
  const {service,remote,role}=await fixture(t)
  const runtime=await service.runtime(role)
  const invoke=purpose=>service.inference.scope({event:'one-message'},()=>service.inference.invoke(role.id,purpose,
    {...runtime,signal:signal(),prompt:'test'}))
  remote.request=async()=>{throw uncertain()}
  await assert.rejects(invoke('lookup'),{code:'INFERENCE_UNCERTAIN'})
  remote.request=async()=>({text:'ok'})
  assert.equal((await invoke('chat')).text,'ok')
  assert.equal(service.inference.status().monthCount,2)
})

test('remote vectors require correct shape, version, and normalization',async t=>{
  const remote=workerPool(), encoder=new RemoteEncoder(remote)
  t.after(()=>encoder.close())
  const bytes = Buffer.alloc(dimension*4)
  bytes.writeFloatLE(1)
  remote.request=async (op,payload)=>{
    assert.equal(op,'encode')
    return {version:encoderVersion,dimension,vectors:[[bytes.toString('base64')]]}
  }
  const result=await encoder.encode(['test'])
  assert.equal(result.vectors[0][0][0],1)
  bytes.writeFloatLE(2)
  await assert.rejects(encoder.encode(['test']),/归一化/)
  remote.workers=[]
  await assert.rejects(encoder.encode(['test']),{code:'WAITING_WORKER'})
  await assert.rejects(runWorkerJob('encode',{texts:['test'],version:encoderVersion},{config:{encoder:false},signal:signal()}),/未启用/)
})

test('worker loopback RPC is scoped to a single live grant and hides the cloud URL',async t=>{
  const {service,remote,role}=await fixture(t)
  const mcp = new MemoryMcp()
  const requestSignal=signal()
  const grant=await mcp.grant(requestSignal,async query=>({query,answers:['book']}))
  t.after(()=>{grant.close();mcp.close()})
  let callback
  remote.request=async(op,payload,{onCall})=>{
    assert.ok(!JSON.stringify(payload).includes(grant.url))
    callback=onCall
    const bridge=await openToolBridge(payload,onCall,requestSignal)
    try {
      assert.ok(!bridge.devices)
      const call={jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'memory_search',arguments:{query:'test'}}}
      const response=await fetch(bridge.memory,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(call)})
      assert.equal(response.status,200)
      const rpc=await response.json()
      assert.deepEqual(JSON.parse(rpc.result.content[0].text),{query:'test',answers:['book']})
      await assert.rejects(onCall('devices',call),/未授权/)
      return {text:'ok'}
    } finally {bridge.close()}
  }
  const options={...await service.runtime(role),signal:requestSignal,memoryUrl:grant.url,prompt:'hello'}
  await service.inference.invoke(role.id,'chat',options)
  await assert.rejects(callback('memory',{id:3,jsonrpc:'2.0'}),/失效/)
})

test('user channel → role decision → remote task → target service uses server-authorized identity',async t=>{
  const {service,remote}=await fixture(t)
  const channels=new Channels(service,'channel-secret')
  const operations=[]
  remote.service=async input=>{operations.push(input);return {healthy:true}}
  let devices,invalid,correct
  remote.request=async (op,payload,methods)=>{
    if(payload.purpose !== 'task') return modelReply(payload.prompt,{kind:'work',
      action:{kind:'start',title:'服务检查',instructions:'启动预览服务',access:'read'}})
    devices=payload.devices
    methods.onEvent('delivered','native-book')
    const call=(id,args)=>methods.onCall('devices',{jsonrpc:'2.0',id,method:'tools/call',
      params:{name:'service_ensure_running',arguments:{deviceId:'studio',resourceId:'preview',...args}}})
    invalid=await call(1,{roleId:'user'})
    correct=await call(2,{})
    return {text:'预览站已启动。',sessionId:'native-book'}
  }
  try {
    const {credential}=channels.binding({spaceId:'room',clientId:'client',spaceName:'Room',actorName:'User',
      members:['codex'],timeZone:'UTC',visibility:'group',template:'允许公开任务'})
    channels.accept(channels.authenticate(credential),{text:'请启动 Studio 的预览服务',id:'test'})
    for (let i=0; i<100 && !correct;i++) await delay(20)
    assert.equal(devices,true,JSON.stringify(service.companion.rows('SELECT * FROM channel_receipt')))
    assert.equal(invalid.error.code,-32602)
    assert.equal(JSON.parse(correct.result.content[0].text).healthy,true)
    assert.equal(operations.length,1)
    assert.equal(operations[0].roleId,'codex')
    assert.equal(operations[0].deviceId,'studio')
    assert.equal(operations[0].taskId,service.companion.one('SELECT id FROM channel_task').id)
    assert.equal(operations[0].attemptId,service.companion.one('SELECT attempt FROM task_attempt').attempt)
  } finally { channels.close() }
})
