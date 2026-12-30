import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { drafting, modelPlan, planning, understanding, reviewing, expressionReply, json, line } from '../test-support/brain-model.mjs'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { canonicalDelivery, receiptText } from '../partner-server/task-receipt.mjs'

test('the delivered attempt has a safe, attributed cross-client acceptance receipt for its original recipients', {timeout:30000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'rainbow-review-'))
  const secret='PRIVATE_CHECKPOINT_MARKER'
  const alice='human:alice', bob='human:bob',carol='human:carol'
  const work='请整理月报。', title='月报整理', question='月报整理验收了吗？'
  const seen=[], apiKey='unit-review', revise='请把同一份月报加一章。'
  let taskId
  async function run({prompt,onDelivered}) {
    if (prompt.includes('在本任务会话执行已授权工作')) {
      onDelivered('task-session')
      return {text:'月报交付。\n<rainbow-memory>\n'+JSON.stringify({checkpoint:{next:secret,artifacts:['/home/private/file']}})+'\n</rainbow-memory>',sessionId:'task-session'}
    }
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (reviewing(prompt)) return json({valid:true})
    if (understanding(prompt)) {
      const {event}=line(prompt,'event')
      return json({questions:event.text===question ? [{query:question,interpretation:{
        want:'outcome',cues:[{slot:'object',values:[title]}]}}] : []})
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=line(prompt,'members')
    if (planning(prompt)) {
      if (event.text===revise) return modelPlan(prompt,'work',{intent:{operation:'update',taskId,version:1}})
      if (event.text!==question) return modelPlan(prompt,event.text===work?'work':'listen')
      const {recall}=line(prompt,'self')
      const judgments=recall[0].results.filter(row=>row.delivery).map(({id,version,claim})=>({
        id,version,status:'supported',evidence:[{sourceId:claim.sourceId,quote:claim.quote}]
      }))
      return modelPlan(prompt,'speak',{intent:{purpose:'answer',audience:event.actorId},reviews:[{index:0,judgments}]})
    }
    if (event.text===work) return expressionReply({topic:title,
      action:{kind:'start',access:'read',title,instructions:'整理本月月报'}})
    if (event.text===revise) return expressionReply({topic:title,
      action:{kind:'update',taskId,version:1,instructions:'月报增加下一阶段一章'}})
    const {cards,facts}=line(prompt,'self')
    seen.push({prompt,cards,facts})
    const selected=facts.findIndex(f=>f.value==='收件人已退回')
    const index=selected<0 ? 0 : selected
    return expressionReply(facts.length ? {text:'{{'+index+'}}',used:[facts[index].id]} : {text:'没有可确认的验收信息'})
  }
  const {http,service}=createPartnerServer({apiKey,serviceOptions:{dataDirectory:root,modelDirectory:join(root,'missing-model'),
    locate:()=>'/test/runtime',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run}})
  http.listen(0,'127.0.0.1'); await once(http,'listening')
  t.after(async()=>{await new Promise(resolve=>http.close(resolve));await rm(root,{recursive:true,force:true})})
  const api=async(path,body,key=apiKey)=>{
    const res=await fetch('http://127.0.0.1:'+http.address().port+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},...(body && {body:JSON.stringify(body)})})
    const data=await res.json()
    assert.ok(res.ok,JSON.stringify(data))
    return data
  }
  const bind=async(clientId,spaceId,actorId,humans,direct=false)=>(await api('/v2/channels',
    {clientId,spaceId,actorId,humanIds:humans,members:['fish'],visibility:direct?'direct':'group',
      disclosure:'participants',timeZone:'Asia/Shanghai',template:'自行选择是否工作或说话。'})).credential
  const wait=async(key,predicate)=>{
    for(let n=0;n<300;n++){
      const {outputs}=await api('/v2/outputs',null,key)
      if(outputs.some(o=>o.type==='issue')) assert.fail(JSON.stringify(outputs.filter(o=>o.type==='issue')))
      const result=outputs.find(predicate)
      if(result) return result
      await delay(12)
    }
    assert.fail('timed out: '+JSON.stringify(service.memory.status()))
  }
  service.saveRole('fish',{name:'小鱼',model:'fixture',type:'codex'})
  const group=await bind('rainbow','original',alice,[alice,bob])
  await api('/v2/messages',{id:'work',text:work},group)
  const {task}=await wait(group,o=>o.task?.delivery?.verification==='unverified')
  taskId=task.id
  const review={taskId:task.id,version:1,attemptId:task.delivery.attemptId,verdict:'accepted'}
  await api('/v2/tasks/review',review,group)
  await api('/v2/tasks/review',review,group)
  const accepted=await wait(group,o=>o.task?.delivery?.review?.verdict==='accepted')
  assert.equal(accepted.task.delivery.review.reviewer,alice)
  // Membership can change after the delivery. The durable result addresses the
  // original recipient set on a pet and cannot be quoted to the expanded group.
  const expanded=await bind('rainbow','original',alice,[alice,bob,carol])
  for (const actor of [alice,bob,carol]) {
    const pet=await bind('pet','direct-'+actor,actor,[actor],true)
    await api('/v2/messages',{id:'ask',text:question},pet)
    const answer=await wait(pet,o=>o.actorId==='fish' && o.replyToId==='ask')
    assert.equal(answer.text,actor===carol?'没有可确认的验收信息':'收件人已验收通过')
    const {cards,prompt}=seen.at(-1)
    assert.ok(!prompt.includes(secret) && !prompt.includes('/home/private'))
    assert.equal(cards.length,actor===carol?0:1)
    if (cards.length) assert.equal(cards[0].basis,'verified_receipt')
  }
  await api('/v2/messages',{id:'group-query',text:question},expanded)
  assert.equal((await wait(expanded,o=>o.actorId==='fish' && o.replyToId==='group-query')).text,'没有可确认的验收信息')
  const revisedRoom=await bind('rainbow','original',alice,[alice])
  await api('/v2/messages',{id:'revise',text:revise,taskId},revisedRoom)
  const revised=await wait(revisedRoom,o=>o.task?.version===2 && o.task?.delivery?.verification==='unverified')
  await api('/v2/tasks/review',{taskId,version:2,attemptId:revised.task.delivery.attemptId,verdict:'rejected'},revisedRoom)
  for (const [actor,state] of [[alice,'rejected'],[bob,'accepted']]) {
    const pet=await bind('pet','direct-'+actor,actor,[actor],true)
    await api('/v2/messages',{id:'after-revision',text:question},pet)
    const answer=await wait(pet,o=>o.actorId==='fish' && o.replyToId==='after-revision')
    assert.equal(answer.text,state==='rejected'?'收件人已退回':'收件人已验收通过')
    if (actor===bob) assert.ok(!seen.at(-1).prompt.includes('收件人已退回'))
  }
  const receipts=service.profile('fish').memories.filter(r=>r.delivery)
  assert.deepEqual(receipts.map(r=>[r.delivery.version,r.delivery.state,r.claim.receiptStatus]).sort(),
    [[1,'accepted','success'],[2,'rejected','failure']])
})

