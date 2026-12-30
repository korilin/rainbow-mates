import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { drafting, modelPlan, offered, optionsReply } from '../test-support/brain-model.mjs'

const start = Date.parse('2026-12-04T10:00:00+08:00')
const members = ['fish', 'green', 'witness']

async function until(check) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const result = await check()
    if (result) return result
    await delay(10)
  }
  assert.fail('等待渠道处理超时')
}

const section = (prompt, field) => JSON.parse(prompt.split('\n').find(line => line.startsWith('{"' + field + '":')))

async function fixture(t, decide, { roster = members, memory = false, reviewReminder, execute = async () => ({text:'曲目表草稿。'}) } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rainbow-composed-'))
  let server, now = start
  async function open() {
    server = createPartnerServer({apiKey:'fixture', serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100,peerTopic:1500},
      dataDirectory:directory, workspaceRoot:directory, allowWrite:true, clock:() => now,
      ...(memory ? {modelDirectory:join(directory, 'empty-model-directory')} : {createMemory:null}),
      locate:() => '/fixture/runtime', readCatalog:async () => ({models:[{id:'fixture', efforts:[]}]}),
      run:async options => {
        const {prompt} = options
        if (prompt.includes('在本任务会话执行已授权工作')) return execute(options)
        if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
        if (prompt.startsWith('核对定时提醒的公开答复。') && reviewReminder) return reviewReminder(JSON.parse(prompt.split('\n').at(-1)))
        const draft = drafting(prompt)
        const {event} = section(prompt,'members')
        const state = section(prompt, draft ? 'self' : 'role')
        const role = draft ? state.self.roleId : state.role.id
        return await decide({event, state, role, draft, ...options}) ??
          (draft ? optionsReply([]) : modelPlan(prompt,'listen'))
      }
    }})
    server.http.listen(0, '127.0.0.1')
    await once(server.http,'listening')
  }
  const close = () => new Promise(resolve => server.http.close(resolve))
  await open()
  t.after(async () => { await close(); await rm(directory,{recursive:true,force:true}) })
  async function api(path, key = 'fixture', body, method = body ? 'POST' : 'GET') {
    const response = await fetch('http://127.0.0.1:' + server.http.address().port + path, {
      method, headers:{Authorization:'Bearer ' + key, 'Content-Type':'application/json'},
      ...(body && {body:JSON.stringify(body)})
    })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    return result
  }
  for (const id of roster) await api('/v1/roles/' + id, 'fixture', {type:'codex', name:id === 'green' ? '小绿' : id, model:'fixture'}, 'PUT')
  const bind = (roles = roster, actorId = 'user') => api('/v2/channels', 'fixture', {
    clientId:'stage',spaceId:'rehearsal',spaceName:'排练室',members:roles,actorId,humanIds:['user'],
    template:'自行决定怎么参与排练。',timeZone:'Asia/Shanghai',visibility:'group'
  })
  return {
    api, bind, get server() { return server }, get core() { return server.channels.core },
    advance(ms) { now += ms }, async restart() { await close(); await open() },
    send:(key,id,text,extra = {}) => api('/v2/messages',key,{id,text,...extra}),
    outputs:async key => (await api('/v2/outputs',key)).outputs
  }
}

function combined(prompt, kind) {
  const plan = JSON.parse(modelPlan(prompt,'work').text)
  plan.candidates[0].speechOptionId = offered(prompt).find(option => option.kind === kind).optionId
  return {text:JSON.stringify(plan)}
}

const seed = '先准备排练用的曲目表。'
const revise = '低音从第二节进，请调整这份曲目表，也和小绿商量。'
const talk = '这轮只和小绿确认。'
const silence = '这一轮自己再想想。'
const feedback = '这个提问帮到了我。'
const question = '小绿，低音从第二节第一拍进，你听得到那一拍吗？'
const revision = '把低音入口标在第二节第一拍'
const ask = {kind:'ask', audience:'green', text:question, topic:'低音入口', skill:'确认入拍'}
const initialTask = {kind:'start', title:'排练曲目表', instructions:'整理排练曲目与各声部入口', access:'read'}

