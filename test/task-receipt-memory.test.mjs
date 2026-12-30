import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { drafting, modelPlan, optionsReply, planning } from '../test-support/brain-model.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { canonicalDelivery, receiptText } from '../partner-server/task-receipt.mjs'

test('the delivered attempt has a safe, attributed cross-client acceptance receipt for its original recipients', {timeout:30000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'rainbow-review-'))
  const secret='PRIVATE_CHECKPOINT_MARKER'
  const alice='human:alice', bob='human:bob',carol='human:carol'
  const work='请整理月报。', title='月报整理', question='月报整理验收了吗？'
  const seen=[], apiKey='unit-review', revise='请把同一份月报加一章。'
  let taskId
  async function run({prompt,memoryUrl,onDelivered}) {
    if (prompt.includes('在本任务会话执行已授权工作')) {
      onDelivered('task-session')
      return {text:'月报交付。\n<rainbow-memory>\n'+JSON.stringify({checkpoint:{next:secret,artifacts:['/home/private/file']}})+'\n</rainbow-memory>',sessionId:'task-session'}
    }
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    if (planning(prompt)) return modelPlan(prompt,[work,revise].includes(event.text)?'work':event.text===question?'speak':'listen')
    if (event.text===work) return optionsReply([{kind:'work',audience:'group',topic:title,
      action:{kind:'start',access:'read',title,instructions:'整理本月月报'}}])
    if (event.text===revise) return optionsReply([{kind:'work',audience:'group',topic:title,
      action:{kind:'update',taskId,version:1,instructions:'月报增加下一阶段一章'}}])
    if (event.text!==question) return optionsReply([])
    const rpc=await (await fetch(memoryUrl,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:question}}})})).json()
    const memories=JSON.parse(rpc.result.content[0].text).memories
    const guide=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":'))).recall.memories
    seen.push({actor:event.actorId,memories,guide,prompt})
    return optionsReply([{kind:'speak',audience:event.actorId,factId:'answer'}])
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
    assert.equal(answer.text,actor===carol?'我还没有足以确认这次验收状态的记录。':'「月报整理」第1版、第1次执行尝试的交付，收件人已验收通过。')
    const {memories,guide,prompt}=seen.at(-1)
    assert.ok(!prompt.includes(secret) && !JSON.stringify(memories).includes('/home/private'))
    for(const rows of [memories,guide]){
      if(actor===carol) {assert.ok(!rows.some(r=>r.delivery));continue}
      const relevant=rows.filter(r=>r.delivery)
      assert.equal(relevant.length,1)
      const r=relevant[0]
      assert.equal(r.delivery.taskId,task.id)
      assert.equal(r.delivery.attemptId,task.delivery.attemptId)
      assert.equal(r.delivery.origin,'recipient_review')
      assert.equal(r.delivery.version,1)
      assert.equal(r.delivery.reviewer,alice)
      assert.equal(r.claim.receiptStatus,'success')
      assert.equal(r.answerEvidence.answers.find(a=>a.field==='acceptance').value,'accepted')
    }
  }
  await api('/v2/messages',{id:'group-query',text:question},expanded)
  assert.equal((await wait(expanded,o=>o.actorId==='fish' && o.replyToId==='group-query')).text,'我还没有足以确认这次验收状态的记录。')
  const revisedRoom=await bind('rainbow','original',alice,[alice])
  await api('/v2/messages',{id:'revise',text:revise,taskId},revisedRoom)
  const revised=await wait(revisedRoom,o=>o.task?.version===2 && o.task?.delivery?.verification==='unverified')
  await api('/v2/tasks/review',{taskId,version:2,attemptId:revised.task.delivery.attemptId,verdict:'rejected'},revisedRoom)
  for (const [actor,state,version] of [[alice,'rejected',2],[bob,'accepted',1]]) {
    const pet=await bind('pet','direct-'+actor,actor,[actor],true)
    await api('/v2/messages',{id:'after-revision',text:question},pet)
    const answer=await wait(pet,o=>o.actorId==='fish' && o.replyToId==='after-revision')
    const matches=seen.at(-1).memories.filter(r=>r.delivery)
    assert.deepEqual(matches.map(r=>[r.delivery.state,r.delivery.version]),[[state,version]])
    const receipt=matches[0].delivery
    assert.equal(answer.text,'「月报整理」第'+version+'版、第'+receipt.attemptNumber+'次执行尝试的交付，'+(state==='rejected'?'收件人已退回。':'收件人已验收通过。'))
    assert.equal(matches[0].claim.receiptStatus,state==='rejected'?'failure':'success')
  }
  const receipts=(await service.memory.searchForTurn(service.owner('fish'),'月报整理完成了吗？',{refine:false})).results.filter(r=>r.delivery)
  assert.ok(receipts.length>0 && receipts.every(r=>r.answerEvidence.status!=='supported'))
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
  const forget=parseProposal(JSON.stringify({operations:[{op:'forget',targets:[{id:resolved.id,version:resolved.version}],
    reason:'明确忘掉这段交付记忆',sources:[]}]}),{sources:[],candidates:[resolved],now:later,organizing:true})
  db.commit(owner,[],forget,later)
  const old=canonicalDelivery({...common,state:'unverified',at:500})
  db.capture(owner,'replayed',[{id:'replayed',ref:'replayed',kind:'delivery',speaker:'system',delivery:old,
    body:receiptText(old),at:500,timezone:'Asia/Shanghai'}],later+100)
  assert.deepEqual(db.recent(owner,later+100),[])
  assert.equal(db.get("SELECT body FROM source WHERE id='replayed'").body,null)
  assert.equal(db.get("SELECT body FROM delivery_record WHERE source_seq=(SELECT seq FROM source WHERE id='rejected')").body,null)

})
