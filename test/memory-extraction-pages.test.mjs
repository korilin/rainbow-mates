import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { extractionPage } from '../partner-server/memory/event.mjs'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { createPartnerServer } from '../partner-server/server.mjs'
import { drafting, planning, modelPlan, optionsReply } from '../test-support/brain-model.mjs'

const section=(prompt,prefix)=>JSON.parse(prompt.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length))
async function callTool(url,name,args) {
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})})
  return (await response.json()).result
}
function publication(root,quote,object,index,occurrence) {
  const field=(slot,value)=>({slot,value,quote:value,source:root.id,derivation:'direct'})
  return {op:'add',targets:[],root:root.id,eventIndex:index,eventQuote:quote,eventOccurrence:occurrence,
    sources:[root.id],reason:'明确的上线日期',subject:object,factKey:'上线日期',scope:'',cardinality:'multiple',
    body:quote,kind:'plan',evidence:'unverified',aliases:[],importance:8,complexity:1,
    slots:[field('object',object),field('action','上线')],
    times:[{role:'target_time',text:'周五',source:root.id,quote:'周五',derivation:'direct',direction:'future'}]}
}

test('a 64k delivery resumes from its committed page after restart and answers the last plan on another client', {timeout:30_000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'published-pages-'))
  const start=Date.parse('2026-12-03T12:00:00+08:00'),epoch=Date.now(),clock=()=>start+Date.now()-epoch
  const apiKey='paged-delivery',question='功能 Z99 什么时候上线？'
  const clause=id=>'功能 '+id+' 计划周五上线'
  const first=Array.from({length:36},(_,i)=>clause('A'+String(i).padStart(2,'0'))).join('、')
  // The same phrase occurs at two distinct positions inside the input.
  const repeated=clause('A04'), middle=first+'、'+repeated+'。'
  const endText=clause('Z99')+'。'
  const total=64000
  const body=middle+'填'.repeat(total-middle.length-endText.length)+endText
  const pages=[]
  let server,interrupt=true,waiting=false,lastEvidence
  async function run({prompt,signal,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [root]=section(prompt,'本条经历：')
      if (!root || root.body===question) return {text:'{"operations":[]}'}
      const page=section(prompt,'本段范围：')
      pages.push(page.start)
      if (interrupt && page.start>0) {
        waiting=true
        await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
      }
      if (page.start===0) {
        const rpc=await callTool(memoryUrl,'memory_source_read',{start:64000-endText.length})
        assert.deepEqual(JSON.parse(rpc.content[0].text),{...root,start:64000-endText.length,body:endText,total})
      }
      const matches=[...(root.body+page.after).matchAll(/(功能 [AZ]\d\d) 计划周五上线/gu)].filter(m=>m.index<root.body.length)
      const seen=new Map()
      const ops=matches.slice(0,8).map(([quote,object],index)=>{
        const occurrence=(seen.get(quote) ?? 0)+1
        seen.set(quote,occurrence)
        return publication(root,quote,object,index,occurrence)
      })
      // Supplying a full page is sufficient to continue even without more:true.
      return {text:JSON.stringify({operations:ops})}
    }
    return {text:'{}'}
  }
  // Keep extraction and response generation as separate simulated model calls.
  async function model(options) {
    const {prompt,memoryUrl}=options
    if (!planning(prompt) && !drafting(prompt)) return run(options)
    const line=prompt.split('\n').find(line=>line.startsWith('{"members":'))
    const {event}=JSON.parse(line)
    if (planning(prompt)) return modelPlan(prompt,event.text===question?'speak':'listen')
    if (event.text!==question) return optionsReply([])
    assert.equal((await callTool(memoryUrl,'memory_source_read',{start:0})).isError,true)
    const rpc=await callTool(memoryUrl,'memory_search',{query:question})
    const supported=JSON.parse(rpc.content[0].text).memories.filter(r=>r.answerEvidence.status==='supported')
    assert.equal(supported.length,1)
    lastEvidence=supported[0]
    return optionsReply([{kind:'speak',audience:'user',factId:'answer'}])
  }
  async function open() {
    server=createPartnerServer({apiKey,serviceOptions:{dataDirectory:directory,modelDirectory:join(directory,'absent'),clock,
      createMemory:opts=>new RoleMemory({...opts,waitMs:40,tickMs:40}),
      locate:()=>'/test/runtime',readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run:model}})
    server.http.listen(0,'127.0.0.1');await once(server.http,'listening')
  }
  async function stop() {
    if (!server) return
    const {http}=server
    server=null
    await new Promise(resolve=>http.close(resolve))
  }
  t.after(async()=>{await stop();await rm(directory,{recursive:true,force:true})})
  const api=async(path,payload,key=apiKey)=>{
    const response=await fetch('http://127.0.0.1:'+server.http.address().port+path,{method:payload?'POST':'GET',
      headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},...(payload && {body:JSON.stringify(payload)})})
    const result=await response.json()
    assert.ok(response.ok,JSON.stringify(result));return result
  }
  async function until(check) {
    const end=Date.now()+10000
    while(Date.now()<end) {const v=await check();if(v) return v;await delay(12)}
    assert.fail('missing expected state: '+JSON.stringify({pages,status:server?.service.memory.status()}))
  }
  await open()
  server.service.saveRole('fish',{name:'小鱼',type:'codex',model:'fixture'})
  const bind=async(clientId,visibility)=>(await api('/v2/channels',{clientId,spaceId:clientId,actorId:'user',members:['fish'],
    visibility,disclosure:'participants',template:'按需要回答。',timeZone:'Asia/Shanghai'})).credential
  const group=await bind('meeting','group'),pet=await bind('pet','direct')
  const message={id:'big',text:body}
  await api('/v2/messages',message,group)
  await until(()=>waiting)
  const db=server.service.memory.database
  const raw=db.get('SELECT * FROM source WHERE length(body)=64000')
  const progress=db.extractionProgress(raw)
  assert.equal(raw.consumed,0)
  assert.equal(db.get('SELECT count(*) AS n FROM extraction_anchor WHERE source_seq=?',raw.seq).n,8)
  assert.equal(progress.cursor,body.indexOf(clause('A07'))+clause('A07').length)
  await api('/v2/messages',{id:'question',text:question},pet)
  await until(async()=>(await api('/v2/outputs',null,pet)).outputs.some(o=>o.type==='recalling'))
  assert.equal(lastEvidence,undefined)
  await stop()
  interrupt=false
  await open()
  await api('/v2/messages',message,group)
  const reply=await until(async()=>(await api('/v2/outputs',null,pet)).outputs.find(o=>o.replyToId==='question' && o.actorId==='fish'))
  assert.match(reply.text,/12月4日|2026-12-04/u)
  const after=server.service.memory.database
  assert.equal(after.get('SELECT consumed FROM source WHERE seq=?',raw.seq).consumed,1)
  assert.equal(after.extractionProgress(raw).cursor,64000)
  assert.equal(pages.filter(n=>n===0).length,1)
  assert.equal(after.get('SELECT count(*) AS n FROM event_proposal WHERE root_seq=?',raw.seq).n,38)
  assert.ok(lastEvidence.times.some(d=>d.role==='target_time' && d.startMs===Date.parse('2026-12-04T00:00:00+08:00')))
  assert.equal(after.get('SELECT COUNT(*) AS n FROM source WHERE length(body)=64000').n,1)
})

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