test('one /v2 turn can revise existing work and address a peer, with independent speech, work and feedback receipts', async t => {
  const executions = []
  let revisionPlans = 0
  const w = await fixture(t, async ({event, role, draft, prompt, state}) => {
    if (role !== 'fish') return
    if (event.text === feedback && !draft) return modelPlan(prompt,'listen',{appraisal:{feedback:{quote:feedback,status:'success'}}})
    if (![seed, revise, talk, silence].includes(event.text)) return
    if (draft) {
      const task = state.tasks[0]
      const action = task ? {kind:'update', taskId:task.id, version:task.version, instructions:revision} : initialTask
      return optionsReply([ask, {kind:'work', action}])
    }
    if (event.text === revise) {
      revisionPlans++
      return combined(prompt,'ask')
    }
    return modelPlan(prompt,event.text === seed ? 'work' : event.text === talk ? 'ask' : 'listen')
  }, {execute:async ({prompt}) => { executions.push(prompt); return {text:'曲目表草稿。'} }})
  const {credential:key} = await w.bind()
  const {credential:green} = await w.bind(members,'green')
  const {credential:witness} = await w.bind(members,'witness')
  const outputs = () => w.outputs(key)
  async function delivered(version) {
    return until(async () => (await outputs()).map(row => row.task).find(task => task?.version === version && task.delivery))
  }
  async function received(id) {
    await until(async () => (await outputs()).some(row => row.type === 'received' && row.roleId === 'fish' && row.messageId === id))
  }
  await w.send(key,'seed',seed)
  const first = await delivered(1)
  assert.deepEqual((await outputs()).filter(row => row.type === 'message' && row.replyToId === 'seed').map(row => row.taskId), [first.id])
  // Interrupt the transaction after recording the revision but before storing its paired words.
  // The private plan is durable, so the next service process can reuse it.
  w.core.db.exec(`CREATE TEMP TRIGGER fail_publication BEFORE INSERT ON channel_message
    WHEN json_extract(NEW.envelope,'$.replyToId')='revise' AND json_extract(NEW.envelope,'$.taskId') IS NULL
    BEGIN SELECT RAISE(ABORT,'interrupted publication'); END`)
  await w.send(key,'revise',revise,{taskId:first.id})
  const pending = await until(() => w.core.one("SELECT message FROM channel_receipt WHERE role='fish' AND tries=1"))
  assert.equal(w.core.one('SELECT version FROM channel_task WHERE id=?',first.id).version,1)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_work WHERE choice_id=?',pending.message).n,0)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication WHERE choice_id=?',pending.message).n,0)
  assert.equal(w.core.one("SELECT json_extract(draft,'$.choice.selected.kind') AS kind FROM channel_receipt WHERE role='fish' AND message=?",pending.message).kind,'work')
  assert.equal(w.core.one("SELECT kind FROM brain_choice WHERE role='fish' AND event_id=?",pending.message),undefined)
  await w.restart()
  w.advance(3000)
  w.server.channels.pump()
  const second = await delivered(2)
  assert.equal(second.id,first.id)
  assert.deepEqual(second.revisions.map(row => [row.version,row.instructions]), [[2,revision]])
  assert.equal(executions.length,2)
  assert.equal(revisionPlans,1)
  assert.ok(executions[1].includes(revision))
  const replies = (await outputs()).filter(row => row.type === 'message' && row.replyToId === 'revise')
  assert.equal(replies.length,2)
  const [speech, report] = replies
  assert.deepEqual([speech.text,speech.audience,speech.audienceKind,speech.mentionIds,speech.taskId], [question,'green','role',['green'],null])
  assert.deepEqual(speech.observerIds,members)
  assert.deepEqual([report.taskId,report.choiceEventId,report.topicId,report.chainDepth],
    [first.id,speech.choiceEventId,speech.topicId,speech.chainDepth + 1])
  for (const recipient of [green,witness]) assert.ok((await w.outputs(recipient)).some(row => row.id === speech.id))
  await w.send(key,'response',feedback,{replyToId:speech.id})
  await received('response')
  const review = {taskId:first.id,version:2,attemptId:second.delivery.attemptId,verdict:'accepted'}
  await w.api('/v2/tasks/review',key,review)
  await until(() => w.core.rows('SELECT domain FROM brain_feedback WHERE choice_id=?',speech.choiceEventId).length === 2)
  const results = w.server.service.brain.context('fish').development.capabilities
  assert.deepEqual(results.map(r => [r.kind,r.skill,r.samples]).sort(), [['ask','确认入拍',1],['work',revision,1]])
  await w.send(key,'talk',talk)
  await received('talk')
  await w.send(key,'silence',silence)
  await received('silence')
  await until(() => !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')"))
  const after = await outputs()
  assert.deepEqual(after.filter(row => row.type === 'message' && row.replyToId === 'talk').map(row => row.text),[question])
  assert.equal(after.filter(row => row.type === 'message' && row.replyToId === 'silence').length,0)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,2)

  await w.restart()
  for (let i = 0; i < 2; i++) {
    await w.send(key,'revise',revise,{taskId:first.id})
    await w.api('/v2/tasks/review',key,review)
  }
  assert.deepEqual(await outputs(),after)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,2)
  assert.equal(executions.length,2)
})

test('an observed /v2 group message gets a private appraisal after the recipient leaves and the service restarts', async t => {
  const old = '我喜欢先排低音声部。', fresh = '这是离场以后才说的一句。'
  let held = false, recovering = false
  const w = await fixture(t, async ({event, role, draft, prompt, signal, state}) => {
    if (event.text !== old || role !== 'fish') return
    if (!recovering && draft) {
      held = true
      await new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason),{once:true}))
    }
    assert.equal(draft,false)
    assert.deepEqual([state.socialPressure.canReply,state.socialPressure.canWork,state.socialPressure.tasks],[false,false,[]])
    assert.deepEqual(offered(prompt),[])
    return modelPlan(prompt,'reflect',{
      affect:{valence:0.5,arousal:0.55},
      goals:[{key:'bass',kind:'commitment',text:'下次留意低音排练',status:'open'}],
      relationships:[{subject:'user',fields:{desire:{value:'先排低音声部',quote:'先排低音声部',sourceId:event.id,origin:'reported',confidence:1}}}]
    })
  }, {memory:true})
  const {credential:key} = await w.bind()
  await w.send(key,'old',old)
  await until(() => held)
  await w.bind(['green','witness'])
  await w.send(key,'fresh',fresh)
  recovering = true
  await w.restart()
  const internalId = id => w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')=?",id).id
  const oldId = internalId('old'), freshId = internalId('fresh')
  await until(() => w.core.one("SELECT 1 FROM channel_receipt WHERE message=? AND role='fish' AND state='done'",oldId))
  assert.equal(w.core.one("SELECT kind FROM brain_choice WHERE role='fish' AND event_id=?",oldId).kind,'reflect')
  assert.equal(w.core.current('fish','goal','bass','fish').text,'下次留意低音排练')
  assert.equal(w.core.current('fish','relationship','user','user').desire,'先排低音声部')
  assert.equal(w.core.one("SELECT valence FROM decision WHERE role='fish' AND event_id=?",oldId).valence,0.5)
  const {service} = w.server
  for (const role of members) assert.ok(service.memory.database.get('SELECT 1 FROM source WHERE owner=? AND body=?',service.owner(role),old))
  assert.equal(service.memory.database.get('SELECT 1 FROM source WHERE owner=? AND body=?',service.owner('fish'),fresh),undefined)
  assert.equal(w.core.eventFor('fish',freshId),null)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,0)
  assert.equal((await w.outputs(key)).filter(row => row.actorId === 'fish' || row.roleId === 'fish').length,0)
  for (const remaining of ['green','witness']) assert.ok(w.core.eventFor(remaining,freshId))
})

