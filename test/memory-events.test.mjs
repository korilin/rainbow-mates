import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDatabase } from '../partner-server/memory/database.mjs'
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
  eventQuote:initial[1].body,kind: 'plan', body: '大肥鱼说功能 A 计划周五上线。', factKey: 'release.a', subject: '功能A', scope: '',
  cardinality: 'single', evidence: 'unverified', importance: 8, complexity: 1, aliases: ['发布'], validUntil: null,
  slots: [{ slot: 'object', value: '功能A', source: 'm10', quote: '功能 A', derivation: 'context' },
    { slot: 'action', value: '上线', source: 'm11', quote: '上线', derivation: 'direct' }],
  times: [{ role: 'target_time', text: '周五', source: 'm11', quote: '周五', derivation: 'direct', expr:{op:'weekday',isoDay:5,weekOffset:0} }],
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

test('source, typed event, per-field quotes and receipt-date revisions share the same version', t => {
  const db = dbFor(t)
  prepare(db)
  db.capture('别的角色', 'seen-10', [source('m10', '秘密功能')], thursday)
  db.capture(owner, 'other-room', [source('other', '功能 B', thursday - 5, { spaceId: 'room-B' })], thursday)
  const root = db.pending(owner)[0]
  assert.deepEqual(db.contextSources(owner, root).map(s => s.body), ['功能 A 怎么排期？'])
  assert.throws(() => publish(db, { ...proposal, slots: [{ ...proposal.slots[0], quote: '功能 B' }] }, tuesday), /引用/)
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
    eventQuote:'功能 A 上线改为这周五。',body: '功能 A 上线改到这周五。', slots: proposal.slots.map(s => ({ ...s, source: 'm20', derivation: 'direct' })),
    times: [{ ...proposal.times[0], source: 'm20', text: '这周五', quote: '这周五' }] }
  publish(db, changed, tuesday, [a])
  assert.equal(db.rowsFor(owner, [a], tuesday, '').length, 0)
  assert.deepEqual(db.rowsFor(owner, [a], tuesday, '', { asOf: tuesday - 1 })[0].sources.map(s => s.id), ['m10', 'm11'])
  assert.equal(db.rowsFor(owner, [a], tuesday, '', { asOf: tuesday }).length, 0)
  assert.equal(db.rowsFor(owner, [{ id: a.id, version: 2 }], tuesday, '')[0].times.find(t => t.role === 'target_time').startMs, start('2026-12-11'))
  db.forget(owner,a.id,2,tuesday)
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
      {slot:'status',value:'成功',source:proof.id,quote:'成功',derivation:proof===root?'direct':'context'},
    ],times:[],eventQuote:root.body,body:root.body}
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
  const a=outcome(0,'功能 A','完成',{eventQuote:'功能 A 完成，'}),b=outcome(1,'功能 B','完成',{eventQuote:'功能 B 完成。'})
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
    const draft={...proposal,root:id,sources:[id],eventIndex:0,body:str,eventQuote:str,kind:'state',factKey:'配置模式',subject:'项目',
      slots:[['object','预览模式'],['condition',condition],['version',version],['value',value]].map(([slot,value])=>({
        slot,value,source:id,quote:value,derivation:'direct',
      })),times:[{role:'valid_from',text:date,quote:date,source:id,derivation:'direct',expr:date==='周五'?{op:'weekday',isoDay:5,weekOffset:0}:{op:'weekday',isoDay:1,weekOffset:1}}]}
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

test('共享数据库的观察事务回滚时无半条记忆，角色隔离不依赖当前群成员',t=>{
  const primary=dbFor(t)
  const db=new MemoryDatabase(primary.filename,primary.db)
  primary.db.exec('BEGIN IMMEDIATE')
  db.capture(owner,'first',initial,thursday)
  assert.equal(primary.pending(owner).length,2)
  primary.db.exec('ROLLBACK')
  assert.deepEqual(primary.pending(owner),[])
  prepare(db)
  publish(db,proposal,tuesday)
  const [row]=db.recent(owner,tuesday)
  assert.deepEqual(db.rowsFor('another',[row],tuesday,''),[])
  assert.throws(()=>db.capture(owner,'conflict',[{...initial[0],body:'假消息'}],thursday),/覆盖/)
  db.close()
  assert.equal(primary.rowsFor(owner,[row],tuesday,'').length,1)
})

