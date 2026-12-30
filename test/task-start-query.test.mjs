import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { judgeEvidence } from '../partner-server/memory/query-evidence.mjs'

test('本人按任务名称查询实际开工时间，只采信对应执行器的 running 时间戳', async t => {
  const dir = mkdtempSync(join(tmpdir(),'rainbow-start-query-'))
  const title = '核对功能 A 排期'
  const query = title + '这项任务什么时候开始执行的？'
  const at = Date.parse('2026-12-05T15:41:22.349+08:00')
  const owner = 'fish', scope = 'task:' + 'a'.repeat(64)
  const otherScope = 'task:' + 'b'.repeat(64)
  const memory = new RoleMemory({filename:join(dir,'memory.sqlite'),tickMs:0,clock:()=>at+60_000,
    encoder:{async encode(){throw new Error('offline')},close(){}}})
  t.after(()=>{memory.close(); rmSync(dir,{recursive:true,force:true})})
  const db = memory.database
  function transition(id, task, status, when, taskScope = scope, version = 1, attemptId) {
    db.capture(owner,id,[{id,ref:id,kind:'task_state',speaker:'system',spaceName:task,spaceId:taskScope,scope:taskScope,
      body:JSON.stringify({task,status,version,attemptId}),at:when,timezone:'Asia/Shanghai'}],at+60_000)
  }
  transition('queued',title,'queued',at-10_000)
  transition('running',title,'running',at,scope,1,'attempt-one')
  transition('revision-pending',title,'running',at+10_000,scope,2)
  transition('second-attempt',title,'running',at+30_000,scope,2,'attempt-two')
  transition('different-task','复盘功能 A 排期','running',at-20_000,otherScope,1,'attempt-three')
  for (const [kind,body] of [['plan',title+'这项任务计划12月1日开始执行。'],['result','功能 A 在12月1日实际上线。'],
    ['state',title+'：任务 running，12月1日开工。']]) {
    db.capture(owner,kind,[{id:kind,ref:kind,kind:'user',speaker:'user',spaceId:'room',body,at,timezone:'Asia/Shanghai'}],at)
    const sources = db.pending(owner)
    const object = kind === 'result' ? '功能 A' : title
    const slots = [{slot:'object',value:object,source:kind,quote:object,derivation:'direct'}]
    if (kind === 'state') slots.push({slot:'status',value:'running',source:kind,quote:'running',derivation:'direct'})
    const op = {op:'add',targets:[],root:kind,sources:[kind],kind,eventIndex:0,eventQuote:body,body,factKey:kind,
      subject:'self',scope:'',cardinality:'multiple',evidence:'unverified',importance:7,complexity:1,reason:'保留记录',aliases:[],slots,
      times:[{role:kind==='plan'?'target_time':'occurred_at',text:'12月1日',source:kind,quote:'12月1日',expr:{op:'absolute',date:'2026-12-01'},derivation:'direct'}]}
    db.commit(owner,sources,parseProposal(JSON.stringify({operations:[op]}),{sources,context:[],candidates:[],now:at,organizing:false}),at)
  }
  const interpretation={want:'date',cues:[{slot:'object',values:[title]},{slot:'status',values:['running']}]}
  const options={interpretation,queryAt:at+60_000,localOnly:true,resultBudget:100000}
  const {results,plan}=await memory.searchForTurn(owner,query,options)
  const row=results.find(r=>r.sources[0].id==='running')
  assert.ok(row)
  const occurrence=row.times.find(t=>t.role==='occurred_at')
  assert.equal(occurrence.startMs,at)
  assert.equal(occurrence.endMs,at+1)
  const proof={id:row.id,version:row.version,status:'supported',evidence:[{sourceId:'running',quote:occurrence.rawText}]}
  assert.equal(judgeEvidence([row],[proof],plan)[0].answerEvidence.status,'supported')
  proof.evidence[0].sourceId='state'
  assert.equal(judgeEvidence([row],[proof],plan)[0].answerEvidence.status,'unknown')
  assert.deepEqual((await memory.searchForTurn('another-role',query,options)).results,[])
  const other=await memory.searchForTurn(owner,query,{...options,allowRow:r=>r.sources.every(s=>s.id!=='running')})
  assert.ok(!other.results.some(r=>r.id===row.id))
})