test('a scheduled check accepts a task and a question in the same room once, across restart', async t => {
  const w = await fixture(t, async ({event, role, draft, prompt}) => {
    if (role !== 'fish' || event.kind !== 'heartbeat') return
    return draft ? optionsReply([ask,{kind:'work',action:initialTask}]) : combined(prompt,'ask')
  })
  const {credential:key} = await w.bind()
  await w.send(key,'anchor','准备开始排练。')
  await until(() => !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')"))
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  w.server.channels.life.pump()
  w.core.run("UPDATE life_clock SET next_at=? WHERE role='fish'",start + 1000)
  w.advance(1000)
  w.server.channels.pump()
  const wake = await until(() => w.core.one("SELECT * FROM life_wake WHERE role='fish' AND state='done'"))
  assert.equal(wake.result,'work')
  const task = await until(async () => (await w.outputs(key)).map(row => row.task).find(task => task?.delivery))
  assert.equal(task.acceptedWork.choiceEventId,wake.id)
  const messages = (await w.outputs(key)).filter(row => row.choiceEventId === wake.id)
  assert.deepEqual(messages.map(row => [row.audience,row.replyToId,row.topicId,row.taskId]), [
    ['green',null,wake.id,null], ['group',null,wake.id,task.id]
  ])
  await w.restart()
  w.server.channels.pump()
  assert.equal((await w.outputs(key)).filter(row => row.choiceEventId === wake.id).length,2)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,1)
})

for (const when of ['work_accepted','independent']) test('a rejected /v2 revision respects the selected speech condition '+when,{timeout:10000},async t=>{
  const words=when==='independent'?'小绿，我听过这段低音。':'小绿，我接下这项修订。'
  const planningRevision = Promise.withResolvers(), release = Promise.withResolvers()
  const w = await fixture(t,async ({event,role,draft,prompt,state})=>{
    if (role !== 'fish') return
    if (event.text === seed) return draft ? optionsReply([{kind:'work',action:initialTask}]) : modelPlan(prompt,'work')
    if (event.text !== revise) return
    if (draft) {
      const task=state.tasks[0]
      return optionsReply([{kind:'work',action:{kind:'update',taskId:task.id,version:task.version,instructions:revision}},
        {kind:'speak',audience:'green',when,text:words}])
    }
    planningRevision.resolve()
    await release.promise
    return combined(prompt,'speak')
  },{execute:async ({signal})=>{
    await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  }})
  const {credential:key}=await w.bind()
  await w.send(key,'seed',seed)
  const running=await until(async ()=>(await w.outputs(key)).map(row=>row.task).find(task=>task?.status==='running'))
  await w.send(key,'stale',revise,{taskId:running.id})
  await planningRevision.promise
  await w.api('/v2/tasks/stop',key,{taskId:running.id})
  release.resolve()
  await until(async ()=>(await w.outputs(key)).some(row=>row.type==='received' && row.messageId==='stale' && row.roleId==='fish'))
  const after=await w.outputs(key)
  assert.ok(after.some(row=>row.type==='issue' && row.messageId==='stale' && row.error.includes('版本')))
  const expected=when==='independent' ? [[words,'green']] : []
  assert.deepEqual(after.filter(row=>row.replyToId==='stale').map(row=>[row.text,row.audience]),expected)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,1)
  assert.equal(w.core.one('SELECT count(*) n FROM task_revision').n,0)
  const id=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='stale'").id
  assert.equal(w.core.one('SELECT count(*) n FROM brain_work WHERE choice_id=?',id).n,0)
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication WHERE choice_id=?',id).n,expected.length)
  const observation=await until(()=>w.core.one(`SELECT id,payload FROM event WHERE kind='task_state'
    AND json_extract(payload,'$.choiceEventId')=?`,id))
  assert.deepEqual(JSON.parse(observation.payload).observerIds,['fish'])
  assert.equal(JSON.parse(JSON.parse(observation.payload).text).status,'not_accepted')
  assert.match(JSON.parse(observation.payload).text,/版本/)
  assert.equal(w.core.eventFor('green',observation.id),null)
  await w.restart()
  for(let i=0;i<2;i++) await w.send(key,'stale',revise,{taskId:running.id})
  assert.deepEqual((await w.outputs(key)).filter(row=>row.replyToId==='stale').map(row=>[row.text,row.audience]),expected)
  assert.equal(w.core.one('SELECT count(*) n FROM task_revision').n,0)
})

