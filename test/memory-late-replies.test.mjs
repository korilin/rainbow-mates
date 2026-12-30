import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { extractionPage } from '../partner-server/memory/event.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { channels,allPages } from '../test-support/memory-channels.mjs'
import { planning,drafting,modelPlan,optionsReply } from '../test-support/brain-model.mjs'
import { recordedDelivery } from '../shared/channel-delivery.mjs'

const zone='Asia/Shanghai'
const epoch=Date.parse('2026-12-03T10:00:00+08:00')
const question=name=>'功能 '+name+' 哪天上线？'

test('离线群问晚于简答送达，重启后的桌宠和 MCP 按原发时序补正及撤销，重送保持同版',async t=>{
  let now=epoch-3600000
  const reads=new Map()
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:'{"operations":[]}'}
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=event.text.startsWith('请告诉我，')
    if (planning(prompt)) return modelPlan(prompt,ask?'speak':'listen')
    if (ask) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(page=>page.memories))
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>now)
  const people=['user','human:fish','human:green']
  const room=await w.channel('离线项目','group','用户','user',people)
  const fish=await w.channel('离线项目','group','大肥鱼','human:fish',people)
  const other=await w.channel('另一个群','group','用户','user',people)
  const pet=await w.channel('我的桌宠','direct','用户','user',['user'])
  const visitor=await w.channel('外部桌宠','direct','访客','human:guest',['human:guest'])
  const packet=(binding,actorId,id,text,minute,audience)=>recordedDelivery({...binding,actorId},
    {id,text,at:epoch+minute*60000,timeZone:zone,...(audience && {audience})})
  const ask=(id,name,minute,audience='human:fish',channel=room)=>packet(channel,'user',id,question(name),minute,audience)
  const query=async (name,date,binding=pet,original=false)=>{
    const text='请告诉我，'+(original ? '功能 '+name+' 原先计划哪天上线？' : question(name))
    const result=await w.send(binding,text,true)
    const rows=reads.get(text).filter(r=>r.answerEvidence.status==='supported')
    if (!date) {
      assert.match(result,/没有足以确认/u)
      assert.equal(rows.length,0)
      return
    }
    assert.match(result,new RegExp('功能 '+name+'.*12月'+date+'日','u'))
    assert.equal(rows.length,1)
    const row=rows[0]
    assert.equal(row.slots.find(s=>s.slot==='speaker').normalizedValue,'human:fish')
    assert.equal(row.answerEvidence.answers[0].startMs,Date.parse('2026-12-'+String(date).padStart(2,'0')+'T00:00+08:00'))
    return row
  }
  const submit=async envelope=>{now+=60000;await w.deliver(envelope)}
  const owner=w.service.owner('dragon')
  const db=()=>w.service.memory.database
  const answer=packet(fish,'human:fish','ans','周五上线。',1)
  now=epoch+20*60000
  await submit(answer)
  await w.service.memory.ready(owner,AbortSignal.timeout(5000))
  assert.equal(db().get('SELECT consumed FROM source WHERE owner=? AND body=?',owner,'周五上线。').consumed,1)
  await query('A')
  await w.reopen()
  const late=ask('late','A',0)
  await submit(ask('other','X',0,'human:fish',other))
  await submit(ask('green','G',0,'human:green'))
  await query('X')
  await query('G')
  await submit(late)
  const first=await query('A',4)
  assert.equal(first.sources.length,2)
  assert.ok(first.knownFrom>=epoch+20*60000)
  await query('A',null,visitor)
  await submit(late)
  await submit(answer)
  assert.equal((await query('A',4)).version,first.version)
  const conflict=ask('conflict','B',0)
  await submit(conflict)
  await query('A')
  await query('B')
  await query('A',null,pet,true)
  const disputed=db().row(owner,first.id)
  assert.equal(disputed.version,first.version+1)
  await submit(conflict)
  await w.reopen()
  await query('A')
  await query('B')
  assert.equal(db().row(owner,first.id).version,disputed.version)
  // The earlier explicit answer closes B. Only A is open at 10:01, so its
  // original reply recovers while B's independent time remains unchanged.
  const clarification=packet(fish,'human:fish','choose-b','下周一上线。',0.5)
  clarification.message.replyToId='conflict'
  await submit(clarification)
  await query('A',4)
  await query('A',4,pet,true)
  await query('B',7)
  await submit(ask('simultaneous','C',1))
  await query('A')
  await query('C')
  await query('B',7)

  const tied=await w.channel('同一时刻','group','用户','user',people)
  const secondFish=await w.channel('同一时刻','group','大肥鱼','human:fish',people)
  const tiedAt=now+60000
  const tieQuestion=recordedDelivery({...tied,actorId:'user'},{id:'tie-question',text:question('T'),at:tiedAt,timeZone:zone,audience:'human:fish'})
  const tieAnswer=recordedDelivery({...secondFish,actorId:'human:fish'},{id:'tie-answer',text:'周日上线。',at:tiedAt,timeZone:zone})
  await submit(tieQuestion)
  await submit(tieAnswer)
  await query('T')
})

