import { modelPlan, expressionReply, planning, reviewing, understanding, drafting, json, line } from '../test-support/brain-model.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createPartnerServer } from '../partner-server/server.mjs'

const day = date => Date.parse('2026-12-' + date + 'T12:00:00+08:00')
const template = 'CHANNEL_TEMPLATE_MUST_STAY_OUT_OF_MEMORY'
const candidatesOnly = 'ONLY_IN_RECALL_ALIASES'
const askRelease = '功能 A 什么时候上线？'
const askActual = '功能 A 实际上线了吗？'
const askReview = '我这周五要做什么？'
const m10 = '功能 A 怎么排期？'
const m11 = '计划周五上线。'
const m12 = '功能 B 计划下周一上线。'
const m20 = '这周五我来复盘功能 A。'

function fixtureExtraction(prompt) {
  const section = prefix => JSON.parse(prompt.split('\n').find(line => line.startsWith(prefix)).slice(prefix.length))
  const [root] = section('本条经历：')
  const context = section('该角色已见的上下文：')
  if (![m11, m12, m20].includes(root.body)) return []
  const review = root.body === m20
  const object = root.body === m12 ? '功能 B' : '功能 A'
  const antecedent = root.body === m11 ? context.find(source => source.id === root.reply_to && source.body === m10) : root
  const action = review ? '复盘' : '上线'
  const target = review ? '这周五' : root.body === m11 ? '周五' : '下周一'
  const slot = (key, value, source = root) => ({ slot: key, value, source: source.id, quote: value,
    derivation: source === root ? 'direct' : 'context' })
  return [{ op: 'add', reason: '明确的后续安排', targets: [], root: root.id, eventIndex: 0, eventQuote:root.body,
    sources: [...new Set([root.id, ...(antecedent ? [antecedent.id] : [])])], kind: 'plan', body: (antecedent ? object : '') + root.body,
    factKey: [antecedent?.id || root.id, action].join('-'), subject: 'team', scope: '', cardinality: 'multiple',
    evidence: 'unverified', importance: 9, complexity: 1, aliases: [candidatesOnly], validUntil: null,
    slots: [slot('action', action), ...(antecedent ? [slot('object', object, antecedent)] : []), ...(review ? [slot('actor', '我')] : [])],
    times: [{ role: 'target_time', text: target, source: root.id, quote: target, expr:{op:'weekday',weekOffset:target==='下周一'?1:0,isoDay:target==='下周一'?1:5}, derivation: 'direct' }] }]
}

async function model({prompt}) {
  if (prompt.includes('的独立记忆作业，角色设定')) return json({operations:fixtureExtraction(prompt)})
  if (understanding(prompt)) {
    const query=line(prompt,'event').event.text
    if (![askRelease,askActual,askReview].includes(query)) return json({questions:[]})
    const review=query===askReview
    const cues=[{slot:'object',values:['功能 A']},{slot:'action',values:[review?'复盘':'上线']}]
    const restrict=review?[{field:'target_time',quote:'这周五',expr:{op:'weekday',isoDay:5,weekOffset:0}}]:[]
    const questions=[{query,interpretation:{want:'date',cues,restrict}}]
    if (query===askActual) questions.push({query,interpretation:{want:'outcome',cues}})
    return json({questions})
  }
  if (reviewing(prompt)) return json({valid:true})
  if (!planning(prompt) && !drafting(prompt)) return json({operations:[]})
  const {event}=line(prompt,'members')
  if (planning(prompt)) {
    const {recall}=line(prompt,'self')
    const reviews=recall.map(({results},index)=>({index,judgments:results.map(row=>({
      id:row.id,version:row.version,status:row.body.includes('功能 A') && row.body.includes(event.text===askReview?'复盘':'上线')?'supported':'context',
      evidence:row.sourceText.map(s=>({sourceId:s.id,quote:s.body}))
    }))}))
    return modelPlan(prompt,recall.length?'speak':'listen',{reviews})
  }
  const {facts,cards}=line(prompt,'self')
  if (!cards.length) return expressionReply({text:'我还没有足以确认这件事的记录。'})
  assert.equal(cards.length,1)
  assert.equal(cards[0].fields.find(f=>f.slot==='speaker').value,event.text===askReview?'user':'小鱼A')
  const date='{{'+facts.findIndex(f=>f.value.startsWith('2026年'))+'}}'
  const text=event.text===askReview?'复盘时间是'+date:event.text===askActual?
    '小鱼A说功能 A 原定于'+date+'上线。尚无足以确认实际结果的证据。':'小鱼A说功能 A 计划在'+date+'上线。'
  return expressionReply({text,used:[cards[0].id]})
}