test('只有新证据的同一说话人能更改原计划，转述者可单独保留一份说法',t=>{
  const db=dbFor(t)
  prepare(db)
  publish(db,proposal,thursday)
  const [old]=db.recent(owner,tuesday).map(row=>db.describe(row,tuesday,''))
  const statement='功能 A 计划周五上线。'
  db.capture(owner,'other',[source('other',statement,tuesday,{speaker:'other'})],tuesday)
  const update={...proposal,root:'other',sources:['other'],eventQuote:statement,
    slots:proposal.slots.map(slot=>({...slot,source:'other',derivation:'direct'})),
    times:proposal.times.map(time=>({...time,source:'other'}))}
  assert.throws(()=>publish(db,{...update,op:'revise',targets:[old]},tuesday,[old]),/归属/)
  publish(db,update,tuesday)
  assert.equal(db.recent(owner,tuesday).length,2)
  assert.equal(db.row(owner,old.id).version,1)
})

test('沉默时没有提案就不伪造排期，短期原文与已举证的经历分开清理',t=>{
  const db=dbFor(t)
  prepare(db)
  publish(db,proposal,thursday)
  db.capture(owner,'m3',[source('m3','功能 A 周五上线！')],thursday)
  const sources=db.pending(owner)
  const empty=parseProposal('{"operations":[]}',{sources,now:thursday})
  assert.deepEqual(empty,[])
  db.commit(owner,sources,empty,thursday)
  const future=thursday+365*86400000
  db.cleanup(owner,future)
  assert.equal(db.get("SELECT body FROM source WHERE id='m3'").body,null)
  assert.equal(db.get("SELECT body FROM source WHERE id='m10'").body,initial[0].body)
  const [row]=db.recent(owner,future)
  const before=db.describe(row,future,'').strength
  assert.ok(before>0 && before<0.2)
  for(const id of ['read','read']) db.use(owner,id,'ref',[{...row,reason:'日期'}],new Map([[row.id,row.version]]),future)
  assert.ok(Math.abs(db.describe(db.row(owner,row.id),future,'').strength-before-0.1)<1e-6)
})

test('失效时间取自有效期证据，失效的当下不再采纳但仍能回看历史和撤销',t=>{
  const db=dbFor(t)
  const id='policy',body='临时通行权限有效至周五'
  db.capture(owner,id,[source(id,body)],thursday)
  const record={...proposal,root:id,kind:'state',body,eventQuote:body,sources:[id],
    slots:[],times:[{...proposal.times[0],role:'valid_to',source:id}]}
  assert.throws(()=>publish(db,{...record,validUntil:thursday+1},thursday),/valid_to/)
  publish(db,record,thursday)
  const [row]=db.recent(owner,thursday)
  const expires=start('2026-12-05')
  assert.equal(row.valid_until,expires)
  db.cleanup(owner,expires)
  assert.equal(db.rowsFor(owner,[row],expires,'').length,0)
  assert.equal(db.rowsFor(owner,[row],expires,'',{asOf:expires-1}).length,1)
  assert.equal(db.rowsFor(owner,[row],expires,'',{asOf:expires}).length,0)
  db.forget(owner,row.id,row.version,expires+1)
  assert.equal(db.rowsFor(owner,[row],expires+1,'',{asOf:expires-1}).length,0)
})

test('群内不挂引用也可凭实际听见的上下文补全对象，不能借用未见的前文', t => {
  const db=dbFor(t)
  db.capture(owner,'seen-10',[initial[0]],thursday)
  db.commit(owner,db.pending(owner),[],thursday)
  const message=source('m11','计划周五上线。',thursday,{scene:{replyIntent:'independent'}})
  db.capture(owner,'seen-11',[message],thursday)
  db.capture('旁人','seen-11',[message],thursday)
  assert.deepEqual(db.contextSources('旁人',db.pending('旁人')[0]),[])
  publish(db,proposal,thursday)
  const row=db.describe(db.recent(owner,thursday)[0],thursday,'')
  assert.equal(row.slots.find(s=>s.slot==='object').evidence[0].sourceId,'m10')
})
