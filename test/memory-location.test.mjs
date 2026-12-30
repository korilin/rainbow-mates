import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const at=Date.parse('2026-12-03T14:00:00+08:00'),timeZone='Asia/Shanghai',owner='dragon'
const venues=['上海会展中心','北京展览馆','南京主会场','杭州分会场','苏州剧院','产品群']
const scenes=[
  '项目 A 发布会安排在上海会展中心，周五举行。',
  '项目 B 发布会安排在北京展览馆，周一举行。',
  '在产品群里说项目 C 发布会场地待定。',
  '项目 D 发布会将在南京主会场和杭州分会场同时举行。',
  '项目 F 发布会将在产品群里举办。',
]
const contextQuote='项目 E 发布会的地点定在苏州剧院。'
function writing(root,line,index,locations,context) {
  const title=line.match(/项目 [A-Z] 发布会/u)[0]
  const field=(slot,value,source=root,quote=value)=>({slot,value,source:source.id,quote,derivation:source===root?'direct':'context'})
  const when=line.includes('周五')?'周五':line.includes('周一')?'周一':null
  return {op:'add',kind:'plan',targets:[],root:root.id,eventIndex:index,eventQuote:line,sources:[root.id,...(context?[context.id]:[])],
    factKey:'发布会安排',subject:title,reason:'活动通知',body:line,importance:8,complexity:1,scope:'',cardinality:'multiple',
    aliases:[],evidence:'unverified',slots:[field('object',title),...locations.map(v=>field('event_place',v,context||root,context?context.body:line))],
    times:when?[{role:'target_time',text:when,quote:when,derivation:'direct',direction:'future',source:root.id}]:[]}
}

test('published event venues and the channel of speech remain independent indexed and attributed facts after reopening',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'event-venues-'))
  const open=()=>new RoleMemory({filename:join(dir,'memory.sqlite'),clock:()=>at,tickMs:0,
    encoder:{encode:async()=>{throw new Error('offline')},close(){}}})
  let memory=open()
  t.after(()=>{memory.close();rmSync(dir,{recursive:true,force:true})})
  memory.configure({actors:()=>[owner],resolveRole:async()=>({role:{id:owner,name:'龙娘'},run:async({prompt})=>{
    const part=key=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(key)).slice(key.length))
    const [root]=part('本条经历：'),context=part('该角色已见的上下文：')
    const ops=[]
    if(root.id==='meeting'){
      for(const line of scenes.filter(line=>root.body.includes(line))) {
        const i=scenes.indexOf(line)
        ops.push(writing(root,line,ops.length,[[venues[0]],[venues[1]],[],[venues[2],venues[3]],[venues[5]]][i]))
      }
    }
    if(root.id==='booking') ops.push(writing(root,root.body,0,[venues[4]],context.find(s=>s.id==='parent')))
    return {text:JSON.stringify({operations:ops})}
  }})})
  const send=(id,body,spaceName,replyTo)=>memory.capture(owner,id,[{id,ref:id,body,speaker:'fish',kind:'role',
    spaceId:'channel-'+spaceName,spaceName,at,timezone:timeZone,replyTo}])
  send('meeting',scenes.join(''),'产品群')
  send('parent',contextQuote,'运营群')
  send('booking','好，项目 E 发布会安排在周五。','运营群','parent')
  await memory.drain(owner)
  assert.equal(memory.status().pending,0,memory.status().error)
  memory.close()
  memory=open()
  await memory.start()
  const grant=await memory.toolFor(owner,{signal:AbortSignal.timeout(10000),queryAt:at,timeZone,refine:false})
  t.after(()=>grant.close())
  const query=async text=>{
    const rpc=await (await fetch(grant.url,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query:text}}})})).json()
    assert.ok(!rpc.result.isError,JSON.stringify(rpc))
    return JSON.parse(rpc.result.content[0].text).memories
  }
  const check=async(text,field,expected)=>{
    const rows=(await query(text)).filter(r=>r.answerEvidence.status==='supported')
    const answers=rows.flatMap(r=>r.answerEvidence.answers)
    assert.deepEqual(answers.map(a=>a.value).sort(),[...expected].sort(),text)
    assert.ok(answers.every(a=>a.field===field))
    return {rows,answers}
  }
  const a=await check('项目A发布会安排在哪里？','event_place',[venues[0]])
  assert.equal(a.answers[0].sources[0].quote,scenes[0])
  const source=await check('项目A发布会是在哪个群说的？','place',['产品群'])
  assert.equal(source.answers[0].sources[0].derivation,'metadata')
  await check('产品群提到的项目B发布会安排在哪里？','event_place',[venues[1]])
  const both=await check('产品群提到、在上海会展中心举办的项目A发布会安排在哪天？','target_time',['周五'])
  assert.ok(['object','place','event_place'].every(s=>both.rows[0].answerEvidence.conditions.some(c=>c.field===s)))
  await check('运营群提到、在上海会展中心举办的项目A发布会安排在哪天？','target_time',[])
  await check('项目D发布会在哪些地点举办？','event_place',[venues[2],venues[3]])
  await check('项目F发布会在哪个群举办？','event_place',['产品群'])
  const context=await check('项目E发布会安排在哪里？','event_place',[venues[4]])
  assert.equal(context.answers[0].sources[0].sourceId,'parent')
  assert.equal(context.answers[0].sources[0].derivation,'context')
  const unknown=(await memory.searchForTurn(owner,'项目C发布会安排在哪里？',{queryAt:at,timeZone,refine:false})).results[0]
  assert.notEqual(unknown.answerEvidence.status,'supported')
  assert.deepEqual(unknown.answerEvidence.answers,[])
  const forged={id:unknown.id,version:unknown.version,status:'supported',evidence:[{field:'event_place',sourceId:'meeting',quote:'产品群'}]}
  const plan=queryPlan('项目C发布会安排在哪里？',{queryAt:at,timeZone})
  assert.equal(verifiedJudgment(forged,unknown,plan,memory.database.passagesFor(owner,unknown.id,unknown.version)),null)
  const omitted={...a.rows[0],slots:a.rows[0].slots.filter(s=>s.slot!=='event_place'),
    answerEvidence:{...a.rows[0].answerEvidence,answers:[],missing:['event_place'],status:'unknown'}}
  const restore={id:omitted.id,version:omitted.version,status:'supported',evidence:[
    {field:'event_place',sourceId:'meeting',placeText:venues[0],quote:scenes[0]}]}
  const evidence=memory.database.passagesFor(owner,omitted.id,omitted.version)
  assert.equal(verifiedJudgment(restore,omitted,queryPlan('项目A发布会安排在哪里？',{queryAt:at,timeZone}),evidence).answers[0].value,venues[0])
  restore.evidence[0]={field:'event_place',sourceId:'meeting',quote:scenes[1],placeText:venues[1]}
  assert.equal(verifiedJudgment(restore,omitted,plan,evidence),null)

})

