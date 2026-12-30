import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { cachedModel, Encoder, modelWeights } from '../partner-server/memory/encoder.mjs'
import { verifiedJudgment } from '../partner-server/memory/query-evidence.mjs'
import { factReplies } from '../partner-server/companion/expression.mjs'
import { queryPlan } from '../partner-server/memory/query-plan.mjs'
import { parseProposal } from '../partner-server/memory/protocol.mjs'

const china = 'Asia/Shanghai'
const at = day => Date.parse('2026-12-' + day + 'T10:00:00+08:00')
const owner = 'dragon'
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-query-'))
  const memory = new RoleMemory({ filename: join(dir, 'memory.db'), tickMs: 0, clock: () => at('08'),
    encoder: { encode: async () => { throw new Error('model unavailable') }, close() {} } })
  t.after(() => { memory.close(); rmSync(dir, { recursive: true, force: true }) })
  const write = (id, text, opt = {}) => {
    const { other, speaker = 'fish', who = '大肥鱼', day = '03', object = '功能 A', action = '上线', target = '周五', omitTime = false, author, when = 'target_time', kind = 'plan', old } = opt
    const sources = [{ id, ref: id, body: text, kind: 'role', speaker, speakerName: who, spaceId: 'roomA', spaceName: '群 A',
      at: at(day), receivedAt: at(day), timezone: china }]
    memory.capture(owner, id, sources)
    const batch = memory.database.pending(owner)
    const context = other ? [memory.database.get('SELECT * FROM source WHERE owner=? AND id=?', owner, other)] : []
    const prop = { op: old ? 'revise' : 'add', reason: '保存排期', kind, eventIndex: 0, targets: old ? [{ id: old.id, version: old.version }] : [],
      root: id, sources: [id, ...(other ? [other] : [])], body: object + ' ' + action + ' ' + target, factKey: 'release',
      scope: opt.scope || '', subject: 'team', cardinality: 'multiple', evidence: 'unverified', importance: 9, complexity: 1, aliases: [],
      slots: [{ slot: 'action', value: action, source: id, quote: action, derivation: 'direct' },
        { slot: 'object', value: object, source: other || id, quote: object, derivation: other ? 'context' : 'direct' },
        ...(author ? [{ slot: 'actor', value: '我', source: id, quote: '我', derivation: 'direct' }] : [])],
      times: omitTime ? [] : [{ role: when, text: target, source: id, quote: target, derivation: 'direct', direction: 'future' }] }
    const proposals = [prop]
    if (opt.second) {
      const second = structuredClone(prop)
      second.eventIndex = 1
      second.body = opt.second.object + ' 下周一上线'
      second.slots[1] = { slot: 'object', value: opt.second.object, source: id, quote: opt.second.object, derivation: 'direct' }
      second.times = [{ role: 'target_time', text: '下周一', source: id, quote: '下周一', derivation: 'direct', direction: 'future' }]
      proposals.push(second)
    }
    const operations = parseProposal(JSON.stringify({ operations: proposals }), { sources: batch, context, candidates: old ? [old] : [],
      now: at(day), organizing: false })
    memory.database.commit(owner, batch, operations, at(day))
  }
  memory.capture(owner, 'question', [{ id: 'q', ref: 'q', speaker: 'human', kind: 'user', spaceId: 'roomA', spaceName: '群 A',
    body: '功能 A 怎么排？', at: at('03') - 1000, receivedAt: at('03') - 1000, timezone: china }])
  memory.database.commit(owner, memory.database.pending(owner), [], at('03'))
  write('a', '计划周五上线', { other: 'q' })
  write('b', '功能 B 是下周一上线', { object: '功能 B', target: '下周一' })
  write('review', '这周五我来复盘功能 A', { day: '08', speaker: 'human', who: '小余', action: '复盘', target: '这周五', author: true })
  const ctx = { queryAt: at('08'), timeZone: china, speakerId: 'human', speakerName: '小余', scope: 'other-group', refine: false }
  return { memory, write, ctx, search: (q, options = {}) => memory.searchForTurn(owner, q, { ...ctx, ...options }) }
}

