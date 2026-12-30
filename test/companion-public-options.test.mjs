import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareOptions } from '../partner-server/companion/public-options.mjs'
import { factReplies } from '../partner-server/companion/expression.mjs'
import { readPublicRecall } from '../partner-server/companion/deliberation.mjs'
import { answerIntent, experienceDependency, queryPlan } from '../partner-server/memory/query-plan.mjs'

const env = {
  role: 'fish',
  event: { id: 'release-date' },
  allowedKinds: ['speak', 'ask', 'work'],
  addressee: () => 'group',
  availableAudiences: ['group'],
  replies: () => [
    {factId:'answer',kind:'speak',text:'计划日期为2026年12月4日。',statements:[]},
    {factId:'clarify',kind:'ask',text:'需要核对计划还是实际结果？',statements:[]}
  ],
  sent: new Map(),
  taskAccess: 'read',
  tasks: [{ id: 'calendar', version: 2 }]
}
const ask = {
  kind: 'ask',
  audience: 'group',
  topic: '发布时间',
  skill: '澄清',
  text: '你们是问已交付的日期，还是计划日期？'
}
const speak = { ...ask, kind: 'speak', text: '2025年12月4日是计划日期。' }

test('asking a role to choose its next step leaves speech open while a question about the existing schedule binds the answer', async () => {
  const assignment = '小龙娘，请现在开一项只读任务，核对排期便笺.txt 里的功能 A。'
  const intended = '也请现在就在群里直接告诉小绿你准备先核对哪一项，让她知道该准备什么。'
  const date = '并告诉小绿功能 A 计划在哪天上线？'
  const own = queryPlan(assignment + intended)
  assert.equal(experienceDependency(own),'current')
  assert.equal(answerIntent(own).factual,false)
  for (const query of [assignment + date, assignment + intended + date, '你上次说过你准备先核对哪一项？']) {
    assert.equal(answerIntent(queryPlan(query)).factual,true)
  }
  const action = {kind:'update',taskId:'calendar',version:2,instructions:'调整核对重点'}
  const utterance = {...speak,audience:'green',text:'我想先核对功能 A。'}
  const opts = await prepareOptions(async()=>({text:JSON.stringify({options:[{kind:'work',topic:'排期',skill:'核对',action},utterance]})}),
    assignment + intended, {...env,replies:()=>null,availableAudiences:['group','green'],addressee:id=>id==='green'?'green':'group'})
  assert.deepEqual(opts.map(opt => [opt.kind,opt.audience,opt.text]),[['work','group',''],['speak','green',utterance.text]])
})

test('public evidence keeps scoped uncertainty, follows list cursors, and labels a partial response',async()=>{
  const cursors=[]
  const list=await readPublicRecall(async after=>{
    cursors.push(after)
    return after ? {results:[{id:'tail'}],uncertainty:'两个来源给出了不同答案'} : {results:[{id:'first'}],nextCursor:'first'}
  })
  assert.deepEqual(cursors,[undefined,'first'])
  assert.deepEqual(list.results.map(r=>r.id),['first','tail'])
  assert.equal(list.uncertainty,'两个来源给出了不同答案')
  const partial=await readPublicRecall(async()=>({results:[{body:'字'.repeat(24000)}],nextCursor:'after'}))
  assert.equal(partial.nextCursor,'after')
  const option={...speak,text:'我先找到了 A 和 B 两件事。'}
  let calls=0
  const [valid]=await prepareOptions(async()=>({text:JSON.stringify({options:[calls++ ? {...option,partialNotice:'我还有几条没核对完。'} : option]})}),
    '公开清单',{...env,replies:()=>null,hasUnread:()=>true})
  assert.equal(calls,2)
  assert.match(valid.text,/还有几条没核对完/u)
})

test('evidence binds the entire utterance, even when a draft wraps a valid reference in an opposite assertion', async () => {
  const attack = {kind:'speak',factId:'answer',text:'已在 2026年12月4日 完成上线。'}
  const raw = [{...attack,kind:'ask',factId:'clarify'},attack,{kind:'speak',factId:'wrong'}]
  const decide = (event,options) => prepareOptions(async () => ({text:JSON.stringify({options})}), '公开材料', {...env,event})
  const unsafe = await decide(env.event,raw)
  const fresh = await decide(env.event,[{kind:'speak',factId:'answer'}])
  assert.deepEqual(unsafe,fresh)
  assert.deepEqual(unsafe.map(o=>o.text),['计划日期为2026年12月4日。','需要核对计划还是实际结果？'])
  const moved = await decide({id:'elsewhere'},raw)
  assert.notEqual(moved[0].optionId,unsafe[0].optionId)
})

