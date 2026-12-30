import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { extractionPage } from '../partner-server/memory/event.mjs'

function publication(root,quote,object,index,occurrence) {
  const field=(slot,value)=>({slot,value,quote:value,source:root.id,derivation:'direct'})
  return {op:'add',targets:[],root:root.id,eventIndex:index,eventQuote:quote,eventOccurrence:occurrence,
    sources:[root.id],reason:'明确的上线日期',subject:object,factKey:'上线日期',scope:'',cardinality:'multiple',
    body:quote,kind:'plan',evidence:'unverified',aliases:[],importance:8,complexity:1,
    slots:[field('object',object),field('action','上线')],
    times:[{role:'target_time',text:'周五',source:root.id,quote:'周五',derivation:'direct',expr:{op:'weekday',isoDay:5,weekOffset:0}}]}
}

test('an event can cite across the page end; late reply context invalidates an in-flight page and revises the same anchored event',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'page-generation-'))
  const db=new MemoryDatabase(join(directory,'memory.sqlite'))
  t.after(async()=>{db.close();await rm(directory,{recursive:true,force:true})})
  const at=Date.parse('2026-12-03T18:00:00+08:00')
  const owner='fish', event='功能 A01 计划周五上线', body='填'.repeat(2396)+event+'。还有补充。'
  const source=(id,text,extra={})=>({id,ref:id,speaker:'fish',kind:'role',body:text,at,
    spaceId:'group',timezone:'Asia/Shanghai',...extra})
  db.capture(owner,'child',[source('child',body,{replyTo:'parent'})],at)
  const [root]=db.pending(owner)
  const pageForRoot=()=>extractionPage(root,db.extractionProgress(root))
  const proposal=publication(root,event,'功能 A01',0,1)
  const parse=(page,op,candidates=[],context=[])=>parseProposal(JSON.stringify({operations:op?[op]:[]}),
    {sources:[root],candidates,context,roleId:'fish',now:at,page})
  const commit=(page,result)=>db.commit(owner,[root],result.operations,at,undefined,{...page,next:result.next})
  const page=pageForRoot(),first=parse(page,proposal)
  assert.equal(page.end,2400)
  assert.equal(first.operations[0].passage.start,2396)
  assert.equal(first.operations[0].passage.end,2396+event.length)
  assert.equal(first.next,2400)
  commit(page,first)
  const late=pageForRoot(),inFlight=parse(late,null)
  const [old]=db.publishedFrom(owner,root,page)
  db.capture(owner,'parent',[source('parent','执行者是小林。')],at+1)
  assert.equal(commit(late,inFlight),false)
  const fresh=pageForRoot()
  assert.deepEqual([fresh.start,fresh.generation],[0,1])
  assert.equal(db.get('SELECT consumed FROM source WHERE id=?','child').consumed,0)
  const revised={...proposal,op:'revise',targets:[{id:old.id,version:old.version}],sources:['child','parent'],
    slots:[...proposal.slots,{slot:'actor',value:'小林',source:'parent',quote:'执行者是小林',derivation:'context'}]}
  commit(fresh,parse(fresh,revised,[db.describe(old,at,'')],db.contextSources(owner,root)))
  const last=pageForRoot()
  commit(last,parse(last,null))
  const active=db.row(owner,old.id)
  assert.equal(active.version,2)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM extraction_anchor WHERE source_seq=?',root.seq).n,1)
  assert.equal(db.describe(active,at,'').slots.find(s=>s.slot==='actor').rawValue,'小林')
  assert.equal(db.extractionProgress(root).cursor,body.length)
})

test('重复换行和标点不额外触发提炼，分页只按窗口和实际事件推进',()=>{
  const root={body:'附件说明。\n'.repeat(1400)}
  let cursor=0,pages=0
  while (cursor<root.body.length) {
    const page=extractionPage(root,{cursor,generation:1})
    assert.ok(page.end>cursor)
    cursor=page.end
    pages++
  }
  assert.equal(pages,Math.ceil(root.body.length/2400))
})

