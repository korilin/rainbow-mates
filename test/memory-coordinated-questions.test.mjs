import { channels, allPages } from '../test-support/memory-channels.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { modelPlan, offered, optionsReply, planning, drafting } from '../test-support/brain-model.mjs'
import { planQuestions } from '../partner-server/companion/question-recall.mjs'
import { applyInterpretation, onlyOfferedTime, queryPlan } from '../partner-server/memory/query-plan.mjs'

const zone = 'Asia/Shanghai'
const at = Date.parse('2026-12-03T14:00:00+08:00')
const questions = {
  both:'功能 A、功能 B 分别计划哪天上线？',
  mixed:'功能 A、紫罗兰工坊、功能 B、功能 C 分别计划哪天上线？',
  one:'功能 B 计划哪天上线？',
  scoped:'产品群提到的功能 A 和功能 B 分别计划哪天上线？',
  conflict:'功能 A、功能 B 各自计划哪天上线？',
  ambiguous:'模块 X、模块 Y 分别计划哪天上线？',
}
const arrangements = new Map([
  ['功能 A 计划周五上线。',['功能 A','周五']],
  ['功能 B 计划下周一上线。',['功能 B','下周一']],
  ['功能 C 计划周日上线。',['功能 C','周日']],
  ['功能 B 计划下周三上线。',['功能 B','下周三']],
  ['紫罗兰工坊计划上线，日期待定。',['紫罗兰工坊',null]],
  ['模块 X、模块 Y 计划上线，排期表列了周五和下周一，未标明对应关系。',[['模块 X','模块 Y'],['周五','下周一']]],
])

function operations(prompt, facts = arrangements, omit = '下周一') {
  const [root] = JSON.parse(prompt.split('\n').find(l => l.startsWith('本条经历：')).slice('本条经历：'.length))
  const fact = facts.get(root.body)
  if (!fact) return []
  const [subject,date] = fact
  const slot = (slot,value) => ({slot,value,source:root.id,quote:value,derivation:'direct'})
  return [{op:'add',reason:'保存排期',root:root.id,eventIndex:0,sources:[root.id],kind:'plan',
    eventQuote:root.body,factKey:'上线排期',subject:[subject].flat().join('、'),scope:'',cardinality:'multiple',evidence:'unverified',targets:[],importance:8,complexity:1,
    aliases:[],validUntil:null,body:root.body,slots:[...[subject].flat().map(s=>slot('object',s)),slot('action','上线')],
    times:(date && date !== omit ? [date].flat() : []).map(day => ({role:'target_time',text:day,quote:day,source:root.id,derivation:'direct',direction:'future'}))}]
}

test('coordinated subjects retain unindexed names, shared qualifiers and singular event boundaries',() => {
  const context = {timeZone:zone,queryAt:at,speakerId:'alice'}
  const vocab = [{slot:'speaker',raw_value:'大肥鱼',normalized_value:'fish'},
    {slot:'place',raw_value:'产品群',normalized_value:'product'}]
  const plan = queryPlan('大肥鱼在产品群说的功能 X、紫罗兰工坊和功能 Z 分别计划哪天上线？',context,vocab)
  assert.deepEqual(plan.targets.map(t => t.label),['功能 X','紫罗兰工坊','功能 Z'])
  for (const {label,plan:child} of plan.targets) {
    assert.deepEqual(child.remaining,[])
    assert.deepEqual(child.cues.filter(c => c.hard).map(c => c.label).sort(),[label,'上线','产品群','大肥鱼'].sort())
  }
  const assigned=queryPlan('大肥鱼给功能 A 和功能 B 排的上线日期分别是哪天？',context,vocab)
  assert.deepEqual(assigned.targets.map(target=>target.label),['功能 A','功能 B'])
  for(const {label,plan:child} of assigned.targets) {
    assert.deepEqual(child.remaining,[])
    assert.deepEqual(child.cues.filter(c=>c.hard).map(c=>c.label).sort(),[label,'上线','大肥鱼'].sort())
    assert.equal(child.kind,'plan')
  }
  const asOf = queryPlan('12月3日当时功能 X、功能 Z 分别计划哪天上线？',context)
  assert.ok(asOf.targets.every(({plan}) => plan.asOf && plan.asOf === asOf.asOf))
  const shorthand = queryPlan('模块 M1、M2、M3 的上线日期分别是哪天？',context)
  assert.deepEqual(shorthand.targets.map(t => t.plan.cues.find(c => c.slot === 'object').label),['模块 M1','模块 M2','模块 M3'])
  for (const single of ['功能 A 和功能 B 共同计划哪天上线？','产品群提到、在上海举办的项目 A 安排在哪天？',
    '功能 X 与模块 Y 的联调会议计划在哪天？']) assert.equal(queryPlan(single,context,vocab).targets,undefined)
  assert.deepEqual(queryPlan('关于功能 A，当时的原话是什么？',context).remaining,[])
  for (const query of ['我的原话是什么？','功能 A，我的原话是什么？']) {
    assert.equal(queryPlan(query,context).cues.find(c => c.slot === 'speaker').boundId,'alice')
  }
  const named = queryPlan('大肥鱼关于功能 A 的原话是什么？',context,vocab)
  assert.deepEqual(named.remaining,[])
  assert.ok(named.cues.find(c => c.slot === 'speaker' && c.label === '大肥鱼').hard)
})

