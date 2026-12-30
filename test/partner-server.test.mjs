import { drafting,modelPlan,modelReply,offered,optionsReply } from '../test-support/brain-model.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { PartnerService } from '../partner-server/service.mjs'

async function workspace(t, run) {
  const root = await mkdtemp(join(tmpdir(), 'rainbow-partner-test-'))
  const workspaceRoot = join(root, 'workspace')
  const outside = join(root, 'outside')
  await Promise.all([mkdir(workspaceRoot), mkdir(outside)])
  await symlink(outside, join(workspaceRoot, 'outside'), 'dir')
  const apiKey = 'isolated-test-key'
  const options = {
    dataDirectory: join(root, 'service'), workspaceRoot, createMemory: null,
    locate: () => '/server-runtime', readCatalog: async () => ({ models: [{ id: 'test-model', label: 'Test', efforts: [] }] }), run,
  }
  const { http, service, channels } = createPartnerServer({ apiKey, serviceOptions: options })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(async () => {
    await new Promise(resolve => http.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  function request(path, { method = 'GET', body, key = apiKey } = {}) {
    return fetch('http://127.0.0.1:' + http.address().port + path, { method, headers: {
      Authorization: 'Bearer ' + key, ...(body && { 'Content-Type': 'application/json' }),
    }, ...(body && { body: JSON.stringify(body) }) })
  }
  return { request, service, channels, workspaceRoot, outside }
}
const role = name => ({ name, model: 'test-model', type: 'codex', personality: 'service-owned profile' })
const binding = { clientId: 'pet',spaceId: 'room',spaceName:'小窗',visibility:'direct',members:['codex'],timeZone:'Asia/Shanghai',template:'独立判断是否接话。' }

test('pending recall is visible once while the original question remains live until its answer', async t => {
  let attempts=0
  const {request,service}=await workspace(t,async options=>modelReply(options.prompt,{kind:'speak',audience:'user',text:'按最新排期是周五。'}))
  const decide=service.deliberation.run.bind(service.deliberation)
  service.deliberation.run=(...args)=>{
    if (attempts++ < 2) throw Object.assign(new Error('正在核对'),{code:'MEMORY_PENDING',retryAt:Date.now()+1000})
    return decide(...args)
  }
  await request('/v1/roles/codex',{method:'PUT',body:role('小龙娘')})
  const {credential}=await (await request('/v2/channels',{method:'POST',body:binding})).json()
  await request('/v2/messages',{method:'POST',key:credential,body:{id:'schedule',text:'最新排期是什么？'}})
  const deadline=Date.now()+8000
  let outputs=[]
  while (Date.now()<deadline) {
    ;({outputs}=await (await request('/v2/outputs?after=0',{key:credential})).json())
    if (outputs.some(row=>row.type==='received' && row.messageId==='schedule')) break
    await delay(25)
  }
  assert.equal(outputs.filter(row=>row.type==='recalling' && row.messageId==='schedule').length,1)
  assert.equal(outputs.filter(row=>row.type==='issue').length,0)
  assert.ok(outputs.some(row=>row.type==='message' && row.replyToId==='schedule'))
})

test('channel credentials constrain sender and workspace, messages run using the role’s own model and replay once', async t => {
  const calls = []
  const { request, workspaceRoot, outside } = await workspace(t, async options => {
    calls.push(options)
    return modelReply(options.prompt,{kind:'speak',audience:'user',text:'收到。'})
  })
  assert.equal((await request('/v1/state', { key: 'wrong' })).status, 401)
  assert.equal((await request('/', { key: 'wrong' })).status, 200)
  await request('/v1/roles/codex',{method:'PUT',body:role('小龙娘')})
  const register = input => request('/v2/channels',{method:'POST',body:{...binding,...input}})
  for (const cwd of [outside,join(workspaceRoot,'outside')]) assert.equal((await register({cwd})).status,403)
  const { credential } = await (await register({writeAccess:true})).json()
  assert.equal((await request('/v1/state',{key:credential})).status,401)
  const send = body => request('/v2/messages',{method:'POST',key:credential,body:{id:'first',text:'你好',...body}})
  assert.equal((await send({from:{id:'codex'}})).status,403)
  assert.equal((await send({})).status,202)
  assert.equal((await send({})).status,202)
  assert.equal((await send({text:'不是同一句'})).status,409)
  let outputs = []
  for (let i=0;i<200;i++) {
    ;({outputs}=await (await request('/v2/outputs?after=0',{key:credential})).json())
    if (outputs.some(item=>item.type==='received')) break
    await delay(10)
  }
  assert.deepEqual(outputs.filter(item=>item.type==='message').map(item=>item.text),['你好','收到。'])
  assert.equal(calls.length,2)
  assert.equal(calls[0].model,'test-model')
  assert.equal(calls[0].binary,'/server-runtime')
  assert.equal(calls[0].writeAccess,false)
  assert.match(calls[0].prompt,/service-owned profile/)
  assert.deepEqual((await (await request('/v2/outputs?after='+outputs.at(-1).seq,{key:credential})).json()).outputs,[])
  assert.equal((await request('/v1/turns',{method:'POST',body:{roleId:'codex',prompt:'绕过渠道'}})).status,404)
})

test('native task sessions belong to one role and workspace, running tasks accept revisions and cancellation', async t => {
  const calls=[]
  let steered
  const {service}=await workspace(t,async options=>{
    calls.push(options)
    if(options.prompt.includes('WAIT_FOR_REVISION')) {
      options.onSteer(async (message)=>{steered=message;return true})
      await new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}))
    }
    return {text:'任务进度',sessionId:'native-session'}
  })
  for(const id of ['codex','deepseek']) service.saveRole(id,role(id))
  service.observe({id:'observed',spaceId:'group',visibility:'group',actorId:'user',observerIds:['codex','deepseek'],
    kind:'message',at:Date.now(),text:'核对任务进度'})
  const task=(roleId,prompt,sessionId,id)=>{
    const input={id,roleId,prompt,purpose:'task',sessionId,scene:service.companion.sceneFor(roleId,'observed')}
    return service.execute(service.openTurn(input),input,()=>{})
  }
  const {sessionId}=await task('codex','hello')
  assert.notEqual(sessionId,'native-session')
  for(const [id,session] of [['codex','native-session'],['deepseek',sessionId]]) {
    await assert.rejects(task(id,'hello',session),{code:'RDS_SESSION_MISSING'})
  }
  assert.equal((await task('codex','hello',sessionId)).sessionId,sessionId)
  assert.equal(calls.at(-1).sessionId,'native-session')
  service.observe({id:'more-humans',spaceId:'group',visibility:'group',actorId:'user',observerIds:['codex','deepseek'],
    humanIds:['user','human:extra'],kind:'message',at:Date.now(),text:'另一位真人加入讨论'})
  const changed={roleId:'codex',prompt:'继续',purpose:'task',sessionId,scene:service.companion.sceneFor('codex','more-humans')}
  await assert.rejects(service.execute(service.openTurn(changed),changed,()=>{}),{code:'RDS_SESSION_MISSING'})

  const waiting=task('codex','WAIT_FOR_REVISION',sessionId,'task-1')
  while(!service.turns.get('task-1')?.steer) await delay(5)
  assert.equal(await service.steer('task-1',{id:'r1',text:'补充要求'}),true)
  assert.equal(steered,'补充要求')
  assert.equal(service.cancelTurn('task-1'),true)
  await assert.rejects(waiting,{name:'AbortError'})
})

