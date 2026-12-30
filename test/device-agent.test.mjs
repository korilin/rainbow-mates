import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, renameSync, symlinkSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { endpoint, initialConfig, workspaces } from '../device-agent/config.mjs'
import { Journal } from '../device-agent/journal.mjs'
import { createServices } from '../device-agent/services.mjs'
import { connect } from '../device-agent/agent.mjs'

function temp(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'agent-test-')))
  t.after(()=>rmSync(dir,{recursive:true}))
  return dir
}
const config = () => initialConfig('https://test.invalid','test',randomUUID(),randomUUID())
const issue = () => ({resourceId:'device-status',action:'ensure_running',roleId:'user',expiresAt:Date.now()+10000})
function model() {
  let running=false,starts=0
  return {
    running:async()=>running,healthy:async()=>running,start:async()=>{starts++;running=true},
    get starts(){return starts},
  }
}

test('Agent 拒绝非 TLS 公网端点、任意服务操作、过期或其他角色的启动与日志权限', async()=>{
  for (const base of ['http://example.com','https://a:b@test.invalid','https://test.invalid/object'])
    assert.throws(()=>endpoint(base))
  const control=model()
  const services=createServices(config(),control)
  for(const patch of [{resourceId:'other'},{action:'shell'},{action:'restart'},{roleId:'codex'},
    {roleId:'codex',action:'logs'},{expiresAt:0},{expiresAt:undefined}])
    await assert.rejects(services.perform({...issue(),...patch},new AbortController().signal))
  assert.equal(control.starts,0)
  const state=await services.perform({...issue(),roleId:'codex',action:'status'},new AbortController().signal)
  assert.equal(state.running,false)
})

test('Agent 仅公开资源标识，日志脱敏且拒绝符号链接', async t=>{
  const dir=temp(t)
  const file=join(dir,'logs')
  writeFileSync(file,'line\nAuthorization: Bearer ppp\npassword: abc\n/Users/name/path')
  const c=config()
  const service={id:'test',name:'测试',label:'registered.service',log:file,operators:['user']}
  c.services.push(service)
  const services=createServices(c,model())
  const read=()=>services.perform({...issue(),action:'logs',resourceId:'test'},new AbortController().signal)
  assert.ok(!JSON.stringify(services.resources).includes(file))
  const {logs}=await read()
  assert.match(logs,/line/)
  assert.doesNotMatch(logs,/ppp|abc|Users/)
  renameSync(file,file+'.real')
  symlinkSync(file+'.real',file)
  await assert.rejects(read())
  service.health='https://example.com/'
  assert.throws(()=>createServices(c))
})

test('同资源串行检查再启动，重传不重跑。未确认结果跨重启，崩溃记录按未知处理', async t=>{
  const file=join(temp(t),'tasks.sqlite')
  let journal=new Journal(file)
  const control=model()
  const services=createServices(config(),control)
  const cmd={id:'a',op:'service',payload:issue()}
  const execute=()=>services.perform(cmd.payload,new AbortController().signal)
  const [a,b]=await Promise.all([journal.execute(cmd,execute),journal.execute({...cmd,id:'b'},execute)])
  assert.ok(a.result.started && !b.result.started && b.result.healthy)
  assert.equal(control.starts,1)
  await assert.rejects(journal.execute({...cmd,payload:{...cmd.payload,action:'logs'}},execute),/不同内容/)
  journal.ack('b')
  journal.close()
  const db=new DatabaseSync(file)
  db.exec("UPDATE job SET response=NULL,ack=0 WHERE id='b'")
  db.close()
  journal=new Journal(file)
  assert.deepEqual(await journal.execute(cmd,()=>assert.fail('retried')),a)
  const pending=[...journal.pending()]
  assert.equal(pending.length,2)
  assert.match(pending.find(x=>x.id==='b').error,/未知/)
  journal.ack('b')
  journal.ack('a')
  assert.equal([...journal.pending()].length,0)
  journal.close()
})

test('付费推理保留停用码，不持久保存提示或响应正文', async t=>{
  const file=join(temp(t),'jobs.sqlite')
  const journal=new Journal(file)
  const job={op:'run',payload:{prompt:'NEVER_SAVE_THE_PROMPT'},id:'job-1'}
  const first=await journal.execute(job, async()=>{throw Object.assign(Error('failed'),{status:402,code:'INFERENCE_UNCERTAIN'})})
  assert.equal(first.error.code,'INFERENCE_UNCERTAIN')
  assert.match(first.error.message,/HTTP 402/)
  assert.match((await journal.execute(job,async()=>{throw Error('retry')})).error,/禁止重复/)
  await journal.execute({...job,id:'job-2'},async()=>'NEVER_SAVE_THE_REPLY')
  journal.close()
  assert.ok(!readFileSync(file).includes(Buffer.from('NEVER_SAVE')))
})