test('unversioned /v2 ingress uses the roster at acceptance when membership changes after authentication',async t=>{
  const w=await fixture(t,async()=>{})
  const {credential:key}=await w.bind()
  const channels=w.server.channels
  const authenticate=channels.authenticate.bind(channels)
  // Exercise the same hand-off as an ordinary roster edit while the HTTP handler reads its input.
  channels.authenticate=credential=>{
    const sender=authenticate(credential)
    channels.authenticate=authenticate
    channels.binding({...sender,members:['green','witness']})
    return sender
  }
  await w.send(key,'new-roster','排练室刚刚换了成员。')
  const message=(await w.outputs(key)).find(row=>row.id==='new-roster')
  assert.deepEqual(message.observerIds,['green','witness'])
  const event=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='new-roster'")
  assert.equal(w.core.eventFor('fish',event.id),null)
  for(const member of ['green','witness']) assert.ok(w.core.eventFor(member,event.id))
})

test('every listener in a 17-role /v2 group chooses its own response to a human, including late decisions and replies to old topics', {timeout:60000}, async t => {
  const roster = Array.from({length:17}, (_,i) => 'singer-' + String(i).padStart(2,'0'))
  const first = '请每人各回答一次。', followup = '各自决定要不要整理曲目、要不要开口。'
  const named = '最后一位，请说说你的看法。', reply = '我会把最后一段重新排一下。'
  const external = '主持人又送来一份曲谱。'
  const late = roster.at(-1), release = Promise.withResolvers(), planned = new Map()
  const mode = id => ({1:'listen',2:'speak',3:'work',4:'work'})[roster.indexOf(id)] ?? 'both'
  const w = await fixture(t, async ({event,role,draft,prompt}) => {
    if (event.text === first) {
      if (draft) return optionsReply([{kind:'speak',text:role+' 到了。'}])
      if (role === late) await release.promise
      return modelPlan(prompt,'speak')
    }
    if (event.text === followup) {
      if (draft) return optionsReply([
        {kind:'speak',audience:role===roster[0] ? late : 'group', text:role===roster[0] ? named : role+' 我听到了。'},
        {kind:'work',action:{...initialTask,title:role+' 的排练表'}}
      ])
      planned.set(role,(planned.get(role) ?? 0)+1)
      return mode(role)==='both' ? combined(prompt,'speak') : modelPlan(prompt,mode(role))
    }
    if (event.text === external && role === late) return draft
      ? optionsReply([{kind:'work',action:initialTask},{kind:'speak',text:'我来核对新谱。'}]) : combined(prompt,'speak')
    if (event.text === named && role === late) return draft
      ? optionsReply([{kind:'speak',audience:roster[0],text:reply}]) : modelPlan(prompt,'speak')
    if (event.text === roster[0]+' 到了。' && role === roster[1]) return draft
      ? optionsReply([{kind:'speak',text:'我也在场。'}]) : modelPlan(prompt,'speak')
  }, {roster})
  const {credential:key} = await w.bind()
  const count = (sql,...args) => w.core.one(sql,...args).n
  const settled = () => {
    w.advance(1000)
    w.server.channels.pump()
    return !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')") &&
      !w.core.one("SELECT 1 FROM channel_task WHERE status IN ('queued','running')")
  }
  async function allOutputs() {
    const rows = []
    for (;;) {
      const page = (await w.api('/v2/outputs?after='+(rows.at(-1)?.seq ?? 0),key)).outputs
      rows.push(...page)
      if (page.length < 150) return rows
    }
  }
  await w.send(key,'rollcall',first)
  try {
    await until(() => count("SELECT count(*) n FROM channel_message WHERE json_extract(envelope,'$.replyToId')='rollcall'")===16)
    // Another member already continued the peer conversation before the delayed role finished thinking.
    await until(() => count("SELECT count(*) n FROM channel_message WHERE json_extract(envelope,'$.text')='我也在场。'")===1)
  } finally { release.resolve() }
  await until(settled)
  const initial = (await allOutputs()).filter(row => row.type==='message' && row.replyToId==='rollcall')
  assert.deepEqual(initial.map(row=>row.actorId).sort(),roster)
  const ref = {replyToId:initial[0].id}
  await w.send(key,'again',followup,ref)
  await until(settled)
  const outputs = await allOutputs()
  const responses = outputs.filter(row => row.type==='message' && row.replyToId==='again' && !row.taskId)
  const reports = outputs.filter(row => row.type==='message' && row.replyToId==='again' && row.taskId)
  assert.deepEqual(responses.map(row=>row.actorId).sort(),roster.filter(id=>['both','speak'].includes(mode(id))))
  assert.deepEqual(reports.map(row=>row.actorId).sort(),roster.filter(id=>['both','work'].includes(mode(id))))
  assert.ok([...responses,...reports].every(row=>row.topicId==='again'))
  assert.deepEqual([...planned.keys()].sort(),roster)
  assert.ok([...planned.values()].every(n=>n===1))
  const question = responses.find(row=>row.text===named)
  const answer = outputs.find(row=>row.type==='message' && row.replyToId===question.id)
  assert.deepEqual([question.audience,answer.actorId,answer.audience,answer.text],[late,late,roster[0],reply])
  const last = outputs.at(-1).seq
  await w.send(key,'again',followup,ref)
  assert.deepEqual((await w.api('/v2/outputs?after='+last,key)).outputs,[])

  // An external role can also renew a crowded discussion by quoting its earlier question.
  const {credential:peerKey} = await w.bind(roster,roster[0])
  await w.send(peerKey,'from-stage',external,{replyToId:question.id})
  await until(settled)
  const extra = (await allOutputs()).filter(row=>row.type==='message' && row.replyToId==='from-stage')
  assert.deepEqual(extra.map(row=>[row.actorId,row.topicId,Boolean(row.taskId)]),[[late,'again',false],[late,'again',true]])
})

