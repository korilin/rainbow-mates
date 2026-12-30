import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {RoleMemory} from '../partner-server/memory/service.mjs'
import {allPages} from '../test-support/memory-channels.mjs'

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
