import { drafting, modelPlan, modelReply, optionsReply, planning } from '../test-support/brain-model.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../desktop/store.mjs'
import { Conversations } from '../desktop/conversations.mjs'
import { PartnerClient } from '../desktop/partner-client.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { exportBackup, restoreBackup } from '../partner-server/backup.mjs'

async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const result = predicate()
    if (result) return result
    await delay(10)
  }
  assert.fail('expected channel output did not arrive')
}
async function setup(t, run, runtimeOptions={}) {
  const dir = await mkdtemp(join(tmpdir(), 'rainbow-channel-'))
  const key = 'integration-secret'
  const opts = {
    dataDirectory: dir,
    createMemory: null,
    locate: () => '/test',
    readCatalog: async () => ({ models: [{ id: 'mock', label: 'Mock', efforts: [] }] }),
    run, ...runtimeOptions
  }
  const { http, service, channels } = createPartnerServer({ apiKey: key, serviceOptions: opts })
  const roles = service.roles()
  for (const role of roles) service.saveRole(role.id, { ...role, model: 'mock' })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const store = new Store(join(dir, 'desktop.json'))
  const url = 'http://127.0.0.1:' + http.address().port
  store.mutate((state) => Object.assign(state.settings, { partnerUrl: url, partnerApiKey: key }))
  const app = new Conversations({
    store,
    defaultDirectory: dir,
    partner: new PartnerClient(() => store.value.settings)
  })
  await app.refreshPartner()
  t.after(async () => {
    app.stopAll()
    await new Promise((resolve) => http.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  return { app, service, channels, dir, opts, key }
}

test('desktop broadcasts speech to every member, streams the resulting peer reply once and can resume from disk', async (t) => {
  const { app, channels } = await setup(t, async (opt) => {
    const event = JSON.parse(opt.prompt.split('\n').find((l) => l.startsWith('{"members":'))).event
    if (event.actorId === 'user' && opt.type === 'deepseek')
      return modelReply(opt.prompt,{kind:'speak',audience:'codex',text:'小龙娘，我建议先复核日期。'})
    return modelReply(opt.prompt,{kind:'listen'})
  })
  await app.send({ threadId: 'clubroom', text: '@Codex 龙娘，计划周五上线。', clientMessageId: 'when' })
  const messages = () => app.store.value.threads[0].messages
  await until(
    () =>
      messages().length === 2 && channels.core.one("SELECT COUNT(*) n FROM channel_receipt WHERE state!='done'").n === 0
  )
  assert.deepEqual(messages()[0].observerIds, ['codex', 'deepseek'])
  assert.equal(messages()[1].author.id, 'deepseek')
  assert.equal(messages()[1].audience, 'codex')
  assert.equal(messages()[1].replyToId, 'when')
  assert.equal(channels.core.one('SELECT COUNT(*) n FROM decision').n, 3)
  app.stopAll()
  await app.refreshPartner()
  await app.send({ threadId: 'clubroom', text: '@Codex 龙娘，计划周五上线。', clientMessageId: 'when' })
  assert.equal(messages().length, 2)
  assert.equal(channels.core.one('SELECT COUNT(*) n FROM decision').n, 3)
})

test('没有工作区的设备任务按来源会话记录回执', async t => {
  const {app,service,channels}=await setup(t,async opt=>{
    if (opt.prompt.includes('在本任务会话执行已授权工作')) {
      assert.equal(opt.cwd,'')
      opt.onDelivered('remote-task')
      opt.onToolResult('service-status',{status:'completed'})
      return {text:'运行中',sessionId:'remote-task'}
    }
    return modelReply(opt.prompt,opt.type==='codex'?
      {kind:'work',action:{kind:'start',access:'read',instructions:'查状态',title:'服务状态'}}:{kind:'listen'})
  })
  service.workingDirectory=()=>'' // Remote tasks can use devices with no filesystem grant.
  await app.send({threadId:'clubroom',text:'查一下设备状态页',clientMessageId:'check-service'})
  const outcome=await until(()=>channels.core.one("SELECT payload FROM event WHERE json_extract(payload,'$.outcome.domain')='tool'"))
  const event=JSON.parse(outcome.payload)
  assert.ok(event.spaceName)
  assert.equal(event.spaceId,JSON.parse(channels.core.one("SELECT payload FROM event WHERE json_extract(payload,'$.kind')='message' LIMIT 1").payload).spaceId)
})

test('a chat can silently update its server task after the desktop disconnects; backup restores outputs and revisions', async (t) => {
  let finish, taskId
  const steered = []
  const { app, service, channels, dir, opts, key } = await setup(t, async (opt) => {
    if (opt.prompt.includes('在本任务会话执行已授权工作')) {
      opt.onDelivered('task-native')
      opt.onSteer(async (text) => {
        steered.push(text)
        return true
      })
      return new Promise((resolve) => {
        opt.onActivity({id:'earlier',kind:'tool',status:'inProgress',label:'第一版资料查询'})
        finish = () => {
          opt.onToolResult('earlier',{status:'completed'})
          opt.onActivity({id:'calendar',kind:'command',status:'completed',exitCode:0,output:'12月11日'})
          opt.onToolResult('calendar',{exitCode:0})
          resolve({text:'12月11日\n<rainbow-memory>\n'+JSON.stringify({checkpoint:{completed:[{step:'复核延期后的日期',evidence:'calendar'}]}})+'\n</rainbow-memory>',
            sessionId:'task-native'})
        }
      })
    }
    const event = JSON.parse(opt.prompt.split('\n').find((l) => l.startsWith('{"members":'))).event
    if (event.actorId !== 'user' || opt.type !== 'codex') return modelReply(opt.prompt,{kind:'listen'})
    const action = taskId
      ? { kind: 'update', taskId, version: 1, instructions: '复核延期后的日期' }
      : { kind: 'start', access: 'read', instructions: '核对日期', title: '核对功能 A' }
    return modelReply(opt.prompt,{kind:'work',action})
  })
  await app.send({ threadId: 'clubroom', text: '复核功能 A', clientMessageId: 'task-origin' })
  taskId = (await until(() => app.store.value.threads[0].tasks[0] && finish && app.store.value.threads[0].tasks[0])).id
  await app.send({ threadId: 'clubroom', text: '上线计划已经延期', clientMessageId: 'rev' })
  app.stopAll()
  await until(() => steered.length === 1)
  const dispatched=channels.core.rows(`SELECT w.version,w.operation,w.topic,w.depth,b.choice_id
    FROM channel_work_receipt w JOIN brain_work b ON b.role=w.role AND b.choice_id=w.choice_event WHERE task=? ORDER BY version`,taskId)
  assert.deepEqual(dispatched.map(r=>[r.version,r.operation,r.topic,r.depth]),[[1,'start','task-origin',1],[2,'update','rev',1]])
  assert.equal(channels.core.one("SELECT count(*) n FROM brain_publication WHERE role='codex'").n,0)
  finish()
  await until(() => channels.core.one('SELECT status FROM channel_task WHERE id=?', taskId).status === 'unverified')
  await app.refreshPartner()
  await until(() => app.store.value.threads[0].messages.some((m) => m.text.includes('12月11日') && m.text.includes('待核实')))
  const row=channels.core.one('SELECT * FROM channel_task WHERE id=?',taskId)
  const view=channels.taskView(row)
  const delivery=view.delivery
  assert.equal(view.acceptedWork.choiceEventId,dispatched[1].choice_id)
  assert.equal(channels.core.one("SELECT choice_id FROM brain_publication WHERE role='codex'").choice_id,dispatched[1].choice_id)
  const review={taskId,version:delivery.version,attemptId:delivery.attemptId,verdict:'accepted'}
  assert.deepEqual(await app.dispatch('reviewTask',{threadId:'clubroom',...review}),review)
  assert.deepEqual(await app.dispatch('reviewTask',{threadId:'clubroom',...review}),review)
  assert.equal(
    app.store.value.threads[0].messages.some((m) => m.text.includes('rainbow-action')),
    false
  )
  assert.deepEqual(steered, ['复核延期后的日期'])
  const receipts=channels.core.rows('SELECT v.version,v.choice_event,m.envelope,a.status FROM task_choice v JOIN channel_message m ON m.id=v.anchor JOIN task_attempt a USING(task,version) ORDER BY v.version')
  assert.deepEqual(receipts.map(r=>[r.version,JSON.parse(r.envelope).id,r.status]),[[1,'task-origin','superseded'],[2,'rev','unverified']])
  const outcome=JSON.parse(channels.core.one("SELECT payload FROM channel_effect WHERE json_extract(payload,'$.outcome.domain')='task'").payload)
  assert.equal(outcome.outcome.choiceEventId,receipts[1].choice_event)
  const tools=channels.core.rows("SELECT payload FROM event WHERE json_extract(payload,'$.outcome.domain')='tool' ORDER BY rowid").map(r=>JSON.parse(r.payload))
  assert.deepEqual(tools.map(e=>e.outcome.choiceEventId),receipts.map(r=>r.choice_event))
  assert.equal(channels.core.one("SELECT count(*) n FROM channel_effect WHERE json_extract(payload,'$.outcome.domain')='task'").n,1)
  const pass = 'sample secret passphrase'
  const dest = await restoreBackup(await exportBackup(service, pass), pass, dir)
  const restored = createPartnerServer({ apiKey: key, serviceOptions: { ...opts, dataDirectory: dest } })
  try {
    assert.equal(restored.channels.core.one('SELECT status FROM channel_task WHERE id=?', taskId).status, 'done')
    assert.equal(restored.channels.core.one('SELECT count(*) n FROM task_revision WHERE task=?', taskId).n, 1)
    assert.equal(
      restored.channels.core.one('SELECT count(*) n FROM channel_output').n,
      channels.core.one('SELECT count(*) n FROM channel_output').n
    )
  } finally {
    restored.channels.close()
    restored.service.close()
  }
})

test('plugin socket delivers one public message to every member regardless of routing hints and replays outputs by cursor', async (t) => {
  const { app, channels } = await setup(t, async opt => modelReply(opt.prompt,{kind:'listen'}))
  const config = {
    clientId: 'plugin',
    spaceId: 'team',
    members: ['codex', 'deepseek'],
    visibility: 'group',
    timeZone: 'Asia/Shanghai',
    template: '仅公开自己愿意分享的话。',
    actorId: 'human:alice',
    actorName: '爱丽丝'
  }
  const binding = channels.binding(config)
  channels.binding({ ...config, actorId: 'human:bob', actorName: '鲍勃' })
  const frames = []
  const ws = new WebSocket(app.store.value.settings.partnerUrl.replace('http', 'ws') + '/v2/connect')
  t.after(() => ws.close())
  ws.addEventListener('message', (event) => frames.push(JSON.parse(event.data)))
  await once(ws, 'open')
  ws.send(JSON.stringify({ type: 'connect', credential: binding.credential, after: 0 }))
  await until(() => frames.some((f) => f.type === 'connected'))
  const message = { type: 'message.send', id: 'a1', text: '功能 A 周五上线' }
  ws.send(JSON.stringify({ ...message, to: [] }))
  await until(() => ['codex','deepseek'].every(role=>frames.some(f=>f.type==='output' && f.output.type==='received' && f.output.roleId===role)))
  ws.send(JSON.stringify({ ...message, to: ['deepseek'], requestId:'replay' }))
  await until(() => frames.some(f=>f.type==='accepted' && f.requestId==='replay'))
  const posted = frames.filter((f) => f.type === 'output' && f.output.type === 'message')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].output.actorName, '爱丽丝')
  assert.equal(posted[0].output.actorId, 'human:alice')
  const channel = channels.authenticate(binding.credential)
  assert.equal(channels.read(channel, posted[0].output.seq).filter((r) => r.type === 'received').length, 2)
})

test('queued envelopes retain original audience and sender timezone even when inference and the client are offline', async (t) => {
  let now = 1796270400000
  const { channels, service } = await setup(t, async () => {
    throw new Error('runtime offline')
  }, {clock:()=>now})
  const original = {
    clientId: 'desk',
    spaceId: 'studio',
    spaceName: '计划群',
    members: ['codex', 'deepseek'],
    visibility: 'group',
    template: '自由讨论',
    timeZone: 'Asia/Shanghai'
  }
  const binding = channels.binding(original)
  now += 2000
  channels.binding({ ...original, members: ['deepseek'], timeZone: 'America/New_York' })
  for (const [index, text] of ['这周五上线', '下周五复盘'].entries()) {
    channels.deliver({channelId:binding.channelId,authorProof:binding.authorProof,message:{
      from:{id:'user'},id: 'm' + index,
      text,
      at: 1796270400000 + index,
      channelVersion: binding.channelVersion,
      timeZone: 'Asia/Tokyo',
      mentionIds: ['codex', 'deepseek']
    }})
  }
  const observations = service.companion
    .rows("SELECT e.payload FROM event e JOIN observation o ON o.event_id=e.id WHERE role='codex' AND e.kind='message' ORDER BY e.at")
    .map((row) => JSON.parse(row.payload))
  assert.deepEqual(
    observations.map((e) => e.text),
    ['这周五上线', '下周五复盘']
  )
  assert.ok(observations.every((event) => event.timeZone === 'Asia/Tokyo' && event.observerIds.includes('codex')))
})

test('a heartbeat in a role-only group forms a commitment with private evidence and a distinct channel anchor',async t=>{
  const start=Date.parse('2026-12-04T12:00:00+08:00')
  let now=start,first=true
  const {channels}=await setup(t,async opt=>{
    if (!planning(opt.prompt)) {
      const targets=JSON.parse(opt.prompt.split('\n').find(l=>l.startsWith('{"self":'))).availableReplyTargets
      return optionsReply(opt.type!=='deepseek'?[]:[{kind:'ask',audience:'codex',text:'龙娘，乐谱的指法你试过了吗？',
        replyToId:targets.find(m=>m.text==='我正在练谱子。')?.id}])
    }
    const event=JSON.parse(opt.prompt.split('\n').find(l=>l.startsWith('{"members":'))).event
    if (event.kind!=='heartbeat' || opt.type!=='deepseek') return modelReply(opt.prompt,{kind:'listen'})
    if (first) {
      first=false
      return modelPlan(opt.prompt,'reflect',{goals:[{key:'score',kind:'commitment',text:'回来问龙娘谱子的进度',status:'open',
        dueAt:now+120000,expiresAt:now+3600000,followUpText:'过时的旧稿'}]})
    }
    return modelPlan(opt.prompt,'ask')
  },{clock:()=>now})
  channels.core.updateIdentity('deepseek',{routineEnabled:true})
  channels.life.pump()
  const bind=channels.binding({clientId:'stage',spaceId:'peers',visibility:'group',members:['codex','deepseek'],
    humanIds:[],actorId:'codex',timeZone:'Asia/Shanghai',template:'伙伴可以互相交流。'})
  const role=channels.authenticate(bind.credential)
  channels.accept(role,{id:'music',text:'我正在练谱子。'})
  await until(()=>channels.core.one("SELECT 1 FROM channel_receipt WHERE role='deepseek' AND state='done'"))
  channels.core.run("UPDATE life_clock SET next_at=? WHERE role='deepseek'",now+60000)
  now+=60000
  channels.pump()
  const plan=await until(()=>channels.core.one("SELECT a.event_id,aa.event_id anchor FROM action a JOIN action_anchor aa ON aa.action_id=a.id WHERE goal_key='score'"))
  assert.notEqual(plan.event_id,plan.anchor)
  assert.equal(channels.core.eventFor('deepseek',plan.event_id).kind,'heartbeat')
  assert.equal(channels.core.eventFor('deepseek',plan.anchor).actorId,'codex')
  assert.equal(channels.core.eventFor('codex',plan.event_id),null)
  now+=120000
  channels.pump()
  const posted=await until(()=>channels.read(role).find(e=>e.text==='龙娘，乐谱的指法你试过了吗？'))
  assert.deepEqual([posted.replyToId,posted.audience,posted.mentionIds],['music','codex',['codex']])
  assert.equal(channels.core.one("SELECT status FROM action WHERE goal_key='score'").status,'delivered')
})

test('a private goal drives inner recall but cannot become the query shown to another audience',async t=>{
  const marker='暗号薄荷月亮'
  const subject='我们在讨论班级合唱。'
  const requests=[],writerInputs=[]
  const {channels,service}=await setup(t,async ({prompt})=>{
    if (!planning(prompt) && !drafting(prompt)) return {text:'{"operations":[]}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    if (event.kind==='heartbeat' && drafting(prompt)) {
      writerInputs.push(prompt)
      const {recall}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"self":')))
      return optionsReply([{kind:'speak',audience:'group',text:recall.query}])
    }
    if (event.kind==='heartbeat') return modelPlan(prompt,'speak')
    const updates=event.text===marker ? {goals:[{key:'secret-promise',kind:'goal',text:marker,status:'open'}]} : {}
    return planning(prompt) ? modelPlan(prompt,'listen',updates) : optionsReply([])
  },{createMemory:undefined,modelDirectory:join(tmpdir(),'rainbow-test-absent-model')})
  const original=service.memory.searchForTurn.bind(service.memory)
  service.memory.searchForTurn=(owner,query,options)=>{
    requests.push({query,public:Boolean(options.allowRow)})
    return original(owner,query,options)
  }
  const bind=(actor,spaceId,visibility)=>channels.authenticate(channels.binding({actorId:actor,clientId:'integrated',
    spaceId,visibility,members:['deepseek'],timeZone:'Asia/Shanghai',template:'成员可以表达看法。'}).credential)
  const privateChannel=bind('human:amy','diary','direct')
  const shared=bind('human:bob','chorus','group')
  channels.accept(privateChannel,{id:'private-goal',text:marker})
  await until(()=>service.companion.entries('deepseek','goal',5).some(g=>g.text===marker))
  channels.accept(shared,{id:'public-topic',text:subject})
  await until(()=>channels.read(shared).some(x=>x.type==='received' && x.messageId==='public-topic'))
  const origin=channels.core.one("SELECT id FROM channel_message WHERE channel=? AND json_extract(envelope,'$.id')='public-topic'",shared.id).id
  const scene=channels.core.sceneFor('deepseek',origin)
  requests.length=0
  const result=await service.deliberateWake('deepseek',{...scene,id:'revisit-public',sourceId:origin,at:service.clock(),
    timeZone:'Asia/Shanghai',canPublish:true,canWork:false,reason:'自主检查'})
  assert.equal(result.text,subject)
  assert.ok(requests.some(r=>!r.public && r.query.includes(marker)))
  assert.ok(requests.some(r=>r.public && r.query===subject))
  assert.ok(requests.every(r=>!r.public || !r.query.includes(marker)))
  assert.equal(writerInputs.length,1)
  assert.ok(!writerInputs[0].includes(marker))
})

test('the first message in an empty room can originate from its membership authorization',async t=>{
  let now=new Date(2026,11,4,12).getTime()
  const {channels}=await setup(t,async opt=>{
    if (!planning(opt.prompt)) return optionsReply(opt.type!=='deepseek'?[]:[{kind:'ask',audience:'codex',text:'龙娘，要一起聊聊编曲吗？'}])
    const event=JSON.parse(opt.prompt.split('\n').find(l=>l.startsWith('{"members":'))).event
    return event.kind==='heartbeat' && opt.type==='deepseek'?modelPlan(opt.prompt,'ask'):modelPlan(opt.prompt,'listen')
  },{clock:()=>now})
  channels.core.updateIdentity('deepseek',{routineEnabled:true})
  const bind=channels.binding({clientId:'stage',spaceId:'blank',visibility:'group',members:['codex','deepseek'],
    actorId:'codex',humanIds:[],timeZone:'Asia/Shanghai',template:'伙伴可以自己发起话题。'})
  const role=channels.authenticate(bind.credential)
  channels.life.pump()
  assert.equal(channels.read(role).length,0)
  assert.equal(channels.core.identity('deepseek').version,1)
  assert.equal(channels.core.identity('deepseek').initiativeEnabled,true)
  now+=45*60000
  channels.pump()
  const posted=await until(()=>channels.read(role).find(e=>e.type==='message'))
  assert.equal(posted.text,'龙娘，要一起聊聊编曲吗？')
  assert.equal(posted.replyToId,null)
  assert.deepEqual(posted.mentionIds,['codex'])
  const pulse=JSON.parse(channels.core.one("SELECT payload FROM event WHERE kind='heartbeat' AND actor='deepseek'").payload)
  const binding=channels.core.eventFor('deepseek',pulse.sceneSourceId)
  assert.equal(binding.kind,'channel_binding')
  assert.equal(binding.actorId,'system')
  assert.equal(channels.core.one('SELECT count(*) n FROM channel_message').n,1)
})
