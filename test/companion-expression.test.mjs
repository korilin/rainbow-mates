import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareOptions } from '../partner-server/companion/public-options.mjs'
import { reviewDiscussionAnswers } from '../partner-server/companion/present-answer.mjs'
import { factReplies, questionReplies } from '../partner-server/companion/expression.mjs'

const sources=[{sourceId:'event',quote:'周五'}]
const day = Date.parse('2026-12-04T00:00:00+08:00')
const proof = {field:'target_time',role:'target_time',precision:'day',timezone:'Asia/Shanghai',
  startMs:day,endMs:day+86400000,sources}
const row = (expected,answers,extra={}) => ({id:'memory-a',version:2,kind:'plan',
  answerEvidence:{status:'supported',expected,answers},...extra})
const reply = (field,rows) => factReplies({factual:true,expected:field},rows)[0]
test('reported schedule, attributed statement, located field and independent result retain their evidentiary scope',()=>{
  const plan = reply('date',[row('date',[proof])])
  assert.match(plan.text,/计划日期为2026年12月4日/u)
  assert.deepEqual(plan.statements.map(s=>[s.type,s.memoryId,s.version,s.sources]),[['target_time','memory-a',2,['event']]])
  assert.equal(reply('date',[row('date',[{...proof,sources:[]}])]).statements.length,0)
  const reported={basis:'reported',quote:'已经上线',sourceId:'event',speakerName:'鱼'}
  const report={sourceId:'event',sourceKind:'role',speakerName:'鱼',speakerId:'fish',start:2,end:6,quote:'已经上线'}
  assert.match(reply('report',[row('report',[{field:'report',value:'已经上线',sources:[report]}],{kind:'result',claim:reported,report})]).text,/「鱼」当时说过「已经上线」/u)
  assert.equal(reply('report',[row('report',[{field:'report',value:'已经上线',sources}],{kind:'result',claim:reported,report})]).statements.length,0)
  const long = '🔵'.repeat(6000)
  const passage = {...report,quote:long,end:report.start+long.length}
  const excerpt = reply('report',[row('report',[{field:'report',value:long,sources:[passage]}],{report:passage})])
  assert.match(excerpt.text,/原文节选/u)
  const [statement] = excerpt.statements
  assert.equal(statement.value,long.slice(0,statement.citation.end-statement.citation.start))
  assert.ok(statement.value.endsWith('🔵') && statement.value.length<long.length)
  const checked=row('outcome',[{field:'result',value:'success',sources}],{kind:'result',claim:reported})
  assert.match(reply('outcome',[checked]).text,/没有足以确认实际结果/u)
  const receipt={...checked,claim:{basis:'verified_receipt',sourceKind:'tool',receiptStatus:'success',sourceId:'event'}}
  assert.match(reply('outcome',[receipt]).text,/工具执行回执记录的结果为成功/u)
  assert.match(reply('outcome',[{...receipt,claim:{...receipt.claim,receiptStatus:'failure'}}]).text,/没有足以确认/u)
  assert.match(reply('event_place',[row('event_place',[{field:'event_place',value:'会议室',sources}])]).text,/事件地点为「会议室」/u)
})
test('recipient, technical check, execution failure and pending submission render their own receipt states only',()=>{
  for(const [state,origin,status,expected] of [['accepted','recipient_review','success','收件人已验收通过'],['done','execution_check','success','执行器指定检查已通过'],
    ['error','execution_failure','failure','执行尝试失败'],['unverified','submission',null,'已交付，等待验收']]){
    const saved=row('acceptance',[{field:'acceptance',value:state,sources}],{kind:'result',
      claim:{basis:status?'verified_receipt':'reported',sourceKind:'delivery',receiptStatus:status,sourceId:'event'},
      delivery:{title:'核对排期',version:2,attemptNumber:1,state,origin}})
    assert.match(reply('acceptance',[saved]).text,new RegExp(expected))
    assert.equal(reply('outcome',[saved]).statements.length,0)
    assert.equal(reply('acceptance',[{...saved,claim:{...saved.claim,sourceId:'wrong'}}]).statements.length,0)
  }
})

test('同一回复的原文引证、日历换算与个人记忆分别保留各自依据',()=>{
  const source={sourceId:'message:origin',sourceKind:'user',speakerId:'fish',speakerName:'大肥鱼',
    start:0,quote:'功能 A 怎么排期？'}
  source.end=source.quote.length
  const calendar={source:'delivery_clock',queryAt:day,timezone:'Asia/Shanghai',queryTimezone:'Asia/Shanghai',
    status:'supported',text:'下周五是2026年12月11日。',precision:'day',startMs:day+7*86400000,endMs:day+8*86400000}
  const group=(expected,results,extra={})=>({results,answerIntent:{expected,factual:true},...extra})
  const [answer]=questionReplies([group('report',[],{quotedSource:source}),group('calendar',[],{calendarAnswer:calendar}),
    group('date',[row('date',[proof])])])
  assert.match(answer.text,/1\. 「大肥鱼」当时说过「功能 A 怎么排期？」/u)
  assert.match(answer.text,/2\. 下周五是2026年12月11日/u)
  const [quoted,computed,remembered]=answer.statements
  assert.equal(quoted.citation.sourceId,source.sourceId)
  assert.equal(quoted.citation.end,source.end)
  assert.equal(quoted.memoryId,undefined)
  assert.equal(computed.basis.queryAt,calendar.queryAt)
  assert.equal(computed.memoryId,undefined)
  assert.equal(remembered.memoryId,'memory-a')
})

test('同一候选可开口提议并回答日历。建议不能当成已约好的事实入账',async()=>{
  const query='你建议我们几点出发？', suggestion='我建议下午四点出发，时间可以一起商量。'
  const clock={source:'delivery_clock',queryAt:day,timezone:'Asia/Shanghai',status:'supported',text:'下周五是12月11日。'}
  const groups=[{results:[],answerIntent:{factual:true,expected:'calendar'},calendarAnswer:clock},
    {results:[],answerIntent:{factual:false,basis:'advice'}}]
  const candidates=[suggestion,'我们之前约好四点，而且已经完成上线。'].map(text=>({
    factId:'answer',kind:'speak',discussionAnswers:[{questionIndex:1,text}]}))
  const run=async prompt=>{
    if (!prompt.startsWith('核对建议或通识答复')) return {text:JSON.stringify({options:candidates})}
    const request=JSON.parse(prompt.split('\n').at(-1))
    assert.equal(request.question,query)
    assert.equal(request.basis,'advice')
    return {text:JSON.stringify({accepted:[suggestion]})}
  }
  const reviewedDiscussion=new Map()
  const options=await prepareOptions(run,'拟公开选项',{
    role:'dragon',event:{id:'mixed'},allowedKinds:['speak'],addressee:id=>id??'user',availableAudiences:['user'],
    replies:()=>questionReplies(groups),sent:new Map(),discussionQuestions:[1],reviewedDiscussion,
    reviewDiscussion:batch=>reviewDiscussionAnswers([{index:1,query,basis:'advice'}],batch,run,reviewedDiscussion)})
  const answer=options.find(o=>o.discussionAnswers?.length)
  assert.equal(answer.text,'1. 下周五是12月11日。\n2. '+suggestion)
  assert.deepEqual(answer.used,[])
  assert.equal(answer.discussionAnswers[0].basis,'advice')
  assert.ok(!options.some(o=>o.text.includes('已经完成上线')))
})
