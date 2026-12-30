import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { confirmsStateReport } from '../partner-server/memory/dialogue-intent.mjs'
import { answerIntent, experienceDependency, queryPlan } from '../partner-server/memory/query-plan.mjs'
import { drafting, modelPlan, optionsReply, planning } from '../test-support/brain-model.mjs'

const zone='Asia/Shanghai', at=Date.parse('2026-12-03T12:00:00+08:00')
const listener={id:'fish',name:'鱼',members:[{id:'dragon',name:'龙娘'},{id:'fish',name:'鱼'}],direct:false}

test('问题的谓词、时间、对象共同区分自述、对他人状态的理解、先前自述及结果核对',()=>{
  const plan=(q,overrides={})=>queryPlan(q,{queryAt:at,timeZone:zone,listener:{...listener,...overrides}})
  for (const q of ['你累了吗？','累不累？','你在想什么？','你现在的心情好吗？','你喜欢做什么？','想休息了吗？','你怎么想？','你觉得自己累不累？','你想不想试着发布一首新曲？']) {
    assert.equal(answerIntent(plan(q)).perspective,'self_present',q)
    assert.equal(experienceDependency(plan(q)),'current',q)
  }
  for(const q of ['她生气了吗？','龙娘，你困了吗？','你觉得她累了吗？']) assert.equal(answerIntent(plan(q)).perspective,'other_present',q)
  assert.equal(answerIntent(plan('你还好么？',{mentions:['dragon']})).perspective,'self_present')
  for(const q of ['功能 A 实际上线了吗？','你做完刚才的排期核对了吗？','你觉得功能 A 已经发布了吗？','你累了吗？另外，功能 A 上线了吗？']){
    const request=plan(q)
    assert.deepEqual([request.expected,answerIntent(request).factual,experienceDependency(request)],['outcome',true,'history'],q)
  }
  assert.equal(plan('它原计划怎么样？',{replyActor:'dragon'}).dialogueBasis,null)
  const past=plan('你昨天生气了吗？')
  assert.deepEqual([past.expected,answerIntent(past).factual,experienceDependency(past)],['report',true,'history'])
  assert.ok(confirmsStateReport(past.stateReport,{speakerId:'fish',sourceKind:'role',quote:'我没生气，只是有些累。'}))
  assert.equal(confirmsStateReport(past.stateReport,{speakerId:'dragon',sourceKind:'role',quote:'我生气了。'}),false)
  assert.equal(confirmsStateReport(past.stateReport,{speakerId:'fish',sourceKind:'role',quote:'我觉得她生气了。'}),false)
})

test('群聊称呼、收件对象和回复区分每个被问者及其历史自述',()=>{
  const members=[...listener.members,{id:'green',name:'小绿'}]
  const cases=[
    ['@小绿 你', {audience:'dragon',replyActor:'green'}, ['dragon'], 'dragon'],
    ['抄送 @小绿，龙娘，你',{}, ['dragon'],'dragon'],
    ['@小绿（抄送），你',{audience:'dragon'}, ['dragon'],'dragon'],
    ['鱼和小绿，你们',{}, ['fish','green'],null],
    ['龙娘，你觉得自己',{audience:'fish',audienceSource:'reply',replyActor:'fish'}, ['dragon'],'dragon'],
    ['你',{audience:'fish',audienceSource:'reply',replyActor:'fish'}, ['fish'],'fish'],
    ['各位，你们',{audience:'fish',audienceSource:'reply',replyActor:'fish'}, members.map(m=>m.id),null],
    ['你',{audience:'group',audienceSource:'explicit',replyActor:'fish'},members.map(m=>m.id),null],
    ['你',{mentions:['fish']},members.map(m=>m.id),null],
  ]
  for(const [prefix,hints,asked,single] of cases) for(const member of members) {
    const context={queryAt:at,timeZone:zone,listener:{...member,members,...hints}}
    const present=queryPlan(prefix+'累吗？',context)
    assert.equal(answerIntent(present).perspective,asked.includes(member.id)?'self_present':'other_present',prefix+' / '+member.id)
    const past=queryPlan(prefix+'昨天累吗？',context)
    assert.equal(past.stateReport.author,asked.includes(member.id)?member.id:single,prefix+' / '+member.id)
  }
  for(const member of members) {
    const context={queryAt:at,timeZone:zone,listener:{...member,members}}
    assert.equal(answerIntent(queryPlan('你还好吗，@小绿？',context)).perspective,member.id==='green'?'self_present':'other_present')
    assert.equal(queryPlan('你昨天生气吗，@小绿？',context).stateReport.author,'green')
  }
})