test('恢复已提交的长消息页，完整处理相同引文和最后一件事',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'pages-'))
  const filename=join(directory,'memory.sqlite')
  let db=new MemoryDatabase(filename)
  t.after(async()=>{db.close();await rm(directory,{recursive:true,force:true})})
  const at=Date.parse('2026-12-03T18:00:00+08:00')
  const first=Array.from({length:24},(_,i)=>'功能 '+i+' 计划周五上线').join('、')+'、功能 3 计划周五上线。'
  const last='功能 Z 计划周五上线'
  const body=first+'填'.repeat(64000-first.length-last.length)+last
  const owner='fish', source={id:'long',ref:'long',speaker:'fish',kind:'role',body,spaceId:'group',timezone:'Asia/Shanghai',at}
  db.capture(owner,'e',[source],at)
  let pages=0,previous=0
  while (db.pending(owner).length) {
    const [root]=db.pending(owner)
    const page=extractionPage(root,db.extractionProgress(root))
    assert.equal(page.start,previous)
    const seen=new Map()
    const operations=[...body.matchAll(/(功能 (?:\d+|Z)) 计划周五上线/gu)]
      .filter(m=>m.index>=page.start && m.index<page.end).slice(0,8)
      .map(([quote,object],i)=>{
        seen.set(quote,(seen.get(quote) ?? 0)+1)
        return publication(root,quote,object,i,seen.get(quote))
      })
    const result=parseProposal(JSON.stringify({operations}),{sources:[root],page,now:at})
    db.commit(owner,[root],result.operations,at,undefined,{...page,next:result.next})
    previous=result.next
    if (++pages===1) {
      assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n,8)
      db.close()
      db=new MemoryDatabase(filename)
      db.capture(owner,'e',[source],at)
    }
    assert.ok(pages<40)
  }
  assert.equal(previous,64000)
  assert.equal(db.get('SELECT COUNT(*) AS n FROM memory').n,26)
  assert.equal(db.get("SELECT COUNT(*) AS n FROM memory_slot WHERE raw_value='功能 3'").n,2)
  const {memory_id}=db.get("SELECT memory_id FROM memory_slot WHERE raw_value='功能 Z'")
  assert.equal(db.passagesFor(owner,memory_id,1)[0].body,last)
})

test('one shared sentence can contain two separately cited object and time bindings',()=>{
  const db=new MemoryDatabase(':memory:')
  try {
    const at=Date.parse('2026-12-03T18:00:00+08:00')
    const body='模块甲和模块乙，分别计划周五和下周一上线。'
    db.capture('reader','m',[{id:'m',ref:'m',speaker:'alice',spaceId:'A',kind:'role',body,timezone:'Asia/Shanghai',at}],at)
    const [root]=db.pending('reader')
    const page=extractionPage(root,db.extractionProgress(root))
    const a=publication(root,body,'模块甲',0)
    const b=publication(root,body,'模块乙',1)
    Object.assign(b.times[0],{text:'下周一',quote:'下周一',expr:{op:'weekday',isoDay:1,weekOffset:1}})
    const result=parseProposal(JSON.stringify({operations:[a,b]}),{sources:[root],page,now:at})
    db.commit('reader',[root],result.operations,at,undefined,{...page,next:result.next})
    const rows=db.recent('reader',at).map(row=>db.describe(row,at,''))
    const matches=rows.map(r=>[r.slots.find(s=>s.slot==='object').rawValue,r.times.find(t=>t.role==='target_time').localStart])
    assert.deepEqual(matches.sort(),[['模块乙','2026-12-07T00:00:00'],['模块甲','2026-12-04T00:00:00']].sort())
    for (const row of rows) for (const field of [...row.slots,...row.times]) {
      const [e]=field.evidence
      if (e.derivation==='direct') assert.equal(body.slice(e.start,e.end),e.quote)
    }
  } finally { db.close() }
})

test('unresolved references wait for earlier evidence from the same observer and space only',()=>{
  const db=new MemoryDatabase(':memory:')
  try {
    const at=Date.parse('2026-12-03T10:00:00+08:00')
    const root={id:'child',ref:'child',speaker:'A',spaceId:'a',kind:'role',body:'周五上线',timezone:'Asia/Shanghai',at}
    db.capture('reader','child',[root],at)
    const [child]=db.pending('reader')
    const page=extractionPage(child,db.extractionProgress(child))
    const parsed=parseProposal('{"operations":[],"hold":true}',{sources:[child],page,now:at})
    db.commit('reader',[child],[],at,undefined,{...page,hold:parsed.hold,next:parsed.next})
    db.cleanup('reader',at+10*86400000)
    assert.equal(db.get('SELECT body FROM source WHERE id=?',root.id).body,root.body)
    const earlier={...root,id:'earlier',ref:'earlier',body:'功能 A 还有多久？',at:at-100}
    db.capture('other','earlier',[earlier],at+1500)
    db.capture('reader','elsewhere',[{...earlier,id:'elsewhere',spaceId:'b'}],at+2000)
    assert.deepEqual(db.pending('reader').map(s=>s.id),['elsewhere'])
    db.capture('reader','earlier',[earlier],at+2500)
    assert.equal(db.pending('reader')[0].id,'child')
    assert.equal(db.extractionProgress(child).generation,1)
    assert.deepEqual(db.contextSources('reader',child).map(s=>s.id),['earlier'])
  } finally { db.close() }
})