test('复合日期的功能清单通过私有 MCP 与实际 /v2 回复列出匹配的名称、日期和原文',async t=>{
  const facts=new Map([
    ['功能 A 计划下周的周五上线。',['功能 A','周五']],
    ['功能 A 计划本周星期五上线。',['功能 A','星期五']],
    ['功能 B 计划下周的周五下午三点半上线。',['功能 B','三点半']],
    ['项目 C 计划下周的周五上线。',['项目 C','周五']],
    ['功能 D 计划下周的周四上线。',['功能 D','周四']],
    ['功能 W 计划下周上线。',['功能 W','下周']],
    ['功能 E 计划下周的周三或下周的周五上线，日期还未定。',['功能 E',['下周的周三','下周的周五']]],
    ['功能 R 计划每周的礼拜五下午四点上线。',['功能 R','礼拜五']],
  ])
  const seen=new Map()
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:JSON.stringify({operations:operations(prompt,facts,'')})}
    if (!drafting(prompt) && !planning(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=event.text.endsWith('？')
    if (planning(prompt)) {
      if (ask) seen.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(p=>p.memories))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  })
  const group=await w.channel('发布组','group'), pet=await w.channel('桌宠','direct')
  for (const text of [...facts.keys()].slice(0,-1)) await w.send(group,text)
  const query='下周的周五有哪些功能上线？'
  const reply=await w.send(pet,query,true)
  assert.match(reply,/功能 A」计划在2026年12月11日上线/u)
  assert.match(reply,/功能 B」计划在2026年12月11日 15:30/u)
  assert.doesNotMatch(reply,/项目 C|功能 [DEW]|12月4日/u)
  assert.deepEqual(seen.get(query).map(r=>[r.answerEvidence.answers[0].value,r.answerEvidence.conditions.find(c=>c.role==='target_time').sources[0].quote]).sort(),
    [['功能 A','下周的周五'],['功能 B','下周的周五下午三点半']])
  const exact='下周的周五下午三点半有哪些功能上线？'
  assert.match(await w.send(pet,exact,true),/功能 B」计划在2026年12月11日 15:30/u)
  assert.deepEqual(seen.get(exact).map(r=>r.answerEvidence.answers[0].value),['功能 B'])
  await w.send(group,[...facts.keys()].at(-1))
  const recurring='每周的礼拜五有哪些功能上线？'
  assert.match(await w.send(pet,recurring,true),/功能 R」计划在每周的礼拜五下午四点上线/u)
  assert.deepEqual(seen.get(recurring).map(r=>r.answerEvidence.answers[0].value),['功能 R'])
  const joint='功能 L、功能 M 计划下周二上线。'
  const mixed='功能 V 还在测试，功能 T 计划下周二上线。'
  for (const [text,subjects] of [[joint,['功能 L','功能 M']],[mixed,['功能 V','功能 T']]]) {
    facts.set(text,[subjects,'下周二'])
    await w.send(group,text)
  }
  const tuesday='下周二有哪些功能计划上线？'
  const jointReply=await w.send(pet,tuesday,true)
  assert.deepEqual(seen.get(tuesday).flatMap(r=>r.answerEvidence.answers.map(a=>a.value)).sort(),['功能 L','功能 M','功能 T'])
  assert.doesNotMatch(jointReply,/功能 V/u)
})

test('省略对象的回复保留原话和日期；双对象问题的局部引文不能经写入、重启或补查变成排期',async t=>{
  const parent='功能 A 和功能 B 怎么排期？', ellipsis='周五上线。', single='功能 C 怎么排期？'
  const fixtures=new Map([[ellipsis,[['功能 A'],'周五']],['计划下周一上线。',[['功能 C'],'下周一']],
    ['A 下周二上线。',[['功能 B'],'下周二']],['两个功能都在下周三上线。',[['功能 A'],'下周三']]])
  const pages=new Map(), forged=new Set()
  let parentSource
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const section=prefix=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(prefix)).slice(prefix.length))
      const [root]=section('本条经历：')
      if (root.body===parent) parentSource=root.id
      const fact=fixtures.get(root.body)
      if (!fact) return {text:'{"operations":[]}'}
      const ancestor=section('该角色已见的上下文：').find(s=>s.id===root.reply_to)
      const [op]=operations(prompt,fixtures,'')
      Object.assign(op,{sources:[root.id,ancestor.id],body:fact[0].join('、')+' 确定排期 '+root.body,aliases:['提取者的别称']})
      for (const obj of op.slots.filter(s=>s.slot==='object')) Object.assign(obj,{source:ancestor.id,derivation:'context'})
      return {text:JSON.stringify({operations:[op]})}
    }
    if (prompt.startsWith('逐项核对')) {
      const {candidates}=JSON.parse(prompt.split('\n').at(-1))
      const judgments=[]
      for (const row of candidates.filter(r=>r.sourceText.some(s=>s.body===ellipsis))) {
        const missing=row.answerEvidence.missing.find(label=>label.includes('功能'))
        if (!missing) continue
        forged.add(parentSource)
        judgments.push({id:row.id,version:row.version,status:'supported',evidence:[{field:missing,quote:'功能 A',sourceId:parentSource}]})
      }
      return {text:JSON.stringify({judgments,queries:['功能 A','周五上线']})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    const ask=event.text.endsWith('？') && ![parent,single].includes(event.text)
    if (planning(prompt)) {
      if (ask) pages.set(event.text,await allPages(memoryUrl,event.text))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  })
  const group=await w.channel('发布群','group','大肥鱼'), pet=await w.channel('桌宠','direct','大肥鱼')
  const topicId=await w.send(group,parent), replyId=await w.send(group,ellipsis,false,topicId)
  const owner=w.service.owner('dragon'), db=w.service.memory.database
  await w.service.memory.drain(owner)
  const root=db.get('SELECT seq,id,consumed FROM source WHERE owner=? AND body=?',owner,ellipsis)
  const row=db.get('SELECT memory_id AS id,version FROM event_passage WHERE source_seq=?',root.seq)
  const read=()=>db.rowsFor(owner,[row],at,'')[0]
  assert.equal(root.consumed,1)
  assert.deepEqual(read().slots.filter(s=>s.slot==='object'),[])
  assert.doesNotMatch(read().body,/功能 A|确定排期/u)
  assert.equal(read().times.find(t=>t.role==='target_time').rawText,'周五')
  const date='功能 A 计划哪天上线？', both='功能 A、功能 B 分别计划哪天上线？', friday='本周五有哪些功能计划上线？'
  const checkUnknown=async()=>{
    for (const q of [date,both,friday]) {
      const answer=await w.send(pet,q,true)
      assert.doesNotMatch(answer,/12月4日|周五上线/u,q)
      assert.ok(!pages.get(q).some(p=>p.memories.some(r=>r.answerEvidence.status==='supported')),q)
    }
    assert.deepEqual(pages.get(both)[0].targetStates,['unknown','unknown'])
  }
  await checkUnknown()
  const excerpt=await w.send(group,'这条发言的原话是什么？',true,replyId)
  assert.match(excerpt,/「大肥鱼」当时说过「周五上线。」/u)
  assert.ok(forged.has(parentSource))
  assert.equal(db.get('SELECT antecedent_seq FROM event_reference WHERE memory_id=? AND version=?',row.id,row.version).antecedent_seq,null)
  await w.reopen()
  await checkUnknown()
  const known=await w.send(group,single)
  await w.send(group,'计划下周一上线。',false,known)
  assert.match(await w.send(pet,'功能 C 计划哪天上线？',true),/12月7日/u)
  await w.send(group,'A 下周二上线。',false,topicId)
  assert.match(await w.send(pet,date,true),/12月8日/u)
  assert.doesNotMatch(await w.send(pet,'功能 B 计划哪天上线？',true),/12月8日|12月4日/u)
  await w.send(group,'两个功能都在下周三上线。',false,topicId)
  const collective=await w.send(pet,'下周三有哪些功能计划上线？',true)
  assert.match(collective,/功能 A」计划在2026年12月9日上线/u)
  assert.match(collective,/功能 B」计划在2026年12月9日上线/u)
  const skipped=await w.send(group,'周四。',false,topicId)
  assert.match(await w.send(group,'这条发言的原话是什么？',true,skipped),/「周四。」/u)
  const bare=pages.get('这条发言的原话是什么？')[0].memories[0]
  assert.equal(bare.times.find(t=>t.role==='target_time').rawText,'周四')
  assert.deepEqual(bare.slots.filter(s=>s.slot==='object'),[])
})