test('receipt survives interruption between observing a message and filing a personal source',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'role-receipt-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const options={dataDirectory:dir}
  const first=new PartnerService({...options,createMemory:null})
  const membersAtSend=[{id:'codex',name:'当时的收件人',kind:'role'},{id:'deepseek',name:'抄送的人',kind:'role'},
    {id:'user',name:'发件人',kind:'human'}]
  first.observe({id:'offline',spaceId:'g',visibility:'group',kind:'message',text:'模型离线时说的话',membersAtSend,
    audience:'codex',audienceKind:'role',audienceSource:'explicit',mentionIds:['deepseek'],
    actorId:'user',actorName:'发件人',humanIds:['user'],observerIds:['codex','deepseek'],timeZone:'Asia/Shanghai',at:Date.now()})
  first.saveRole('codex',role('稍后改名'))
  first.close()
  const reopened=new PartnerService(options)
  try {
    const owner=reopened.owner('codex')
    const rows=reopened.memory.database.all('SELECT body,id,scene FROM source WHERE owner=?',owner)
    assert.deepEqual(rows.map(r=>r.body),['模型离线时说的话'])
    assert.deepEqual(JSON.parse(rows[0].scene),{visibility:'group',audience:'codex',audienceKind:'role',audienceSource:'explicit',
      mentionIds:['deepseek'],members:membersAtSend})
    assert.equal(reopened.companion.undeliveredMemory().length,0)
    reopened.deliverMemory()
    assert.equal(reopened.memory.database.pending(owner).length,1)
  } finally {reopened.close()}
})