test('一次补投两个原问时重算每段简答，保留同一原文中的偏好，并让过时的分页提案失效',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'late-answer-pages-'))
  const db=new MemoryDatabase(join(dir,'experience.sqlite'))
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true})})
  const owner='dragon',room='studio',members=[{id:'fish',name:'大肥鱼',kind:'human'},{id:'lin',name:'小林',kind:'human'}]
  const source=(id,body,minute,speaker,audience)=>({id,ref:id,body,kind:'user',at:epoch+minute*60000,timezone:zone,
    speaker,speakerName:members.find(p=>p.id===speaker).name,spaceId:room,scene:{visibility:'group',members,
      audience:audience ?? 'group',audienceSource:audience ? 'explicit':'channel',audienceKind:audience ? 'human':'group',mentionIds:[]}})
  const timed=source('answers','我喜欢蓝色。周五上线。下周一交付。',1,'fish')
  db.capture(owner,'answers',[timed],epoch+600000)
  const [root]=db.pending(owner)
  const pref={op:'add',targets:[],reason:'偏好',kind:'preference',factKey:'颜色',subject:'fish',scope:'',cardinality:'single',
    importance:8,complexity:1,aliases:[],root:root.id,sources:[root.id],eventQuote:'我喜欢蓝色。',eventIndex:0,body:'我喜欢蓝色。',
    slots:[{slot:'value',source:root.id,quote:'蓝色',value:'蓝色',derivation:'direct'}],times:[]}
  const parse=(page,raw)=>parseProposal(JSON.stringify({operations:raw}),{sources:[root],context:[],
    history:db.replyHistory(owner,root),candidates:[],now:epoch+600000,page})
  const original=extractionPage(root,db.extractionProgress(root)), result=parse(original,[pref])
  const questions=[source('a',question('A'),0,'lin','fish'),source('b','功能 B 哪天交付？',0,'lin','fish')]
  db.capture(owner,'backfill',questions,epoch+660000)
  assert.equal(db.commit(owner,[root],result.operations,epoch+660000,undefined,{...original,next:result.next}),false)
  const fresh=extractionPage(root,db.extractionProgress(root)), current=parse(fresh,[pref])
  db.commit(owner,[root],current.operations,epoch+660000,undefined,{...fresh,next:current.next})
  const rows=()=>db.all("SELECT * FROM memory WHERE owner=? AND state='active'",owner).map(row=>db.describe(row,epoch+720000,''))
  const saved=rows()
  assert.equal(saved.length,3)
  const plan=(rows,action)=>rows.find(row=>row.slots.some(f=>f.slot==='action' && f.rawValue===action))
  const known=plan(saved,'交付')
  assert.equal(known.slots.find(f=>f.slot==='object').rawValue,'功能 B')
  assert.equal(plan(saved,'上线').slots.find(f=>f.slot==='object').rawValue,'功能 A')
  const preference=saved.find(row=>row.kind==='preference')
  assert.deepEqual(preference.sources.map(s=>s.id),[timed.id])
  db.capture(owner,'competing',[source('c',question('C'),0,'lin','fish')],epoch+720000)
  const changed=rows()
  assert.equal(changed.length,3)
  assert.equal(changed.find(row=>row.id===known.id).version,known.version)
  assert.equal(changed.find(row=>row.id===preference.id).version,preference.version)
  assert.equal(changed.find(row=>row.id===plan(saved,'上线').id).slots.find(f=>f.slot==='object'),undefined)
})

