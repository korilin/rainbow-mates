import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const start=Date.parse('2026-12-03T15:00:00+08:00')
const zone='Asia/Shanghai',owner='reader'
const source=(id,speaker,body,extra={})=>({id,ref:id,speaker,speakerName:speaker,body,
  kind:speaker==='reader'?'role':'user',at:start,spaceId:'group',spaceName:'群',timezone:zone,...extra})
const initial=source('schedule','fish','松木计划周五上线。')
function proposal(root,extra={}) {
  const clause=root.body
  const action=clause.includes('验收')?'验收':'上线'
  const date=clause.includes('周一')?'周一':'周五'
  const slots=[['object','松木'],['action',action]].filter(([,term])=>clause.includes(term)).map(([slot,value])=>({
    slot,value,source:root.id,quote:value,derivation:'direct'}))
  return {op:'add',targets:[],root:root.id,sources:[root.id],eventIndex:0,eventQuote:clause,reason:'排期陈述',
    kind:'plan',body:clause,subject:'project',factKey:'上线日期',scope:'',cardinality:'multiple',
    importance:8,complexity:1,evidence:'unverified',aliases:[],slots,times:clause.includes(date)?
      [{role:'target_time',text:date,quote:date,source:root.id,derivation:'direct',direction:'future'}]:[],...extra}
}
const target=row=>({id:row.id,version:row.version})
function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'memory-origin-'))
  const mem=new RoleMemory({filename:join(directory,'memory.sqlite'),tickMs:0,clock:()=>start+60000,
    encoder:{async encode(){throw Error('offline')},close(){}}})
  t.after(()=>{mem.close();rmSync(directory,{recursive:true,force:true})})
  const db=mem.database
  const describe=id=>db.describe(db.row(owner,id),start+60000,'')
  const written=id=>{
    const rec=db.get('SELECT p.memory_id FROM event_proposal p JOIN source s ON s.seq=p.root_seq WHERE s.id=? AND s.owner=?',id,owner)
    return rec && describe(rec.memory_id)
  }
  function save(record,targets=[],extra={},publishedRecall) {
    db.capture(owner,record.id,[record],start+60000)
    const [root]=db.pending(owner)
    const operation=proposal(root,{...(targets.length && {op:'revise',targets:targets.map(target)}),...extra})
    const parsed=parseProposal(JSON.stringify({operations:[operation]}),{sources:[root],context:db.contextSources(owner,root),
      targetSources:db.candidateSources(owner,targets),candidates:targets,roleId:owner,now:start+60000,publishedRecall})
    db.commit(owner,[root],parsed,start+60000)
    return written(record.id)
  }
  return {mem,db,save,written,describe}
}

test('跨场合的本人回述、他人异议、原作者的疑问与引述以及独立执行回执都保留原始排期',async t=>{
  const {save,describe}=fixture(t)
  const original=save(initial)
  const plan=()=>describe(original.id)
  const echo=source('relay','reader','按「fish」说的排期，松木计划周五上线。',{spaceId:'private'})
  const independent=save(echo,[plan()],{sources:[initial.id,echo.id],body:'模型混合了两个场合的内容'})
  assert.equal(independent.kind,'experience')
  assert.deepEqual(independent.sources.map(s=>s.id),[echo.id])
  assert.equal(independent.body,echo.body)
  assert.deepEqual(independent.slots.map(f=>f.slot),['action','object','place','speaker'])
  assert.ok(independent.slots.every(f=>f.evidence.every(q=>q.sourceId===echo.id)))
  assert.deepEqual(independent.times.map(t=>t.role),['spoken_at'])
  for (const [id,body] of [['same-relay','据小绿说，松木已经改到周一上线。'],['same-ask','松木改到周一上线吗？']]) {
    const ret=save(source(id,'fish',body),[plan()],{eventQuote:'松木'+body.split('松木')[1].split('上线')[0]+'上线'})
    assert.equal(ret.kind,'experience')
    assert.equal(ret.body,body)
  }
  const disagreed=save(source('new-author','green','松木改到周一上线。'),[plan()])
  assert.notEqual(disagreed.id,original.id)
  assert.equal(disagreed.kind,'plan')
  assert.deepEqual(disagreed.sources.map(s=>s.speaker),['green'])
  assert.equal(disagreed.times.find(f=>f.role==='target_time').rawText,'周一')
  const different=save(source('different-action','fish','松木改到周一验收。'),[plan()])
  assert.notEqual(different.id,original.id)
  const receipt=source('build','executor','编译成功。',{kind:'tool',scope:'workspace',receiptStatus:'success'})
  const checked=save(receipt,[plan()],{kind:'result',scope:'workspace',slots:[
    {slot:'status',value:'成功',quote:'成功',source:'build',derivation:'direct'}]})
  assert.notEqual(checked.id,original.id)
  assert.deepEqual([checked.evidence,checked.claim.basis,checked.claim.receiptStatus],['tool','verified_receipt','success'])
  assert.equal(plan().version,1)
  assert.deepEqual(plan().sources.map(s=>s.id),[initial.id])
})

