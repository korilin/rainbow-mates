import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RoleMemory} from '../partner-server/memory/service.mjs'
import {allPages,channels} from '../test-support/memory-channels.mjs'
import {planning,drafting,modelPlan,optionsReply} from '../test-support/brain-model.mjs'

test('点击回复直接从本人收到的原文核对原句、作者和位置，不需要先发布长期记忆',async t=>{
  const original='  🪁功能 A 怎么排期？\n功能 B 是林禾提的吗？  '
  const full='这条消息的原话是什么？', part='关于功能 A 的原话是什么？', wrong='关于功能 A1 的原话是什么？'
  const author='大肥鱼的原话是什么？', otherAuthor='林禾的原话是什么？'
  const fact='根据这条消息的原话，功能 A 实际上线了吗？', verbatim='请逐字复述这条消息。'
  const several='功能 A、功能 C 的原话分别是什么？'
  const asks=new Set([full,part,wrong,author,otherAuthor,fact,verbatim,several]), privatePages=new Map(), publicPages=new Map()
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=asks.has(event.text)
    if (ask) (drafting(prompt)?publicPages:privatePages).set(event.text,(await allPages(memoryUrl,event.text))[0])
    return drafting(prompt)?optionsReply(ask?[{kind:'speak',factId:'answer'}]:[]):modelPlan(prompt,ask?'speak':'listen')
  })
  const group=await w.channel('排期讨论','group','大肥鱼'), room=await w.channel('小窗','direct','大肥鱼')
  const ref=await w.send(group,original)
  const owner=w.service.owner('dragon'), db=w.service.memory.database
  await w.service.memory.drain(owner)
  const source=db.get('SELECT id,seq FROM source WHERE owner=? AND body=?',owner,original)
  assert.ok(source)
  assert.equal(db.get('SELECT count(*) n FROM event_passage WHERE source_seq=?',source.seq).n,0)
  for (const question of [full,author,verbatim]) {
    const reply=await w.send(group,question,true,ref)
    assert.ok(reply.includes(original),reply)
    const quote=publicPages.get(question).quotedSource
    assert.deepEqual(quote,{sourceId:source.id,sourceKind:'user',speakerId:'user',speakerName:'大肥鱼',quote:original,start:0,end:original.length})
    assert.deepEqual(privatePages.get(question).quotedSource,quote)
    assert.deepEqual(publicPages.get(question).memories,[])
  }
  const multiple=await w.send(group,several,true,ref)
  assert.deepEqual(publicPages.get(several).targetStates,['supported','unknown'])
  assert.deepEqual(publicPages.get(several).targetQuotedSources.map(r=>r?.sourceId ?? null),[source.id,null])
  assert.match(multiple,/功能 A 怎么排期/u)
  assert.match(multiple,/功能 C[^。\n]*(?:没有|未知|不确定|不足)/u)
  const selected=await w.send(group,part,true,ref)
  const quote=publicPages.get(part).quotedSource
  assert.equal(quote.quote,original.slice(quote.start,quote.end))
  assert.match(selected,/功能 A 怎么排期/u)
  assert.doesNotMatch(selected,/功能 B/u)
  for (const question of [wrong,otherAuthor,fact]) {
    const reply=await w.send(group,question,true,ref)
    assert.doesNotMatch(reply,/🪁|功能 A 怎么排期|功能 B 是谁提的/u)
    assert.equal(publicPages.get(question).quotedSource,undefined)
  }
  assert.equal(publicPages.get(fact).answerIntent.expected,'outcome')
  await w.reopen()
  assert.ok((await w.send(group,full,true,ref)).includes(original))
  assert.ok(!(await w.send(room,full,true)).includes(original))
  assert.equal(publicPages.get(full).quotedSource,undefined)
  await w.channel('排期讨论','group','林禾','human:lin')
  const denied=await w.send(group,full,true,ref)
  assert.ok(!denied.includes(original))
  assert.equal(publicPages.get(full).quotedSource,undefined)
  assert.deepEqual(publicPages.get(full).memories,[])
  assert.equal(privatePages.get(full).quotedSource?.sourceId,source.id)
})

