import { modelReply } from '../test-support/brain-model.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveTime } from '../partner-server/memory/time.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { bindPrivate, privateMessage, request, sendMessage, sendRecorded } from '../partner-server/public/partner-api.js'

test('a private window sends plain text and can reopen or reconnect after the role answered offline', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'partner-web-test-'))
  const key = 'test-window-key'
  const run = async options => {
    return modelReply(options.prompt,{kind:'speak',audience:'user',text:'我想研究这个问题。'})
  }
  const { http } = createPartnerServer({ apiKey: key, serviceOptions: {
    dataDirectory, createMemory: null, locate: () => '/fake-runtime',
    readCatalog: async () => ({ models: [{ id: 'mock', efforts: [] }] }), run,
  } })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(async () => {
    await new Promise(resolve => http.close(resolve))
    await rm(dataDirectory, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + http.address().port
  const fetchAbsolute = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (path, options) => fetchAbsolute(new URL(path, base), options))
  const active = { key, abort: new AbortController() }
  const role=await request(active,'/roles/codex',{method:'PUT',body:{type:'codex',name:'小龙娘',model:'mock'}})
  const binding=await bindPrivate(active,role)
  await sendMessage(active,binding,{id:'hello',text:'一起研究一下？'})
  active.abort.abort()
  const reopened={key,abort:new AbortController()}
  const resumed=await bindPrivate(reopened,role)
  assert.equal(resumed.channelId,binding.channelId)
  const socket=new WebSocket(base.replace('http:','ws:')+'/v2/connect')
  t.after(()=>socket.close())
  const frames=[]
  socket.addEventListener('message',event=>frames.push(JSON.parse(event.data)))
  await once(socket,'open')
  socket.send(JSON.stringify({type:'connect',credential:resumed.credential,after:0}))
  for(let n=0;n<200 && !frames.some(f=>f.output?.type==='received');n++) await delay(10)
  assert.deepEqual(frames.map(f=>f.output).filter(o=>o?.type==='message').map(o=>o.text),['一起研究一下？','我想研究这个问题。'])
  const other=await bindPrivate(reopened,{id:'deepseek',name:'大肥鱼'})
  const separate=await request({...reopened,key:other.credential},'/v2/outputs?after=0')
  assert.deepEqual(separate.outputs,[])
  socket.close()
})

test('the web window and desktop display the server error for an invalid channel message',async t=>{
  const { PartnerClient }=await import('../desktop/partner-client.mjs')
  const errorMessage='发言者不在原会话中。'
  t.mock.method(globalThis,'fetch', async ()=>Response.json({error:errorMessage,code:'BAD_SPEAKER'},{status:403}))
  const web={key:'recipient',abort:new AbortController()}
  const desktop=new PartnerClient(()=>({partnerUrl:'http://127.0.0.1:1',partnerApiKey:'admin'}))
  await assert.rejects(sendMessage(web,{credential:'recipient'},{id:'m',text:'消息'}),{message:errorMessage,code:'BAD_SPEAKER'})
  await assert.rejects(desktop.message({credential:'recipient'},{id:'m',text:'消息'}),{message:errorMessage,code:'BAD_SPEAKER'})
})

test('a persisted private-window message is interpreted in its sending zone after travel and reconnect', async t => {
  const directory = await mkdtemp(join(tmpdir(),'rainbow-web-travel-'))
  const authoredAt=Date.parse('2026-12-04T16:30:00Z')
  let now=authoredAt-1000
  const {http,service} = createPartnerServer({apiKey:'window-test',serviceOptions:{dataDirectory:directory,createMemory:null,clock:()=>now}})
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(async()=>{await new Promise(resolve=>http.close(resolve));await rm(directory,{recursive:true,force:true})})
  const base='http://127.0.0.1:'+http.address().port
  const fetchAbsolute=globalThis.fetch
  t.mock.method(globalThis,'fetch',(path,options)=>fetchAbsolute(new URL(path,base),options))
  const active={key:'window-test',abort:new AbortController()}, role=service.activeRole('codex')
  let zone='Asia/Shanghai'
  const nativeOptions=Intl.DateTimeFormat.prototype.resolvedOptions
  t.mock.method(Intl.DateTimeFormat.prototype,'resolvedOptions',function(){return {...nativeOptions.call(this),timeZone:zone}})
  const bound=await bindPrivate(active,role)
  now=authoredAt
  t.mock.method(Date,'now',()=>authoredAt)
  const pending=JSON.stringify(privateMessage(bound,'明天复盘。'))
  zone='America/Los_Angeles'
  const current=await bindPrivate(active,role)
  assert.notEqual(current.channelVersion,bound.channelVersion)
  const event=JSON.parse(pending)
  await sendRecorded(active,event)
  await sendRecorded(active,event)
  const {outputs}=await request({...active,key:current.credential},'/v2/outputs?after=0')
  const original=outputs.filter(o=>o.id===event.message.id && o.type==='message')
  assert.equal(original.length,1)
  assert.equal(original[0].timeZone,'Asia/Shanghai')
  const stored=JSON.parse(service.companion.one('SELECT envelope FROM channel_message').envelope)
  assert.equal(stored.channel.timeZone,'Asia/Shanghai')
  assert.equal(stored.at,authoredAt)
  const nextDay=resolveTime({op:'offset',days:1},stored.at,stored.timeZone)
  assert.equal(new Date(nextDay.startMs).toISOString(),'2026-12-05T16:00:00.000Z')
})

test('profile presents causal changes and corrected estimates per commitment category',async()=>{
  const {describeImpact,describeReliability}=await import('../partner-server/public/companion-profile.js')
  const before={valence:.2,arousal:.3,duty:.12,rest:.22,connection:.62,curiosity:.6}
  const impact=describeImpact({appraisal:{impact:'threat',intensity:'medium'},
    before,after:{...before,valence:.1,arousal:.375,duty:.195},at:Date.now(),repetitions:2,supersededBy:'task-result'})
  assert.match(impact.title,/压力.*强度中.*已撤销/u)
  assert.match(impact.detail,/效价 0.2 → 0.1.*履约 12% → 20%.*重复 2 次.*更正来源 task-result/u)
  assert.ok(!impact.detail.includes('探索'))
  const record=describeReliability({subject:'fish',context:'上线安排',samples:3,kept:2,estimate:.6})
  assert.equal(record.title,'fish · 上线安排')
  assert.match(record.detail,/本人报告履约 2 次.*失约 1 次.*3 个承诺估计履约率 60%/u)
})