test('paced /v2 peers keep choosing over twelve turns, answer a fresh human during cooldown, and revise work after restart', {timeout:30000},async t=>{
  const opening='我们轮流商量这些段落吧。', interruption='真人到场了。'
  const roster=['fish','green']
  const w=await fixture(t,async ({role,event,draft,prompt,state})=>{
    if(event.text===interruption) return draft ? optionsReply([{kind:'speak',text:'我听见你了。'}]) : modelPlan(prompt,'speak')
    const previous=/^段落 (\d+)$/u.exec(event.text)
    if(!(event.text===opening && role==='fish') && !previous) return
    const turn=previous ? Number(previous[1])+1 : 1
    if(turn>12) return
    const working=turn===1 || turn===11
    if(!draft) {
      assert.ok(state.socialPressure.canReply && state.socialPressure.canWork)
      return working ? combined(prompt,'ask') : modelPlan(prompt,'ask')
    }
    const speech={kind:'ask',text:'段落 '+turn,audience:turn%2 ? 'group' : roster.find(id=>id!==role)}
    if(!working) return optionsReply([speech])
    const task=state.tasks[0]
    const action=turn===1 ? initialTask : {kind:'update',taskId:task.id,version:task.version,instructions:revision}
    return optionsReply([{kind:'work',action},speech])
  },{roster})
  const {credential:key}=await w.bind()
  await Promise.all([w.send(key,'opening',opening),w.send(key,'opening',opening)])
  const pending=await until(()=>w.core.one(`SELECT r.seq,r.role,r.message,clock.next_at FROM channel_receipt r
    JOIN channel_peer_clock clock USING(role) JOIN channel_message m ON r.message=m.id WHERE r.state='pending'
    AND r.lease IS NULL AND r.projected=1 AND json_extract(m.envelope,'$.text') LIKE '段落 %'
    AND clock.next_at>? ORDER BY r.seq LIMIT 1`,start))
  assert.ok(w.core.eventFor(pending.role,pending.message))
  await w.restart()
  await w.send(key,'human',interruption)
  const waiting=()=>w.core.one('SELECT state FROM channel_receipt WHERE seq=?',pending.seq).state
  await until(async()=>(await w.outputs(key)).some(row=>row.actorId===pending.role && row.replyToId==='human'))
  assert.equal(waiting(),'pending')
  w.advance(pending.next_at-start-1)
  w.server.channels.pump()
  await delay(15)
  assert.equal(waiting(),'pending')
  w.advance(1)
  w.server.channels.pump()
  await until(()=>waiting()==='done')
  await until(()=>{
    w.advance(1000)
    w.server.channels.pump()
    return !w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')") &&
      !w.core.one("SELECT 1 FROM channel_task WHERE status IN ('queued','running')")
  })
  const out=await w.outputs(key)
  const discussion=out.filter(row=>row.type==='message' && /^段落 \d+$/u.test(row.text))
  assert.deepEqual(discussion.map(row=>row.chainDepth),Array.from({length:12},(_,i)=>i+1))
  for(const role of roster) assert.equal(discussion.filter(row=>row.actorId===role).length,6)
  const work=w.core.rows('SELECT version,operation,depth FROM channel_work_receipt ORDER BY version')
  assert.deepEqual(work.map(row=>[row.version,row.operation,row.depth]),[[1,'start',1],[2,'update',11]])
  await w.send(key,'opening',opening)
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt').n,2)
})

test('both regularly scheduled checks and a due personal commitment can act after five recent proactive publications',async t=>{
  const minute=60000, reminder='到约定时间检查低音入口'
  const w=await fixture(t,async ({event,role,draft,prompt})=>{
    if (event.text==='记住这次排练安排。' && !draft) return modelPlan(prompt,'reflect',{goals:[
      {key:'bass',kind:'commitment',text:reminder,status:'open',dueAt:start+24*minute,
        expiresAt:start+60*minute,followUpText:'到时重新考虑安排'}
    ]})
    if (event.kind!=='heartbeat' || role!=='fish') return
    if (draft) return optionsReply([{kind:'work',action:initialTask},
      {kind:'ask',audience:'user',text:'低音这一段要用哪种指法？'},
      {kind:'speak',audience:'user',text:'我想再听听这一段。'}])
    return event.text===reminder ? combined(prompt,'ask') : modelPlan(prompt,'speak',{nextAt:event.at+5*minute})
  },{roster:['fish']})
  const {credential:key}=await w.bind()
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  await w.send(key,'anchor','记住这次排练安排。')
  await until(()=>w.core.one("SELECT 1 FROM action WHERE status='pending'"))
  w.server.channels.life.pump()
  w.core.run("UPDATE life_clock SET next_at=? WHERE role='fish'",start+minute)
  for(let i=1;i<=5;i++){
    w.advance((i===1 ? 1 : 5)*minute)
    w.server.channels.pump()
    await until(()=>w.core.one("SELECT count(*) AS n FROM life_wake WHERE role='fish' AND result='speak'").n===i)
    if(i===4) await w.restart()
  }
  w.advance(3*minute)
  w.server.channels.pump()
  const wake=await until(()=>w.core.one("SELECT * FROM life_wake WHERE action_id IS NOT NULL AND result='work'"))
  const outputs=await until(async()=>{
    const all=await w.outputs(key)
    return all.some(row=>row.task?.delivery) && all
  })
  assert.deepEqual(outputs.filter(row=>row.type==='message' && row.choiceEventId===wake.id).map(row=>row.audience),['user','group'])
  assert.equal(w.core.one("SELECT status FROM action WHERE id=?",wake.action_id).status,'delivered')
})