test('one failed personal memory capture survives restart while other listeners receive their copies', async t => {
  const root=await mkdtemp(join(tmpdir(),'rainbow-memory-delivery-'))
  const open=()=>new PartnerService({dataDirectory:root,createMemory:null})
  let service=open()
  t.after(async()=>{service.close();await rm(root,{recursive:true,force:true})})
  const accepted=[]
  const attach=fail=>{ service.memory={owner:id=>id,close(){},capture(owner,eventId) {
    if(owner===fail) return false
    accepted.push([owner,eventId]); return true
  }} }
  attach('codex')
  service.observe({id:'shared',kind:'message',actorId:'user',clientId:'chat',spaceId:'room',visibility:'group',
    observerIds:['codex','deepseek'],at:Date.now(),timeZone:'Asia/Shanghai',text:'今天一起看排期。'})
  assert.deepEqual(accepted,[['deepseek','shared']])
  service.close()
  service=open()
  attach(null)
  service.deliverMemory()
  service.deliverMemory()
  assert.deepEqual(accepted,[['deepseek','shared'],['codex','shared']])
})

test('a question waiting for earlier memories releases the role, survives retries, and is answered once',async t=>{
  const {request,service,channels}=await workspace(t,async ({prompt})=>modelReply(prompt,{kind:'speak',audience:'user',text:'已核对。'}))
  let now=Date.now(), released=false, attempts=0
  service.clock=()=>now
  service.saveRole('codex',role('角色'))
  const normal=service.deliberation.run.bind(service.deliberation)
  service.deliberation.run=async (...args)=>{
    if(args[1].text==='旧计划？' && !released) {
      attempts++
      throw Object.assign(new Error('正在整理'),{code:'MEMORY_PENDING',retryAt:now+1001})
    }
    return normal(...args)
  }
  const bound=await request('/v2/channels',{method:'POST',body:{clientId:'pet',spaceId:'my-window',members:['codex'],
    visibility:'direct',actorId:'user',timeZone:'Asia/Shanghai',template:'自己判断。'}})
  const key=(await bound.json()).credential
  const put=(id,text)=>request('/v2/messages',{method:'POST',key,body:{id,text}})
  async function waitFor(check) {
    for(let n=0;n<200;n++){ if(check()) return; channels.kick();await delay(10) }
    assert.fail('渠道未完成预期处理')
  }
  await put('question','旧计划？')
  await waitFor(()=>attempts===1 && channels.active.size===0)
  await put('other','你好。')
  await waitFor(()=>channels.core.one("SELECT 1 FROM channel_receipt WHERE state='done'"))
  for(let n=1;n<5;n++){
    now+=2000
    await waitFor(()=>attempts===n+1 && channels.active.size===0)
  }
  assert.equal(channels.core.one("SELECT tries FROM channel_receipt WHERE state='pending'").tries,0)
  released=true
  now+=2000
  await waitFor(()=>!channels.core.one("SELECT 1 FROM channel_receipt WHERE state='pending'"))
  const outputs=(await (await request('/v2/outputs',{key})).json()).outputs
  assert.equal(outputs.filter(o=>o.type==='message' && o.replyToId==='question').length,1)
  assert.equal(outputs.filter(o=>o.type==='issue').length,0)
})

