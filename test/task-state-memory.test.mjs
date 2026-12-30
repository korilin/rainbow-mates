import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { taskObservationText } from '../partner-server/memory/task-state.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const owner='鱼'
const now=Date.parse('2026-12-04T17:47:00Z')
const task='核对功能 A 排期'
const scope='task:'+'a'.repeat(64)
const attemptId='0a817738-a52f-4b77-ba9a-9051fc477877'
const choiceEventId='b'.repeat(64)
const observation=(status, extra={}) => ({task,status,version:3,attemptId,choiceEventId,...extra})
function source(id, status, extra={}) {
  return {id,ref:id,speaker:'system',kind:'task_state',scope,spaceId:scope,spaceName:task,
    at:now,timezone:'Asia/Shanghai',body:taskObservationText(observation(status)),...extra}
}
function memoryFor(t) {
  const directory=mkdtempSync(join(tmpdir(),'task-observation-'))
  const filename=join(directory,'memory.sqlite')
  const open=()=>new RoleMemory({filename,tickMs:0,clock:()=>now,encoder:{async encode(){throw Error('offline')},close(){}}})
  t.after(()=>rmSync(directory,{recursive:true,force:true}))
  return open
}

test('执行器状态在捕获事务写入、有原文证据，真实结果限于执行回执',async t=>{
  const mem=memoryFor(t)()
  try {
    const db=mem.database
    const checkpoint={schemaVersion:2,version:1,revision:3,attemptId,at:now,outcome:'unverified',goal:'内部检查',
      result:'private checkpoint '.repeat(2400),effects:[{action:'secret',status:'confirmed'}]}
    const full=observation('unverified',{checkpoint,error:null})
    const bounded=taskObservationText(full)
    assert.ok(bounded.length<=16000 && JSON.stringify(full).length>16000)
    const json=JSON.parse(bounded)
    assert.equal(json.status,'unverified')
    assert.equal(json.checkpointExcerpt,true)
    assert.equal(json.checkpoint.attemptId,attemptId)
    assert.deepEqual(json.checkpoint.effects,checkpoint.effects)
    assert.equal(json.checkpoint.result,undefined)
    assert.deepEqual(JSON.parse(taskObservationText(observation('running'))),observation('running'))
    const error='\n故障🚧'.repeat(16000)
    for (const included of [undefined,null,checkpoint]) {
      const text=taskObservationText(observation('error',{checkpoint:included,error}))
      const event=JSON.parse(text)
      assert.ok(text.length<=16000)
      assert.ok(event.error && error.startsWith(event.error) && event.error.isWellFormed())
      assert.equal(event.errorExcerpt,true)
      assert.equal(event.attemptId,attemptId)
      assert.equal(event.choiceEventId,choiceEventId)
      if (included) assert.equal(event.checkpoint.attemptId,attemptId)
    }
    for (const status of ['queued','running','unverified','interrupted','superseded','stopped','accepted','rejected','done','error']) {
      const outcome=['done','error'].includes(status)
      const item=source(status,status,outcome ? {kind:'task',receiptStatus:status==='done'?'success':'failure'} :
        status==='unverified' ? {body:bounded} : {})
      db.capture(owner,item.id,[item],now)
      db.capture(owner,item.id,[item],now+1)
      assert.deepEqual(db.pending(owner),[])
      const row=db.get('SELECT m.* FROM memory m JOIN event_proposal p ON p.memory_id=m.id JOIN source s ON s.seq=p.root_seq WHERE s.id=?',status)
      const result=db.describe(row,now,scope,undefined,undefined,true)
      assert.equal(result.kind,outcome?'result':'state')
      assert.equal(result.evidence,outcome?'task':'task_state')
      assert.equal(result.claim?.basis,outcome?'verified_receipt':undefined)
      assert.equal(result.claim?.receiptStatus,item.receiptStatus)
      assert.equal(result.report.quote,item.body)
      assert.ok(result.slots.some(s=>s.slot==='status' && s.rawValue===status))
      assert.ok(result.slots.every(s=>s.evidence.every(q=>q.sourceId===item.id && item.body.includes(q.quote))))
      assert.deepEqual(result.times.map(x=>[x.role,x.startMs,x.endMs,x.resolution]),[
        ['occurred_at',now,now+1,'resolved'],['spoken_at',now,now+1,'resolved']])
      assert.doesNotMatch(result.body,/private checkpoint|secret/)
      assert.throws(()=>parseProposal(JSON.stringify({operations:[{op:'score',targets:[{id:result.id,version:1}],reason:'重评',
        sources:[],importance:7,complexity:1}]}),{sources:[],candidates:[result],now,organizing:true}))
    }
    assert.equal(db.get('SELECT count(*) AS n FROM memory').n,10)
    assert.equal(db.disclosableVersions(owner,row=>row.sources.every(s=>s.id.startsWith('public-'))).size,0)
    assert.throws(()=>db.capture(owner,'bad',[source('bad','done',{kind:'task',receiptStatus:'failure'})],now),/回执/)
    assert.equal(db.get("SELECT id FROM source WHERE id='bad'"),undefined)
    const truncated=JSON.stringify(full).slice(0,16000)
    assert.throws(()=>db.capture(owner,'truncated',[source('truncated','running',{body:truncated})],now),/完整状态字段/)
    const row=db.describe(db.recent(owner,now)[0],now,scope)
    assert.throws(()=>parseProposal(JSON.stringify({operations:[{op:'forget',targets:[{id:row.id,version:row.version}],
      reason:'忘掉这次状态',sources:[]}]}),{sources:[],candidates:[row],now,organizing:true}))
    db.forget(owner,row.id,row.version,now)
    db.capture(owner,'replay',[source(row.sources[0].id,'queued')],now)
    assert.equal(db.get('SELECT body FROM source WHERE id=?',row.sources[0].id).body,null)
  } finally {mem.close()}
})

