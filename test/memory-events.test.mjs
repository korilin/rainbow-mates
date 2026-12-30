import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
import { resolveMemoryTime, selectAntecedent } from '../partner-server/memory/event.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { encoderVersion, dimension } from '../partner-server/memory/encoder.mjs'

const zone = 'Asia/Shanghai'
const at = date => Date.parse(date + 'T12:00:00+08:00')
const start = date => Date.parse(date + 'T00:00:00+08:00')
const thursday = at('2026-12-03')
const tuesday = at('2026-12-08')
const owner = '龙娘'
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rainbow-episode-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return join(dir, 'memory.sqlite')
}
const dbFor = t => {
  const db = new MemoryDatabase(folder(t))
  t.after(() => db.close())
  return db
}
const source = (id, body, atMs = thursday, extra = {}) => ({ id, ref: id, body, at: atMs, receivedAt: atMs,
  kind: 'role', speaker: 'fish', speakerName: '大肥鱼', spaceId: 'room-A', spaceName: '群 A', timezone: zone, ...extra })
const initial = [
  source('m10', '功能 A 怎么排期？', thursday - 1000),
  source('m11', '计划周五上线。', thursday, { replyTo: 'm10' }),
]
const proposal = {
  op: 'add', reason: '后续上线排期', targets: [], root: 'm11', eventIndex: 0, sources: ['m10', 'm11'],
  kind: 'plan', body: '大肥鱼说功能 A 计划周五上线。', factKey: 'release.a', subject: '功能A', scope: '',
  cardinality: 'single', evidence: 'unverified', importance: 8, complexity: 1, aliases: ['发布'], validUntil: null,
  slots: [{ slot: 'object', value: '功能A', source: 'm10', quote: '功能 A', derivation: 'context' },
    { slot: 'action', value: '上线', source: 'm11', quote: '上线', derivation: 'direct' }],
  times: [{ role: 'target_time', text: '周五', source: 'm11', quote: '周五', derivation: 'direct', direction: 'future' }],
}
function prepare(db) {
  db.capture(owner, 'seen-10', [initial[0]], thursday)
  db.commit(owner, db.pending(owner), [], thursday)
  db.capture(owner, 'seen-11', [initial[1]], thursday)
}
function publish(db, operation, now, candidates = []) {
  const sources = db.pending(owner, undefined, 1)
  const context = db.contextSources(owner, sources[0])
  const ops = parseProposal(JSON.stringify({ operations: [operation] }), { sources, context, candidates, now,
    targetSources: db.candidateSources(owner, candidates), organizing: false })
  db.commit(owner, sources, ops, now)
}

test('calendar uses the original civil clock, DST boundaries, speaker intent and unresolved precision', () => {
  const date = (raw, anchor, timezone = zone, direction = 'future') => resolveMemoryTime(raw, anchor, timezone, { direction })
  assert.equal(date('周五', thursday).startMs, start('2026-12-04'))
  assert.equal(date('这周五', tuesday).startMs, start('2026-12-11'))
  assert.equal(date('下周一', thursday).startMs, start('2026-12-07'))
  assert.equal(date('上周五', tuesday).startMs, start('2026-12-04'))
  assert.equal(date('下周五', at('2026-12-30')).startMs, start('2027-01-08'))
  assert.equal(date('2026-02-29', thursday).resolution, 'unresolved')
  assert.equal(date('周五', at('2026-12-05'), zone, 'unknown').resolution, 'ambiguous')
  assert.equal(date('过阵子', thursday).startMs, null)
  assert.equal(date('周五前', thursday).rule.inclusive, null)
  assert.equal(date('每周五', thursday).rule.isoWeekday, 5)
  const dst = date('2026-03-08', thursday, 'America/New_York')
  assert.equal(dst.endMs - dst.startMs, 23 * 3_600_000)
  assert.equal(date('2026-03-08T02:30', thursday, 'America/New_York').resolution, 'ambiguous')
  assert.equal(date('2026-11-01T01:30', thursday, 'America/New_York').resolution, 'ambiguous')
})

