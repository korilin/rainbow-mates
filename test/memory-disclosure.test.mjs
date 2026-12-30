import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { permittedRecall } from '../partner-server/companion/deliberation.mjs'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const role='dragon', zone='Asia/Shanghai'
const at=Date.parse('2026-12-04T12:00:00+08:00')
const group={spaceId:'group',visibility:'group',observerIds:[role],humanIds:['human:alice','human:bob'],disclosure:'public'}
const restricted={...group,humanIds:['human:alice'],disclosure:'participants'}
const privateChat={spaceId:'private',visibility:'direct',observerIds:[role],humanIds:['human:alice'],directPeerId:'human:alice'}

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'rainbow-memory-audience-'))
  const core=new CompanionCore({filename:join(dir,'social.db'),clock:()=>at})
  const memory=new RoleMemory({filename:join(dir,'memory.db'),tickMs:0,clock:()=>at,
    encoder:{encode:async()=>{throw new Error('offline')},close(){}}})
  t.after(()=>{memory.close();core.close();rmSync(dir,{recursive:true,force:true})})
  function source(id,text,scene,when) {
    const event={...scene,id,kind:'message',timeZone:zone,actorId:'human:alice',actorName:'小爱',at:when,text}
    core.observe(event)
    const record={id:'message:'+id,ref:'message:'+id,kind:'user',speaker:event.actorId,speakerName:event.actorName,
      body:text,at:when,receivedAt:when,timezone:zone,scope:'',spaceId:scene.spaceId,spaceName:scene.spaceId}
    memory.capture(role,id,[record])
    return record
  }
  function budget(id,amount,scene,when,evidence='unverified',target) {
    const text='项目预算为'+amount+'。'
    const record=source(id,text,scene,when)
    const operation={op:target?'correct':'add',targets:target?[{id:target.id,version:target.version}]:[],reason:'预算约定',root:record.id,sources:[record.id],eventIndex:0,eventQuote:text,
      factKey:'project-budget',subject:'human:alice',scope:'',kind:'state',body:text,cardinality:'single',aliases:[],importance:8,complexity:1,
      validUntil:null,evidence,quote:text,slots:[['object','项目预算'],['amount',amount]].map(([slot,value])=>({slot,value,source:record.id,quote:value,derivation:'direct'})),times:[]}
    const pending=memory.database.pending(role)
    const ops=parseProposal(JSON.stringify({operations:[operation]}),{sources:pending,context:[],candidates:target?[target]:[],roleId:role,now:at})
    memory.database.commit(role,pending,ops,at)
  }
  function allow(scene) {
    return row=>permittedRecall(core,role,scene,row)
  }
  return {core,memory,budget,source,allow}
}

test('a group query and the public MCP grant cannot derive a contradiction or direct evidence from private sources',async t=>{
  const {memory,budget,allow,source}=fixture(t)
  const opts={spaceId:'group',timeZone:zone,queryAt:at,refine:true,allowRow:allow(group)}
  const question='项目预算是多少？'
  budget('public','20万',group,at-3000)
  const before=await memory.searchForTurn(role,question,opts)
  assert.ok(before.results.some(row=>row.body.includes('20万')))
  budget('narrow','30万',restricted,at-2000)
  budget('secret','40万',privateChat,at-1000,'user')
  const personal=await memory.searchForTurn(role,question,{...opts,allowRow:undefined})
  const publicInPrivate=personal.results.find(row=>row.body.includes('20万'))
  assert.ok(publicInPrivate.reasons.includes('conflicting_evidence'))
  assert.ok(publicInPrivate.reasons.includes('direct_evidence_available'))

  const calls=[]
  memory.configure({resolveRole:async()=>({run:async({prompt})=>{
    calls.push(prompt);return {text:JSON.stringify(prompt.startsWith('逐项核对')?{judgments:[],queries:['项目预算']}:{})}
  }})})
  const after=await memory.searchForTurn(role,question,opts)
  assert.deepEqual(after,before)
  const grant=await memory.toolFor(role,{...opts,sent:new Map(),signal:new AbortController().signal})
  t.after(()=>grant.close())
  const response=await fetch(grant.url,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:question}}})})
  const rpc=await response.json()
  assert.ok(!rpc.result.isError)
  assert.deepEqual(JSON.parse(rpc.result.content[0].text).memories,JSON.parse(JSON.stringify(before.results.map(r=>({...r,answerEvidence:{status:'candidate',evidence:[]}})))))
  await memory.searchForTurn(role,'项目预算需要哪一张新的核准凭证？',opts)
  assert.ok(calls.some(prompt=>prompt.startsWith('分析问题')))
  assert.ok(calls.some(prompt=>prompt.startsWith('逐项核对')))
  assert.doesNotMatch(JSON.stringify(calls),/30万|40万|conflicting_evidence|direct_evidence_available|message:narrow|message:secret/)
  // Hidden raw sources in the same room neither consume context slots nor block an audience-bound read.
  source('private-backlog','内部审批代号',restricted,at-500)
  source('asking',question,group,at)
  const scoped=await memory.searchForTurn(role,question,{...opts,beforeSourceId:'message:asking',requireFresh:true})
  assert.equal(scoped.pendingBeforeQuery,undefined)
  assert.doesNotMatch(JSON.stringify(scoped)+JSON.stringify(calls),/内部审批代号/)
})

test('an authorized historical citation retains its own time without revealing a private correction timestamp',async t=>{
  const {memory,budget,allow}=fixture(t)
  const first=at-3*86400_000
  budget('announcement','20万',group,first)
  const db=memory.database
  const old=db.describe(db.recent(role,at)[0],at,'')
  budget('subsequent','30万',privateChat,at-1000,'user',old)
  const query='12月1日当时项目预算是多少？'
  const publicResult=await memory.searchForTurn(role,query,{spaceId:'group',timeZone:zone,queryAt:at,interpretation:{restrict:[{field:'asOf',quote:'12月1日',expr:{op:'absolute',date:'2026-12-01'}}]},allowRow:allow(group)})
  const personal=await memory.searchForTurn(role,query,{spaceId:'group',timeZone:zone,queryAt:at,interpretation:{restrict:[{field:'asOf',quote:'12月1日',expr:{op:'absolute',date:'2026-12-01'}}]}})
  const shared=publicResult.results.find(row=>row.id===old.id)
  assert.equal(shared.version,1)
  assert.equal(shared.knownFrom,first)
  assert.equal(shared.sources[0].at,first)
  assert.equal(shared.knownUntil,null)
  assert.equal(personal.results.find(row=>row.id===old.id).knownUntil,at-1000)
})