test('到期发言、完成原承诺与学习只在同一提交生效；发布失败后用持久草稿恢复',async t=>{
  const minute=60000,request='我们待会儿一起核对节拍。',goal='在排练室提醒核对节拍',words='该核对节拍了。'
  let plans=0
  const w=await fixture(t,async({event,draft,prompt})=>{
    if (event.text===request) return draft ? optionsReply([{kind:'speak',text:'我会提醒你核对节拍。'}]) :
      modelPlan(prompt,'speak',{goals:[{key:'beat',kind:'commitment',text:goal,status:'open',
        dueAt:start+minute,expiresAt:start+20*minute,followUpText:words}]})
    if (event.kind==='heartbeat' && (draft || event.text===goal)) {
      if (draft) {
        const quoted=section(prompt,'self').availableReplyTargets.find(m=>m.text===request)
        return optionsReply([{kind:'speak',audience:'user',text:words,replyToId:quoted.id}])
      }
      plans++
      return modelPlan(prompt,'speak',{goals:[{key:'beat',kind:'commitment',text:goal,status:'done'}]})
    }
  },{roster:['fish']})
  const {credential:key}=await w.bind()
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  await w.send(key,'metronome',request)
  const old=await until(()=>w.core.one("SELECT id FROM action WHERE goal_key='beat' AND status='pending'"))
  w.core.db.exec(`CREATE TEMP TRIGGER interrupt_wake BEFORE UPDATE OF status ON action
    WHEN NEW.status='delivered' BEGIN SELECT RAISE(ABORT,'interrupted after publication'); END`)
  w.advance(minute)
  w.server.channels.pump()
  const failed=await until(()=>w.core.one("SELECT id,due,draft FROM life_wake WHERE state='waiting' AND tries=1 AND action_id=?",old.id))
  assert.ok(failed.draft,w.core.one('SELECT reason FROM life_wake WHERE id=?',failed.id).reason)
  assert.equal(JSON.parse(failed.draft).response.text,words)
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',old.id).status,'pending')
  assert.equal(w.core.current('fish','goal','beat','fish').status,'open')
  assert.equal(w.core.one('SELECT count(*) n FROM brain_choice WHERE event_id=?',failed.id).n,0)
  assert.ok(!(await w.outputs(key)).some(o=>o.text===words))
  await w.restart()
  w.advance(failed.due-(start+minute)+1)
  w.server.channels.pump()
  const delivered=await until(async()=>(await w.outputs(key)).find(o=>o.choiceEventId===failed.id))
  assert.deepEqual([delivered.text,delivered.audience,delivered.replyToId],[words,'user','metronome'])
  assert.equal(plans,1)
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',old.id).status,'delivered')
  assert.equal(w.core.current('fish','goal','beat','fish').status,'done')
  assert.equal(w.core.one('SELECT result FROM life_wake WHERE id=?',failed.id).result,'speak')
  assert.equal(w.core.one('SELECT count(*) n FROM brain_publication WHERE choice_id=?',failed.id).n,1)
  await w.restart()
  w.server.channels.pump()
  assert.equal((await w.outputs(key)).filter(o=>o.choiceEventId===failed.id).length,1)
})