test('a proposal cannot manufacture the venue from a channel envelope or an unrelated event in reply context',()=>{
  const root={id:'r',kind:'role',speaker:'fish',space_id:'room',space_name:'产品群',body:scenes[2],at,timezone:timeZone,reply_to:'parent'}
  const parse=(op,context=[])=>parseProposal(JSON.stringify({operations:[op]}),{sources:[root],context,candidates:[],roleId:owner,now:at})
  assert.throws(()=>parse(writing(root,root.body,0,['产品群'])),/频道名/u)
  const parent={...root,id:'parent',body:'项目 C 发布会场地待定。项目 B 发布会已经定在北京展览馆。'}
  const cross=writing(root,root.body,0,[venues[1]],parent)
  assert.throws(()=>parse(cross,[parent]),/跨来源地点/u)
  const witness={...root,body:'我在上海会展中心说，项目 C 发布会场地仍未确定。'}
  const mistaken=writing(witness,witness.body,0,[venues[0]])
  assert.throws(()=>parseProposal(JSON.stringify({operations:[mistaken]}),{sources:[witness],candidates:[],now:at}),/发言地点/u)
  const changed={...root,body:'项目 C 发布会不在上海会展中心，改在北京展览馆。'}
  assert.throws(()=>parseProposal(JSON.stringify({operations:[writing(changed,changed.body,0,[venues[0]])]}),
    {sources:[changed],candidates:[],now:at}),/排除/u)
  const spoof=writing(root,root.body,0,[])
  spoof.slots.push({slot:'place',value:'产品群',quote:'产品群',source:'r',derivation:'direct'})
  assert.throws(()=>parse(spoof),/字段类型/u)
})