test('旧答话已经接续真实改期时，晚到证据独立补回原答并保留后一次改期',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'late-answer-lineage-'))
  const db=new MemoryDatabase(join(dir,'experience.sqlite'))
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true})})
  const owner='dragon'
  const make=(id,body,minute,speaker,replyTo)=>({id,ref:id,body,kind:'user',at:epoch+minute*60000,timezone:zone,
    speaker,speakerName:speaker,spaceId:'room',replyTo})
  const capture=(rows,time)=>db.capture(owner,rows[0].id,rows,epoch+time*60000)
  const commit=(raw=[],candidates=[])=>{
    const [root]=db.pending(owner,undefined,1)
    const page=extractionPage(root,db.extractionProgress(root)), history=db.replyHistory(owner,root)
    const result=parseProposal(JSON.stringify({operations:raw}),{sources:[root],history,context:db.contextSources(owner,root,history),
      candidates,targetSources:db.candidateSources(owner,candidates),now:root.received_at,page})
    db.commit(owner,[root],result.operations,root.received_at,undefined,{...page,next:result.next})
  }
  const first=make('q-b',question('B'),-1,'user')
  capture([first],0)
  commit()
  const answer=make('answer','周五上线。',1,'fish')
  capture([answer],1)
  commit()
  const old=db.get('SELECT * FROM memory WHERE owner=?',owner)
  const next=make('changed','功能 B 改到下周一上线。',3,'fish')
  capture([next],3)
  const target={id:old.id,version:old.version}
  commit([{op:'revise',targets:[target],reason:'本人改期',kind:'plan',root:next.id,eventQuote:next.body,eventIndex:0,sources:[next.id],
    factKey:old.fact_key,subject:old.subject,scope:old.scope,cardinality:old.cardinality,importance:8,complexity:1,evidence:old.evidence,
    aliases:[],body:next.body,slots:[['object','功能 B'],['action','上线']].map(([slot,value])=>({slot,value,quote:value,source:next.id,derivation:'direct'})),
    times:[{role:'target_time',text:'下周一',quote:'下周一',source:next.id,derivation:'direct',direction:'future'}]}],[db.describe(old,epoch+180000,'')])
  const successor=db.row(owner,old.id)
  assert.equal(successor.version,old.version+1)
  const late={...make('q-a',question('A'),0,'user'),scene:{visibility:'group',audience:'fish',audienceSource:'explicit',
    audienceKind:'human',members:[{id:'fish',kind:'human',name:'fish'},{id:'user',kind:'human',name:'user'}],mentionIds:[]}}
  capture([late,make('early-b','下周一上线。',0.5,'fish','q-b')],10)
  assert.equal(db.row(owner,old.id).version,successor.version)
  assert.deepEqual(db.describe(db.row(owner,old.id),epoch+600000,'').sources.map(s=>s.id),[next.id])
  const rebound=db.get(`SELECT m.* FROM memory m JOIN event_proposal p ON p.memory_id=m.id JOIN source s ON s.seq=p.root_seq
    WHERE s.owner=? AND s.id=?`,owner,answer.id)
  assert.notEqual(rebound.id,old.id)
  const recovered=db.describe(rebound,epoch+600000,'')
  assert.equal(recovered.slots.find(s=>s.slot==='object').rawValue,'功能 A')
  assert.deepEqual(recovered.sources.map(s=>s.id).sort(),[answer.id,'q-a'].sort())
  assert.equal(recovered.times.find(s=>s.role==='target_time').rawText,'周五')
})

test('另起话题的角色简句不补邻近排期，未点引用的普通真人回答仍可用晚到原文补证',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'reply-intent-memory-'))
  const db=new MemoryDatabase(join(dir,'experience.sqlite'))
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true})})
  const owner='witness'
  for (const separate of [true,false]) {
    const room=separate?'independent':'conversation'
    const answer={id:'a-'+room,ref:'a-'+room,kind:separate?'role':'user',speaker:separate?'fish':'human:fish',body:'周五上线。',
      spaceId:room,at:epoch+60000,timezone:zone,scene:{visibility:'group',audience:'group',...(separate && {replyIntent:'independent'})}}
    db.capture(owner,answer.id,[answer],epoch+60000)
    const ask={id:'q-'+room,ref:'q-'+room,kind:'user',speaker:'user',body:question('A'),spaceId:room,at:epoch,timezone:zone}
    db.capture(owner,ask.id,[ask],epoch+120000)
    const source=db.get('SELECT * FROM source WHERE owner=? AND id=?',owner,answer.id)
    const history=db.replyHistory(owner,source)
    assert.equal(history.rows.some(row=>row.id===ask.id),!separate)
    const links=db.all('SELECT antecedent_seq FROM event_reference WHERE root_seq=?',source.seq)
    assert.equal(links.some(link=>link.antecedent_seq===db.get('SELECT seq FROM source WHERE id=?',ask.id).seq),!separate)
  }
})