test('到期自选改期只替换原行动，下次唤醒使用原场合履约',async t=>{
  const minute=60000,request='我们稍后复核灯光。',goal='复核灯光',reminder='该检查灯光了。'
  let calls=0
  const proposed=(dueAt)=>({key:'lighting',kind:'commitment',text:goal,status:'open',dueAt,expiresAt:start+30*minute,followUpText:reminder})
  const w=await fixture(t,async({event,draft,prompt})=>{
    if (event.text===request) return draft ? optionsReply([]) : modelPlan(prompt,'listen',{goals:[proposed(start+minute)]})
    if (event.kind!=='heartbeat' || !draft && event.text!==goal) return
    if (draft) return optionsReply([{kind:'ask',text:reminder,replyToId:section(prompt,'self').availableReplyTargets.find(m=>m.text===request).id}])
    if (++calls===1) return modelPlan(prompt,'defer',{goals:[{key:'notes',kind:'interest',text:'记录排练反馈',status:'open'},proposed(start+4*minute)]})
    return modelPlan(prompt,'ask',{goals:[{key:'lighting',kind:'commitment',status:'done'}]})
  },{roster:['fish']})
  const {credential:key}=await w.bind()
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  await w.send(key,'lighting',request)
  const original=await until(()=>w.core.one("SELECT id FROM action WHERE status='pending'"))
  w.advance(minute)
  w.server.channels.pump()
  const next=await until(()=>w.core.one("SELECT id,due_at FROM action WHERE id<>? AND status='pending'",original.id))
  assert.equal(next.due_at,start+4*minute)
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',original.id).status,'cancelled')
  assert.equal(w.core.current('fish','goal','notes','fish').text,'记录排练反馈')
  const anchors=w.core.rows('SELECT event_id FROM action_anchor WHERE action_id IN (?,?)',next.id,original.id)
  assert.equal(anchors.length,2)
  assert.equal(anchors[0].event_id,anchors[1].event_id)
  await w.restart()
  w.advance(3*minute)
  w.server.channels.pump()
  const delivered=await until(async()=>(await w.outputs(key)).find(o=>o.text===reminder))
  assert.equal(delivered.replyToId,'lighting')
  assert.equal(w.core.one('SELECT status FROM action WHERE id=?',next.id).status,'delivered')
  assert.equal(calls,2)
})

test('工作版本在到期推理中失效，独立发言仍送达，原承诺保持待重试',async t=>{
  const minute=60000,request='整理排练笔记，稍后继续复核。',goal='稍后继续复核排练笔记'
  const ready=Promise.withResolvers(),release=Promise.withResolvers()
  const w=await fixture(t,async({event,draft,state,prompt})=>{
    if (event.text===request) return draft ? optionsReply([{kind:'work',action:initialTask}]) : modelPlan(prompt,'work',{
      goals:[{key:'notes',kind:'commitment',text:goal,status:'open',dueAt:start+minute,expiresAt:start+20*minute,followUpText:'复核任务'}]})
    if (event.kind!=='heartbeat' || !draft && event.text!==goal) return
    if (draft) return optionsReply([{kind:'work',action:{kind:'update',taskId:state.tasks[0].id,version:state.tasks[0].version,instructions:'复核笔记。'}},
      {kind:'ask',when:'independent',text:'你想先看哪一部分？'}])
    const plan=JSON.parse(combined(prompt,'ask').text)
    plan.goals=[{key:'notes',status:'done',text:goal}]
    ready.resolve()
    await release.promise
    return {text:JSON.stringify(plan)}
  },{roster:['fish'],execute:async({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))})
  const {credential:key}=await w.bind()
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  await w.send(key,'notes',request)
  const task=await until(async()=>(await w.outputs(key)).find(o=>o.task?.status==='running')?.task)
  w.advance(minute)
  w.server.channels.pump()
  await ready.promise
  await w.api('/v2/tasks/stop',key,{taskId:task.id})
  release.resolve()
  const speech=await until(async()=>(await w.outputs(key)).find(o=>o.text==='你想先看哪一部分？'))
  assert.equal(w.core.one('SELECT result FROM life_wake WHERE id=?',speech.choiceEventId).result,'ask')
  assert.equal(w.core.one('SELECT count(*) n FROM channel_work_receipt WHERE choice_event=?',speech.choiceEventId).n,0)
  assert.equal(w.core.current('fish','goal','notes','fish').status,'open')
  const action=w.core.one("SELECT status,due_at FROM action WHERE goal_key='notes'")
  assert.equal(action.status,'pending')
  assert.ok(action.due_at>start+minute)
})

test('本人指定的提醒核对实际收件人和原话，其他发言保留，成功送达后关闭一次性承诺',async t=>{
  const minute=60000,request='请你今天上海时间 10:01 在这个群提醒我喝水。到点请说“该喝水了”。'
  const exact='该喝水了',accept='好，到点我会提醒你喝水。',unrelated='说起喝水，我更喜欢温水。'
  let turn=0
  const w=await fixture(t,async({event,role,draft,prompt,state})=>{
    if (role!=='fish') return
    if (event.text===request) return draft ? optionsReply([{kind:'speak',text:accept}]) : modelPlan(prompt,'speak')
    if (event.kind!=='heartbeat') return
    if (draft) {
      assert.equal(state.reminder.message,exact)
      return optionsReply(turn===0?[{kind:'speak',audience:'green',text:exact}]:turn===1?[{kind:'speak',text:unrelated}]:[])
    }
    const options=offered(prompt)
    const chosen=options.find(o=>turn===0 ? o.audience==='green' : turn===1 ? o.text===unrelated : o.text===exact && o.audience==='user')
    assert.ok(chosen)
    turn++
    return modelPlan(prompt,'speak',{nextAt:event.at+5*minute,
      ...(turn<3 && {goals:[{key:state.wake.goal.key,status:'done'}]})},chosen.optionId)
  },{roster:['fish','green'],reviewReminder:({candidates})=>({text:JSON.stringify({reviews:candidates.map(c=>({index:c.index,quote:c.text,act:'accept'}))})})})
  const {credential:key}=await w.bind()
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  await w.send(key,'drink',request,{audience:'fish'})
  const action=await until(()=>w.core.one("SELECT id,goal_key FROM action WHERE role='fish' AND status='pending'"))
  for (let i=0;i<3;i++) {
    w.advance((i===0?1:5)*minute)
    w.server.channels.pump()
    await until(()=>w.core.one("SELECT count(*) n FROM life_wake WHERE action_id=? AND state='done'",action.id).n===i+1)
    assert.equal(w.core.current('fish','goal',action.goal_key,'fish').status,i===2?'done':'open')
    assert.equal(w.core.one('SELECT status FROM action WHERE id=?',action.id).status,i===2?'delivered':'pending')
    if(i===1) await w.restart()
  }
  const output=(await w.outputs(key)).filter(o=>o.type==='message' && o.actorId==='fish')
  assert.deepEqual(output.map(o=>o.replyToId),['drink',null,null,'drink'])
  assert.deepEqual(output.map(o=>[o.audience,o.text]),[['group',accept],['green',exact],['group',unrelated],['user',exact]])
})