test('回问只取同场问题，动作与说话人必须相符；现场预算截断时不能以最近的一句定案',t=>{
  const db=dbFor(t)
  const capture=(id,body,extra={})=>db.capture(owner,id,[source(id,body,thursday,extra)],thursday)
  const atRoot=id=>db.get('SELECT * FROM source WHERE owner=? AND id=?',owner,id)
  capture('ask','大肥鱼，功能 S 什么时候验收？',{speaker:'lin',speakerName:'小林'})
  capture('other','小绿，功能 T 什么时候验收？',{speaker:'lin',speakerName:'小林'})
  for(let i=0;i<90;i++) capture('aside'+i,'我先去开会。',{speaker:'green',speakerName:'小绿'})
  capture('correct','回答小林刚才的验收问题，下周一。')
  let root=atRoot('correct'), history=db.replyHistory(owner,root)
  assert.ok(history.rows.length<20)
  assert.equal(selectAntecedent(root,history).id,'ask')
  capture('different','回答刚才的验收问题，下周一我去休假。')
  root=atRoot('different')
  assert.equal(selectAntecedent(root,db.replyHistory(owner,root)),undefined)
  capture('wrong-person','回答刚才的验收问题，周五。',{speaker:'visitor',speakerName:'访客'})
  root=atRoot('wrong-person')
  assert.equal(selectAntecedent(root,db.replyHistory(owner,root)),undefined)
  for(let i=0;i<72;i++) capture('issue'+i,'大肥鱼，功能 D'+i+' 哪天上线？',{speaker:'lin',speakerName:'小林'})
  capture('ambiguous','回刚才的上线问题，周五。')
  root=atRoot('ambiguous')
  history=db.replyHistory(owner,root)
  assert.equal(history.complete,false)
  assert.ok(history.rows.length<80)
  assert.equal(selectAntecedent(root,history),undefined)
  capture('ordinary','功能 Z 计划下周五上线。')
  assert.equal(db.replyHistory(owner,atRoot('ordinary')).rows.length,12)
})

test('排期问答的原文能独立确定种类、对象、动作与目标日期，其他已听见的事件分别保存',()=>{
  const question='大肥鱼，功能 A 哪天上线？', answer='回你刚才的上线问题，三天后。', preference='我喜欢蓝色。'
  const root={seq:2,id:'answer',kind:'user',speaker:'fish',speaker_name:'大肥鱼',at:thursday,timezone:zone,space_id:'room'}
  const parent={...root,seq:1,id:'question',body:question,speaker:'alice',speaker_name:'用户',at:thursday-60_000}
  const op=(kind,quote,slots=[])=>({...proposal,root:root.id,sources:[root.id,parent.id],kind,eventQuote:quote,body:quote,slots,times:[]})
  const parse=(body,ops,questionBody=question,kind='user')=>parseProposal(JSON.stringify({operations:ops}),
    {sources:[{...root,body,kind}],context:[{...parent,body:questionBody}],candidates:[],now:thursday})
  const check=event=>{
    assert.equal(event.kind,'plan')
    assert.deepEqual(event.slots.filter(s=>['action','object'].includes(s.slot)).map(s=>[s.rawValue,s.source.id]).sort(),
      [['功能 A','question'],['上线','question']].sort())
    assert.deepEqual(event.times.filter(t=>t.role!=='spoken_at').map(t=>[t.role,t.rawText,t.source.id,t.startMs]),
      [['target_time','三天后','answer',start('2026-12-06')]])
    assert.equal(event.root.body.slice(event.passage.start,event.passage.end),answer)
  }
  for (const kind of ['fact','experience','state']) check(parse(answer,[op(kind,answer)])[0])
  check(parse(answer,[])[0])
  const [pref,plan]=parse(preference+answer,[op('preference',preference,[{slot:'value',value:'蓝色',quote:'蓝色',source:root.id,derivation:'direct'}])])
  check(plan)
  assert.equal(pref.kind,'preference')
  assert.equal(pref.root.body.slice(pref.passage.start,pref.passage.end),preference)
  const comma=answer.slice(0,-1)+'，另外'+preference
  const clauses=parse(comma,[op('preference',preference,[{slot:'value',value:'蓝色',quote:'蓝色',source:root.id,derivation:'direct'}])])
  assert.deepEqual(clauses.map(e=>[e.kind,e.root.body.slice(e.passage.start,e.passage.end)]),
    [['plan',answer.slice(0,-1)],['preference',preference]])
  for (const [body,q,kind] of [
    ['回你刚才的上线问题，三天后吗？',question,'user'],[answer,'功能 A 实际是哪天上线的？','user'],
    ['回你刚才的上线问题，三天前。',question,'user'],[answer,question,'tool'],[answer,question,'task_state']
  ]) {
    const events=parse(body,[op('state',body)],q,kind)
    assert.deepEqual(events.map(e=>e.kind),['state'])
  }
  const clipped=answer.slice(0,-1)+'？'
  assert.deepEqual(parse(clipped,[op('fact','三天后')]).map(e=>e.kind),['fact'])
})