test('群和两个私聊入口使用同一本人状态自由回答或沉默，过去事实和工作结果仍核对证据', {timeout:30000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'rainbow-self-'))
  const secret='只在甲私聊提到的灰鸟画册', privateGoal='未公布的北岸旅行'
  const previous='我没生气，只是有些累。'
  const groupRoles=['fish','dragon','green'], mixed='龙娘，你现在累吗？功能 A 哪天上线？'
  const schedule='功能 A 计划周五上线。', personalAnswer='我还有精神，想再聊一会儿。'
  const redirectedPast='抄送 @小绿，鱼，你昨天生气了吗？'
  const drafts=new Map(), toolAnswers=new Map(), interpretations=[]
  const key='self-expression-test', endpointQueries=['你昨天生气了吗？','功能 A 实际上线了吗？','你做完刚才的排期核对了吗？']
  let clock=at
  async function run({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业')) {
      const [root]=JSON.parse(prompt.split('\n').find(line=>line.startsWith('本条经历：')).slice('本条经历：'.length))
      const operations=root.body===previous ? [{op:'add',reason:'记下自己的发言',root:root.id,sources:[root.id],targets:[],eventIndex:0,eventQuote:previous,kind:'experience',factKey:'心情',subject:'鱼',scope:'',cardinality:'multiple',body:previous,aliases:[],importance:9,complexity:1,
        slots:[{slot:'object',value:'生气',quote:'没生气',source:root.id,derivation:'direct'}],times:[]}] : []
      if (root.body===schedule) operations.push({op:'add',reason:'记录群里公开排期',root:root.id,sources:[root.id],targets:[],eventIndex:0,eventQuote:schedule,kind:'plan',factKey:'上线排期',subject:'功能 A',scope:'',cardinality:'multiple',body:schedule,aliases:[],importance:8,complexity:1,
        slots:[['object','功能 A'],['action','上线']].map(([slot,value])=>({slot,value,quote:value,source:root.id,derivation:'direct'})),
        times:[{role:'target_time',text:'周五',quote:'周五',source:root.id,derivation:'direct',direction:'future'}]})
      return {text:JSON.stringify({operations})}
    }
    if (prompt.startsWith('核对本人的当下自述。')) {
      const {candidates}=JSON.parse(prompt.split('\n').at(-1))
      return {text:JSON.stringify({reviews:candidates.filter(c=>c.text===personalAnswer).map(c=>({index:c.index,onlyPresentSelf:true,
        clauses:c.clauses.map(quote=>({quote,kind:'current_energy'}))}))})}
    }
    if (prompt.startsWith('判断此条现场问题')) {
      interpretations.push(JSON.parse(prompt.split('\n').at(-1)))
      return {text:JSON.stringify({basis:'self_present'})}
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const personal=event.actorId==='human:alice' || event.actorId==='human:bob'
    if (planning(prompt)) {
      const {role}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"role":')))
      const listen=!personal || [secret,'你想静一会儿吗？'].includes(event.text) || role.id==='green'
      return modelPlan(prompt,listen?'listen':'speak')
    }
    const publicInput=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":')))
    const {self,perspective}=publicInput
    if (!personal) return optionsReply([])
    drafts.set(event.text+self.roleId,{prompt,self,perspective,recall:publicInput.recall,event})
    if ([secret,'你想静一会儿吗？'].includes(event.text)) return optionsReply([])
    if (event.text===mixed) {
      const perspective=publicInput.recall.questions[0].perspective
      return optionsReply([{kind:'speak',factId:'answer',
        ...(perspective==='self_present' && {selfAnswers:[{questionIndex:0,text:personalAnswer}]})}])
    }
    if (event.text===redirectedPast) return optionsReply([{kind:'speak',factId:'answer'}])
    if (endpointQueries.includes(event.text)) {
      const rpc=await (await fetch(memoryUrl,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:event.text}}})})).json()
      toolAnswers.set(event.text,JSON.parse(rpc.result.content[0].text).answerIntent)
      return optionsReply([{kind:'speak',factId:'answer'},{kind:'speak',text:'已经全部完成，我可以保证。'}])
    }
    let text
    if (perspective==='other_present') text='我听到了，让她自己说吧。'
    else if (event.text.includes('累')) text=self.drives.rest>0.65?'有点累，我想放下手里的事歇歇。':'我还有精力，再聊一会儿吧。'
    else if (event.text.includes('生气')) text=self.affect.valence<0?'心情有点低，我还分不清是不是生气。':'我挺平静的。'
    else text='我想聊'+self.interests[0]+'。'
    return optionsReply([{kind:'speak',text}])
  }
  const {http,service}=createPartnerServer({apiKey:key,serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100},clock:()=>clock,dataDirectory:dir,modelDirectory:join(dir,'offline'),locate:()=>'/fixture/runtime',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run}})
  http.listen(0,'127.0.0.1');await once(http,'listening')
  t.after(async()=>{await new Promise(r=>http.close(r));await rm(dir,{recursive:true,force:true})})
  const api=async(path,body,credential=key)=>{
    const r=await fetch('http://127.0.0.1:'+http.address().port+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:body&&JSON.stringify(body)})
    const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data
  }
  for(const [id,name] of [['fish','鱼'],['dragon','龙娘'],['green','小绿']]) service.saveRole(id,{name,type:'codex',model:'fixture'})
  service.companion.updateIdentity('fish',{interests:['木刻套色'],longTermGoals:[privateGoal],baselineValence:-0.7})
  const bind=async(id,who='human:bob',members=['fish'])=>(await api('/v2/channels',{clientId:id,spaceId:id,visibility:members.length===1?'direct':'group',members,actorId:who,disclosure:'participants',timeZone:zone,template:'每人根据现场独立决定是否参与。'})).credential
  const secretChat=await bind('secret','human:alice'), desk=await bind('desk'),web=await bind('web'),group=await bind('group-self','human:bob',groupRoles)
  let count=0
  const send=async(credential,text,roles=['fish'],extra={})=>{
    const id='question-'+ ++count
    clock++
    await api('/v2/messages',{id,text,...extra},credential)
    for(let n=0;n<350;n++){
      const {outputs}=await api('/v2/outputs',null,credential)
      const issue=outputs.find(o=>o.type==='issue' && o.messageId===id)
      assert.ok(!issue,issue?.error)
      if(roles.every(role=>outputs.some(o=>o.type==='received'&&o.roleId===role&&o.messageId===id))) return outputs.filter(o=>o.type==='message'&&o.replyToId===id)
      await delay(10)
    }
    assert.fail('未收到角色处理结果 '+text)
  }
  const fishInGroup=await bind('group-self','fish',groupRoles)
  const dragonInGroup=await bind('group-self','dragon',groupRoles)
  clock=at-86_400_000
  await send(fishInGroup,previous,['dragon','green'])
  clock=at
  await send(secretChat,secret)
  service.companion.run(`UPDATE brain_state SET drives=?,valence=?,arousal=?,focus=?,at=? WHERE role='fish'`,JSON.stringify({connection:.45,curiosity:.5,rest:.94,duty:.4}),0,.1,JSON.stringify({topic:secret}),clock)
  assert.match((await send(desk,'你累了吗？'))[0].text,/有点累/u)
  assert.match((await send(web,'你生气了吗？'))[0].text,/心情有点低/u)
  await send(web,'好点了吗？')
  assert.equal(drafts.get('好点了吗？fish').perspective,'self_present')
  assert.ok(interpretations.some(item=>item.question==='好点了吗？' && item.visibleContext.some(v=>v.text.includes('生气'))))
  assert.match((await send(web,'你想聊什么？'))[0].text,/木刻套色/u)
  assert.deepEqual(await send(desk,'你想静一会儿吗？'),[])
  const askOther='@龙娘 你累了吗？'
  const groupReplies=await send(group,askOther,groupRoles,{mentionIds:['dragon']})
  assert.match(groupReplies.find(m=>m.actorId==='fish').text,/让她自己说/u)
  assert.match(groupReplies.find(m=>m.actorId==='dragon').text,/还有精力/u)
  assert.ok(groupReplies.every(m=>m.audienceSource==='channel'))
  await send(dragonInGroup,schedule,['fish','green'])
  const replies=await send(group,mixed,groupRoles,{audience:'dragon',mentionIds:['green']})
  assert.equal(drafts.get(mixed+'dragon').event.audienceSource,'explicit')
  assert.deepEqual(groupRoles.map(id=>drafts.get(mixed+id).recall.questions[0].perspective),['other_present','self_present','other_present'])
  assert.match(replies.find(m=>m.actorId==='dragon').text,/^1\. 我还有精神，想再聊一会儿。\n2\. .*12月4日上线。$/u)
  assert.ok(replies.every(m=>m.actorId!=='green' && !m.text.includes(secret)))
  const oldDragonReply=groupReplies.find(m=>m.actorId==='dragon').id
  const redirect=await send(group,redirectedPast,groupRoles,{replyToId:oldDragonReply,mentionIds:['green']})
  assert.equal(drafts.get(redirectedPast+'fish').event.audienceSource,'reply')
  for(const reply of redirect) assert.match(reply.text,/「鱼」当时说过「我没生气，只是有些累。」/u)
  assert.ok(redirect.some(m=>m.actorId==='fish'))
  for(const [question,hints,asked] of [
    ['@小绿 你还好吗？',{audience:'dragon',mentionIds:['green'],replyToId:oldDragonReply},['dragon']],
    ['大家，你们现在累吗？',{mentionIds:['green'],replyToId:oldDragonReply},groupRoles],
    ['你现在累了吗？',{mentionIds:['green']},groupRoles],
    ['鱼和龙娘，你们累吗？',{mentionIds:['green']},['fish','dragon']],
  ]) {
    await send(group,question,groupRoles,hints)
    for(const id of groupRoles) assert.equal(drafts.get(question+id).perspective,asked.includes(id)?'self_present':'other_present',question+' / '+id)
  }
  for(const [q,{prompt,perspective}] of drafts) if(q!==(secret+'fish')) {
    if(perspective) assert.ok(!prompt.includes(secret) && !prompt.includes(privateGoal),q)
  }
  for(const q of endpointQueries){
    const reply=(await send(web,q))[0].text
    assert.doesNotMatch(reply,/全部完成|心情有点低/u)
    if (q.includes('昨天')) assert.match(reply,/当时说过「我没生气，只是有些累。」/u)
    assert.equal(toolAnswers.get(q).factual,true)
    assert.equal(toolAnswers.get(q).expected,q.includes('昨天')?'report':'outcome')
  }
})
