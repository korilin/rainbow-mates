import assert from 'node:assert/strict'
import test from 'node:test'
import { channels, allPages } from '../test-support/memory-channels.mjs'
import { modelPlan, optionsReply, planning, drafting } from '../test-support/brain-model.mjs'
import { recordedDelivery } from '../shared/channel-delivery.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const at=Date.parse('2026-12-03T14:00:00+08:00')
const root=body=>({id:'m',seq:1,kind:'user',speaker:'fish',body,at,timezone:'Asia/Shanghai'})
const parse=(body,page)=>parseProposal('{"operations":[]}',{sources:[root(body)],candidates:[],page,now:at})
const paired=ops=>ops.map(op=>[op.slots.find(s=>s.slot==='object').rawValue,op.times.find(t=>t.role==='target_time')?.rawText])
const first='功能 A 和功能 B 分别在周五和下周一上线。'
const revised='功能 A 和功能 B 分别改到周六和下周二上线。'

test('同句对象与谓词共用原文，日期按实际分配词和笔数配对，分页每个对象只出现一次',()=>{
  for(const [body,expected] of [
    [first,[['功能 A','周五'],['功能 B','下周一']]],
    ['功能 A、B，分别在周五、下周一上线。',[['功能 A','周五'],['功能 B','下周一']]],
    ['好，项目 E 发布会安排在周五。',[]],
    ['原计划：晨光、晚霞的发布时间依次是周五和下周一。',[['晨光','周五'],['晚霞','下周一']]],
    ['模块 M 以及移动工坊都定于周五验收。',[['模块 M','周五'],['移动工坊','周五']]],
    ['功能 A 和功能 B 在周五和下周一上线。',[['功能 A',undefined],['功能 B',undefined]]],
    ['功能 A、功能 B 和功能 C 分别定于周五和下周一上线。',[['功能 A',undefined],['功能 B',undefined],['功能 C',undefined]]],
    ['功能 A 和功能 B 计划在周五或下周一上线。',[['功能 A',undefined],['功能 B',undefined]]],
    ['功能 A 和功能 B 分别在周五上线。',[['功能 A',undefined],['功能 B',undefined]]],
    ['功能 A 和功能 B 的联调会议计划周五举行。',[]],
    ['功能 A 和功能 B 分别在周五和下周一上线吗？',[]],
  ]) {
    const ops=parse(body)
    assert.deepEqual(paired(ops),expected,body)
    for(const op of ops) {
      const {statement,object,date,action}=op.alignment
      assert.equal(body.slice(statement.start,statement.end),body)
      const category=op.alignment.category
      const name=(category?body.slice(category.start,category.end):'')+body.slice(object.start,object.end)
      assert.equal(name,op.slots[0].rawValue)
      assert.equal(body.slice(action.start,action.end),op.slots[1].rawValue)
      if (date) assert.equal(body.slice(date.start,date.end),op.times[0].rawText)
    }
  }
  const ten=Array.from({length:10},(_,i)=>'模块 M'+i).join('、')+'均于周五发布。'
  const page=parse(ten,{start:0,end:ten.length})
  assert.equal(page.operations.length,8)
  const rest=parse(ten,{start:page.next,end:ten.length})
  assert.equal(rest.operations.length,2)
  assert.equal(rest.next,ten.length)
  assert.equal(new Set([...page.operations,...rest.operations].map(op=>op.subject)).size,10)
})