test('source, typed event, per-field quotes and receipt-date revisions share the same version', t => {
  const db = dbFor(t)
  prepare(db)
  db.capture('别的角色', 'seen-10', [source('m10', '秘密功能')], thursday)
  db.capture(owner, 'other-room', [source('other', '功能 B', thursday - 5, { spaceId: 'room-B' })], thursday)
  const root = db.pending(owner)[0]
  assert.deepEqual(db.contextSources(owner, root).map(s => s.body), ['功能 A 怎么排期？'])
  assert.throws(() => publish(db, { ...proposal, slots: [{ ...proposal.slots[0], quote: '功能 B' }] }, tuesday), /引文/)
  assert.throws(() => publish(db, { ...proposal, slots: [{ ...proposal.slots[0], value: '功能 B' }] }, tuesday), /字段值/)
  publish(db, proposal, tuesday)
  const current = db.recent(owner, tuesday)[0]
  const a = db.describe(current, tuesday, 'room-B')
  assert.equal(a.kind, 'plan')
  assert.match(a.body, /2026-12-04/)
  assert.equal(a.slots.find(s => s.slot === 'object').evidence[0].sourceId, 'm10')
  assert.equal(a.slots.find(s => s.slot === 'speaker').normalizedValue, 'fish')
  assert.equal(a.slots.some(s => s.slot === 'actor'), false)
  assert.equal(a.times.find(time => time.role === 'target_time').startMs, start('2026-12-04'))
  assert.equal(a.knownFrom, thursday)
  db.commit(owner, db.pending(owner), [], tuesday)
  db.capture(owner, 'seen-20', [source('m20', '功能 A 上线改为这周五。', tuesday)], tuesday)
  const changed = { ...proposal, op: 'revise', targets: [{ id: a.id, version: 1 }], sources: ['m20'], root: 'm20',
    body: '功能 A 上线改到这周五。', slots: proposal.slots.map(s => ({ ...s, source: 'm20', derivation: 'direct' })),
    times: [{ ...proposal.times[0], source: 'm20', text: '这周五', quote: '这周五' }] }
  publish(db, changed, tuesday, [a])
  assert.equal(db.rowsFor(owner, [a], tuesday, '').length, 0)
  assert.deepEqual(db.rowsFor(owner, [a], tuesday, '', { asOf: tuesday - 1 })[0].sources.map(s => s.id), ['m10', 'm11'])
  assert.equal(db.rowsFor(owner, [a], tuesday, '', { asOf: tuesday }).length, 0)
  assert.equal(db.rowsFor(owner, [{ id: a.id, version: 2 }], tuesday, '')[0].times.find(t => t.role === 'target_time').startMs, start('2026-12-11'))
  db.commit(owner, [], [{ op: 'forget', targets: [{ id: a.id, version: 2 }] }], tuesday)
  assert.equal(db.rowsFor(owner, [a], tuesday, '', { asOf: thursday }).length, 0)
  assert.equal(db.get('SELECT count(*) AS n FROM slot_evidence').n, 0)
  assert.equal(db.get('SELECT count(*) AS n FROM memory_time').n, 0)
  assert.equal(db.get("SELECT body FROM source WHERE owner=? AND id='m11'", owner).body, null)
})