test('the selected public option executes its exact task, earns its own feedback and informs a shareable self-description',async t=>{
  const secret='甲组保密标记-PURPLE'
  const workRequest='有两件事可做，选一件。'
  const aboutSelf='你最近怎样改变想法？'
  const tasks=[
    {kind:'start',title:'核对排期',instructions:'查里程碑的发布日期。',access:'read'},
    {kind:'start',title:'核对构建',instructions:'查构建清单的签名版本。',access:'read'}
  ]
  const artifact='验收所选版本的交付'
  const executorInputs=[],publicThoughts=[],privateThoughts=[]
  let select='核对构建',privateRejects=0
  const {request,service,channels}=await workspace(t,async options=>{
    const prompt=options.prompt
    if (prompt.includes('在本任务会话执行已授权工作')) {
      executorInputs.push(prompt)
      options.onDelivered('verified-task-session')
      return {text:artifact,sessionId:'verified-task-session'}
    }
    const event=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":'))).event
    if (drafting(prompt)) {
      publicThoughts.push({event,prompt})
      if (event.text===workRequest) return optionsReply(tasks.map(action=>({kind:'work',audience:'group',topic:action.title,action})))
      if (event.text===aboutSelf) {
        const {self}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":')))
        assert.match(self.selfDescription,/愿意根据反馈修正看法/)
        assert.ok(self.changes.some(item=>item.activity==='task' && item.after>item.before))
        assert.ok(!prompt.includes(secret))
        assert.ok(!prompt.includes('未公开的长期约定'))
        return optionsReply([{kind:'speak',audience:'human:bob',text:'一次工作获得验收后，我提高了对这类工作的把握。'}])
      }
      return optionsReply([])
    }
    privateThoughts.push({event,prompt})
    if (event.text===workRequest) {
      const catalog=offered(prompt)
      const ref=catalog.find(option=>option.action.title===select)
      const other=catalog.find(option=>option.action.title!==select)
      assert.notEqual(ref.optionId,other.optionId)
      const plan=JSON.parse(modelPlan(prompt,'work',{},ref.optionId).text)
      plan.candidates.splice(1,0,{...plan.candidates[0],optionId:other.optionId,utility:0,identityFit:0,effort:1})
      plan.candidates[0].reason=secret
      plan.appraisal.focus=secret
      if (privateRejects++===0) plan.candidates[0].action=other.action
      return {text:JSON.stringify(plan)}
    }
    return modelPlan(prompt,event.text===aboutSelf?'speak':'listen')
  })
  service.saveRole('codex',role('小龙娘'))
  service.companion.updateIdentity('codex',{selfDescription:'我愿意根据反馈修正看法。',longTermGoals:['未公开的长期约定'],quietStart:0,quietEnd:0})
  async function register(spaceId,actorId,disclosure) {
    const response=await request('/v2/channels',{method:'POST',body:{clientId:'plugin',spaceId,actorId,
      members:['codex'],visibility:'group',humanIds:[actorId],timeZone:'Asia/Shanghai',template:'可以选择工作或聊天。',disclosure}})
    assert.equal(response.status,200)
    return (await response.json()).credential
  }
  async function send(key,id,text) {
    const response=await request('/v2/messages',{method:'POST',key,body:{id,text}})
    assert.equal(response.status,202)
  }
  async function waitFor(key,condition) {
    for(let attempt=0;attempt<180;attempt++) {
      const result=await (await request('/v2/outputs',{key})).json()
      const found=result.outputs.find(condition)
      if (found) return found
      const err=result.outputs.find(o=>o.type==='issue')
      if (err) assert.fail(err.error)
      await delay(10)
    }
    assert.fail('Expected published result was not received.')
  }
  const alice=await register('private-team','human:alice','participants')
  const bob=await register('another-team','human:bob','public')
  await send(alice,'secret',secret)
  await waitFor(alice,output=>output.type==='received' && output.messageId==='secret')
  await send(alice,'two',workRequest)
  const finished=await waitFor(alice,output=>output.task?.delivery)
  assert.equal(finished.task.title,'核对构建')
  assert.equal(finished.task.instructions,tasks[1].instructions)
  assert.ok(executorInputs[0].includes(tasks[1].instructions))
  assert.equal(executorInputs.length,1)
  assert.equal(privateRejects,2)
  const decision=JSON.parse(channels.core.one("SELECT body FROM brain_choice WHERE kind='work'").body)
  assert.deepEqual(decision.selected.publicOption.action,tasks[1])
  assert.equal(decision.selected.skill,finished.task.title)
  assert.equal(decision.alternatives.filter(o=>o.kind==='work').length,2)
  const review={taskId:finished.task.id,version:finished.task.delivery.version,attemptId:finished.task.delivery.attemptId,verdict:'accepted'}
  for(let i=0;i<2;i++) assert.equal((await request('/v2/tasks/review',{method:'POST',key:alice,body:review})).status,200)
  await waitFor(alice,output=>output.task?.status==='done')
  assert.equal(channels.core.one("SELECT COUNT(*) n FROM brain_resolved_prediction WHERE role='codex'").n,1)
  assert.deepEqual(service.brain.context('codex').development.capabilities.map(cap=>[cap.skill,cap.samples]),[['核对构建',1]])
  await send(bob,'self',aboutSelf)
  const statement=await waitFor(bob,output=>output.actorId==='codex' && output.replyToId==='self')
  assert.equal(statement.text,'一次工作获得验收后，我提高了对这类工作的把握。')
  assert.ok(publicThoughts.some(call=>call.event.text===workRequest))
  assert.ok(privateThoughts.some(call=>call.event.text===aboutSelf && call.prompt.includes(secret)))
  assert.equal(publicThoughts.filter(call=>call.event.text===aboutSelf).length,1)
  select='核对排期'
  await send(alice,'second',workRequest)
  const second=await waitFor(alice,out=>out.task?.sourceMessageId==='second' && out.task.delivery)
  assert.equal(second.task.title,'核对排期')
  assert.equal(second.task.instructions,tasks[0].instructions)
  assert.equal(executorInputs.length,2)
  assert.ok(executorInputs[1].includes(tasks[0].instructions))
  assert.equal(channels.core.one("SELECT COUNT(*) n FROM brain_resolved_prediction WHERE role='codex'").n,1)
})