test('真实写入队列把不合适的修订另记，并正常处理同一发言人后续明确的改期',async t=>{
  const {mem,db,save,written,describe}=fixture(t)
  const original=save(initial)
  const plan=()=>describe(original.id)
  // Drive the actual queued writer with an inappropriate yet otherwise valid revise followed by a real reschedule.
  const later=source('again','reader','按 fish 的排期，松木周五上线。',{spaceId:'private'})
  const next=source('changed','fish','松木改到周一上线。',{at:start+10000})
  for (const row of [later,next]) db.capture(owner,row.id,[row],start+60000)
  mem.configure({resolveRole:async()=>({role:{id:owner,name:owner},run:async({prompt})=>{
    const section=prefix=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(prefix)).slice(prefix.length))
    const [root]=section('本条经历：')
    const candidate=section('候选旧记忆：').find(r=>r.id===original.id)
    assert.ok(candidate)
    return {text:JSON.stringify({operations:[proposal(root,{op:'revise',targets:[target(candidate)]})]})}
  }})})
  await mem.drain(owner)
  assert.equal(db.state(owner).error,null)
  assert.deepEqual(db.pending(owner),[])
  assert.equal(written(later.id).kind,'experience')
  assert.equal(written(next.id).id,original.id)
  assert.equal(plan().version,2)
  assert.deepEqual(plan().sources.map(s=>s.id),[next.id])
  assert.equal(db.passagesFor(owner,original.id,1)[0].body,initial.body)
  await mem.reindexing
})

test('无可证明的原说话人、本人已用记忆的输出以及整理器选择另一人的来源均不能改写记录',t=>{
  const {db,save,describe}=fixture(t)
  const original=save(source('first','reader',initial.body))
  const own=save(source('my-relay','reader','松木改到周一上线。'),[original],{},w=>w.sourceId==='my-relay')
  assert.equal(own.kind,'experience')
  const green=save(source('green','green','松木改到周一上线。'))
  const selected=[original,green]
  const root=db.get('SELECT * FROM attributed_source WHERE id=? AND owner=?','green',owner)
  for (const rule of [{op:'merge',targets:selected.map(target)}, {op:'revise',targets:[target(original)]}]) {
    // A source used as context can be offered as an organizer root even when it is not the saved speaker.
    const linked=rule.op==='revise'?{...original,sources:[...original.sources,...green.sources]}:original
    const ops=parseProposal(JSON.stringify({operations:[proposal(root,rule)]}),{sources:[],context:[root],candidates:[linked,green],
      targetSources:db.candidateSources(owner,selected),organizing:true,roleId:owner,now:start+60000})
    db.commit(owner,[],ops,start+60000,'2026-12-03')
    assert.deepEqual(ops,[])
  }
  assert.equal(describe(original.id).version,1)
  assert.equal(describe(green.id).version,1)
  db.run("DELETE FROM memory_slot WHERE memory_id=? AND slot='speaker'",original.id)
  const unresolved=save(source('without-speaker','reader','松木改到周一上线。'),[describe(original.id)])
  assert.notEqual(unresolved.id,original.id)
  assert.equal(describe(original.id).version,1)
})
