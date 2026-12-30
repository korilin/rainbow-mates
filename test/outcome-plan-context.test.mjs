import assert from 'node:assert/strict'
import test from 'node:test'
import { CompanionCore } from '../partner-server/companion/core.mjs'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { judgeEvidence } from '../partner-server/memory/query-evidence.mjs'

const owner='dragon', zone='Asia/Shanghai', now=Date.parse('2026-12-03T10:00:00+08:00')
const friday={op:'weekday',isoDay:5,weekOffset:0}

function ledger(t) {
  const core = new CompanionCore({filename:':memory:',clock:()=>now})
  const db = new MemoryDatabase(':memory:',core.db)
  t.after(()=>{db.close();core.close()})
  core.onObservation=(role,e)=>{
    const source={id:e.id,ref:e.id,at:e.at,timezone:e.timeZone,speaker:e.actorId,body:e.text,spaceId:e.spaceId,
      kind:e.outcome?.domain ?? 'user',replyTo:e.replyToId,scope:e.outcome ? e.spaceId : '',receiptStatus:e.outcome?.status}
    db.capture(role,e.id,[source],now)
  }

  function write(id,body,{receiptStatus,slot='result',value='上线',prior,time,report,previous}={}) {
    const scope=receiptStatus ? 'release-machine' : ''
    core.observe({id,kind:receiptStatus ? 'outcome' : 'message',actorId:receiptStatus ? 'system' : 'human:fish',
      visibility:receiptStatus ? 'direct' : 'group',observerIds:[owner],spaceId:scope || 'A',text:body,at:now,
      timeZone:zone,replyToId:prior,outcome:receiptStatus && {domain:'tool',actorId:owner,status:receiptStatus,
        evidenceId:id,choiceEventId:'deploy'}})
    const sources=db.pending(owner)
    const context=prior ? [db.get('SELECT * FROM attributed_source WHERE owner=? AND id=?',owner,prior)] : []
    const candidates=previous ? [previous] : []
    const item={
      root:id,body,eventQuote:body,eventIndex:0,kind:time?'plan':'result',factKey:previous?.factKey ?? id,
      op:previous?'revise':'add',targets:previous?[{id:previous.id,version:previous.version}]:[],
      subject:'功能A',cardinality:'multiple',scope,aliases:[],importance:9,complexity:1,reason:'核实发布记录',
      evidence:'tool',report,sources:[id,...context.map(c=>c.id)],
      slots:[
        {slot:'object',value:'功能A',source:prior ?? id,quote:'功能A',derivation:prior?'context':'direct'},
        {slot,value,quote:value,source:id,derivation:'direct'}
      ],
      times:time ? [{role:'target_time',source:id,quote:time.text,derivation:'direct',...time}] : []
    }
    const ops=parseProposal(JSON.stringify({operations:[item]}),{roleId:owner,now,sources,context,candidates,
      targetSources:db.candidateSources(owner,candidates)})
    db.commit(owner,sources,ops,now)
    const row=db.recent(owner,now).find(r=>r.fact_key===item.factKey)
    return db.describe(row,now,scope)
  }

  function witness(id,text) {
    core.observe({id,text,kind:'message',visibility:'group',actorId:'user',observerIds:[owner],spaceId:'A',at:now,timeZone:zone})
    db.commit(owner,db.pending(owner),[],now)
  }
  return {core,db,write,witness}
}

function judge(row,want,sourceId,quote,extra={}) {
  const plan=queryPlan('功能A上线了吗？',{queryAt:now,timeZone:zone,interpretation:{want,cues:[{slot:'object',values:['功能A']}]}})
  return judgeEvidence([row],[{id:row.id,version:row.version,status:'supported',evidence:[{sourceId,quote}],...extra}],plan)[0].answerEvidence.status
}

test('reported intent, a self-report and a verified execution are separate propositions in the actual ledger',t=>{
  const {db,write,witness}=ledger(t)
  witness('context','功能A的排期呢？')
  const initial=write('plan','计划周五上线',{slot:'action',prior:'context',time:{text:'周五',expr:friday}})
  assert.equal(judge(initial,'date','plan','周五'),'supported')
  assert.equal(judge(initial,'outcome','plan','上线'),'context')
  assert.equal(judge(initial,'date','plan','上线'),'unknown')
  assert.equal(initial.times.find(t=>t.role==='target_time').startMs,Date.parse('2026-12-04T00:00:00+08:00'))
  assert.deepEqual(initial.sources.map(s=>s.id),['context','plan'])
  const revised=write('revise','功能A改到下周五上线',{slot:'action',time:{text:'下周五',expr:{...friday,weekOffset:1}},previous:initial})
  assert.equal(revised.times.find(t=>t.role==='target_time').startMs,Date.parse('2026-12-11T00:00:00+08:00'))
  assert.equal(judge(revised,'date','revise','下周五',{version:initial.version}),'unknown')
  const rumor=write('rumor','我听说功能A上线了')
  const report=write('report','我完成了功能A上线',{report:{basis:'firsthand_report',quote:'我完成了功能A上线'}})
  assert.equal(rumor.claim.basis,'reported')
  assert.equal(report.claim.basis,'firsthand_report')
  assert.equal(judge(rumor,'outcome','rumor','上线'),'context')
  assert.equal(judge(report,'outcome','report','上线'),'context')
  const actual=write('check','功能A上线失败',{receiptStatus:'failure',value:'失败'})
  assert.equal(actual.claim.basis,'verified_receipt')
  assert.equal(actual.claim.receiptStatus,'failure')
  assert.equal(judge(actual,'outcome','check','失败'),'supported')
  assert.equal(judge(actual,'outcome','check','功能A'),'context')
  assert.equal(judge(actual,'outcome','report','失败'),'unknown')
  assert.equal(judge(actual,'outcome','check','成功'),'unknown')
  const allowed=db.disclosableVersions(owner,row=>row.sources.every(source=>source.id!=='check'))
  assert.equal(db.describe(db.row(owner,actual.id),now,'',undefined,allowed),null)
  assert.ok(db.describe(db.row(owner,actual.id),now,''))
})