test('two role recipients appraise the same public options through their own temperament and affect',async t=>{
  const {request,service,channels}=await workspace(t,async ({prompt})=>{
    const event=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":'))).event
    if (event.actorId!=='user') return modelReply(prompt,{kind:'listen'})
    if (drafting(prompt)) return optionsReply([{kind:'speak',audience:'group',text:'我想参加这场讨论。'}])
    const option=offered(prompt)[0]
    const {development}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"role":')))
    return modelPlan(prompt,development.affect.valence>0?'speak':'listen')
  })
  for(const [id,sociability,baselineValence,baselineArousal] of [['codex',0.9,1,0.15],['deepseek',0.1,-1,0.75]]){
    service.saveRole(id,role(id))
    service.companion.updateIdentity(id,{temperament:{sociability},baselineValence,baselineArousal})
  }
  const response=await request('/v2/channels',{method:'POST',body:{clientId:'rainbow',spaceId:'two',visibility:'group',
    members:['codex','deepseek'],actorId:'user',timeZone:'Asia/Shanghai',template:'独立决定是否接话。'}})
  const key=(await response.json()).credential
  await request('/v2/messages',{method:'POST',key,body:{id:'same',text:'我觉得可以聊聊这个想法。'}})
  for(let n=0;n<200;n++) {
    const data=await (await request('/v2/outputs',{key})).json()
    if(data.outputs.filter(o=>o.type==='received' && o.messageId==='same').length===2) break
    await delay(10)
  }
  const choices=channels.core.rows("SELECT c.role,c.body FROM brain_choice c JOIN event e ON e.id=c.event_id WHERE e.actor='user' ORDER BY c.role").map(row=>JSON.parse(row.body))
  assert.deepEqual(choices.map(c=>c.selected.kind),['speak','listen'])
  assert.ok(choices[0].before.affect.valence>choices[1].before.affect.valence)
  assert.equal(channels.core.one('SELECT COUNT(*) n FROM brain_publication').n,1)
})

test('the ordinary private chat can state two interests found only in its configured identity',async t=>{
  const interests=['木版水印套色','机械八音盒编曲']
  const privateGoal='尚未宣布的旅行路线'
  let publicInput,privateInput
  const {request,service}=await workspace(t,async ({prompt})=>{
    if (drafting(prompt)) {
      publicInput=prompt
      const {self}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":')))
      return optionsReply([{kind:'speak',text:'我喜欢'+self.interests.join('和')+'。'+self.principles[0]+'。我想'+self.longTermGoals[0]+'。'}])
    }
    privateInput=prompt
    return modelPlan(prompt,'speak')
  })
  service.saveRole('codex',role('小龙娘'))
  const path='/v1/roles/codex/companion'
  const identity={interests,principles:['先查证再分享'],longTermGoals:[privateGoal],publicLongTermGoals:['完成一首原创曲']}
  const edit=await request(path,{method:'PATCH',body:identity})
  assert.equal(edit.status,200)
  assert.deepEqual((await edit.json()).identity.publicLongTermGoals,identity.publicLongTermGoals)
  const conflicting=await request(path,{method:'PATCH',body:{publicLongTermGoals:[privateGoal]}})
  assert.equal(conflicting.status,400)
  const reg=await request('/v2/channels',{method:'POST',body:binding})
  const key=(await reg.json()).credential
  const response=await request('/v2/messages',{method:'POST',key,body:{id:'intro',text:'你平时喜欢做什么？有什么想做的事？'}})
  assert.equal(response.status,202)
  let reply
  for(let n=0;n<180;n++){
    const {outputs}=await (await request('/v2/outputs',{key})).json()
    reply=outputs.find(item=>item.type==='message' && item.actorId==='codex')
    if(reply) break
    const issue=outputs.find(item=>item.type==='issue')
    if(issue) assert.fail(issue.error)
    await delay(10)
  }
  assert.ok(reply)
  for (const item of [...interests,...identity.publicLongTermGoals,...identity.principles]) assert.ok(reply.text.includes(item))
  assert.equal(reply.audience,'user')
  assert.ok(!publicInput.includes(privateGoal))
  assert.ok(privateInput.includes(privateGoal))
  assert.ok(!reply.text.includes(privateGoal))
})
