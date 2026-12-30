import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoleMemory } from '../partner-server/memory/service.mjs'
import { cachedModel, Encoder, modelWeights } from '../partner-server/memory/encoder.mjs'
import { judgeEvidence } from '../partner-server/memory/query-evidence.mjs'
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
      root: id, eventQuote:text, sources: [id, ...(other ? [other] : [])], body: object + ' ' + action + ' ' + target, factKey: 'release',
      scope: opt.scope || '', subject: 'team', cardinality: 'multiple', evidence: 'unverified', importance: 9, complexity: 1, aliases: [],
      slots: [{ slot: 'action', value: action, source: id, quote: action, derivation: 'direct' },
        { slot: 'object', value: object, source: other || id, quote: object, derivation: other ? 'context' : 'direct' },
        ...(author ? [{ slot: 'actor', value: '我', source: id, quote: '我', derivation: 'direct' }] : [])],
      times: omitTime ? [] : [{ role: when, text: target, source: id, quote: target, derivation: 'direct', expr: opt.expr ?? {op:'weekday',isoDay:5,weekOffset:0} }] }
    const operations = parseProposal(JSON.stringify({ operations: [prop] }), { sources: batch, context, candidates: old ? [old] : [],
      now: at(day), organizing: false })
    memory.database.commit(owner, batch, operations, at(day))
  }
  memory.capture(owner, 'question', [{ id: 'q', ref: 'q', speaker: 'human', kind: 'user', spaceId: 'roomA', spaceName: '群 A',
    body: '功能 A 怎么排？', at: at('03') - 1000, receivedAt: at('03') - 1000, timezone: china }])
  memory.database.commit(owner, memory.database.pending(owner), [], at('03'))
  write('a', '计划周五上线', { other: 'q' })
  write('b', '功能 B 是下周一上线', { object: '功能 B', target: '下周一',expr:{op:'weekday',isoDay:1,weekOffset:1} })
  write('review', '这周五我来复盘功能 A', { day: '08', speaker: 'human', who: '小余', action: '复盘', target: '这周五', author: true })
  const ctx = { queryAt: at('08'), timeZone: china, speakerId: 'human', speakerName: '小余', scope: 'other-group', refine: false }
  return { memory, write, ctx, search: (q, options = {}) => memory.searchForTurn(owner, q, { ...ctx, ...options }) }
}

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
  assert.equal(confirmed.results[0].answerEvidence.status,'unknown')
  assert.deepEqual(memory.database.pending(owner).map(s=>s.id),['question'])
})

test('已安装的 BGE-M3 可单独召回没有共同检索词的排期', { skip: !existsSync(join(cachedModel(), modelWeights)) }, async t => {
  const { memory, search } = fixture(t)
  memory.encoder = new Encoder(cachedModel())
  await memory.reindex()
  const { results } = await search('产品何日投产')
  assert.ok(results.length)
  assert.ok(results.some(row => row.body.includes('上线')))
  assert.ok(results.every(row => row.match.fusion > 0))
  assert.ok(!memory.errors.has('encoder'))
})

const release={want:'date',cues:[{slot:'object',values:['功能A']},{slot:'action',values:['上线','发布']}]}
const options={localOnly:true,interpretation:release,resultBudget:80_000}
const source=row=>row.origin.sourceId

test('联合检索允许动作或对象缺项，最终采纳须绑定本版本的真实证据',async t=>{
  const {search,memory}=fixture(t)
  for (const q of ['功能A什么时候上线？','功能A什么时候推到生产环境？','功能A啥时候能给大家用了？']) {
    const {results,plan,incomplete}=await search(q,options)
    assert.equal(incomplete,true)
    assert.equal(source(results[0]),'a')
    assert.deepEqual(results.map(source).sort(),['a','b','review'])
    const [a,b]=results
    assert.equal(a.match.coverage,1)
    assert.equal(b.match.coverage,0.5)
    assert.ok(a.match.score>b.match.score)
    assert.ok(a.match.ranks.structured)
    assert.equal(a.times.find(t=>t.role==='target_time').startMs,Date.parse('2026-12-04T00:00:00+08:00'))
    const proof={id:a.id,version:a.version,status:'supported',evidence:[{sourceId:'a',quote:'计划周五上线'},{sourceId:'q',quote:'功能 A'}]}
    const status=(x,p=plan)=>judgeEvidence(results,[x],p)[0].answerEvidence.status
    assert.equal(status(proof),'supported')
    assert.equal(status(proof,{want:'outcome'}),'context')
    assert.equal(status({...proof,version:2}),'unknown')
    assert.equal(status({...proof,evidence:[{sourceId:'b',quote:'下周一'}]}),'unknown')
    assert.equal(status({...proof,evidence:[{sourceId:'a',quote:'改成这周五'}]}),'unknown')
    assert.equal(status({...proof,evidence:[{sourceId:'a',quote:'上线'}]}),'unknown')
    assert.deepEqual((await memory.searchForTurn('another',q,options)).results,[])
  }
})

