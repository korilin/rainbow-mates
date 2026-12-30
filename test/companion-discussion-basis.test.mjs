import assert from 'node:assert/strict'
import test from 'node:test'
import { queryPlan, answerIntent, experienceDependency } from '../partner-server/memory/query-plan.mjs'
import { publicKnowledgeCandidate, reviewPublicKnowledge } from '../partner-server/memory/answer-basis.mjs'
import { allPages, channels } from '../test-support/memory-channels.mjs'
import { drafting, modelPlan, optionsReply, planning } from '../test-support/brain-model.mjs'

const sky='你觉得我们应该什么时候看星星？'
const go='你建议我们几点出发？'
const lunar='人类第一次登月是什么时候？'
const publicHistory='《独立宣言》是哪一年签署的？'
const epoch=Date.parse('2026-12-03T14:00:00+08:00')
const roster=[{id:'dragon',name:'龙娘'},{id:'green',name:'小绿'}]

test('证据要求取决于所问的是新建议、公共知识，还是有具体来源的事件',async()=>{
  for (const role of ['dragon','green']) {
    const options={queryAt:epoch,listener:{id:role,members:roster}}
    for (const [text,basis] of [[sky,'advice'],[go,'advice'],['小绿，你认为我们应当几点出发？','advice'],
      ['我们哪天去露营比较合适？','advice'],['我们应该怎样布置场地？','advice'],[lunar,'general_knowledge'],
      ['人类首次飞行是什么时候？','general_knowledge'],['在自然界中，水通常在什么温度结冰？','general_knowledge']]) {
      const request=queryPlan(text,options)
      assert.deepEqual(answerIntent(request),{factual:false,expected:'memory',list:false,basis},text)
      assert.equal(experienceDependency(request),'current',text)
    }
    for (const text of ['你之前建议我们几点出发？','我们当时定好几点出发？','我们第一次去露营是什么时候？',
      '你觉得功能 A 实际什么时候上线的？','你认为这项任务是否应该已经完成了？','功能 A 应该什么时候上线？',
      '据小绿说，人类第一次登月是什么时候？','你知道他觉得我们应该怎样出发？','请根据原话回答，你建议我们几点出发？',
      '你建议几点出发？功能 A 哪天上线？']) {
      const request=queryPlan(text,options)
      assert.equal(answerIntent(request).factual,true,text)
      assert.equal(experienceDependency(request),'history',text)
    }
    // The constrained clause is distinct from the visible words of its subquestion.
    const text='小绿当时说的',question={text:lunar,query:text+'，'+lunar,conditions:[{text,local:true}]}
    const context={text:go,query:'关于看星星，'+go,conditions:[{text:'看星星',topic:true,local:true}]}
    assert.equal(answerIntent(queryPlan(context.query,{...options,question:context})).basis,'advice')
    const request=queryPlan(question.query,{...options,question})
    assert.equal(answerIntent(request).factual,true)
    assert.ok(!publicKnowledgeCandidate(request,options.listener))
  }
  const plan=queryPlan(publicHistory)
  assert.equal(publicKnowledgeCandidate(plan),publicHistory)
  const recognize=verdict=>reviewPublicKnowledge(publicHistory,async()=>verdict)
  assert.equal(await recognize({basis:'general_knowledge',subject:'独立宣言',event:'签署'}),'general_knowledge')
  assert.equal(await recognize({basis:'general_knowledge',subject:'另一个实体',event:'签署'}),null)
  assert.equal(await recognize({basis:'unknown'}),null)
  assert.ok(!publicKnowledgeCandidate(queryPlan('小绿第一次跳伞是哪一年？'),{members:roster}))
})

test('从 /v2 群和 MCP 实际回答新建议与通识，来源不足的个人排期保留核实，换受众后不带出旧私话',async t=>{
  const scope='我们上次定好几点出发？', hidden='只给旧成员的暗号是绿松石九号。'
  const replies=new Map([[sky,'我建议天黑后找一处遮光少的地方看星星。'],[go,'我建议七点半出发，可以再商量。'],
    [lunar,'阿波罗十一号在 1969 年 7 月首次载人登月。'],[publicHistory,'美国《独立宣言》签署于 1776 年。']])
  const pages=new Map(), audiencePrompts=[]
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.startsWith('分类问题所指的知识来源')) return {text:JSON.stringify({basis:'general_knowledge',subject:'独立宣言',event:'签署'})}
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    if (!replies.has(event.text) && event.text!==scope) return drafting(prompt)?optionsReply([]):modelPlan(prompt,'listen')
    if (!drafting(prompt)) return modelPlan(prompt,'speak')
    const [page]=await allPages(memoryUrl,event.text)
    pages.set(event.text,page)
    audiencePrompts.push(prompt)
    return optionsReply(page.answerIntent?.basis && replies.has(event.text)?[{kind:'speak',text:replies.get(event.text)}]:[])
  })
  const previous=await w.channel('夜游','group','阿青','user',['user'])
  await w.send(previous,hidden)
  const room=await w.channel('夜游','group','阿青','user',['user','human:new'])
  const guest=await w.channel('夜游','group','新人','human:new',['user','human:new'])
  assert.match(await w.send(room,scope,true),/记录|不能确认|不确定/)
  assert.equal(pages.get(scope).answerIntent.factual,true)
  for (const [question,text] of replies) {
    assert.equal(await w.send(room,question,true),text)
    assert.equal(pages.get(question).answerIntent.basis,[sky,go].includes(question)?'advice':'general_knowledge')
    assert.equal(pages.get(question).memories.length,0)
  }
  assert.ok(audiencePrompts.every(prompt=>!prompt.includes(hidden)))
  assert.ok(!(await w.outputs(guest)).outputs.some(row=>row.text===hidden))
  const anchor=await w.send(room,'功能 M 的排期仍需查证。')
  assert.equal(await w.send(room,go,true,anchor),replies.get(go))
  const linked=await w.send(room,scope,true,anchor)
  assert.notEqual(linked,replies.get(go))
  assert.equal(pages.get(scope).answerIntent.factual,true)
})