test('隔着插话回答早先的问题，从两段公开证据查到日期、反向清单与计划；竞争问题继续未知',async t=>{
  const asked='大肥鱼，功能 A 哪天上线？', answer='回你刚才的上线问题，三天后。'
  const other='小绿，功能 X 哪天上线？', competing='回复刚才的上线问题，五天后。'
  const direct='大肥鱼说的功能 A，计划哪天上线？', list='12月6日有哪些功能计划上线？', outcome='功能 A 已经上线了吗？'
  const ambiguous='功能 M、功能 N 分别计划哪天上线？', independent='功能 P 计划哪天上线？'
  const questions=new Set([direct,list,outcome,ambiguous,independent,'这条发言的原话是什么？'])
  const observed=new Map(), pages=new Map()
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const read=prefix=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(prefix)).slice(prefix.length))
      const [root]=read('本条经历：')
      if (![answer,competing].includes(root.body)) return {text:'{"operations":[]}'}
      const object=root.body===answer?'功能 A':'功能 M', date=root.body===answer?'三天后':'五天后'
      const source=read('该角色已见的上下文：').find(s=>s.body.includes(object+' 哪天上线？'))
      assert.ok(source)
      const [op]=operations(prompt,new Map([[root.body,[object,date]]]),'')
      if (root.body===answer) {
        op.kind='fact'
        op.slots.push({slot:'value',value:date,source:root.id,quote:date,derivation:'direct'})
      }
      op.sources.push(source.id)
      op.body=object+' 的上线排期为'+date
      for (const s of op.slots.filter(s=>s.slot!=='value')) Object.assign(s,{source:source.id,derivation:'context'})
      return {text:JSON.stringify({operations:[op]})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    const asking=questions.has(event.text)
    if (planning(prompt)) {
      if (asking) {
        observed.set(event.text,offered(prompt).find(s=>s.factId==='answer')?.statements || [])
        pages.set(event.text,await allPages(memoryUrl,event.text))
      }
      return modelPlan(prompt,asking?'speak':'listen')
    }
    return optionsReply(asking?[{kind:'speak',factId:'answer'}]:[])
  })
  const participants=['user','human:fish','human:green']
  const group=(space,name='用户',id='user')=>w.channel(space,'group',name,id,participants)
  const room=await group('群一'), fish=await group('群一','大肥鱼','human:fish'), green=await group('群一','小绿','human:green')
  const pet=await w.channel('桌宠','direct','用户','user',['user']), outsider=await w.channel('外部','direct','访客','human:guest',['human:guest'])
  await w.send(room,other)
  await w.send(room,asked)
  for (let i=0;i<13;i++) await w.send(green,i?'旁听中 '+i:'我先静音。')
  await w.send(room,'大肥鱼，项目 T 什么时候测试？')
  const answerId=await w.send(fish,answer)
  await w.reopen()
  const db=w.service.memory.database, owner=w.service.owner('dragon')
  const sourceId=text=>db.get('SELECT id FROM source WHERE owner=? AND body=?',owner,text).id
  const cited=[sourceId(asked),sourceId(answer)].sort()
  const response=await w.send(pet,direct,true)
  assert.match(response,/大肥鱼.*功能 A.*2026年12月6日上线/u)
  const entry=pages.get(direct)[0].memories.find(r=>r.answerEvidence.status==='supported')
  assert.equal(entry.kind,'plan')
  assert.equal(entry.version,1)
  assert.deepEqual(entry.sources.map(s=>s.id).sort(),cited)
  assert.deepEqual(entry.answerEvidence.conditions.filter(c=>['object','action'].includes(c.field)).map(c=>c.sources[0].sourceId),
    [sourceId(asked),sourceId(asked)])
  assert.equal(entry.answerEvidence.answers[0].sources[0].sourceId,sourceId(answer))
  assert.deepEqual(observed.get(direct)[0].sources.sort(),cited)
  const stored=db.get('SELECT s.id AS prior FROM event_reference r JOIN source s ON s.seq=r.antecedent_seq WHERE r.memory_id=? AND r.version=?',entry.id,entry.version)
  assert.equal(stored.prior,sourceId(asked))
  const history=db.replyHistory
  db.replyHistory=()=>assert.fail('查询已绑定版本无须重扫群现场')
  try {
    assert.equal(db.scheduleWitness(owner,entry.id,entry.version).replyId,sourceId(asked))
    assert.ok(db.rowsFor(owner,[entry],at,'')[0].slots.some(s=>s.rawValue==='功能 A'))
  } finally { db.replyHistory=history }
  assert.match(await w.send(pet,list,true),/功能 A.*2026年12月6日上线/u)
  assert.deepEqual(observed.get(list)[0].sources.sort(),cited)
  assert.match(await w.send(pet,outcome,true),/大肥鱼.*功能 A.*2026年12月6日上线.*尚无/u)
  assert.deepEqual(observed.get(outcome)[0].sources.sort(),cited)
  assert.match(await w.send(room,'这条发言的原话是什么？',true,answerId),/「大肥鱼」当时说过「回你刚才的上线问题，三天后。」/u)
  assert.doesNotMatch(await w.send(outsider,direct,true),/12月6日/u)
  assert.deepEqual(observed.get(direct),[])
  const conflict=await group('群二'), fish2=await group('群二','大肥鱼','human:fish')
  for (const name of ['M','N']) await w.send(conflict,'大肥鱼，功能 '+name+' 哪天上线？')
  await w.send(conflict,'我先静音。')
  await w.send(fish2,competing)
  assert.doesNotMatch(await w.send(pet,ambiguous,true),/12月8日/u)
  assert.deepEqual(pages.get(ambiguous)[0].targetStates,['unknown','unknown'])
  const fresh=await group('群三'), fish3=await group('群三','大肥鱼','human:fish')
  await w.send(fresh,'大肥鱼，功能 P 哪天交付？')
  await w.send(fresh,'收到，我先去开会。')
  await w.send(fish3,'回应刚才的交付问题，四天后。')
  // The extractor skipped this turn. A date tied to delivery cannot answer a launch question.
  assert.doesNotMatch(await w.send(pet,independent,true),/12月7日/u)
  const captured=db.get('SELECT p.memory_id AS id,p.version FROM event_passage p JOIN source s ON s.seq=p.source_seq WHERE s.owner=? AND s.body=?',
    owner,'回应刚才的交付问题，四天后。')
  assert.deepEqual(db.rowsFor(owner,[captured],at,'')[0].slots.filter(s=>s.slot==='action').map(s=>s.rawValue),['交付'])
})