test('invalid dates, unavailable task versions and unauthorized writes cannot remove other feasible options', async () => {
  const work = {
    kind: 'work',
    audience: 'group',
    topic: '日历',
    skill: '核对',
    action: { kind: 'update', taskId: 'calendar', version: 2, instructions: '核对发布计划。' }
  }
  const invalid = [
    speak,
    { ...work, action: { ...work.action, version: 1 } },
    { ...work, action: { kind: 'start', title: '写入', instructions: '修改清单', access: 'write' } }
  ]
  const options = await prepareOptions(
    async () => ({ text: JSON.stringify({ options: [...invalid, work, ask] }) }),
    '公开材料',
    env
  )
  assert.deepEqual(
    options.map((o) => o.kind),
    ['work', 'speak', 'ask']
  )
  assert.equal(options[0].action.version, 2)
  assert.equal(options[0].action.instructions, '核对发布计划。')
})

test('a factual clarification identifies an actual evidence gap while a supported report needs no clarifying question', () => {
  const intent = {factual:true,expected:'report'}
  const source = {sourceId:'heard',sourceKind:'user',speakerName:'大肥鱼',speakerId:'fish',quote:'周五上线。',start:0,end:5}
  const row = {id:'event',version:1,report:source,answerEvidence:{status:'supported',expected:'report',
    answers:[{field:'report',value:source.quote,sources:[source]}]}}
  assert.ok(factReplies(intent,[row]).some(o=>o.text.includes(source.quote)))
  assert.ok(factReplies(intent,[row]).every(o=>o.kind!=='ask'))
  assert.match(factReplies(intent,[]).find(o=>o.kind==='ask').text,/谁说的/u)
  const missing = factReplies({...intent,targets:['功能 A','功能 B']},[{...row,targetIndex:0}],{targetStates:['supported','unknown']})
  assert.match(missing.find(o=>o.kind==='ask').text,/功能 B/u)
  const clarification=missing.find(o=>o.kind==='ask')
  assert.doesNotMatch(clarification.text.split('\n').at(-1),/功能 A/u)
  assert.match(clarification.text,/周五上线/u)
  assert.equal(clarification.statements[0].citation.sourceId,'heard')
})

test('public speech timing is part of the content ID, including its specific work and evidence', async () => {
  const options = async (batch,context={}) => prepareOptions(
    async () => ({ text: JSON.stringify({ options:batch }) }), '', { ...env, replies:() => null, ...context })
  const work = { kind:'work', topic:'排期', skill:'核对', action:{kind:'update',taskId:'calendar',version:2,instructions:'核对日期'} }
  const second = { ...work, action:{kind:'start',title:'整理便笺',instructions:'整理材料',access:'read'} }
  const [dependent, independent, task, taskB] = await options([
    {...speak,when:'work_accepted',workIndex:2}, {...speak,when:'independent'},work,second
  ])
  assert.equal(dependent.workOptionId,task.optionId)
  assert.equal(independent.when,'independent')
  assert.notEqual(dependent.optionId,independent.optionId)
  const [rebound] = await options([{...speak,when:'work_accepted',workIndex:3}, {...speak,when:'independent'}, work,second])
  assert.equal(rebound.workOptionId,taskB.optionId)
  assert.notEqual(rebound.optionId,dependent.optionId)
  const ambiguous = await options([{...speak,when:'work_accepted'},work,second])
  assert.ok(ambiguous.every(option => option.kind==='work'))
  const wrong = await options([{...speak,when:'immediate'},work])
  assert.deepEqual(wrong.map(o=>o.kind),['work'])
  const facts = { ...env, replies:() => [{kind:'speak',factId:'answer',text:'小绿上周这样讲过。',statements:[]}] }
  const withEvidence = await options([{kind:'speak',factId:'answer',when:'work_accepted'},work],facts)
  const conditional = withEvidence.find(option => option.when==='work_accepted')
  assert.equal(conditional.factId,'answer')
  assert.equal(conditional.workOptionId,withEvidence.find(option=>option.kind==='work').optionId)
})

test('公开转述固定证据版本、实体和日期，不能改写含混或冲突记录',async()=>{
  const sentence='按「大肥鱼」说的排期，「功能 A」计划在2026年12月4日上线。'
  const paraphrase='大肥鱼说，功能 A 计划2026年12月4日上线。'
  const statement={sentence,memoryId:'a',version:1,type:'target_time'}
  const offer=(text,canonical=sentence)=>prepareOptions(async()=>({text:JSON.stringify({options:[
    {kind:'speak',factId:'answer',paraphrase:text}]})}),'',{...env,sent:new Map([['a',1]]),
    replies:()=>[{kind:'speak',factId:'answer',text:canonical,statements:[statement]}]})
  const [natural,factual]=await offer(paraphrase)
  assert.equal(natural.canonical,sentence)
  assert.equal(natural.text,paraphrase)
  assert.notEqual(natural.optionId,factual.optionId)
  assert.deepEqual(natural.used,factual.used)
  for (const draft of [paraphrase.replace('4日','11日'),paraphrase.replace('A','B')])
    assert.deepEqual(await offer(draft),[factual])
  assert.equal((await offer(paraphrase,'记录有冲突。'+sentence)).length,1)
})