test('each recipient learns from channel messages, then answers from its own memory on another client', { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'rainbow-channel-memory-'))
  const key = 'testing-memory-channels'
  let clock = day('03')
  const { http, service } = createPartnerServer({ apiKey: key, serviceOptions: { inferenceLimits:{role:500,day:1000,event:100,background:500}, dataDirectory: directory,
    modelDirectory: join(directory, 'empty-model-directory'), clock: () => clock,
    locate: () => '/fixture/runtime', readCatalog: async () => ({ models: [{ id: 'fixture', label: 'fixture', efforts: [] }] }), run: model } })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  t.after(async () => {
    await new Promise(resolve => http.close(resolve))
    await rm(directory, { recursive: true, force: true })
  })
  async function api(path, { method = 'GET', body, credential = key } = {}) {
    const response = await fetch('http://127.0.0.1:' + http.address().port + path, { method,
      headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }) })
    const result = await response.json()
    assert.ok(response.ok, JSON.stringify(result))
    return result
  }
  const members = ['role-a', 'role-b', 'role-c', 'role-d']
  for (const [index, id] of members.entries()) await api('/v1/roles/' + id, { method: 'PUT', body: {
    name: ['小鱼A', '小龙B', '小猫C', '小鹿D'][index], type: 'codex', model: 'fixture' } })
  function channel(clientId, spaceId, actorId, roles) {
    return api('/v2/channels', { method: 'POST', body: { clientId, spaceId, spaceName: spaceId, actorId,
      members: roles, visibility: roles.length === 1 ? 'direct' : 'group', template, timeZone: 'Asia/Shanghai' } })
  }
  const originalMembers=members.filter(id=>id!=='role-d')
  const human = await channel('rainbow', '群 A', 'user', originalMembers)
  const fish = await channel('rainbow', '群 A', 'role-a', originalMembers)
  async function send(binding, id, text, to, extra = {}) {
    await api('/v2/messages', { method: 'POST', credential: binding.credential, body: { id, text, ...extra } })
    const end = Date.now() + 6_000
    let outputs = []
    while (Date.now() < end) {
      outputs = (await api('/v2/outputs', { credential: binding.credential })).outputs
      const issue = outputs.find(out => out.type === 'issue' && out.messageId === id)
      if (issue) assert.fail(issue.error+JSON.stringify(service.memory.database.all('SELECT * FROM owner_state')))
      if (to.every(role => outputs.some(out => out.type === 'received' && out.roleId === role && out.messageId === id))) return outputs
      await delay(15)
    }
    assert.fail('等待角色处理超时 ' + JSON.stringify({ id, outputs, memory: service.memory.database.all("SELECT * FROM owner_state") }))
  }
  const BC = ['role-b','role-c']
  await send(human, 'm10', m10, ['role-a',...BC])
  await send(fish, 'm11', m11, BC, { replyToId: 'm10' })
  await send(fish, 'm11', m11, BC, { replyToId: 'm10' }) // Client retries after losing its acknowledgement.
  await send(fish, 'm12', m12, BC)
  clock = day('08')
  await send(human, 'm20', m20, BC)
  const db = service.memory.database
  // B leaves after hearing the plans. D joins now and has never received those earlier messages.
  await channel('rainbow', '群 A', 'user', ['role-a','role-c','role-d'])
  const ask = async (client, role, question) => {
    const binding = await channel(client, role, 'user', [role])
    const outputs = await send(binding, 'ask', question, [role])
    return outputs.find(out => out.type === 'message' && out.actorId === role && out.replyToId === 'ask')?.text
  }
  const answer = await ask('desktop-pet','role-b',askRelease)
  assert.match(answer,/小鱼A.*功能 A.*计划.*2026年12月4日上线/u)
  assert.doesNotMatch(answer,/已经|完成上线|功能 B|12月7日/u)
  const actual = await ask('pet-actual','role-b',askActual)
  assert.match(actual,/小鱼A.*功能 A.*原定于2026年12月4日上线。.*尚无足以确认实际结果/u)
  assert.doesNotMatch(actual,/已经上线|我确认|功能 B/u)
  assert.match(await ask('new-plugin','role-c',askReview),/复盘.*2026年12月11日/u)
  assert.equal(await ask('new-plugin','role-d',askRelease), '我还没有足以确认这件事的记录。')
  for (const role of BC) {
    const rows = db.recent(service.owner(role), clock)
    assert.equal(rows.length, 3)
    const source = db.get('SELECT id FROM source WHERE owner=? AND body=?', service.owner(role), m11)
    const event = rows.map(row => db.describe(row, clock, '')).find(row => row.times.some(t => t.role === 'target_time' && t.anchorSource === source.id))
    assert.equal(event.slots.find(s => s.slot === 'object').evidence[0].quote, '功能 A')
    assert.equal(event.slots.find(s => s.slot === 'speaker').rawValue, '小鱼A')
  }
  assert.deepEqual(db.recent(service.owner('role-d'), clock), [])
  assert.equal(db.get('SELECT count(*) AS n FROM receipt').n, 3)
  const bodies = db.all('SELECT body FROM source WHERE body IS NOT NULL').map(row => row.body)
  assert.ok(bodies.every(text => !text.includes(template) && !text.includes(candidatesOnly) &&
    !text.includes('answerEvidence') && !text.includes('<companion-decision>') && !text.includes('<rainbow-memory>')))
})