test('联合检索核对事项、角色、动作、日期角色和证据来源，编码器故障时仍可回答', async t => {
  const { memory, search } = fixture(t)
  const find = await search('功能 A 什么时候发布？')
  assert.equal(find.results.length, 1)
  const evidence = find.results[0].answerEvidence
  assert.equal(evidence.status, 'supported')
  assert.equal(evidence.answers[0].startMs, Date.parse('2026-12-04T00:00:00+08:00'))
  assert.deepEqual(evidence.answers[0].sources.map(s => s.sourceId), ['a'])
  assert.equal(evidence.conditions.find(p => p.field === 'object').sources[0].sourceId, 'q')
  const polite = (await search('请告诉我，功能 A 计划在几月几号上线？')).results
  assert.equal(polite[0].answerEvidence.status, 'supported')
  assert.equal(polite[0].answerEvidence.answers[0].startMs, Date.parse('2026-12-04T00:00:00+08:00'))
  assert.equal((await search('我这周五要做什么？')).results[0].answerEvidence.conditions.find(p => p.field === 'target_time').startMs,
    Date.parse('2026-12-11T00:00:00+08:00'))
  assert.deepEqual((await search('上周五有哪项上线计划？')).results.map(row => row.id), [find.results[0].id])
  assert.equal((await search('上周五说过哪些计划？')).results.length, 0)
  const fromFish = await search('大肥鱼昨天在群 A 说了哪些计划？', { queryAt: at('04') })
  assert.equal(fromFish.results.length, 2)
  assert.ok(fromFish.results.every(row => row.answerEvidence.status === 'supported'))
  const status = await search('功能 A 上线了吗？')
  assert.equal(status.results[0].answerEvidence.status, 'context')
  assert.equal(status.results[0].answerEvidence.answers.length, 0)
  assert.ok(status.uncertainty)
  const nothing = await search('功能 C 什么时候上线？')
  assert.equal(nothing.results.length, 0)
  assert.equal((await memory.searchForTurn('other-owner', '功能 A 什么时候上线？')).results.length, 0)
})

test('问题里未识别的动作、对象和限制必须得到同一事件证据', async t => {
  const { memory, search, write } = fixture(t)
  for (const q of ['功能 A 什么时候下架？', '功能 A 下架 时间', '功能 A 下架', '紫罗兰工坊什么时候上线？', '功能 A 何时暂停上线？', '功能 A 是几号？']) {
    const reply = await search(q)
    assert.ok(reply.results.length, '相关候选应当保留')
    assert.ok(reply.results.every(r => r.answerEvidence.status !== 'supported' && !r.answerEvidence.answers.length), q)
    assert.ok(reply.uncertainty)
  }
  let proposed = {}
  let judgment = {}
  memory.configure({ resolveRole: async () => ({ run: async ({ prompt }) => ({
    text: JSON.stringify(prompt.startsWith('分析问题') ? proposed : judgment),
  }) }) })
  const first = (await search('功能 A 什么时候上线？')).results[0]
  judgment = { judgments: [{ id: first.id, version: 1, status: 'supported', evidence: [
    { field: '下架', sourceId: 'a', quote: '计划周五上线' },
  ] }] }
  assert.ok((await search('功能 A 什么时候下架？', { refine: true })).results.every(r => r.answerEvidence.status !== 'supported'))
  proposed = { cues: [{ slot: 'action', quote: '下架', value: '下架', explicit: true }] }
  assert.equal((await search('功能 A 什么时候下架？', { refine: true })).results.length, 0)

  // Vocabulary expansion affects retrieval. The candidate's own action quote resolves the semantic match.
  proposed = { cues: [{ slot: 'action', quote: '投入生产', value: '上线', relation: 'equivalent' }] }
  judgment = { judgments: [{ id: first.id, version: 1, status: 'supported', evidence: [
    { field: '投入生产', sourceId: 'a', quote: '上线', relation: 'equivalent' },
  ] }] }
  const equivalent = (await search('功能 A 何时投入生产？', { refine: true })).results[0]
  assert.equal(equivalent.id, first.id)
  assert.equal(equivalent.answerEvidence.status, 'supported')

  write('club', '读书会计划周五举行', { object: '读书会', action: '举行' })
  const club = (await search('读书会是几号？')).results.find(r => r.body.includes('读书会'))
  proposed = {}
  judgment = { judgments: [{ id: club.id, version: 1, status: 'supported', evidence: [
    { field: '所问事件', sourceId: 'club', quote: '读书会计划周五举行', relation: 'named_event' },
  ] }] }
  assert.equal((await search('读书会是几号？', { refine: true })).results[0].answerEvidence.status, 'supported')
})