test('群发并列排期经 /v2 与 MCP 分别回答、原文定位、重启、改期和单项遗忘',async t=>{
  const reads=new Map()
  let oldA,now=at
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const [source]=JSON.parse(prompt.split('\n').find(l=>l.startsWith('本条经历：')).slice('本条经历：'.length))
      if(source?.body===first) {
        // The model submitted the entire statement twice, and even swapped
        // both dates. The immutable grammar supplies the per-subject mappings.
        const proposals=['A','B'].map((name,i)=>{
          const object='功能 '+name,date=i?'周五':'下周一'
          const direct={source:source.id,derivation:'direct'}
          return {op:'add',targets:[],root:source.id,sources:[source.id],eventQuote:first,eventIndex:i,reason:'排期',kind:'plan',
            slots:[{slot:'object',value:object,quote:object,...direct},{slot:'action',value:'上线',quote:'上线',...direct}],
            times:[{role:'target_time',text:date,quote:date,direction:'future',...direct}],
            body:object+date+'上线',importance:7,complexity:1,factKey:'排期',subject:object,scope:'',aliases:[],cardinality:'multiple'}
        })
        return {text:JSON.stringify({operations:proposals})}
      }
      if(source?.body==='请忘记功能 A 的上线排期。') return {text:JSON.stringify({operations:[{op:'forget',targets:[oldA],
        reason:'用户要求遗忘 A',sources:[source.id],eventQuote:source.body}]})}
      return {text:'{"operations":[]}'}
    }
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    const ask=event.text.endsWith('？')
    if(planning(prompt)) {
      if(ask) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(p=>p.memories))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>++now)
  const room=await w.channel('产品群','group','大肥鱼','human:fish'), pet=await w.channel('桌宠','direct')
  const ask=name=>'功能 '+name+' 计划哪天上线？'
  const check=async(name,date,day,original)=>{
    const q=ask(name),answer=await w.send(pet,q,true)
    assert.match(answer,new RegExp('功能 '+name+'.*12月'+day+'日','u'),answer)
    const hits=reads.get(q).filter(r=>r.answerEvidence.status==='supported')
    assert.equal(hits.length,1,JSON.stringify(hits))
    const [hit]=hits
    const db=w.service.memory.database,owner=w.service.owner('dragon')
    const details=db.describeVersion(db.row(owner,hit.id),true)
    assert.equal(details.report.quote,original)
    const fields=[details.slots.find(s=>s.slot==='object'),details.slots.find(s=>s.slot==='action'),details.times.find(t=>t.role==='target_time')]
    for(const [i,field] of fields.entries()) {
      const [proof]=field.evidence
      assert.equal(proof.sourceId,details.report.sourceId)
      assert.equal(original.slice(proof.start,proof.end),['功能 '+name,'上线',date][i])
    }
    return {id:hit.id,version:hit.version}
  }
  const firstDelivery=recordedDelivery({...room,actorId:'human:fish'},{id:'original-distribution',text:first,at:now,timeZone:'Asia/Shanghai'})
  await w.deliver(firstDelivery)
  const a=await check('A','周五',4,first),b=await check('B','下周一',7,first)
  assert.notEqual(a.id,b.id)
  await w.reopen()
  await w.deliver(firstDelivery)
  assert.deepEqual(await check('B','下周一',7,first),b)
  await w.send(room,revised)
  oldA=await check('A','周六',5,revised)
  assert.deepEqual(oldA,{id:a.id,version:2})
  assert.deepEqual(await check('B','下周二',8,revised),{id:b.id,version:2})
  const original=await w.send(pet,'功能 A 原计划哪天上线？',true)
  assert.match(original,/12月4日/u,original)
  await w.send(room,'请忘记功能 A 的上线排期。')
  assert.doesNotMatch(await w.send(pet,ask('A'),true),/12月[45]日/u)
  assert.deepEqual(await check('B','下周二',8,revised),{id:b.id,version:2})

  await w.send(room,'功能 X、Y 分别计划在周五上线。')
  for (const name of ['X','Y']) {
    const q=ask(name)
    assert.match(await w.send(pet,q,true),/没有足以确认/u)
    assert.ok(reads.get(q).every(r=>r.answerEvidence.status!=='supported'))
  }
  await w.send(room,'功能 G 和 H 都在周日上线。')
  const q=ask('H')
  assert.match(await w.send(pet,q,true),/功能 H.*12月6日/u)
  const hit=reads.get(q).find(r=>r.answerEvidence.status==='supported')
  assert.equal(hit.answerEvidence.answers[0].sources[0].quote,'周日')
  const cond=hit.answerEvidence.conditions.find(c=>c.field==='object').sources[0]
  assert.equal(cond.quote,'H')
  assert.deepEqual(cond.category,{start:0,end:3})
})