test('例行心跳在刚讨论过排期的群独立发起音乐话题，公开消息、个人观察与经历保留各自的关联', async t => {
  const prior='功能 A 周五上线。', music='今晚想聊聊音乐。'
  const w=await fixture(t,async({event,role,state,draft,prompt})=>{
    if (role!=='fish' || event.kind!=='heartbeat') return
    if (draft) {
      assert.equal(state.goal,undefined)
      assert.equal(state.defaultReplyToId,null)
      assert.ok(state.availableReplyTargets.some(row=>row.text===prior))
      return optionsReply([{kind:'speak',text:music}])
    }
    return modelPlan(prompt,'speak')
  },{roster:['fish','green'],memory:true})
  const {credential:key}=await w.bind(['fish','green'])
  await w.send(key,'release',prior)
  await until(()=>!w.core.one("SELECT 1 FROM channel_receipt WHERE state IN ('pending','sent')"))
  await w.api('/v1/roles/fish/companion','fixture',{routineEnabled:true,quietStart:0,quietEnd:0},'PATCH')
  w.server.channels.life.pump()
  w.core.run("UPDATE life_clock SET next_at=? WHERE role='fish'",start+1000)
  w.advance(1000)
  w.server.channels.pump()
  const post=await until(async()=>(await w.outputs(key)).find(row=>row.text===music))
  assert.deepEqual([post.replyToId,post.replyIntent,post.topicId],[null,'independent',post.id])
  const snap=w.core.one('SELECT snapshot FROM life_wake WHERE id=?',post.choiceEventId)
  const wake=w.core.eventFor('fish',post.choiceEventId)
  assert.equal(wake.sceneSourceId,JSON.parse(snap.snapshot).sourceId)
  assert.equal(w.core.eventFor('fish',wake.sceneSourceId).text,prior)
  assert.equal(wake.replyToId,undefined)
  const published=w.core.one('SELECT message_id FROM brain_publication WHERE role=? AND choice_id=?','fish',wake.id)
  for (const role of ['fish','green']) {
    const event=await until(()=>w.core.eventFor(role,published.message_id))
    assert.deepEqual([event.replyIntent,event.replyToId,event.choiceEventId],['independent',undefined,wake.id])
    const db=w.server.service.memory.database
    const owner=w.server.service.owner(role)
    const source=await until(()=>db.get('SELECT * FROM source WHERE owner=? AND id=?',owner,'message:'+event.id))
    assert.equal(source.reply_to,null)
    assert.equal(JSON.parse(source.scene).replyIntent,'independent')
    assert.equal(JSON.parse(source.scene).choiceEventId,wake.id)
    assert.deepEqual(db.replyHistory(owner,source).rows,[])
  }
})

for (const visibility of ['group','direct']) test('发言者在'+visibility+'中能选择眼前问题以外的旧消息，也能明确另起',async t=>{
  const first='有人想一起排练吗？',more='顺便问一下，还有人想去散步吗？',answer='我想参加排练。',fresh='周五上线。'
  const w=await fixture(t,async({event,state,draft,prompt})=>{
    if (event.text!==more && event.text!=='再聊点别的吧。') return
    if (!draft) return modelPlan(prompt,'speak')
    const original=state.availableReplyTargets.find(row=>row.text===first)
    assert.ok(original)
    assert.equal(state.defaultReplyToId,event.id)
    return optionsReply([{kind:'speak',text:event.text===more?answer:fresh,replyToId:event.text===more?original.id:null}])
  },{roster:['fish']})
  const binding=await w.api('/v2/channels','fixture',{clientId:'quotes',spaceId:visibility,visibility,members:['fish'],
    humanIds:['user'],timeZone:'Asia/Shanghai',template:'自行参与本场讨论。'})
  const key=binding.credential
  await w.send(key,'practice',first)
  await w.send(key,'walking',more)
  const reply=await until(async()=>(await w.outputs(key)).find(row=>row.text===answer))
  assert.deepEqual([reply.replyToId,reply.replyIntent,reply.topicId],['practice','reply','practice'])
  const source=w.core.one("SELECT id FROM channel_message WHERE json_extract(envelope,'$.id')='walking'")
  assert.equal(reply.choiceEventId,source.id)
  await w.send(key,'question','再聊点别的吧。')
  const independent=await until(async()=>(await w.outputs(key)).find(row=>row.text===fresh))
  assert.deepEqual([independent.replyToId,independent.replyIntent,independent.topicId],[null,'independent',independent.id])
  await w.restart()
  const replay=await w.outputs(key)
  assert.deepEqual(replay.filter(row=>row.id===reply.id || row.id===independent.id).map(row=>row.replyToId),['practice',null])
})
