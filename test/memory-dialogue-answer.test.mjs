import assert from 'node:assert/strict'
import test from 'node:test'
import { channels } from '../test-support/memory-channels.mjs'
import { planning,drafting,modelPlan,optionsReply } from '../test-support/brain-model.mjs'
import { recordedDelivery } from '../shared/channel-delivery.mjs'
import { bindAnswer,dialogueScene } from '../partner-server/memory/dialogue-answer.mjs'

const epoch=Date.parse('2026-12-03T10:00:00+08:00')
const reason='回你刚才问的故障原因，证书过期了。'
const labels={原因:'故障原因',配色:'配色'}
function judge(prompt) {
  const {questions,utterance}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"questions":')))
  const palette=utterance.text.includes('靛青')
  const label=palette ? labels.配色 : labels.原因
  // Deliberately nominate the first of two identical candidates. The service
  // must reject that unsupported preference even if the model approves it.
  const parent=questions.find(q=>q.text.includes(label) && (palette || utterance.text.includes('证书')))
  return {choices:questions.map(q=>({id:q.id,status:q===parent?'answer':'unrelated'})),
    ...(parent && {questionId:parent.id,object:parent.text.match(/(?:功能|项目) [A-Z]/u)?.[0],
      relation:label,passage:utterance.text,value:palette?'我倾向靛青':'证书过期了'})}
}

test('实际群收件在插话之后补齐开放属性，保留发言人、问答来源和逐字范围，晚到同题撤回且重启幂等',async t=>{
  let now=epoch-3_600_000
  const w=await channels(t,async({prompt})=>{
    if (prompt.includes('本次同时判断答话归属')) return {text:JSON.stringify({operations:[],dialogue:judge(prompt)})}
    if (planning(prompt)) return modelPlan(prompt,'listen')
    if (drafting(prompt)) return optionsReply([])
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    return {text:'{}'}
  },()=>now)
  const people=['user','human:fish','human:green']
  const ask=await w.channel('问答原文','group','提问人','user',people)
  const fish=await w.channel('问答原文','group','大肥鱼','human:fish',people)
  const green=await w.channel('问答原文','group','小绿','human:green',people)
  const other=await w.channel('另一群','group','提问人','user',people)
  const packet=(room,actorId,id,text,minute,audience,replyToId)=>recordedDelivery({...room,actorId},
    {id,text,at:epoch+minute*60_000,timeZone:'Asia/Shanghai',...(audience && {audience}),...(replyToId && {replyToId})})
  const deliver=async e=>{now+=60_000;await w.deliver(e)}
  const owner=w.service.owner('dragon')
  const db=()=>w.service.memory.database
  const ready=()=>w.service.memory.ready(owner,AbortSignal.timeout(5000))
  const rows=()=>db().all(`SELECT DISTINCT m.* FROM memory m JOIN memory_slot s ON m.id=s.memory_id AND m.version=s.version
    WHERE m.state='active' AND m.owner=? AND s.slot='relation'`,owner).map(r=>db().describeVersion(r,true))
  now=epoch+24*60_000
  await deliver(packet(ask,'user','q','功能 A 的故障原因是什么？',0,'human:fish'))
  await deliver(packet(green,'human:green','water','我去倒水。',1))
  const answer=packet(fish,'human:fish','explain',reason,2)
  await deliver(answer)
  await ready()
  let [fact]=rows()
  assert.ok(fact)
  assert.equal(fact.kind,'fact')
  assert.equal(fact.claim.basis,'reported')
  assert.equal(fact.claim.speakerId,'human:fish')
  assert.equal(fact.report.quote,reason)
  const evidence=(row,slot)=>row.slots.find(s=>s.slot===slot).evidence[0]
  const answerId=fact.report.sourceId
  for (const [slot,words,body] of [['object','功能 A','功能 A 的故障原因是什么？'],['relation','故障原因','功能 A 的故障原因是什么？'],['value','证书过期了',reason]]) {
    const proof=evidence(fact,slot)
    assert.equal(body.slice(proof.start,proof.end),words)
    assert.equal(proof.quote,words)
    assert.equal(proof.sourceId===answerId,slot==='value')
  }
  const questionId=evidence(fact,'object').sourceId
  assert.equal(evidence(fact,'relation').sourceId,questionId)
  await deliver(packet(other,'user','outside','功能 C 的故障原因是什么？',0))
  await deliver(packet(ask,'user','green-q','功能 G 的故障原因是什么？',0,'human:green'))
  await ready()
  assert.equal(rows().length,1)
  const competitor=packet(ask,'user','rival','功能 B 的故障原因是什么？',0,'human:fish')
  await deliver(competitor)
  assert.equal(rows().length,0,'补投事务先撤回原来依赖唯一候选的归属')
  await ready()
  assert.equal(rows().length,0)
  await w.reopen()
  await deliver(competitor)
  await deliver(answer)
  await ready()
  assert.equal(rows().length,0)
  // The service can receive the answer before the original question.
  const room2=await w.channel('配色讨论','group','提问人','user',people)
  const fish2=await w.channel('配色讨论','group','大肥鱼','human:fish',people)
  const after=now+60000
  now+=6*60000
  const submit=(channel,actorId,id,text,delta)=>deliver(recordedDelivery({...channel,actorId},
    {id,text,at:after+delta,timeZone:'Asia/Shanghai'}))
  await submit(fish2,'human:fish','palette','我倾向靛青。',3000)
  await ready()
  assert.equal(rows().length,0)
  await submit(room2,'user','palette-q','项目 Z 采用的配色是什么？',1000)
  await ready()
  assert.equal(rows().length,1)
  await w.reopen()
  ;[fact]=rows()
  assert.equal(evidence(fact,'value').quote,'我倾向靛青')
  assert.equal(evidence(fact,'relation').quote,'配色')
})