test('相同周五以各自事件为锚，消息时间和计划日期独立筛选，未知条件保留待核',async t=>{
  const {search,write}=fixture(t)
  const current={field:'target_time',quote:'这周五',expr:{op:'weekday',weekOffset:0,isoDay:5}}
  const list=async (query,...restrict)=>search(query,{...options,interpretation:{list:true,restrict}})
  assert.deepEqual((await list('这周五做什么',current)).results.map(source),['review'])
  const asked={field:'spoken_at',quote:'12月3日',expr:{op:'absolute',date:'2026-12-03'}}
  const speaker={field:'speaker',quote:'大肥鱼',values:['大肥鱼']}
  assert.deepEqual((await list('12月3日大肥鱼说过什么',asked,speaker)).results.map(source).sort(),['a','b'])
  assert.deepEqual((await list('12月3日大肥鱼提过的这周五安排',asked,speaker,current)).results,[])
  write('unclear','功能 A 上线',{omitTime:true})
  const page=await list('这周五做什么',current)
  assert.equal(page.results.find(r=>source(r)==='unclear')?.match.pendingDate,true)
  const ambiguous=await list('周五做什么',current)
  assert.equal(ambiguous.plan.unresolved,true)
  assert.equal(ambiguous.incomplete,true)
})

test('查询按角色实际看到的修订时间回看，公开范围变化与私有检索互不干扰',async t=>{
  const {search,write}=fixture(t)
  const old=(await search('功能A什么时候上线',options)).results[0]
  write('updated','功能 A 改成这周五上线',{old,day:'08',target:'这周五'})
  const revised=(await search('功能A什么时候上线',options)).results.find(r=>r.id===old.id)
  assert.equal(revised.version,2)
  const historical=await search('12月3日功能A原定什么时候上线',{...options,interpretation:{...release,
    restrict:[{field:'asOf',quote:'12月3日',expr:{op:'absolute',date:'2026-12-03'}}]}})
  assert.equal(historical.results.find(r=>r.id===old.id)?.version,1)
  const denied=await search('功能A什么时候上线',{...options,allowRow:r=>!r.sources.some(s=>s.id==='updated')})
  assert.ok(!denied.results.some(r=>r.id===old.id))
  assert.ok((await search('功能A什么时候上线',options)).results.some(r=>r.id===old.id))
})

test('语义解释和核证分别交给模型，MCP 不递归调用同一模型',async t=>{
  const {memory,search}=fixture(t)
  const calls=[]
  memory.configure({resolveRole:async()=>({run:async({prompt})=>{
    calls.push(prompt)
    if (prompt.startsWith('分析问题')) return {text:JSON.stringify(release)}
    const {candidates}=JSON.parse(prompt.split('\n').at(-1))
    const row=candidates.find(r=>source(r)==='a')
    return {text:JSON.stringify({judgments:[{id:row.id,version:row.version,status:'supported',
      evidence:[{sourceId:'a',quote:'计划周五上线'},{sourceId:'q',quote:'功能 A'}]}]})}
  }})})
  const q='啥时候能给大家用了'
  const {results}=await search(q)
  assert.equal(calls.length,2)
  assert.equal(results[0].answerEvidence.status,'supported')
  const grant=await memory.toolFor(owner,{signal:AbortSignal.timeout(5000)})
  t.after(()=>grant.close())
  const {allPages}=await import('../test-support/memory-channels.mjs')
  const pages=await allPages(grant.url,'功能')
  assert.equal(calls.length,2)
  assert.deepEqual(pages.flatMap(p=>p.memories.map(source)).sort(),['a','b','review'])
})

test('只允许可核验的结构筛选，字段不能通过模型自创权限或注入SQL',()=>{
  const plan=queryPlan('功能A上线',{queryAt:at('08'),timeZone:china,interpretation:{...release,
    restrict:[{field:'owner',quote:'功能A',values:['fish']},{field:'object',quote:'功能A',values:['功能B']}]}})
  assert.equal(plan.unresolved,true)
  assert.deepEqual(plan.fields,[])
  assert.deepEqual(queryPlan('功能A上线').cues,[])
})