test('工作中状态、他人转述、旁引回执不能冒充已核实任务结果',t=>{
  const db=dbFor(t)
  const make = (id,kind,scope,body) => source(id,body,thursday,{kind,scope,receiptStatus:'success',speaker:'executor'})
  const receipt=make('real','task','task:42','任务 42 成功，已交付')
  const tool=make('tool','tool','task:42','命令执行成功')
  const state=make('working','task_state','task:42','任务 42 正在进行')
  const speaker=make('rumor','user','','据说任务 42 成功')
  for(const item of [receipt,tool,state,speaker]) db.capture(owner,item.id,[item],thursday)
  const batch=db.pending(owner)
  const rule=(root,scope='task:42',evidence=root.kind,proof=root,kind='result')=>{
    const op={...proposal,root:root.id,sources:[...new Set([root.id,proof.id])],kind,scope,evidence,slots:[
      {slot:'status',value:'成功',source:proof.id,quote:'成功',derivation:'direct'},
    ],times:[],body:root.body}
    return parseProposal(JSON.stringify({operations:[op]}),{sources:batch,context:[],candidates:[],now:thursday,roleId:owner})[0]
  }
  assert.equal(rule(receipt).evidence,'task')
  assert.equal(rule(tool).evidence,'tool')
  assert.equal(rule(receipt,'task:99').evidence,'unverified')
  assert.equal(rule(speaker,'task:42','tool',tool).evidence,'unverified')
  assert.equal(rule(receipt,'task:42','task',tool).evidence,'unverified')
  assert.throws(()=>rule(state,'task:42','task',tool),/证据/)
})

test('重复引文以对象所在分句或指定出现次数定位，未消歧时拒绝借证',t=>{
  const db=dbFor(t)
  const id='repeated'
  db.capture(owner,'repeat',[source(id,'功能 A 完成，功能 B 完成。继续。继续。')],thursday)
  const batch=db.pending(owner)
  const outcome=(index,object,quote,extra={})=>({...proposal,kind:'state',eventIndex:index,root:id,sources:[id],
    slots:[...(object?[{slot:'object',value:object,quote:object,source:id,derivation:'direct'}]:[]),
      {slot:'status',value:quote,source:id,quote,derivation:'direct'}],times:[],eventQuote:quote,...extra})
  const parse=ops=>parseProposal(JSON.stringify({operations:ops}),{sources:batch,context:[],candidates:[],now:thursday})
  const a=outcome(0,'功能 A','完成'),b=outcome(1,'功能 B','完成')
  const repeated=outcome(2,null,'继续')
  assert.throws(()=>parse([repeated]),/eventOccurrence/)
  const ops=parse([a,b,{...repeated,eventOccurrence:1},{...repeated,eventIndex:3,eventOccurrence:2}])
  assert.deepEqual(ops.map(op=>op.root.body.slice(op.passage.start,op.passage.end)),['功能 A 完成，','功能 B 完成。','继续','继续'])
  assert.ok(ops[2].passage.end<=ops[3].passage.start)
})

test('单值冲突要求相同条件、日期、版本下存在互斥值',t=>{
  const db=dbFor(t)
  const add=(id,value,condition,version,date)=>{
    const str='预览模式 '+condition+' '+version+' '+date+' 值 '+value
    db.capture(owner,id,[source(id,str)],thursday)
    const draft={...proposal,root:id,sources:[id],eventIndex:0,body:str,kind:'state',factKey:'配置模式',subject:'项目',
      slots:[['object','预览模式'],['condition',condition],['version',version],['value',value]].map(([slot,value])=>({
        slot,value,source:id,quote:value,derivation:'direct',
      })),times:[{role:'valid_from',text:date,quote:date,source:id,derivation:'direct',direction:'future'}]}
    publish(db,draft,thursday)
  }
  add('one','蓝色','白天','v1','周五')
  add('condition','红色','夜晚','v1','周五')
  add('version','红色','白天','v2','周五')
  add('date','红色','白天','v1','下周一')
  add('same','蓝色','白天','v1','周五')
  const reasons=id=>{
    const row=db.get('SELECT m.* FROM memory m JOIN event_proposal p ON p.memory_id=m.id JOIN source s ON s.seq=p.root_seq WHERE s.id=?',id)
    return db.describe(row,thursday,'').reasons
  }
  assert.ok(!reasons('one').includes('conflicting_evidence'))
  add('different','红色','白天','v1','周五')
  assert.ok(reasons('one').includes('conflicting_evidence'))
  assert.ok(!reasons('version').includes('conflicting_evidence'))
})