test('接收现场、说话顺序、独立起话、核验失败及模型编造的范围均不能证明跨句字段',async()=>{
  const members=['ask','fish','green'].map(id=>({id,name:id}))
  const scene=(props={})=>JSON.stringify({members,audience:'group',audienceSource:'channel',...props})
  const parent={id:'q',owner:'dragon',speaker:'ask',body:'功能 A 的故障原因是什么？',space_id:'room',kind:'user',at:1,scene:scene()}
  const root={id:'a',owner:'dragon',speaker:'fish',body:'证书过期了。',space_id:'room',kind:'user',at:3,scene:scene()}
  const decide=(answer,questions,alter=x=>x)=>{
    const history={rows:questions}
    const scene=dialogueScene(answer,history)
    return scene && bindAnswer(answer,history,undefined,alter(judge(JSON.stringify(scene))))
  }
  const mixed={...root,body:'证书过期了。你能帮忙吗？',reply_to:'q'}
  assert.equal(decide(mixed,[parent],draft=>({...draft,passage:'证书过期了。'})).value.text,'证书过期了')
  assert.equal(decide(mixed,[parent],draft=>({...draft,passage:'你能帮忙吗？',value:'帮忙'})),undefined)
  assert.equal((await decide(root,[parent])).parent.id,'q')
  for (const answer of [{...root,scene:scene({replyIntent:'independent'})},{...root,at:1},
    {...root,scene:scene({audience:'green',audienceSource:'explicit'})},{...root,space_id:'another'},{...root,reply_to:'another'}])
    assert.equal(await decide(answer,[parent]),undefined)
  assert.equal(await decide(root,[{...parent,scene:scene({members:members.filter(p=>p.id!=='fish')})}]),undefined)
  assert.equal(await decide(root,[{...parent,scene:scene({audience:'green',audienceSource:'explicit',mentionIds:['fish']})}]),undefined)
  assert.equal((await decide({...root,reply_to:parent.id},[{...parent,scene:scene({audience:'green',audienceSource:'explicit'})}])).parent.id,'q')
  for (const change of [x=>({...x,object:'功能 B'}),x=>({...x,value:'他们早就知道了'}),x=>({...x,choices:[]}),
    x=>({...x,choices:[{id:'q',status:'possible'}]}),x=>({...x,relation:{text:'故障原因',start:0}})])
    assert.equal(await decide(root,[parent],change),undefined)
})
