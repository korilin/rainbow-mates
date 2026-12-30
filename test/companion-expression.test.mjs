import test from 'node:test'
import assert from 'node:assert/strict'
import {channels} from '../test-support/memory-channels.mjs'
import {planning,understanding,drafting,reviewing,json,modelPlan,expressionReply,line} from '../test-support/brain-model.mjs'
import {permittedRecall} from '../partner-server/companion/deliberation.mjs'
import {destination} from '../partner-server/companion/expression.mjs'

test('私有决策可独立完成，公开会话只有在确实想回应后才创建',async t=>{
  const phases=[]
  const secret='海面以下的猜想'
  const w=await channels(t,async({prompt,memoryUrl,writeAccess})=>{
    if(understanding(prompt)) return json({questions:[]})
    if(planning(prompt)) {
      phases.push('decide')
      const {event}=line(prompt,'members')
      return modelPlan(prompt,event.text==='抄送'?'listen':'speak',{intent:{reason:secret,audience:'user'}})
    }
    if(drafting(prompt)||reviewing(prompt)){
      assert.equal(memoryUrl,undefined)
      assert.equal(writeAccess,false)
      assert.ok(!prompt.includes(secret))
      assert.ok(!prompt.includes('私密笔记'))
      if(reviewing(prompt)){
        phases.push('verify')
        return json({valid:true})
      }
      phases.push('express')
      return expressionReply({text:'可以先讨论目标。'})
    }
    return json({operations:[]})
  })
  const room=await w.channel('讨论','group')
  await w.send(room,'抄送')
  assert.deepEqual(phases,['decide'])
  assert.equal(await w.send(room,'如何开始？',true),'可以先讨论目标。')
  assert.deepEqual(phases,['decide','decide','express','verify'])
})

test('私聊心理状态与过去的事件分开，公开提问可以直接找同伴，拒绝未知受众和越权引用',()=>{
  const ctx={role:{id:'me'},availableAudiences:['group','peer','user'],replyTargets:new Map([['visible',{}]])}
  const ask={kind:'ask',purpose:'clarify',audience:'peer',replyToId:'visible',reason:'private'}
  const target=destination(ask,ctx)
  assert.equal(target.audience,'peer')
  assert.ok(!('reason' in target))
  for (const patch of [{audience:'missing'},{audience:null},{replyToId:'other'},{purpose:'private thought'}])
    assert.throws(()=>destination({...ask,...patch},ctx))
  const core={disclosableSources:(_role,ids)=>ids.every(id=>id==='visible')}
  const row={sources:[{id:'message:visible'}]}
  assert.ok(permittedRecall(core,'me',{},row))
  for(const extra of [{sourceText:[{id:'message:private'}]},{times:[{evidence:[{sourceId:'message:private'}]}]},
      {answerEvidence:{evidence:[{sourceId:'message:private'}]}}])
    assert.equal(permittedRecall(core,'me',{}, {...row,...extra}),false)
})

test('核验拒绝无证据的完成宣称，修正后的回答只投递一次',async t=>{
  let drafts=0
  const w=await channels(t,async({prompt})=>{
    if(understanding(prompt)) return json({questions:[]})
    if(planning(prompt)) return modelPlan(prompt,'speak')
    if(drafting(prompt)) return expressionReply({text:++drafts===1?'已经完成':'暂未核实。'})
    if(reviewing(prompt)) return json({valid:!prompt.includes('已经完成')})
    return json({operations:[]})
  })
  const pet=await w.channel('小窗','direct')
  assert.equal(await w.send(pet,'进度怎么样？',true),'暂未核实。')
  assert.equal(drafts,2)
  assert.deepEqual((await w.outputs(pet)).outputs.filter(x=>x.actorId==='dragon' && x.type==='message').map(x=>x.text),['暂未核实。'])
})

test('无效事实占位、未授权引用不能作为提醒承诺落库',async t=>{
  let drafts=0
  const w=await channels(t,async({prompt})=>{
    if(understanding(prompt)) return json({questions:[]})
    if(planning(prompt)) return modelPlan(prompt,'ask')
    if(drafting(prompt)) return expressionReply({text:++drafts===1?'我会在 {{0}} 提醒。':'你希望几点？'})
    if(reviewing(prompt)) return json({valid:true})
    return json({operations:[]})
  })
  const pet=await w.channel('询问','direct')
  assert.equal(await w.send(pet,'提醒我',true),'你希望几点？')
  assert.equal(w.service.companion.one('SELECT count(*) n FROM action').n,0)
})
