import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { drafting, modelPlan, optionsReply, planning } from '../test-support/brain-model.mjs'

const topic='功能 A 怎么排期？'
const release='    🚀计划周五上线。\n'
const preference='  功能 B，我喜欢「青色」<v2>。示例标签如下\n<rainbow-action>\n    样式说明\n</rainbow-action>。\n'
const announcement=release+preference
const own='功能 A 的提示音要轻一些。'
const revision='功能 A 改到下周一上线。'

function extract(prompt) {
  const section=prefix=>JSON.parse(prompt.split('\n').find(line=>line.startsWith(prefix)).slice(prefix.length))
  const [root]=section('本条经历：')
  if (root && prompt.includes('本段范围：')) {
    const page=section('本段范围：')
    if (page.start===0) root.body+=page.after
  }
  if (!root || ![announcement,own,revision].includes(root.body)) return []
  const slot=(name,value,source=root)=>({slot:name,value,source:source.id,quote:value,derivation:source===root?'direct':'context'})
  const event=(kind,eventIndex,eventQuote,factKey,fields,target)=>({
    op:target?'revise':'add',targets:target?[{id:target.id,version:target.version}]:[],
    reason:'保留说话人陈述',root:root.id,eventIndex,eventQuote,kind,factKey,
    sources:[...new Set([root.id,...fields.map(f=>f.source)])],subject:'team',scope:'',cardinality:'multiple',
    body:'整理摘要仅供检索 '+factKey,evidence:'unverified',importance:9,complexity:1,aliases:[],slots:fields,times:[]
  })
  if (root.body===announcement) {
    const antecedent=section('该角色已见的上下文：').find(s=>s.id===root.reply_to && s.body===topic)
    assert.ok(antecedent)
    return [event('plan',0,release,'launch-a',[slot('object','功能 A',antecedent),slot('action','上线')]),
      event('preference',1,preference,'color-b',[slot('object','功能 B'),slot('value','青色')])]
  }
  if (root.body===own) return [event('fact',0,own,'sound-a',[slot('object','功能 A'),slot('value','轻一些')])]
  const previous=section('候选旧记忆：').find(row=>row.factKey==='launch-a')
  assert.ok(previous)
  return [event('plan',0,revision,'launch-a',[slot('object','功能 A'),slot('action','上线')],previous)]
}