test('实际获准的任务执行和任务 MCP 均可读被引用而没有记忆卡的原话',async t=>{
  const first='  🍃 请把样本寄到哪里？  ', ask='这条消息的原文是什么？'
  let grant,promptText
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if(prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if(prompt.includes('在本任务会话执行已授权工作')) {
      promptText=prompt
      grant=(await allPages(memoryUrl,ask))[0]
      return {text:'已核对样本问题的原文。'}
    }
    if(!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    if(event.text===ask) return drafting(prompt) ? optionsReply([{kind:'work',action:{kind:'start',access:'read',
      title:'核对引文',instructions:'核对当前所引发言的原文。'}}]) : modelPlan(prompt,'work')
    return drafting(prompt)?optionsReply([]):modelPlan(prompt,'listen')
  })
  const group=await w.channel('样本','group','大肥鱼'), ref=await w.send(group,first)
  await w.send(group,ask,false,ref)
  const until=Date.now()+5_000
  while(!grant && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,10))
  assert.ok(grant,promptText)
  assert.deepEqual(grant.memories,[])
  assert.equal(grant.quotedSource.quote,first)
  assert.ok(promptText.includes('"quotedSource":'+JSON.stringify(grant.quotedSource)))
})

test('64k 的原文通过单条授权 MCP 完整读取，引用不符、别的角色和其他私聊均无法读取',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'verbatim-original-'))
  const memory=new RoleMemory({filename:join(directory,'memory.sqlite'),tickMs:0,encoder:{close(){}}})
  t.after(async()=>{memory.close();await rm(directory,{recursive:true,force:true})})
  const query='这条消息的全文是什么？',role='reader',sourceId='message:original',beforeSourceId='message:request',spaceId='direct-1'
  const text='🪁  '+ '风'.repeat(63_995)+'。'
  assert.equal(text.length,64_000)
  const original={id:sourceId,ref:sourceId,spaceId,kind:'user',speaker:'human:lin',speakerName:'林禾',body:text,at:100}
  const request={...original,id:beforeSourceId,ref:beforeSourceId,body:query,at:101,replyTo:sourceId}
  assert.ok(memory.capture(role,'original',[original]))
  assert.ok(memory.capture(role,'request',[request]))
  const opts={beforeSourceId,replySourceId:sourceId,spaceId,signal:AbortSignal.timeout(5000),allowRow:()=>true,allowQuotedSource:id=>id===sourceId}
  const grant=await memory.toolFor(role,opts)
  const [page]=await allPages(grant.url,query)
  assert.deepEqual(page.memories,[])
  assert.deepEqual(page.quotedSource,{sourceId,sourceKind:'user',speakerId:'human:lin',speakerName:'林禾',start:0,end:64000,quote:text})
  grant.close()
  // A role's stable ID is not the author of every feature sharing its letter.
  const scene={visibility:'group',audience:'group',members:[{id:'b',kind:'role',name:'小绿'},{id:'human:lin',kind:'human',name:'林禾'}]}
  const indexed={...original,id:'message:feature',ref:'message:feature',scene,body:'功能 B 到哪里寄样本？'}
  const reference={...request,id:'message:feature-query',ref:'message:feature-query',scene,replyTo:indexed.id,body:'关于功能 B 的原话是什么？'}
  assert.ok(memory.capture(role,indexed.id,[indexed]))
  assert.ok(memory.capture(role,reference.id,[reference]))
  const selection={...opts,beforeSourceId:reference.id,replySourceId:indexed.id,allowQuotedSource:id=>id===indexed.id}
  assert.equal((await memory.searchForTurn(role,reference.body,selection)).quotedSource?.quote,indexed.body)
  assert.equal((await memory.searchForTurn(role,'b 关于功能 B 的原话是什么？',selection)).quotedSource,undefined)
  for(const extra of [{spaceId:'direct-2'},{replySourceId:'message:unrelated'},{allowQuotedSource:()=>false},
      {allowQuotedSource:undefined},{beforeSourceId:undefined}]) {
    const denied=await memory.searchForTurn(role,query,{...opts,...extra})
    assert.equal(denied.quotedSource,undefined)
    assert.deepEqual(denied.results,[])
  }
  const unseen=await memory.searchForTurn('somebody-else',query,opts)
  assert.equal(unseen.quotedSource,undefined)
  assert.equal(memory.database.get('SELECT consumed FROM source WHERE owner=? AND id=?',role,sourceId).consumed,0)
  assert.equal(memory.database.get('SELECT count(*) n FROM memory').n,0)
})