test('后台实际调度器重启后无新来信也按持久重试时间发布原有证据',async t=>{
  const filename=folder(t)
  let now=thursday
  const encoder={encode:async()=>{throw Error('offline')},close(){}}
  const first=new RoleMemory({filename,encoder,clock:()=>now,tickMs:0})
  prepare(first.database)
  first.configure({resolveRole:async()=>({role:{name:owner},run:async()=>{throw Error('暂时断线')}})})
  await first.drain(owner)
  const retry=first.database.state(owner).retry_at
  assert.ok(retry>now)
  first.close()
  const reopened=new RoleMemory({filename,encoder,clock:()=>now,tickMs:10})
  try {
    let calls=0
    reopened.configure({actors:()=>[owner],resolveRole:async()=>({role:{name:owner},run:async()=>{
      calls++;return {text:JSON.stringify({operations:[proposal]})}
    }})})
    await new Promise(resolve=>setTimeout(resolve,25))
    assert.equal(calls,0)
    now=retry
    const until=Date.now()+2000
    while (reopened.database.pending(owner).length && Date.now()<until) await new Promise(resolve=>setTimeout(resolve,10))
    assert.equal(calls,1)
    assert.equal(reopened.database.pending(owner).length,0)
    assert.equal(reopened.database.recent(owner,now).length,1)
    assert.equal(reopened.database.state(owner).attempts,0)
    await reopened.reindexing
  } finally { reopened.close() }
})

test('RoleMemory publishes lexical records offline and reindexes durably after restart', async t => {
  const filename = folder(t)
  const encodeError = { encode: async () => { throw Error('offline') }, close() {} }
  const first = new RoleMemory({ filename, encoder: encodeError, tickMs: 0, clock: () => tuesday })
  try {
    prepare(first.database)
    let attempts = 0
    first.configure({ resolveRole: async () => ({ role: { name: owner }, run: async ({ prompt }) => {
      assert.match(prompt, /功能 A 怎么排期/)
      if (++attempts === 1) return {text:JSON.stringify({operations:[{...proposal,eventQuote:'不存在的引文'}]})}
      assert.match(prompt,/上一份提案未写入.*eventQuote/u)
      const rejected=prompt.split('先前的候选输出（仅供核对，最多 6000 字符）：').at(-1)
      assert.equal(JSON.parse(JSON.parse(rejected)).operations[0].eventQuote,'不存在的引文')
      return { text: JSON.stringify({ operations: [proposal] }) }
    } }) })
    await first.drain(owner)
    assert.equal(attempts,2)
    await first.reindexing
    assert.equal(first.database.pending(owner).length, 0)
    assert.equal(first.database.get('SELECT count(*) AS n FROM memory_fts').n, 1)
    assert.equal(first.database.lackingVectors(tuesday).length, 1)
  } finally { first.close() }
  const offlineRecovered = { encode: async texts => ({ version: encoderVersion, dimension,
    vectors: texts.map(() => [new Float32Array(dimension).fill(1 / Math.sqrt(dimension))]) }), close() {} }
  const reopened = new RoleMemory({ filename, encoder: offlineRecovered, tickMs: 0, clock: () => tuesday })
  try {
    reopened.scheduleReindex()
    await reopened.reindexing
    assert.equal(reopened.database.lackingVectors(tuesday).length, 0)
    assert.equal(reopened.database.get('SELECT count(*) AS n FROM vectors').n, 1)
    reopened.capture(owner, 'replay', initial)
    assert.equal(reopened.database.pending(owner).length, 0)
  } finally { reopened.close() }
})

test('写入校验标出误用的消息 ID、过期候选版本和同批重复修改', () => {
  const candidate = { id: '46f5322a-6132-4487-8b70-be7d6c3784b6', version: 3, sources: [] }
  const options = { sources: [], candidates: [candidate], organizing: true, now: thursday }
  const change = target => ({ op: 'score', reason: '更新重要性', sources: [], targets: [target], importance: 5, complexity: 1 })
  const parse = operations => parseProposal(JSON.stringify({ operations }), options)
  assert.throws(() => parse([change({ id: 'message:m11', version: 1 })]), /operations\[0\].*消息的 source id/u)
  assert.throws(() => parse([change({ id: candidate.id, version: 2 })]), /当前 version 是 3/u)
  assert.throws(() => parse([change(candidate), change(candidate)]), /operations\[1\].*同一候选只能修改一次/u)
  assert.equal(parse([change(candidate)])[0].targets[0].version, 3)
})