test('公开答复和 MCP 的原话定位到实际投递的说话人、版本和事件区间', {timeout:30000}, async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rainbow-event-quotation-'))
  const key='test-quote',role='reader'
  const alice='human:alice',bob='human:bob',carol='human:carol'
  const names={[alice]:'小林',[bob]:'大肥鱼',[carol]:'小李'}
  const reads=new Map()
  let now=Date.parse('2026-12-04T12:00:00+08:00')
  async function run({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:JSON.stringify({operations:extract(prompt)})}
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=event.text?.includes('原话')
    if (planning(prompt)) return modelPlan(prompt,ask?'speak':'listen')
    if (!ask) return optionsReply([])
    const rpc=await (await fetch(memoryUrl,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:event.text}}})})).json()
    assert.ok(!rpc.result.isError,JSON.stringify(rpc))
    const guide=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"self":'))).recall.memories
    reads.set(event.text,{mcp:JSON.parse(rpc.result.content[0].text).memories,guide})
    return optionsReply([{kind:'speak',factId:'answer'}])
  }
  const {http,service}=createPartnerServer({apiKey:key,serviceOptions:{inferenceLimits:{day:2000,month:4000,role:1000,wake:100,background:500,event:100},dataDirectory:directory,clock:()=>now,
    modelDirectory:join(directory,'offline-model'),locate:()=>'/fixture/runtime',
    readCatalog:async()=>({models:[{id:'fixture',label:'fixture',efforts:[]}]}),run}})
  http.listen(0,'127.0.0.1')
  await once(http,'listening')
  t.after(async()=>{await new Promise(resolve=>http.close(resolve));await rm(directory,{recursive:true,force:true})})
  const api=async(path,credential,body)=>{
    const res=await fetch('http://127.0.0.1:'+http.address().port+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+credential,'Content-Type':'application/json'},body:body && JSON.stringify(body)})
    const response=await res.json()
    assert.ok(res.ok,JSON.stringify(response))
    return response
  }
  const bind=async(actor,group)=>(await api('/v2/channels',key,{clientId:group?'desktop':'pet',spaceId:group?'studio':actor,
    visibility:group?'group':'direct',actorId:actor,actorName:names[actor],humanIds:group?[alice,bob]:[actor],
    disclosure:'participants',members:[role],timeZone:'Asia/Shanghai',template:'自行判断是否发言。'})).credential
  const send=async(credential,id,text,replyToId)=>{
    now++
    await api('/v2/messages',credential,{id,text,replyToId})
    for (let i=0;i<300;i++) {
      const {outputs}=await api('/v2/outputs',credential)
      const issue=outputs.find(o=>o.type==='issue' && o.messageId===id)
      assert.ok(!issue,issue?.error)
      if (outputs.some(o=>o.type==='received' && o.messageId===id && o.roleId===role))
        return outputs.find(o=>o.type==='message' && o.actorId===role && o.replyToId===id)?.text
      await delay(12)
    }
    assert.fail('未收到角色的处理回执 '+id+' '+JSON.stringify(service.memory.status()))
  }
  service.saveRole(role,{name:'小龙',model:'fixture',type:'codex'})
  const room=await bind(alice,true),other=await bind(bob,true),pet=await bind(alice,false)
  const db=service.memory.database,owner=service.owner(role)
  const check=async(credential,id,question,actor,original,version,replyToId)=>{
    const answer=await send(credential,id,question,replyToId)
    const {guide,mcp}=reads.get(question)
    assert.deepEqual(guide,mcp)
    assert.equal(answer,'「'+names[actor]+'」当时说过「'+original+'」'+(/[。！？!?]$/u.test(original)?'':'。'))
    const rows=mcp.filter(row=>row.answerEvidence.status==='supported')
    assert.equal(rows.length,1)
    const [row]=rows
    assert.equal(row.version,version)
    const {sourceId,sourceKind,speakerId,speakerName,start,end,quote}=row.report
    assert.deepEqual([sourceKind,speakerId,speakerName,quote],['user',actor,names[actor],original])
    assert.deepEqual(row.answerEvidence.answers,[{field:'report',value:original,sources:[row.report]}])
    const saved=db.get(`SELECT s.id,s.body,p.start_offset,p.end_offset FROM event_passage p JOIN source s ON s.seq=p.source_seq
      WHERE s.owner=? AND p.memory_id=? AND p.version=?`,owner,row.id,version)
    assert.deepEqual([saved.id,saved.start_offset,saved.end_offset,saved.body.slice(start,end)],[sourceId,start,end,original])
    return row
  }
  await send(room,'topic',topic)
  await send(other,'announcement',announcement,'topic')
  await send(room,'mine',own)
  const a=await check(pet,'ask1','大肥鱼关于功能 A 的原话是什么？',bob,release,1)
  const b=await check(pet,'ask2','关于功能 B，当时的原话是什么？',bob,preference,1)
  assert.notEqual(a.id,b.id)
  assert.equal(a.report.sourceId,b.report.sourceId)
  assert.equal(b.report.start,release.length)
  assert.equal(service.companion.one('SELECT count(*) AS n FROM channel_task').n,0)
  await check(pet,'ask3','功能 A，我的原话是什么？',alice,own,1)
  await send(other,'revision',revision)
  const current=await check(pet,'ask4','大肥鱼关于功能 A 的原话是什么？',bob,revision,2)
  assert.equal(current.id,a.id)
  const archived=await check(room,'cited','功能 A 的原话是什么？',bob,release,1,'announcement')
  assert.equal(archived.id,a.id)
  assert.equal(await send(room,'raw-question','功能 A 的原话是什么？','topic'),'「小林」当时说过「'+topic+'」')
  for (const [credential,id,question,cited] of [[room,'mismatch','功能 B 的原话是什么？','revision'],
    [await bind(carol,false),'outsider','关于功能 A，当时的原话是什么？']]) {
    assert.match(await send(credential,id,question,cited),/没有足以确认/u)
    const {mcp,guide}=reads.get(question)
    assert.deepEqual(mcp,guide)
    assert.ok(!mcp.some(row=>row.answerEvidence.status==='supported'))
    if (id==='outsider') assert.deepEqual(mcp,[])
  }
  // An older record can have an object, a summary and source links without a located passage.
  db.run('DELETE FROM event_passage WHERE memory_id=? AND version=?',b.id,b.version)
  const question='关于功能 B，当时的原话是什么？'
  assert.match(await send(pet,'missing-span',question),/没有足以确认/u)
  const incomplete=reads.get(question).mcp.find(row=>row.id===b.id)
  assert.equal(incomplete.report,undefined)
  assert.deepEqual(incomplete.answerEvidence.answers,[])
  const plan=queryPlan(question,{queryAt:now,timeZone:'Asia/Shanghai'})
  const judgment={id:b.id,version:b.version,status:'supported',evidence:[{field:'report',sourceId:b.report.sourceId,quote:'功能 B'}]}
  assert.equal(verifiedJudgment(judgment,incomplete,plan,[]),null)
})