test('receipt projection constructs text only from typed public fields',()=>{
  const receipt=canonicalDelivery({taskId:'abcd',attemptId:'e1',deliveryId:'d1',attemptNumber:1,title:'cat /private/secret',version:2,
    at:100,state:'rejected',reviewer:'human:amy',checkpoint:{draft:'hidden'},command:'echo hidden',body:'hidden'})
  assert.equal(receipt.origin,'recipient_review')
  assert.equal(receipt.title,'任务 abcd')
  assert.doesNotMatch(JSON.stringify(receipt)+receiptText(receipt),/private|secret|hidden|checkpoint|command/)
})

test('a delayed submission cannot replace a recorded verdict and the delivery ledger survives long idle periods',async t=>{
  const root=await mkdtemp(join(tmpdir(),'receipt-persistence-'))
  const file=join(root,'memory.sqlite'),owner='owner'
  t.after(()=>rm(root,{recursive:true,force:true}))
  let db=new MemoryDatabase(file)
  const common={taskId:'t1',attemptId:'a1',attemptNumber:1,deliveryId:'d1',version:1,title:'月报整理'}
  const capture=(state,at,receivedAt)=>{
    const r=canonicalDelivery({...common,state,at,reviewer:'human:a'})
    db.capture(owner,state,[{id:state,ref:state,kind:'delivery',body:receiptText(r),speaker:'system',delivery:r,
      at,timezone:'Asia/Shanghai',receivedAt}],receivedAt)
  }
  capture('rejected',1000,1500)
  db.close()
  db=new MemoryDatabase(file)
  t.after(()=>db.close())
  capture('unverified',500,2200)
  const later=Date.UTC(2030,0,1)
  db.transaction(()=>db.cleanup(owner,later))
  const [row]=db.recent(owner,later)
  const resolved=db.describe(row,later,'')
  assert.equal(resolved.delivery.state,'rejected')
  assert.equal(resolved.claim.receiptStatus,'failure')
  assert.deepEqual(resolved.sources.map(s=>s.id),['rejected'])
  db.forget(owner,resolved.id,resolved.version,later)
  const old=canonicalDelivery({...common,state:'unverified',at:500})
  db.capture(owner,'replayed',[{id:'replayed',ref:'replayed',kind:'delivery',speaker:'system',delivery:old,
    body:receiptText(old),at:500,timezone:'Asia/Shanghai'}],later+100)
  assert.deepEqual(db.recent(owner,later+100),[])
  assert.equal(db.get("SELECT body FROM source WHERE id='replayed'").body,null)
  assert.equal(db.get("SELECT body FROM delivery_record WHERE source_seq=(SELECT seq FROM source WHERE id='rejected')").body,null)

})