test('带空格和不带空格的月日以提问当地年份定位，显式跨年照原文解析', async t => {
  const { search, ctx } = fixture(t)
  for (const text of ['12月4日有哪些上线计划？', '12 月 4 日有哪些上线计划？', '2026 年 12 月 4 日有哪些上线计划？']) {
    const fromDate = await search(text)
    assert.equal(fromDate.results.length, 1, text)
    assert.equal(fromDate.results[0].answerEvidence.conditions.find(c => c.field === 'target_time').startMs,
      Date.parse('2026-12-04T00:00:00+08:00'))
  }
  assert.equal(queryPlan('明年12月4日', ctx).times[0].startMs, Date.parse('2027-12-04T00:00:00+08:00'))
  assert.equal(queryPlan('2025年12月4日', ctx).times[0].startMs, Date.parse('2025-12-04T00:00:00+08:00'))
})

test('历史修订按角色收到消息的时间取证，MCP 沿用同一查询和分页', async t => {
  const { memory, search, write, ctx } = fixture(t)
  const old = (await search('功能 A 什么时候上线？')).results[0]
  write('later', '功能 A 改成这周五上线', { day: '08', target: '这周五', old })
  assert.equal((await search('功能 A 什么时候上线？')).results[0].version, 2)
  const historical = (await search('12月3日当时功能 A 什么时候上线？')).results[0]
  assert.equal(historical.version, 1)
  assert.equal(historical.answerEvidence.answers[0].sources[0].sourceId, 'a')
  const grant = await memory.toolFor(owner, { ...ctx, signal: new AbortController().signal, sent: new Map() })
  t.after(() => grant.close())
  async function call(args) {
    const res = await fetch(grant.url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_search', arguments: args } }) })
    const rpc = await res.json()
    assert.ok(!rpc.result.isError, JSON.stringify(rpc))
    return JSON.parse(rpc.result.content[0].text)
  }
  const query = '大肥鱼在群 A 说过哪些计划？'
  const first = await call({ query, limit: 1 })
  assert.equal(first.degraded, 'vector_unavailable')
  assert.ok(first.nextCursor)
  const second = await call({ query, limit: 1, after: first.nextCursor })
  assert.equal(second.memories.length, 1)
  assert.notEqual(second.memories[0].id, first.memories[0].id)
  assert.equal(second.nextCursor, undefined)
})

test('字段缺失可从同版本来源补证，错误引文和错误周次不能成为答案', async t => {
  const { memory, write, search } = fixture(t)
  write('c', '功能 C 下周一上线', { object: '功能 C', target: '下周一', omitTime: true })
  const row = (await search('功能 C 什么时候上线？')).results[0]
  assert.equal(row.answerEvidence.status, 'unknown')
  let quote = '这周五上线'
  memory.configure({ resolveRole: async () => ({ run: async () => ({ text: JSON.stringify({ judgments: [
    { id: row.id, version: 1, status: 'supported', evidence: [{ field: 'date', role: 'target_time', timeText: '下周一', sourceId: 'c', quote }] },
  ], queries: [] }) }) }) })
  assert.equal((await search('功能 C 什么时候上线？', { refine: true })).results[0].answerEvidence.status, 'unknown')
  quote = '功能 C 下周一上线'
  const confirmed = (await search('功能 C 什么时候上线？', { refine: true })).results[0]
  assert.equal(confirmed.answerEvidence.status, 'supported')
  assert.equal(confirmed.answerEvidence.answers[0].startMs, Date.parse('2026-12-07T00:00:00+08:00'))
  assert.equal((await search('上周五有哪些功能 C 上线计划？', { refine: true })).results.length, 0)

  write('multi', '功能 D 周五上线，功能 E 下周一上线', { object: '功能 D', omitTime: true, second: { object: '功能 E' } })
  const separate = (await search('功能 D 什么时候上线？')).results[0]
  memory.configure({ resolveRole: async () => ({ run: async () => ({ text: JSON.stringify({ judgments: [
    { id: separate.id, version: 1, status: 'supported', evidence: [{ field: 'date', role: 'target_time',
      timeText: '下周一', sourceId: 'multi', quote: '功能 E 下周一上线' }] },
  ], queries: [] }) }) }) })
  assert.equal((await search('功能 D 什么时候上线？', { refine: true })).results[0].answerEvidence.status, 'unknown')
})

test('适用范围约束答案，发布群只是地点线索', async t => {
  const {search,write}=fixture(t)
  write('scoped','功能 Z 周五上线',{object:'功能 Z',scope:'project:preview'})
  const same=(await search('功能 Z 什么时候上线？',{scope:'project:preview'})).results[0]
  assert.equal(same.answerEvidence.status,'supported')
  const elsewhere=(await search('功能 Z 什么时候上线？',{scope:'project:release'})).results[0]
  assert.equal(elsewhere.answerEvidence.status,'context')
  assert.deepEqual(elsewhere.answerEvidence.answers,[])
  assert.ok(elsewhere.answerEvidence.missing.includes('适用范围'))
  assert.equal((await search('功能 A 什么时候上线？',{scope:'project:release'})).results[0].answerEvidence.status,'supported')
})

test('同一原文内各事件的负责人与结果只在所属版本的片段内补证', async t => {
  const { memory, search } = fixture(t)
  const db = memory.database
  const id = 'shared-source'
  const aText = '功能 K 待分工。'
  const bText = '功能 L 由小林负责，先打包，周五已完成。'
  memory.capture(owner, id, [{id, ref:id, kind:'tool', scope:'other-group', receiptStatus:'success',body:aText+bText, speaker:'fish', speakerName:'大肥鱼',
    spaceId:'roomA', spaceName:'群 A', at:at('03'), timezone:china}])
  const batch = db.pending(owner)
  const drafts = ['功能 K','功能 L'].map((object,index) => ({
    op:'add',reason:'各功能的最新状态',kind:'result',eventIndex:index,targets:[],root:id,sources:[id],
    body:index ? bText : aText,eventQuote:index ? bText : aText,factKey:object,scope:'other-group',subject:object,
    cardinality:'multiple',evidence:'tool',importance:7,complexity:1,aliases:[],
    slots:[{slot:'object',value:object,source:id,quote:object,derivation:'direct'},
      {slot:'status',value:index?'已完成':'待分工',source:id,quote:index?'已完成':'待分工',derivation:'direct'}],times:[],
  }))
  const parse = operations => parseProposal(JSON.stringify({operations}), {
    sources:batch,context:[],candidates:[],now:at('03'),organizing:false,
  })
  assert.throws(() => parse([{...drafts[0],eventQuote:aText+bText},drafts[1]]), /不重叠/)
  assert.throws(() => parse([{...drafts[0],slots:[...drafts[0].slots,
    {slot:'actor',value:'小林',source:id,quote:'小林',derivation:'direct'}]},drafts[1]]),/根来源中的逐字字段引文/)
  db.commit(owner, batch, parse(drafts), at('03'))
  const a = (await search('功能 K 谁负责？')).results[0]
  const b = (await search('功能 L 谁负责？')).results[0]
  const evidence = {field:'actor',sourceId:id,quote:'小林'}
  memory.configure({resolveRole:async () => ({run:async () => ({text:JSON.stringify({
    judgments:[a,b].map(row=>({id:row.id,version:1,status:'supported',evidence:[evidence]})),
  })})})})
  assert.equal((await search('功能 K 谁负责？',{refine:true})).results[0].answerEvidence.status,'unknown')
  const answer = (await search('功能 L 谁负责？',{refine:true})).results[0].answerEvidence
  assert.equal(answer.status,'supported')
  assert.equal(answer.answers[0].value,'小林')
  const proof = answer.answers[0].sources[0]
  assert.equal((aText+bText).slice(proof.start,proof.end),'小林')
  for (const item of [
    {...evidence,field:'outcome',quote:'已完成'}, {...evidence,field:'step',quote:'打包'},
    {...evidence,field:'date',quote:'周五已完成',timeText:'周五',role:'occurred_at'},
  ]) {
    for (const row of [a,b]) {
      const plan = {...queryPlan('功能 K',{queryAt:at('08'),timeZone:china}),expected:item.field}
      const check = verifiedJudgment({id:row.id,version:row.version,status:'supported',evidence:[item]},
        {...row,answerEvidence:{...row.answerEvidence,missing:[item.field]}},plan,db.passagesFor(owner,row.id,row.version))
      assert.equal(check?.status ?? 'unknown',row===a ? 'unknown' : 'supported',item.field)
    }
  }
  assert.deepEqual(db.passagesFor(owner,a.id,2),[])
  db.commit(owner,[],[{op:'forget',targets:[{id:b.id,version:1}]}],at('08'))
  assert.equal((await search('功能 K 谁负责？',{refine:true})).results[0].answerEvidence.status,'unknown')
})

test('事实问题等到本人此前的修订发布，当前问题和更晚的来源不阻塞读取', async t => {
  const {memory,search} = fixture(t)
  const old = (await search('功能 A 什么时候上线？')).results[0]
  const capture = (role,id,body) => memory.capture(role,id,[{id,ref:id,kind:'role',speaker:'fish',speakerName:'大肥鱼',
    body,spaceId:'roomA',spaceName:'群 A',at:at('08'),timezone:china}])
  capture(owner,'revision','功能 A 改成这周五上线')
  capture(owner,'question-now','功能 A 什么时候上线？')
  capture(owner,'later','下一话题')
  capture('separate','current','功能 A 什么时候上线？')
  memory.database.recordFailure(owner,'模型暂时离线',at('08'))
  const options = {beforeSourceId:'question-now'}
  const dateQuestion = '功能 A 什么时候上线？'
  const waiting = await search(dateQuestion,options)
  assert.equal(waiting.pendingBeforeQuery,true)
  assert.deepEqual(waiting.results,[])
  assert.equal(waiting.retryAt,memory.database.state(owner).retry_at)
  assert.equal((await search('大家好！',options)).pendingBeforeQuery,undefined)
  for (const question of ['你现在心情怎么样？','你累了吗？','你生气了吗？']) {
    const live=await search(question,options)
    assert.equal(live.pendingBeforeQuery,undefined)
    assert.equal(live.answerIntent.perspective,'self_present')
  }
  for (const question of ['你做完刚才的排期核对了吗？','你昨天生气了吗？'])
    assert.equal((await search(question,options)).pendingBeforeQuery,true)
  memory.configure({resolveRole:async()=>({role:{name:'小龙'},run:async({prompt})=>({text:JSON.stringify(
    prompt.includes('只判断这个问题') ? {basis:'current'} : {})})})})
  assert.equal((await search('给新小猫起什么名字好？',options)).pendingBeforeQuery,undefined)
  assert.equal((await search('麻烦回忆下',{beforeSourceId:'尚未投递'})).pendingBeforeQuery,true)
  assert.equal((await memory.searchForTurn('separate',dateQuestion,{beforeSourceId:'current'})).pendingBeforeQuery,undefined)

  let releaseLater
  const laterGate = new Promise(resolve=>{releaseLater=resolve})
  const updated = {op:'revise',targets:[{id:old.id,version:old.version}],reason:'排期更新',root:'revision',eventIndex:0,
    sources:['revision'],kind:'plan',body:'功能 A 改成这周五上线',factKey:old.factKey,subject:old.subject,scope:old.scope,
    cardinality:old.cardinality,evidence:'unverified',importance:9,complexity:1,aliases:[],slots:[
      {slot:'object',value:'功能 A',source:'revision',quote:'功能 A',derivation:'direct'},
      {slot:'action',value:'上线',source:'revision',quote:'上线',derivation:'direct'},
    ],times:[{role:'target_time',text:'这周五',source:'revision',quote:'这周五',derivation:'direct',direction:'future'}]}
  memory.configure({resolveRole:async()=>({role:{name:'小龙'},run:async({prompt})=>{
    const root=JSON.parse(prompt.split('本条经历：')[1].split('\n')[0])[0]
    if (root.id==='revision') return {text:JSON.stringify({operations:[updated]})}
    await laterGate
    return {text:'{"operations":[]}'}
  }})})
  memory.database.run('UPDATE owner_state SET retry_at=0 WHERE owner=?',owner)
  const background=memory.drain(owner)
  // The active job also owns the question and later message, held above until after the answer.
  try {
    const answer=await search(dateQuestion,options)
    assert.equal(answer.pendingBeforeQuery,undefined)
    assert.equal(answer.results[0].version,2)
    assert.equal(answer.results[0].answerEvidence.answers[0].startMs,Date.parse('2026-12-11T00:00:00+08:00'))
    assert.deepEqual(memory.database.pending(owner).map(s=>s.id),['question-now','later'])
  } finally {
    releaseLater()
    await background
  }
})

test('较早事件的整理作业慢时按时返回 pending，截止后作业仍可完成', async t=>{
  const {memory,search}=fixture(t)
  const items=['prior','question'].map(id=>({id,ref:id,kind:'role',speaker:'fish',body:id,at:at('08'),timezone:china}))
  memory.capture(owner,'batch',items)
  memory.waitMs=15
  let release
  const stall=new Promise(resolve=>{release=resolve})
  memory.configure({resolveRole:async()=>({role:{name:'鱼'},run:async()=>{
    await stall
    return {text:'{"operations":[]}'}
  }})})
  const hold=setTimeout(()=>{},5000)
  const pending=await search('功能 A 什么时候上线？',{beforeSourceId:'question'})
  clearTimeout(hold)
  assert.equal(pending.pendingBeforeQuery,true)
  assert.deepEqual(pending.results,[])
  assert.ok(pending.retryAt>at('08'))
  const writer=memory.jobs.get(owner)
  release()
  await writer
  const confirmed=await search('功能 A 什么时候上线？',{beforeSourceId:'question'})
  assert.equal(confirmed.results[0].answerEvidence.status,'supported')
  assert.deepEqual(memory.database.pending(owner).map(s=>s.id),['question'])
})

test('发布结果保留说话人归属，实际完成的初筛和补证都要求对应回执',async t=>{
  const {memory,search}=fixture(t)
  const db=memory.database
  const publish=(id,object,kind,body,report,receiptStatus='success')=>{
    const scope=['task','tool'].includes(kind) ? 'other-group' : ''
    const input={id,ref:id,kind,body,speaker:kind==='user'?'human:fish':'executor',speakerName:kind==='user'?'大肥鱼':'执行器',
      at:at('03'),timezone:china,spaceId:'roomA',scope,receiptStatus}
    memory.capture(owner,id,[input])
    const batch=db.pending(owner)
    const slots=[['object',object],['action','上线'],['result','已上线']].map(([slot,value])=>({
      slot,value,source:id,quote:value,derivation:'direct',
    }))
    const op={op:'add',kind:'result',reason:'记录收到的上线消息',eventIndex:0,eventQuote:body,root:id,targets:[],sources:[id],
      cardinality:'multiple',subject:object,factKey:'launch',body,slots,times:[],importance:8,complexity:1,
      aliases:[],scope,evidence:kind==='user'?'unverified':kind,...(report && {report})}
    db.commit(owner,batch,parseProposal(JSON.stringify({operations:[op]}),{sources:batch,context:[],candidates:[],now:at('03')}),at('03'))
  }
  publish('rumor','功能 T','user','我听说功能 T 已上线',{basis:'firsthand_report',quote:'我听说功能 T 已上线'})
  publish('mine','功能 U','user','我亲自部署的功能 U 已上线',{basis:'firsthand_report',quote:'我亲自部署的功能 U 已上线'})
  publish('job','功能 V','task','功能 V 已上线')
  publish('tool','功能 W','tool','功能 W 上线失败，任务标题为“功能 W 已上线”',undefined,'failure')
  publish('unattested','功能 Z','tool','功能 Z 已上线',undefined,null)
  for (const [letter,basis,status] of [['Z','reported','context'],['T','reported','context'],['U','firsthand_report','context'],
      ['V','verified_receipt','supported'],['W','verified_receipt','supported']]) {
    const question='功能 '+letter+' 上线了吗？'
    const found=(await search(question)).results[0]
    assert.equal(found.answerEvidence.status,status,letter)
    assert.equal(found.answerEvidence.attribution.basis,basis)
    if (status==='supported') assert.equal(found.answerEvidence.answers[0].value,letter==='W' ? 'failure':'success')
    assert.ok(found.answerEvidence.attribution.quote.includes('已上线'))
    if (letter==='Z') assert.equal(found.claim.receiptStatus,null)
    if (status==='context') {
      assert.equal(found.answerEvidence.answers.length,0)
      const plan=queryPlan(question,{queryAt:at('08'),timeZone:china})
      const forged={id:found.id,version:found.version,status:'supported',evidence:[
        {field:'outcome',sourceId:found.claim.sourceId,quote:'已上线'}]}
      assert.equal(verifiedJudgment(forged,found,plan,db.passagesFor(owner,found.id,found.version)),null)
    }
  }
  const report=(await search('功能 T 原话是什么？')).results[0]
  assert.equal(report.answerEvidence.status,'supported')
  assert.equal(report.answerEvidence.attribution.speakerName,'大肥鱼')
  assert.equal(report.answerEvidence.answers[0].value,'我听说功能 T 已上线')
  const original=await search('功能 W 工具回执的原文是什么？')
  assert.equal(original.results[0].answerEvidence.answers[0].value,'功能 W 上线失败，任务标题为“功能 W 已上线”')
  const response=factReplies(original.answerIntent,original.results)[0]
  assert.match(response.text,/工具执行回执记载「功能 W 上线失败，任务标题为“功能 W 已上线”」/u)
  assert.doesNotMatch(response.text,/当时说过/u)
  for (const question of ['功能 W 的原话是什么？','功能 Z 工具回执的原文是什么？','功能 T 工具回执的原文是什么？']) {
    assert.ok(!(await search(question)).results.some(row=>row.answerEvidence.status==='supported'),question)
  }
})

test('已安装的 BGE-M3 可单独召回没有共同检索词的排期', { skip: !existsSync(join(cachedModel(), modelWeights)) }, async t => {
  const { memory, search } = fixture(t)
  memory.encoder = new Encoder(cachedModel())
  await memory.reindex()
  const { results } = await search('产品何日投产')
  assert.ok(results.length)
  assert.ok(results.every(row => row.body.includes('上线')))
  assert.ok(results.every(row => row.rank.fusion > 0))
  assert.ok(!memory.errors.has('encoder'))
})