test('工作区映射拒绝未授权写入与路径替换', t=>{
  const root=temp(t)
  const path=join(root,'project')
  mkdirSync(path)
  const c={...config(),dataDirectory:root,workspaces:[{id:'app',path}]}
  const resolve=workspaces(c)
  assert.equal(resolve('app',false),path)
  assert.throws(()=>resolve('app',true))
  assert.throws(()=>resolve('../',false))
  renameSync(path,path+'.renamed')
  symlinkSync(path+'.renamed',path)
  assert.throws(()=>resolve('app',false))
})

test('Agent 仅在认证握手完成后执行归属当前设备的操作，再等云端确认', {timeout:4000}, async t=>{
  const {WebSocketServer}=createRequire(new URL('../partner-server/package.json',import.meta.url))('ws')
  const server=new WebSocketServer({host:'127.0.0.1',port:0})
  await once(server,'listening')
  const c={...config(),base:'http://127.0.0.1:'+server.address().port}
  const ctl=new AbortController()
  const journal=new Journal(':memory:')
  const control=model()
  const services=createServices(c,control)
  const states=[]
  const done=connect({config:c,token:'local',catalogs:{},journal,services,signal:ctl.signal,report:x=>states.push(x)})
  t.after(async()=>{ctl.abort();await done;await new Promise(resolve=>server.close(resolve));journal.close()})
  const [peer]=await once(server,'connection')
  const receive=async()=>JSON.parse((await once(peer,'message'))[0])
  const send=frame=>peer.send(JSON.stringify(frame))
  const hello=await receive()
  assert.equal(hello.token,'local')
  assert.deepEqual(hello.resources,services.resources)
  send({type:'ready',deviceId:c.deviceId})
  const job={type:'job',id:'action',op:'service',payload:{...issue(),executionId:'action',deviceId:c.deviceId,userDevice:'A'}}
  send(job)
  const ack=await receive()
  assert.equal(ack.result.healthy,true)
  send({type:'ack',id:'action'})
  send(job)
  assert.deepEqual(await receive(),ack)
  assert.equal([...journal.pending()].length,0)
  send({...job,id:'wrong',payload:{...job.payload,deviceId:'other'}})
  assert.match((await receive()).error,/设备不匹配/)
  assert.equal(control.starts,1)
  assert.equal(states[0],'online')
})

test('真实云端配对 → 两个设备接入 → 客户端访问目标代理 → 重送同一请求和设备撤销', {timeout:8000}, async t=>{
  const {createPartnerServer}=await import('../partner-server/server.mjs')
  const apiKey=randomUUID()
  const {http,fleet}=createPartnerServer({apiKey,cloud:true,serviceOptions:{dataDirectory:temp(t),inferenceLimits:{day:0}}})
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(()=>new Promise(done=>http.close(done)))
  const base='http://127.0.0.1:'+http.address().port
  const request=async(path, body, key, method='POST')=>{
    const res=await fetch(base+'/v3/'+path, {method,headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
      body:JSON.stringify(body)})
    const data=await res.json()
    if (!res.ok) throw Error(data.error)
    return data
  }
  const register=async(name,kind,key)=>{
    const {code}=await request('pair-code',{kind},key)
    const device=await request('pair',{code,name,kind})
    await assert.rejects(request('pair',{code,name,kind}))
    return device
  }
  const client=await register('手机','client',apiKey)
  const nodes=[]
  for (const name of ['A','B']) {
    const auth=await register(name,'agent',client.token)
    const c=initialConfig(base,name,auth.deviceId,auth.accountId)
    const journal=new Journal(':memory:')
    const control=model()
    const ctl=new AbortController()
    const ready=Promise.withResolvers()
    const done=connect({config:c,token:auth.token,catalogs:{},journal,services:createServices(c,control),signal:ctl.signal,
      report:state=>{if(state==='online')ready.resolve()}})
    t.after(async()=>{ctl.abort();await done;journal.close()})
    await ready.promise
    nodes.push({auth,control,done})
  }
  const deviceId=nodes[1].auth.deviceId
  const body={deviceId,resourceId:'device-status',action:'ensure_running',executionId:randomUUID()}
  const result=await request('services',body,client.token)
  assert.ok(result.result.healthy)
  assert.deepEqual(await request('services',body,client.token),result)
  assert.equal(nodes[0].control.starts,0)
  assert.equal(nodes[1].control.starts,1)
  await request('devices/'+deviceId,undefined,client.token,'DELETE')
  await nodes[1].done
  assert.ok(!fleet.active(deviceId))
  await assert.rejects(request('services',{...body,executionId:randomUUID()},client.token))
})