test('a directly stated schedule remains queryable when the model proposes a generic fact', async t => {
  const filename=folder(t)
  const encoder={available:()=>false,close(){}}
  const store=new RoleMemory({filename,encoder,tickMs:0,clock:()=>thursday})
  try {
    const examples=[
      ['scheduled','我给功能 A 安排的上线时间是后年12月4日。','plan'],
      ['date-of-discussion','后年12月4日讨论功能 A 的上线计划。','fact'],
      ['question','功能 A 安排的上线时间是后年12月4日吗？','fact'],
      ['conditional','如果功能 A 计划后年12月4日上线。','fact'],
      ['separate','功能 A 计划上线，后年12月4日讨论风险。','fact'],
    ]
    for (const [id,body,kind] of examples) {
      const root=source(id,body)
      store.database.capture(owner,'saw-'+id,[root],thursday)
      const slot=(slot,value)=>({slot,value,source:id,quote:value,derivation:'direct'})
      const operation={...proposal,kind:'fact',root:id,sources:[id],body,eventQuote:body,
        factKey:id,cardinality:'multiple',slots:[slot('object','功能 A'),slot('action','上线')],
        times:id==='scheduled' ? [{role:'target_time',text:'后年12月4日',source:id,quote:'后年12月4日',direction:'future',derivation:'direct'}] : []}
      publish(store.database,operation,thursday)
      const event=store.database.get('SELECT kind,id FROM memory WHERE owner=? AND fact_key=?',owner,id)
      assert.equal(event.kind,kind,body)
      if (kind==='plan') {
        const target=store.database.get("SELECT * FROM memory_time WHERE memory_id=? AND time_role='target_time'",event.id)
        assert.equal(target.raw_text,'后年12月4日')
        assert.equal(target.start_ms,start('2028-12-04'))
        assert.equal(target.timezone,zone)
      }
    }
    const answer=await store.searchForTurn(owner,'大肥鱼给功能 A 安排的上线日期是哪天？',{queryAt:thursday,timeZone:zone})
    assert.ok(answer.results.some(r=>r.kind==='plan' && r.answerEvidence.status==='supported' &&
      r.answerEvidence.answers.some(a=>a.startMs===start('2028-12-04'))))
  } finally {store.close()}
})


test('受众、转问与回答者的收件人按现场 ID 消歧，抄送、群发及重名保留竞争问题',t=>{
  const db=dbFor(t)
  const members=[['lin','小林'],['lin2','小林'],['fish','大肥鱼'],['green','小绿']].map(([id,name])=>({id,name,kind:'human'}))
  let sent=thursday
  const add=(room,id,body,actor='lin',audience='group',mentionIds=[])=>{
    const scene={visibility:'group',audience,audienceSource:audience==='group'?'channel':'explicit',
      audienceKind:audience==='group'?'group':'human',mentionIds,members}
    db.capture(owner,id,[source(room+id,body,++sent,{spaceId:room,scene,kind:'user',
      speaker:actor,speakerName:members.find(m=>m.id===actor).name})],thursday)
    return db.get('SELECT * FROM source WHERE owner=? AND id=?',owner,room+id)
  }
  const selected=row=>selectAntecedent(row,db.replyHistory(owner,row))?.id
  const a=add('busy','q','功能 A 哪天上线？','lin','fish',['green'])
  for(let i=0;i<75;i++) add('busy','q'+i,'功能 X'+i+' 哪天上线？','lin','green')
  assert.equal(selected(add('busy','a','周五上线。','fish')),a.id)
  add('various','a','功能 A 哪天上线？','lin','fish')
  const b=add('various','b','转问大肥鱼，功能 B 哪天上线？','lin2')
  assert.equal(selected(add('various','ans','周五上线。','fish','lin2')),b.id)
  assert.equal(selected(add('various','amb','回答小林刚才的上线问题，周五。','fish')),undefined)
  for(const [room,first,ids] of [['all','大家，功能 A 哪天上线？',[]],['copy','@小绿（抄送），功能 A 哪天上线？',['green']]]) {
    add(room,'q',first,'lin','group',ids)
    add(room,'next','功能 B 哪天上线？','lin','fish')
    assert.equal(selected(add(room,'ans','周五上线。','fish')),undefined)
  }
  add('names','q','小林，功能 A 哪天上线？','fish')
  assert.equal(selected(add('names','ans','周五上线。','lin')),undefined)
})