test('reopened /v2 answers bind dates, unknowns, channel limits and conflicting accounts to the right subject', {timeout:20_000},async t => {
  const pages = new Map()
  const adjudicated = new Set()
  async function model({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:JSON.stringify({operations:operations(prompt)})}
    if (prompt.startsWith('逐项核对')) {
      const {query,candidates} = JSON.parse(prompt.split('\n').at(-1))
      const judgments = []
      for (const row of candidates.filter(c => c.answerEvidence.missing.includes('date'))) {
        adjudicated.add(query)
        const source = row.sourceText[0]
        // Recover B's omitted date from its own event. Reusing B's date on the
        // undated workshop has no matching quote and must leave that subject unknown.
        judgments.push({id:row.id,version:row.version,status:'supported',evidence:[{field:'date',role:'target_time',
          sourceId:source.id,timeText:'下周一',quote:'功能 B 计划下周一上线。'}]})
      }
      return {text:JSON.stringify({judgments,queries:['功能 B']})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event} = JSON.parse(prompt.split('\n').find(line => line.startsWith('{"members":')))
    const asking = Object.values(questions).includes(event.text)
    if (planning(prompt)) return modelPlan(prompt,asking ? 'speak' : 'listen')
    if (!asking) return optionsReply([])
    pages.set(event.text,await allPages(memoryUrl,event.text))
    return optionsReply([{kind:'speak',factId:'answer'}])
  }
  const fixture=await channels(t,model)
  const {channel,send}=fixture
  const room=await channel('产品群','group'), other=await channel('运营群','group'), direct=await channel('单聊','direct')
  const [a,b,c,changed,undated,unassigned]=arrangements.keys()
  await send(room,a)
  await send(other,b)
  await send(direct,c)
  await fixture.reopen()
  const answer=await send(room,questions.both,true)
  assert.match(answer,/功能 A」计划在2026年12月4日上线/u)
  assert.match(answer,/功能 B」计划在2026年12月7日上线/u)
  assert.doesNotMatch(answer,/不同说法|没有足以/u)
  const both=pages.get(questions.both)
  assert.deepEqual(both.map(p=>p.memories[0].targetIndex),[0,1])
  assert.deepEqual(both.map(p=>p.memories[0].answerEvidence.answers[0].value),['周五','下周一'])
  assert.deepEqual(both[0].targetStates,['supported','supported'])

  const mixed=await send(room,questions.mixed,true)
  assert.match(mixed,/功能 A」计划在2026年12月4日上线/u)
  assert.match(mixed,/关于「紫罗兰工坊」，我还没有足以确认/u)
  assert.match(mixed,/功能 B」计划在2026年12月7日上线/u)
  assert.match(mixed,/关于「功能 C」，我还没有足以确认/u)
  assert.doesNotMatch(mixed,/12月6日|不同说法/u)
  assert.ok([...adjudicated].some(q => q.startsWith('功能 B') && !q.includes('功能 A')))
  const mixedPages=pages.get(questions.mixed)
  assert.deepEqual(mixedPages[0].targetStates,['supported','unknown','supported','unknown'])
  assert.doesNotMatch(JSON.stringify(mixedPages),/周日|单聊/u)

  const single=await send(room,questions.one,true)
  assert.match(single,/功能 B」计划在2026年12月7日上线/u)
  assert.doesNotMatch(single,/功能 A|没有足以|不同说法/u)
  assert.equal(pages.get(questions.one)[0].answerIntent.targets,undefined)
  await send(room,undated)
  const forged=await send(room,questions.mixed,true)
  assert.match(forged,/关于「紫罗兰工坊」，我还没有足以确认/u)
  assert.ok([...adjudicated].some(q => q.startsWith('紫罗兰工坊')))
  const restricted=await send(room,questions.scoped,true)
  assert.match(restricted,/功能 A」计划在2026年12月4日上线/u)
  assert.match(restricted,/关于「功能 B」，我还没有足以确认/u)
  assert.doesNotMatch(restricted,/12月7日/u)

  await send(room,unassigned)
  const ambiguous=await send(room,questions.ambiguous,true)
  assert.doesNotMatch(ambiguous,/12月/u)
  assert.deepEqual(pages.get(questions.ambiguous)[0].targetStates,['unknown','unknown'])

  await send(other,changed)
  const disputed=await send(room,questions.conflict,true)
  assert.match(disputed,/功能 A」计划在2026年12月4日上线。\n.*不同说法/u)
  assert.deepEqual(pages.get(questions.conflict)[0].targetStates,['supported','conflict'])
})

test('date choices share one role, while independent roles and continuous ranges remain mandatory',() => {
  const context={timeZone:zone,queryAt:Date.parse('2026-12-09T13:00:00+08:00')}
  const q=text=>queryPlan(text,context)
  const shared=q('昨天提到的功能 A，是这周五上线，还是下周五上线？')
  assert.deepEqual(shared.times.map(t=>t.role),['spoken_at','target_time'])
  assert.deepEqual(shared.times[1].alternatives.map(w=>w.raw),['这周五','下周五'])
  assert.equal(shared.expected,'target_time')
  applyInterpretation(shared,{times:[{raw:'下周五',role:'spoken_at'}]})
  assert.equal(shared.times.length,2)
  const speech=q('功能 A 是昨天或者前天说过的？')
  assert.equal(speech.expected,'spoken_at')
  assert.deepEqual(speech.times[0].alternatives.map(w=>w.raw),['昨天','前天'])
  const dates=q('从这周一到这周五有哪些上线计划？')
  assert.equal(dates.times.length,1)
  assert.equal(dates.times[0].alternatives,undefined)
  assert.equal(dates.times[0].endMs-dates.times[0].startMs,5*86400000)
  const different=q('功能 A 是这周五说过还是下周五上线？')
  assert.deepEqual(different.times.map(t=>t.role),['spoken_at','target_time'])
  assert.ok(different.times.every(t=>!t.alternatives))
  assert.equal(onlyOfferedTime('这周五或下周五上线，最后定在下周五。','这周五'),true)
  assert.equal(onlyOfferedTime('这周五或下周五上线，最后定在下周五。','下周五'),false)
})

test('/v2 selects each feature’s evidenced date among options and keeps speech dates mandatory',async t=>{
  const facts = new Map([
    ['功能 A 计划这周五上线。',['功能 A','这周五']],
    ['功能 B 计划下周五上线。',['功能 B','下周五']],
    ['功能 C 计划这周五或下周五上线，尚未敲定。',['功能 C',['这周五','下周五']]],
    ['功能 A 计划下周五上线。',['功能 A','下周五']],
    ['功能 E 计划下周三上线。',['功能 E','下周三']],
    ['功能 F 计划下周五上线。',['功能 F','下周五']],
  ])
  let at=Date.parse('2026-12-08T12:00:00+08:00')
  let lastPage
  async function model({prompt,memoryUrl}) {
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const extracted=operations(prompt,facts,null)
      for (const op of extracted) if (['功能 E','功能 F'].includes(op.subject)) op.times=[]
      return {text:JSON.stringify({operations:extracted})}
    }
    if (prompt.startsWith('逐项核对')) {
      const {candidates}=JSON.parse(prompt.split('\n').at(-1))
      const judgments=candidates.filter(r=>r.answerEvidence.missing.includes('target_time')).flatMap(r=>{
        const source=r.sourceText[0], timeText=facts.get(source.body)?.[1]
        if (typeof timeText !== 'string') return []
        return [{id:r.id,version:r.version,status:'supported',evidence:[{field:'target_time',role:'target_time',
          sourceId:source.id,quote:source.body,timeText}]}]
      })
      return {text:JSON.stringify({judgments})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const asking=event.text?.endsWith('？')
    if (planning(prompt)) return modelPlan(prompt,asking ? 'speak':'listen')
    if (!asking) return optionsReply([])
    lastPage=(await allPages(memoryUrl,event.text))[0]
    return optionsReply([{kind:'speak',factId:'answer'}])
  }
  const {send,channel,reopen}=await channels(t,model,()=>at)
  const room=await channel('产品群','group')
  const [a,b,unresolved,dispute,outside,omitted]=facts.keys()
  await send(room,a)
  await send(room,b)
  await send(room,unresolved)
  await send(room,outside)
  await send(room,omitted)
  await reopen()
  at+=86400000
  const ask=text=>send(room,text,true)
  const original='功能 A 是这周五还是下周五上线？'
  const answer=await ask(original)
  assert.match(answer,/功能 A」计划在2026年12月11日上线/u)
  assert.doesNotMatch(answer,/12月18日|不同说法/u)
  assert.deepEqual(lastPage.answerIntent.timeAlternatives[0].options,['这周五','下周五'])
  assert.deepEqual(lastPage.memories[0].answerEvidence.conditions.find(c=>c.role==='target_time').matchedAlternatives,['这周五'])
  assert.equal(lastPage.memories[0].answerEvidence.answers[0].sources[0].quote,'这周五')
  assert.match(await ask('功能 B 计划这周五或者下周五上线？'),/功能 B」计划在2026年12月18日上线/u)
  assert.match(await ask('功能 F 是这周五还是下周五上线？'),/功能 F」计划在2026年12月18日上线/u)
  assert.deepEqual(lastPage.memories[0].answerEvidence.answers[0].matchedAlternatives,['下周五'])
  assert.match(await ask('昨天说过的功能 A，是这周五或下周五上线？'),/12月11日上线/u)
  assert.deepEqual(lastPage.memories[0].answerEvidence.conditions.filter(c=>c.role).map(c=>c.role),['spoken_at','target_time'])
  for (const query of ['前天说过的功能 A，是这周五或下周五上线？','功能 A 是下周三还是下周四上线？',
    '功能 C 是这周五还是下周五上线？','功能 D 下周一还是下周五上线？','功能 E 是这周五还是下周五上线？']) {
    const absent=await ask(query)
    assert.match(absent,/没有足以确认/u)
    assert.doesNotMatch(absent,/计划在|12月/u)
  }
  await send(room,dispute)
  assert.match(await ask(original),/不同说法.*不能确定/us)
  assert.ok(lastPage.memories[0].reasons.includes('conflicting_evidence'))
})

test('/v2 answers separate questions across a desktop-sized attachment using each question’s visible evidence',async t=>{
  const qa='功能 A 计划哪天上线？', qb='功能 B 又计划哪天上线？', qc='功能 C 计划哪天上线？'
  const history=new Map(), decisions=new Map(), mixedSelf='你累了吗？'+qa
  const selfText='我有点打蔫儿，想慢下来。'
  const reviewed=[]
  const fixture=await channels(t,async ({prompt})=>{
    if (prompt.includes('的独立记忆作业，角色设定'))
      return {text:JSON.stringify({operations:operations(prompt,arrangements,null)})}
    if (prompt.startsWith('核对本人的当下自述。')) {
      const input=JSON.parse(prompt.split('\n').at(-1))
      reviewed.push(input)
      return {text:JSON.stringify({reviews:input.candidates.map(c=>({index:c.index,onlyPresentSelf:true,
        clauses:c.clauses.filter(q=>!q.includes('码头')).map(quote=>({quote,kind:'current_feeling'}))}))})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    const asking=event.text?.endsWith('？')
    if (planning(prompt)) {
      if (asking) {
        const {recall}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"role":')))
        history.set(event.text,recall)
        decisions.set(event.text,offered(prompt).find(o=>o.factId==='answer'))
      }
      return modelPlan(prompt,asking?'speak':'listen')
    }
    if (event.text===mixedSelf) return optionsReply([
      {kind:'speak',factId:'answer',selfAnswers:[{questionIndex:0,text:'我有点累，功能 A 实际已经上线。'}]},
      {kind:'speak',factId:'answer',selfAnswers:[{questionIndex:1,text:'我还好。'}]},
      {kind:'speak',factId:'answer',selfAnswers:[{questionIndex:0,text:'我还好，海鸥飞到了码头。'}]},
      {kind:'speak',factId:'answer',selfAnswers:[{questionIndex:0,text:selfText}]},
      {kind:'speak',factId:'self',selfAnswers:[{questionIndex:0,text:'我还好。'}]}
    ])
    return optionsReply(asking?[{kind:'speak',factId:'answer'}]:[])
  })
  const group=await fixture.channel('产品群','group','大肥鱼','human:fish',['human:fish','user'])
  const audience=await fixture.channel('产品群','group','用户','user',['human:fish','user'])
  const secret=await fixture.channel('私聊','direct','访客','human:guest',['human:guest'])
  const [a,b,c,dispute]=arrangements.keys()
  await fixture.send(group,a)
  const bound=await fixture.send(group,b)
  await fixture.send(secret,c)
  await fixture.reopen()
  const padding=' '.repeat(4000)
  const attachment='附件中记录了表格的说明文字。\n'.repeat(1400)
  for (const middle of [padding,attachment]) {
    const message=qa+middle+qb
    assert.ok(message.length<=24_000)
    const text=await fixture.send(audience,message,true)
    assert.match(text,/^1\. .*功能 A.*12月4日上线。\n2\. .*功能 B.*12月7日上线。$/u)
    assert.deepEqual(history.get(message).questions.map(q=>q.query),[qa,qb])
    const statements=decisions.get(message).statements
    assert.deepEqual(statements.map(s=>s.questionIndex),[0,1])
    const owner=fixture.service.owner('dragon')
    const source=body=>fixture.service.memory.database.get('SELECT id FROM source WHERE owner=? AND body=?',owner,body).id
    assert.deepEqual(statements.map(s=>s.sources),[[source(a)],[source(b)]])
  }
  const selfAndPlan=await fixture.send(audience,mixedSelf,true)
  assert.match(selfAndPlan,/^1\. 我有点打蔫儿，想慢下来。\n2\. .*功能 A.*12月4日上线。$/u)
  assert.deepEqual(decisions.get(mixedSelf).statements.map(s=>s.questionIndex),[1])
  assert.deepEqual(decisions.get(mixedSelf).selfAnswers,[{questionIndex:0,text:selfText}])
  assert.equal(reviewed.length,1)
  assert.equal(reviewed[0].question,'你累了吗？')
  assert.deepEqual(Object.keys(reviewed[0].self),['affect','drives','interests'])
  assert.ok(!JSON.stringify(reviewed).includes('功能 A'))
  const mixed=[qa,qc,'这条发言的原话是什么？'].join('\n')
  const result=await fixture.send(audience,mixed,true,bound)
  assert.match(result,/^1\. .*功能 A.*12月4日上线。\n2\. 我还没有足以确认这件事的记录。\n3\. 「大肥鱼」当时说过「功能 B 计划下周一上线。」$/u)
  assert.doesNotMatch(result,/周日|12月6日/u)
  assert.deepEqual(decisions.get(mixed).statements.map(s=>s.questionIndex),[0,2])
  await fixture.send(group,dispute)
  const contested=await fixture.send(audience,qa+qb,true)
  assert.match(contested,/^1\. .*功能 A.*12月4日上线。\n2\. 现有记录给出了不同说法/u)
  await fixture.send(group,[...arrangements.keys()].at(-1))
  const joint=await fixture.send(audience,'模块 X 计划哪天上线？模块 Y 计划哪天上线？',true)
  assert.equal(joint,'1. 我还没有足以确认这件事的记录。\n2. 我还没有足以确认这件事的记录。')
  const occurred=await fixture.send(audience,qa+'功能 B 实际上线了吗？',true)
  assert.match(occurred,/^1\. .*功能 A.*12月4日上线。\n2\. 我还没有足以确认实际结果的记录。/u)
})

test('question scopes use original offsets, scoped intervals and field-by-field precedence',async()=>{
  const qa='功能 A 哪天上线？', qb='功能 B 哪天上线？', qc='功能 C 哪天上线？'
  const direction=await planQuestions(qa+'以下两问只看大肥鱼的排期。'+qb+qc+'功能 D 哪天上线？')
  assert.deepEqual(direction.map(q=>q.conditions.map(c=>c.text)),[[],['大肥鱼的排期'],['大肥鱼的排期'],[]])
  const provenance='  关于功能 A 的排期。它哪天上线？功能 B 实际上线了吗？'
  const topic=await planQuestions(provenance)
  const options={timeZone:zone,queryAt:at}
  const plans=topic.map(q=>queryPlan(q.query,{...options,question:q}))
  assert.equal(provenance.slice(topic[0].conditions[0].start,topic[0].conditions[0].end),'功能 A 的排期')
  assert.deepEqual(plans[0].cues.filter(c=>c.slot==='object').map(c=>c.label),['功能 A'])
  assert.deepEqual(plans[0].remaining,[])
  assert.equal(plans[0].kind,'plan')
  assert.equal(plans[1].kind,null)
  assert.deepEqual(plans[1].cues.filter(c=>c.slot==='object').map(c=>c.label),['功能 B'])
  const base=await planQuestions('两问只看实际结果。'+qa+qb)
  assert.ok(base.every(q=>queryPlan(q.query,{...options,question:q}).expected==='occurred_at'))
  const offline=await planQuestions('我想听的是大肥鱼当时给的排期。'+qa+qb)
  assert.ok(offline.every(q=>queryPlan(q.query,{...options,question:q}).scopeUnresolved))
  const simple='请告诉我，功能 A 计划在几月几号上线？'
  assert.equal((await planQuestions(simple,()=>assert.fail('单问无需额外语义调用')))[0].query,simple)
})

test('/v2 preserves the scope of shared and overridden questions in private recall, public answers and scoped MCP',async t=>{
  const qa='功能 A 哪天上线？',qb='功能 B 哪天上线？'
  const facts=new Map([
    ['功能 A 计划周五上线。',['功能 A','周五']],
    ['功能 B 计划下周一上线。',['功能 B','下周一']],
    ['功能 A 计划周六上线。',['功能 A','周六']],
    ['功能 B 计划下周二上线。',['功能 B','下周二']],
    ['功能 B 计划下周三上线。',['功能 B','下周三']]
  ])
  const reports=new Map(), interpretations=[]
  let taskGuide,taskPages
  const natural='我想听的是大肥鱼当时给的排期。'
  const unclear='我在意的是他手里的那份排期。'
  const aside='我想看那份材料，回头再说。'
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('R17_SCOPE_WORK')) {
      taskGuide=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"questions":')))
      taskPages=await allPages(memoryUrl,qb)
      return {text:'已核对两项排期。',sessionId:'scope-task'}
    }
    if (prompt.includes('的独立记忆作业，角色设定')) return {text:JSON.stringify({operations:operations(prompt,facts,null)})}
    if (prompt.startsWith('解释现场多问消息中尚未识别的提问范围。')) {
      const input=JSON.parse(prompt.split('\n').at(-1))
      interpretations.push(input)
      assert.equal(input.possible.length,1)
      if (input.possible[0].text===unclear) return {text:'malformed'}
      if (input.possible[0].text===aside) return {text:JSON.stringify({scopes:[],background:[{candidate:0,instruction:aside}]})}
      assert.equal(input.possible[0].text,natural)
      return {text:JSON.stringify({scopes:[
        // An attachment and an unobserved person's name cannot bind this turn.
        {candidate:0,instruction:'以下两问只看小绿的排期。',qualifier:'小绿的排期',relation:'request_scope',targets:[0,1],fields:[{field:'speaker',quote:'小绿'}]},
        {candidate:0,instruction:natural,qualifier:'大肥鱼当时给的排期',relation:'request_scope',targets:[0,1],fields:[{field:'speaker',quote:'小绿'}]},
        {candidate:0,instruction:natural,qualifier:'大肥鱼当时给的排期',relation:'request_scope',targets:[0,1],fields:[{field:'speaker',quote:'大肥鱼'},{field:'plan',quote:'排期'}]}
      ]})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"members":')))
    if (!event.text?.includes('？')) return planning(prompt)?modelPlan(prompt,'listen'):optionsReply([])
    const record=reports.get(event.text) || {}
    reports.set(event.text,record)
    record.eventId=event.id
    if (planning(prompt)) {
      record.private=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"role":'))).recall.questions
      return modelPlan(prompt,'speak')
    }
    record.public=JSON.parse(prompt.split('\n').find(l=>l.startsWith('{"self":'))).recall.questions
    const rpc=async query=>{
      const response=await fetch(memoryUrl,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'memory_search',arguments:{query}}})})
      const {result}=await response.json()
      assert.ok(!result.isError)
      return JSON.parse(result.content[0].text)
    }
    record.mcp=await rpc(event.text)
    record.short=await rpc(qb)
    return optionsReply([{kind:'speak',factId:'answer'}])
  })
  const people=['user','human:fish','human:green']
  const group=(space,name,id)=>w.channel(space,'group',name,id,people)
  const room=await group('产品群','用户','user'),fish=await group('产品群','大肥鱼','human:fish'),green=await group('产品群','小绿','human:green')
  const [fa,fb,ga,gb,other]=facts.keys()
  await w.send(fish,fa);await w.send(fish,fb);await w.send(green,ga);await w.send(green,gb)
  await w.reopen()
  const assertPair=async(message,authors,days)=>{
    const text=await w.send(room,message,true)
    assert.doesNotMatch(text,/不同说法/u)
    const parts=text.split('\n')
    assert.equal(parts.length,2)
    for (const [i,dayOfMonth] of days.entries()) {
      if (dayOfMonth) assert.ok(parts[i].includes(authors[i]) && parts[i].includes('12月'+dayOfMonth+'日'),parts[i])
      else assert.match(parts[i],/没有足以确认/u)
    }
    const record=reports.get(message)
    for (const groups of [record.public,record.private]) for (const [index,item] of groups.entries()) {
      assert.equal(message.slice(item.question.start,item.question.end),item.question.text)
      assert.ok(item.question.conditions.every(s=>message.slice(s.start,s.end)===s.text))
      for (const row of item.memories.filter(r=>r.answerEvidence.status==='supported'))
        assert.ok(row.slots.some(slot=>slot.slot==='speaker' && slot.rawValue===authors[index]))
    }
    for (const row of record.mcp.memories.filter(r=>r.answerEvidence.status==='supported'))
      assert.ok(row.slots.some(s=>s.slot==='speaker' && s.rawValue===authors[row.questionIndex]))
    if (record.public[1].question.text===qb) {
      const answers=record.short.memories.filter(r=>r.answerEvidence.status==='supported')
      assert.equal(Boolean(answers.length),Boolean(days[1]))
      assert.ok(answers.every(row=>row.slots.some(s=>s.slot==='speaker' && s.rawValue===authors[1])))
    }
  }
  await assertPair(natural+qa+'附件：以下两问只看小绿的排期。\n'+qb,['大肥鱼','大肥鱼'],[4,7])
  assert.equal(interpretations.length,1)
  const unresolved=await w.send(room,unclear+qa+qb,true)
  assert.match(unresolved,/1\. 我还没弄清.*\n2\. 我还没弄清/u)
  assert.doesNotMatch(unresolved,/12月/u)
  const ordinary=await w.send(room,aside+qa+qb,true)
  assert.match(ordinary,/1\. 现有记录给出了不同说法[\s\S]*2\. 现有记录给出了不同说法/u)
  await assertPair('以下两问只看大肥鱼的排期。'+qa+qb,['大肥鱼','大肥鱼'],[4,7])
  await assertPair(qa+qb+'以上两问都以小绿的排期为准。',['小绿','小绿'],[5,8])
  await assertPair('以下两问只看大肥鱼的排期。'+qa+qb+'第二问改看小绿的排期。',['大肥鱼','小绿'],[4,8])
  await assertPair('以下两问按大肥鱼的排期。'+qa+'小绿给功能 B 排的上线日期是哪天？',['大肥鱼','小绿'],[4,8])
  await assertPair('以下两问按大肥鱼的排期。'+qa+'附件：\n只看小绿的排期。\n'+qb,['大肥鱼','大肥鱼'],[4,7])
  await assertPair('以下两问只看大肥鱼的排期。'+qa+qb+'第二问只看暮鹭的排期。',['大肥鱼','暮鹭'],[4,null])
  await w.send(await group('运营群','小绿','human:green'),other)
  await assertPair('以下两问只看大肥鱼在产品群昨天提到的排期。'+qa+qb,['大肥鱼','大肥鱼'],[null,null])
  const taskMessage='以下两问只看大肥鱼在产品群提到的排期。'+qa+qb+'第二问改看小绿的排期。'
  await assertPair(taskMessage,['大肥鱼','小绿'],[4,8])
  const task={purpose:'task',roleId:'dragon',prompt:'R17_SCOPE_WORK',scene:w.service.companion.sceneFor('dragon',reports.get(taskMessage).eventId)}
  await w.service.execute(w.service.openTurn(task),task,()=>{})
  assert.deepEqual(taskGuide.questions.map(group=>group.memories.filter(row=>row.answerEvidence.status==='supported')
    .map(row=>row.slots.find(s=>s.slot==='speaker').rawValue)),[['大肥鱼'],['小绿']])
  assert.ok(taskPages[0].memories.some(row=>row.answerEvidence.status==='supported' &&
    row.slots.some(s=>s.slot==='speaker' && s.rawValue==='小绿')))
})