test('任务状态在捕获时入账，重启后从报告与聊天的实际处理水位继续',async t=>{
  const open=memoryFor(t)
  const statusText=taskObservationText(observation('unverified',{checkpoint:{result:'原始报告'}}))
  const states=[source('started','running'),source('submitted','unverified',{body:statusText})]
  const report=source('public-report','running',{speaker:'fish',kind:'role',scope:'',spaceId:'group-a',spaceName:'群 A',body:'我已提交这次排期的核对报告。'})
  const question={...report,id:'ordinary',ref:'ordinary',speaker:'user',kind:'user',body:'计划周五上线。'}
  let mem=open()
  const seen=[]
  let fail=true
  const configure=()=>mem.configure({resolveRole:async()=>({role:{id:'fish',name:owner},run:async({prompt})=>{
    const line=prompt.split('\n').find(s=>s.startsWith('本条经历：'))
    const [root]=JSON.parse(line.slice('本条经历：'.length))
    seen.push(root.id)
    if (fail && root.id===question.id) return {text:'broken'}
    return {text:JSON.stringify({operations:[{op:'add',targets:[],reason:'保存原话',root:root.id,sources:[root.id],
      eventIndex:0,eventQuote:root.body,kind:'experience',factKey:'公开报告',scope:'',subject:'self',cardinality:'multiple',
      importance:6,complexity:1,evidence:'unverified',aliases:[],body:root.body,slots:[],times:[]}]})}
  }})})
  try {
    for (const state of states) assert.equal(mem.capture(owner,state.id,[state]),true)
    assert.equal(mem.database.get('SELECT count(*) AS n FROM memory').n,2)
    assert.deepEqual(mem.database.pending(owner),[])
    assert.equal(mem.capture(owner,'chat',[report,question]),true)
    mem.close()
    mem=open()
    configure()
    const db=mem.database
    assert.deepEqual(db.pending(owner).map(r=>r.id),[report.id,question.id])
    const earlier=db.get("SELECT m.* FROM memory m JOIN event_proposal p ON p.memory_id=m.id JOIN source s ON s.seq=p.root_seq WHERE s.id='submitted'")
    assert.equal(db.passagesFor(owner,earlier.id,earlier.version)[0].body,statusText)
    await mem.drain(owner)
    assert.deepEqual(seen,[report.id,question.id,question.id])
    assert.deepEqual(db.pending(owner).map(r=>r.id),[question.id])
    const checkpoint=db.state(owner)
    assert.equal(checkpoint.watermark,db.get('SELECT seq FROM source WHERE id=?',report.id).seq)
    assert.equal(checkpoint.attempts,1)
    assert.ok(checkpoint.error)
    const saved=db.get("SELECT m.* FROM memory m JOIN event_proposal p ON p.memory_id=m.id JOIN source s ON s.seq=p.root_seq WHERE s.id='public-report'")
    assert.equal(db.passagesFor(owner,saved.id,saved.version)[0].body,report.body)
    const publicVersions=db.disclosableVersions(owner,row=>row.sources.every(s=>s.id===report.id))
    assert.deepEqual([...publicVersions],[saved.id+'/1'])
    await mem.reindexing

    mem.close()
    mem=open()
    configure()
    assert.equal(mem.database.state(owner).watermark,checkpoint.watermark)
    assert.equal(mem.database.state(owner).retry_at,checkpoint.retry_at)
    await mem.drain(owner)
    assert.deepEqual(seen,[report.id,question.id,question.id])
    fail=false
    mem.clock=()=>checkpoint.retry_at
    await mem.drain(owner)
    assert.deepEqual(seen,[report.id,question.id,question.id,question.id])
    assert.deepEqual(mem.database.pending(owner),[])
    assert.equal(mem.database.state(owner).watermark,mem.database.get('SELECT seq FROM source WHERE id=?',question.id).seq)
    assert.equal(mem.database.state(owner).error,null)
    await mem.reindexing
  } finally {mem.close()}
})
