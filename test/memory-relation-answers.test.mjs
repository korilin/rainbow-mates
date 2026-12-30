import assert from 'node:assert/strict'
import test from 'node:test'
import { allPages,channels } from '../test-support/memory-channels.mjs'
import { drafting,modelPlan,optionsReply,planning } from '../test-support/brain-model.mjs'
import { assessMemory,verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { answerIntent,queryPlan } from '../partner-server/memory/query-plan.mjs'
import { factReplies } from '../partner-server/companion/expression.mjs'

const pairs=[
  {object:'功能 A',relation:'故障原因',question:'功能 A 的故障原因是什么？',response:'回你刚才问的故障原因，证书过期了。',value:'证书过期了'},
  {object:'功能 B',relation:'故障原因',question:'功能 B 的故障原因是什么？',response:'功能 B 的故障原因可能是磁盘损坏，还得核实。',value:'可能是磁盘损坏，还得核实'},
  {object:'活动 E',relation:'地点',question:'活动 E 的地点是哪里？',response:'回刚才问的地点，市民广场。',value:'市民广场'},
  {object:'项目 F',relation:'处理办法',question:'项目 F 的处理办法是什么？',response:'答你问的处理办法，重新计算预算。',value:'重新计算预算'},
  {object:'项目 C',relation:'配色',question:'项目 C 采用了什么配色？',response:'答你刚问的配色，灰蓝配暖白。',value:'灰蓝配暖白'},
]
const slot=(slot,rawValue,sourceId,derivation)=>({slot,rawValue,normalizedValue:rawValue,derivation,
  evidence:[{sourceId,quote:rawValue,derivation,start:(derivation==='context'?pairs[0].question:pairs[0].response).indexOf(rawValue),
    end:(derivation==='context'?pairs[0].question:pairs[0].response).indexOf(rawValue)+rawValue.length}]})

test('只从同版问答的对象、属性和值构造可归因的陈述，核证模型不能填补缺失的关联',()=>{
  const [a,b]=pairs
  const row={id:'versioned',version:1,kind:'fact',reasons:[],slots:[slot('object',a.object,'q','context'),
    slot('relation',a.relation,'q','context'),slot('value',a.value,'reply','direct')]}
  const witness={sourceId:'reply',body:a.response,start:0,end:a.response.length,sourceKind:'role',speakerId:'fish',speakerName:'大肥鱼',replyId:'q',replyBody:a.question}
  const match={fusion:1,strength:1}, plan=queryPlan(a.question)
  const checked=(entry,observation,request=plan)=>assessMemory(entry,request,match,observation)
  const actual=checked(row,witness)
  assert.equal(actual.answerEvidence.status,'supported')
  const [reply]=factReplies(answerIntent(plan),[actual])
  assert.match(reply.text,/大肥鱼.*功能 A.*故障原因.*证书过期/u)
  assert.deepEqual(reply.statements[0].sources,['q','reply'])
  assert.equal(reply.statements[0].citation.quote,a.response)
  for (const [entry,w] of [[row,undefined],[row,{...witness,replyBody:b.question}],
    [{...row,slots:[...row.slots.slice(0,2),slot('value',a.value,'unbound-other-reply','direct')]},witness],
    [{...row,slots:[row.slots[0],slot('relation','处理办法','q','context'),row.slots[2]]},witness]]) {
    const item=checked(entry,w)
    assert.notEqual(item.answerEvidence.status,'supported')
    assert.equal(verifiedJudgment({id:row.id,version:row.version,status:'supported',evidence:[
      {field:'relation_value',sourceId:'reply',quote:a.value}]},item,plan,[{id:'reply',body:a.response,start:0}]),null)
  }
  const wrong=checked(row,witness,queryPlan('功能 A 是否已修复？'))
  assert.notEqual(wrong.answerEvidence.status,'supported')
})

test('/v2 群里的插话后回复经重启与 MCP 仍能逐项核对不同项目的说法、原问和答话者',async t=>{
  let now=Date.parse('2026-12-03T10:00:00+08:00')
  const replies=new Map()
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('本次同时判断答话归属')) {
      const input=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"questions":')))
      const pair=pairs.find(p=>p.response===input.utterance.text)
      const parent=pair && input.questions.find(q=>q.text===pair.question)
      const proposal=parent && {questionId:parent.id,object:pair.object,relation:pair.relation,passage:pair.response,value:pair.value}
      return {text:JSON.stringify({operations:[],dialogue:{
        choices:input.questions.map(q=>({id:q.id,status:q===parent?'answer':'unrelated'})),...proposal}})}
    }
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const wantsAnswer=event.spaceName==='核对小窗'
    if (planning(prompt)) return modelPlan(prompt,wantsAnswer?'speak':'listen')
    if (wantsAnswer) replies.set(event.text,(await allPages(memoryUrl,event.text))[0])
    return optionsReply(wantsAnswer?[{kind:'speak',factId:'answer'}]:[])
  },()=>now)
  const people=['user','human:fish']
  const user=await w.channel('项目讨论','group','用户','user',people)
  const fish=await w.channel('项目讨论','group','大肥鱼','human:fish',people)
  const query=await w.channel('核对小窗','direct','用户','user',['user'])
  for (const pair of pairs) {
    now+=60000
    await w.send(user,pair.question,false,undefined,{audience:'human:fish'})
    now+=60000
    await w.send(user,'我去门口拿资料。')
    now+=60000
    await w.send(fish,pair.response)
  }
  await w.reopen()
  const ask=async question=>{
    now+=60000
    return {text:await w.send(query,question,true),page:replies.get(question)}
  }
  for (const pair of pairs) {
    const {text,page}=await ask(pair.question)
    const proof=page.memories[0]?.answerEvidence
    assert.equal(proof?.status,'supported',JSON.stringify(page))
    assert.equal(proof.answers[0].value,pair.value)
    assert.equal(proof.answers[0].binding.question.quote,pair.question)
    assert.equal(proof.answers[0].binding.statement.quote,pair.response)
    assert.match(text,/大肥鱼/u)
    assert.ok(text.includes(pair.object) && text.includes(pair.relation) && text.includes(pair.value),text)
    assert.equal(text.includes('磁盘损坏'),pair.object==='功能 B')
  }
  const attributed=await ask('按大肥鱼当时的说法，功能 A 的故障原因是什么？')
  assert.match(attributed.text,/大肥鱼.*功能 A.*故障原因.*证书过期/u)
  const answer=attributed.page.memories[0]?.answerEvidence
  assert.equal(answer?.status,'supported')
  assert.ok(answer.conditions.some(c=>c.field==='speaker' && c.value==='大肥鱼'))
  for (const [question,expected] of [['功能 A 的故障原因当时是问谁的？','大肥鱼'],['功能 A 的故障原因是谁问的？','用户'],
    ['功能 A 的故障原因是谁回答的？','大肥鱼']]) {
    const reply=await ask(question)
    assert.equal(reply.page.memories[0]?.answerEvidence.answers[0]?.value,expected,JSON.stringify(reply))
    assert.ok(reply.text.includes(expected))
  }
  for (const question of ['按小绿当时的说法，功能 A 的故障原因是什么？','功能 D 的故障原因是什么？','功能 A 的处理办法是什么？','功能 A 的故障是否已修复？']) {
    const {text,page}=await ask(question)
    assert.ok(page.memories.every(row=>row.answerEvidence.status!=='supported'))
    assert.match(text,/没有足以确认|尚无足以确认/u)
  }
})
