// Run once per Mac with different one-time client codes on stdin. The public
// run ID is shared. No long-lived credentials, user chats or logs are printed.
import { hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import { Conversations } from '../desktop/conversations.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'
import { Store } from '../desktop/store.mjs'

const [side,run,url='https://partner.korilin.com',target,resourceId] = process.argv.slice(2)
assert.ok(['A','B'].includes(side) && /^[A-Za-z0-9-]{8,36}$/.test(run || '') && !!target === !!resourceId,
  'node test-support/verify-device-sync.mjs A|B RUN_ID [URL [TARGET_AGENT SERVICE_ID]]')
const controller = new AbortController()
const {signal} = controller
for (const name of ['SIGINT','SIGTERM']) process.once(name, () => controller.abort())
const log = (step,fields={}) => console.log(JSON.stringify({run,side,host:hostname(),step,...fields}))
const title='设备同步验收-'+run
const ping='check-'+run
const pong='ack-'+run
const store=new Store(':memory:')
const partner=new PartnerClient(()=>store.value.settings)
const app=new Conversations({store,partner})
let deviceId, roomId
const room=()=>store.value.threads.find(t=>t.id===roomId)
const input=createInterface({input:process.stdin,terminal:false})
const code=await new Promise(resolve=>{input.once('line',resolve);input.once('close',()=>resolve(''))})
input.close()
assert.ok(code.trim(),'需要从标准输入提供一次性客户端配对码')
const wait=async (step,condition,refresh=false) => {
  const end=Date.now()+300000
  do {
    signal.throwIfAborted()
    if (refresh) await app.dispatch('syncDirectory')
    if (condition()) return
    await sleep(refresh?1000:200,undefined,{signal})
  } while (Date.now()<end)
  throw new Error(step + ' 等待超时')
}
async function verifyService() {
  const device=app.directory.devices.find(d=>d.id===target || d.name===target)
  assert.ok(device?.online && device.kind==='agent','指定执行设备不在线')
  assert.ok(device.resources.some(r=>r.kind==='service' && r.id===resourceId),'服务未登记')
  for(const action of ['status','ensure_running','status']) {
    const {result}=await app.dispatch('service',{deviceId:device.id,resourceId,action})
    log(action,{device:device.name,resourceId,running:result.running,healthy:result.healthy,started:result.started})
    if(action==='ensure_running') assert.ok(result.ok,'目标服务未通过启动检查')
  }
}
async function cleanup(callback) {
  for (let i=0;i<3;i++) {
    try { await callback();return }
    catch (error) {
      if (i===2) {
        log('cleanup_failed',{deviceId,roomId,message:error.message})
        process.exitCode=1
        return
      }
      await sleep(1000)
    }
  }
}
try {
  const settings=await partner.pair(url,code,'sync-'+side+'-'+run)
  deviceId=settings.deviceId
  store.mutate(s=>Object.assign(s.settings,settings))
  await app.refreshPartner()
  log('paired',{deviceId})
  assert.ok(app.partnerState?.inference?.paused || app.partnerState?.inference?.limits?.day===0,'请先在禁用推理的云端环境运行验收')
  if(target) await verifyService()
  if (side==='A') {
    assert.ok(!store.value.threads.some(t=>t.name===title),'验收编号已被使用')
    const roleId=app.snapshot().roles[0]?.id
    assert.ok(roleId,'没有可用角色')
    roomId=await app.dispatch('room',{name:title,roleIds:[roleId]})
    const message={threadId:roomId,clientMessageId:ping,text:'两台设备同步校验 '+run}
    await app.dispatch('send',message)
    await wait('本机回显',()=>room()?.messages.some(m=>m.id===ping))
    await app.dispatch('send',message)
    log('sent',{roomId})
    await wait('跨端回复及已读',()=>room()?.messages.some(m=>m.id===pong) &&
      room().readSeq>=room().messages.find(m=>m.id===ping).seq,true)
    assert.equal(room().messages.filter(m=>m.id===ping).length,1)
    assert.equal(room().messages.find(m=>m.id===pong).replyToId,ping)
    log('reply_verified',{roomId,readSeq:room().readSeq})
  } else {
    await wait('接收新会话',()=>{
      roomId=store.value.threads.find(t=>t.name===title)?.id
      return !!roomId
    },true)
    await wait('接收原消息',()=>room()?.messages.some(m=>m.id===ping))
    assert.equal(room().messages.filter(m=>m.id===ping).length,1)
    const original=room().messages.find(m=>m.id===ping)
    assert.equal(original.text,'两台设备同步校验 '+run)
    app.dispatch('markRead',{threadId:roomId,seq:original.seq})
    await wait('已读同步',()=>!room()?.readPending,true)
    await app.dispatch('send',{threadId:roomId,clientMessageId:pong,text:'另一台设备已收到 '+run,replyToId:ping})
    log('received_and_replied',{roomId,readSeq:original.seq})
    await wait('接收删除事件',()=>!room(),true)
    log('retirement_verified',{roomId})
  }
} finally {
  if(side==='A' && roomId) await cleanup(async()=>{
    await app.dispatch('syncDirectory')
    if (room()?.name===title) await app.dispatch('deleteThread',{threadId:roomId})
    log('retired',{roomId})
  })
  app.stopAll()
  if (deviceId) await cleanup(async()=>{
    try { await partner.json('/v3/devices/'+deviceId,{method:'DELETE'}) }
    catch(error) { if(error.status!==401) throw error }
    log('revoked',{deviceId})
  })
  store.close()
}