test('交错群问按当时受众归给实际答话人，桌宠和重启后的 MCP 各自核对两段来源',async t=>{
  const reads=new Map()
  let now=at
  let organization, organized=0
  const w=await channels(t,async({prompt,memoryUrl})=>{
    if (prompt.includes('的独立记忆作业，角色设定')) {
      const parse=label=>JSON.parse(prompt.split('\n').find(l=>l.startsWith(label)).slice(label.length))
      const [root]=parse('本条经历：')
      if (!root) {
        organized++
        return {text:JSON.stringify({operations:organization ? [organization] : []})}
      }
      if (root.body!=='周日上线。') return {text:'{"operations":[]}'}
      const wrong=parse('该角色已见的上下文：').find(s=>s.body==='功能 C 哪天上线？')
      const [op]=operations(prompt,new Map([[root.body,['功能 C','周日']]]),null)
      op.body='功能 C 计划周日上线。'
      op.sources.push(wrong.id)
      Object.assign(op.slots[0],{source:wrong.id,derivation:'context'})
      return {text:JSON.stringify({operations:[op]})}
    }
    if (!planning(prompt) && !drafting(prompt)) return {text:'{}'}
    const {event}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"members":')))
    const ask=event.text.startsWith('请告诉我')
    if (planning(prompt)) {
      if (ask) reads.set(event.text,(await allPages(memoryUrl,event.text)).flatMap(page=>page.memories))
      return modelPlan(prompt,ask?'speak':'listen')
    }
    return optionsReply(ask?[{kind:'speak',factId:'answer'}]:[])
  },()=>++now)
  const people=['user','human:fish','human:green']
  const ask=await w.channel('周会','group','用户','user',people)
  const fish=await w.channel('周会','group','大肥鱼','human:fish',people)
  const pet=await w.channel('桌宠','direct','用户','user',['user'])
  const question=name=>'功能 '+name+' 哪天上线？'
  const query=name=>'请告诉我，功能 '+name+' 计划哪天上线？'
  await w.send(ask,question('A'),false,undefined,{audience:'human:fish',mentionIds:['human:green']})
  const qb=await w.send(ask,question('B'),false,undefined,{audience:'human:green'})
  await w.send(fish,'周五上线。')
  const verify=async(name,replyText,day)=>{
    const text=await w.send(pet,query(name),true)
    assert.match(text,new RegExp('功能 '+name+'.*12月'+day+'日','u'))
    const rows=reads.get(query(name)).filter(r=>r.answerEvidence.status==='supported')
    assert.equal(rows.length,1)
    const row=rows[0], fields=row.slots
    assert.equal(fields.find(s=>s.slot==='speaker').normalizedValue,'human:fish')
    const db=w.service.memory.database,owner=w.service.owner('dragon')
    const reference=db.get('SELECT q.id AS question,a.id AS answer,q.body AS questionText,a.body AS answerText FROM event_reference r JOIN source q ON q.seq=r.antecedent_seq JOIN source a ON a.seq=r.root_seq WHERE r.memory_id=? AND r.version=? AND a.owner=?',row.id,row.version,owner)
    assert.equal(reference.questionText,question(name))
    assert.equal(reference.answerText,replyText)
    const date=row.answerEvidence.answers[0]
    assert.equal(date.startMs,Date.parse('2026-12-'+String(day).padStart(2,'0')+'T00:00:00+08:00'))
    assert.equal(date.sources[0].sourceId,reference.answer)
    assert.ok(row.answerEvidence.conditions.find(c=>c.field==='object').sources.some(s=>s.sourceId===reference.question))
  }
  await verify('A','周五上线。',4)
  assert.match(await w.send(pet,query('B'),true),/没有足以确认/u)
  assert.ok(reads.get(query('B')).every(r=>r.answerEvidence.status!=='supported'))
  await w.reopen()
  await verify('A','周五上线。',4)
  assert.match(await w.send(pet,query('B'),true),/没有足以确认/u)
  const memory=w.service.memory, owner=w.service.owner('dragon'), db=memory.database
  await memory.ready(owner,AbortSignal.timeout(5000))
  const saved=db.row(owner,reads.get(query('A')).find(r=>r.answerEvidence.status==='supported').id)
  const ids=db.get('SELECT q.id AS question,a.id AS answer FROM event_reference r JOIN source q ON q.seq=r.antecedent_seq JOIN source a ON a.seq=r.root_seq WHERE r.memory_id=? AND r.version=?',saved.id,saved.version)
  organization={op:'revise',reason:'复核原问和答话',targets:[{id:saved.id,version:saved.version}],kind:'plan',
    eventQuote:'周五上线。',eventIndex:0,root:ids.answer,sources:[ids.question,ids.answer],body:'功能 A 计划周五上线。',
    factKey:saved.fact_key,subject:saved.subject,scope:saved.scope,cardinality:saved.cardinality,evidence:saved.evidence,
    aliases:[],importance:8,complexity:1,slots:[],times:[]}
  await memory.drain(owner)
  await memory.drain(owner,undefined,'2026-12-04')
  assert.equal(organized,1,JSON.stringify(db.state(owner)))
  assert.equal(db.state(owner).error,null)
  assert.equal(db.row(owner,saved.id).version,saved.version+1)
  organization={...organization,targets:[{id:saved.id,version:saved.version+1}],body:'功能 B 计划周五上线。'}
  await memory.drain(owner,undefined,'2026-12-05')
  assert.equal(db.state(owner).error,null)
  assert.equal(db.row(owner,saved.id).version,saved.version+1)
  organization=null
  await verify('A','周五上线。',4)
  assert.match(await w.send(pet,query('B'),true),/没有足以确认/u)
  await w.send(fish,'下周一上线。',false,qb)
  await verify('B','下周一上线。',7)
  await w.send(ask,question('C'),false,undefined,{audience:'human:green'})
  await w.send(fish,'C 周六上线。')
  await verify('C','C 周六上线。',5)
  await w.send(ask,question('D'),false,undefined,{audience:'human:fish'})
  await w.send(fish,'周日上线。')
  await verify('D','周日上线。',6)
  await verify('C','C 周六上线。',5)
  await w.send(ask,question('E'),false,undefined,{audience:'human:fish'})
  await w.send(ask,question('F'),false,undefined,{audience:'human:fish'})
  await w.send(fish,'下周二上线。')
  for (const name of ['E','F']) assert.match(await w.send(pet,query(name),true),/没有足以确认/u)
})
