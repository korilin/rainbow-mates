import { parentPort, workerData } from 'node:worker_threads'
import { dimension, encoderVersion } from './encoder.mjs'
import { eligible, exactTerms, openMemoryDatabase, originalVersionSql, strength, terms } from './database.mjs'
import { timeWindows } from './query-plan.mjs'
import { overlapsMemoryTime } from './query-evidence.mjs'

const db = openMemoryDatabase(workerData, true)
const current = db.prepare("SELECT * FROM memory WHERE owner=? AND id=? AND version=? AND state='active'")
const previous = db.prepare(`SELECT *,memory_id AS id FROM memory_revision WHERE owner=? AND memory_id=? AND version=?
  AND known_from<=? AND known_until>?`)
const originalVersion=db.prepare(originalVersionSql)
const original = db.prepare(`SELECT r.*,r.memory_id AS id FROM memory_revision r JOIN memory m ON m.id=r.memory_id
  WHERE r.owner=? AND r.memory_id=? AND r.version=? AND m.state='active' AND (m.valid_until IS NULL OR m.valid_until>?)`)
const selectVectors = db.prepare(`SELECT memory_id AS id, v.version, v.vector FROM memory m JOIN vectors v ON v.memory_id=m.id AND v.version=m.version
  WHERE m.owner=? AND m.state='active' AND v.encoder=? AND v.dimension=?`)
const lexicalQuery = db.prepare(`SELECT m.id, m.version FROM memory_fts JOIN memory m ON m.id=memory_fts.memory_id
  WHERE memory_fts MATCH ? AND m.owner=? AND m.state='active' ORDER BY bm25(memory_fts),m.id`)
// Global FTS document frequencies include private memories. For an audience-bound query the FTS
// index still supplies candidates, but ordering uses only each authorized document's matching terms.
const scopedLexical=db.prepare(`SELECT m.id,m.version,memory_fts.words FROM memory_fts JOIN memory m ON m.id=memory_fts.memory_id
  WHERE memory_fts MATCH ? AND m.owner=? AND m.state='active'`)
const denseFloor = 0.49
const stopWords = new Set(('a an the of is are am was were what who where how which do does did to in at on my i me can should ' +
  'could would it its he she they their you your and or for during from with as that this before after by about ' +
  '是否 什么 怎么 如何 之前 上次 一个 这个 那个 时候 可以 哪个 哪些 已经 是否 需要 什么时候 我 的 了 吗').split(' '))
const keyOf = row => row.id + '/' + row.version
const byValue = (a, b) => b.value - a.value || a.id.localeCompare(b.id)

function search(owner, query, vector, now, plan, visible) {
  const channels = []
  const combined = new Map()
  const cache = new Map()
  const originalVersions=new Map()
  const hasDefiniteDate = db.prepare(`SELECT 1 FROM memory_time WHERE memory_id=? AND version=? AND time_role=?
    AND resolution IN ('resolved','recurring','deadline') LIMIT 1`)
  const byWindow = db.prepare(`SELECT memory_id AS id,version,raw_text AS rawText,time_role AS role,timezone,precision,resolution,rule AS ruleJson,
    start_ms AS startMs,end_ms AS endMs FROM memory_time WHERE owner=? AND time_role=?
    AND ((start_ms<? AND end_ms>?) OR resolution='recurring')`)
  const dateSets = plan.times.map(constraint => {
    const keys = new Set()
    // Each set contains versions matching any offered date in this one condition.
    // The intersection below still requires every independent condition.
    for (const window of timeWindows(constraint)) {
      for (const row of byWindow.iterate(owner,constraint.role,window.endMs,window.startMs)) {
        if (overlapsMemoryTime(row,window)) keys.add(keyOf(row))
      }
    }
    return keys
  })
  function selected(hit) {
    const key = keyOf(hit)
    if (visible && !visible.has(key)) return null
    if (plan.originalSchedule) {
      if (!originalVersions.has(hit.id)) originalVersions.set(hit.id,originalVersion.get(hit.id,plan.asOf ?? now).version)
      if (hit.version!==originalVersions.get(hit.id)) return null
    }
    if (!cache.has(key)) {
      let row = current.get(owner, hit.id, hit.version)
      if (row && (!eligible(row, now) || plan.asOf !== null && row.known_from > plan.asOf)) row = null
      if (!row && plan.originalSchedule) row = original.get(owner,hit.id,hit.version,now)
      else if (!row && plan.asOf !== null) row = previous.get(owner, hit.id, hit.version, plan.asOf, plan.asOf)
      if (row && plan.asOf != null && row.known_from > plan.asOf) row = null
      if (row?.valid_until != null && row.valid_until <= (plan.asOf ?? now)) row = null
      cache.set(key, row)
    }
    return cache.get(key)
  }
  const inWindow = hit => dateSets.every(set => set.has(keyOf(hit)))
  const mayContainDate = hit => dateSets.length && dateSets.every((set, i) => set.has(keyOf(hit)) || !hasDefiniteDate.get(hit.id, hit.version, plan.times[i].role))
  const undated = new Map()
  function channel(hits, weight) {
    const seen = new Set()
    const ranks = []
    for (const hit of hits) {
      const key = keyOf(hit)
      if (seen.has(key) || !selected(hit)) continue
      if (!inWindow(hit)) {
        if ((plan.exhaustive || undated.size < 20) && mayContainDate(hit)) undated.set(key, { id: hit.id, version: hit.version, fused: 0 })
        continue
      }
      seen.add(key)
      ranks.push(hit)
      if (!plan.list && !plan.exhaustive && ranks.length === 20) break
    }
    if (!ranks.length) return
    channels.push(weight)
    for (const [index, hit] of ranks.entries()) {
      const key = keyOf(hit)
      const item = combined.get(key) || { id: hit.id, version: hit.version, fused: 0 }
      item.fused += weight / (21 + index)
      combined.set(key, item)
    }
  }

  const structured = new Map()
  function hint(hit, weight) {
    const key = keyOf(hit)
    const item = structured.get(key) || { id: hit.id, version: hit.version, value: 0 }
    item.value += weight
    structured.set(key, item)
  }
  for (const cue of plan.cues) {
    const placeholders = cue.values.map(() => '?').join(',')
    const hits = db.prepare(`SELECT DISTINCT memory_id AS id,version FROM memory_slot
      WHERE owner=? AND slot=? AND normalized_value IN (${placeholders})`)
    for (const hit of hits.iterate(owner, cue.slot, ...cue.values)) hint(hit, cue.weight)
  }
  for (const set of dateSets) for (const key of set) {
    const split = key.lastIndexOf('/')
    hint({ id: key.slice(0, split), version: Number(key.slice(split + 1)) }, 3)
  }
  if (plan.list && plan.kind) {
    const hits = db.prepare("SELECT id,version FROM memory WHERE owner=? AND kind=? AND state='active'")
    for (const hit of hits.iterate(owner, plan.kind)) hint(hit, 1)
  }
  channel([...structured.values()].sort(byValue), 2)

  const words = terms(query).filter(word => !stopWords.has(word)).slice(0, 32)
  if (words.length) {
    const phrase = words.map(word => '"' + word.replaceAll('"', '""') + '"').join(' OR ')
    const lex = visible ? scopedLexical.all(phrase,owner).filter(selected).map(hit=>{
      const indexed=new Set(hit.words.split(' '))
      return {id:hit.id,version:hit.version,value:words.filter(term=>indexed.has(term)).length}
    }).sort(byValue) : lexicalQuery.all(phrase, owner)
    if (plan.asOf !== null) {
      const revisions = db.prepare(`SELECT memory_id AS id,version,body,kind FROM memory_revision
        WHERE owner=? AND known_from<=? AND known_until>?`).all(owner, plan.asOf, plan.asOf)
      const historical = revisions.map(row => {
        const indexed = new Set(terms(row.body || ''))
        return { ...row, value: words.filter(word => indexed.has(word)).length }
      }).filter(hit => hit.value || plan.list && hit.kind === plan.kind).sort(byValue)
      lex.unshift(...historical)
    }
    channel(lex, 1)
  }
  const fields = exactTerms(query)
  if (fields.length) {
    const hits = db.prepare(`SELECT m.id,m.version,count(*) AS hits FROM fields f JOIN memory m ON m.id=f.memory_id
      WHERE f.owner=? AND m.state='active' AND f.field IN (${fields.map(() => '?').join(',')})
      GROUP BY m.id ORDER BY hits DESC,m.id`)
    channel(hits.iterate(owner, ...fields), 1)
  }
  if (vector) {
    const dense = new Map()
    for (const row of selectVectors.iterate(owner, encoderVersion, dimension)) {
      if (!inWindow(row) || !selected(row) || row.vector.byteLength !== dimension * 4) continue
      const bytes = new DataView(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength)
      let dot = 0, magnitude = 0
      for (let index = 0; index < dimension; index++) {
        const value = bytes.getFloat32(index * 4, true)
        dot += value * vector[index]
        magnitude += value * value
      }
      const value = dot / Math.sqrt(magnitude)
      if (!Number.isFinite(value) || value < denseFloor) continue
      const key = keyOf(row)
      if (!dense.has(key) || value > dense.get(key).value) dense.set(key, { id: row.id, version: row.version, value })
    }
    channel([...dense.values()].sort(byValue), 2)
  }
  const maxFusion = channels.reduce((sum, weight) => sum + weight / 21, 0)
  // Unresolved dates may be proven from the same version's quoted sources during adjudication.
  return [...combined.values(), ...undated.values()].map(hit => {
    const row = selected(hit)
    return { id: hit.id, version: hit.version, fusion: maxFusion ? hit.fused / maxFusion : 0,
      strength: row.start_strength ? strength(row, now) : 0, importance: row.importance }
  })
}

const vocabulary = db.prepare(`SELECT memory_id AS id,version,slot,raw_value,normalized_value FROM memory_slot WHERE owner=?
  AND (instr(?,normalized_value)>0 OR instr(?,lower(replace(raw_value,' ','')))>0)`)

parentPort.on('message', ({ id, method, args }) => {
  try {
    db.exec('BEGIN')
    const result = method === 'vocabulary'
      ? [...new Map(vocabulary.all(args[0],args[1],args[1]).filter(row=>!args[2] || args[2].has(keyOf(row)))
        .map(({slot,raw_value,normalized_value})=>[JSON.stringify([slot,raw_value,normalized_value]),{slot,raw_value,normalized_value}])).values()]
      : search(...args)
    db.exec('COMMIT')
    parentPort.postMessage({ id, result })
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    parentPort.postMessage({ id, error: error.message })
  }
})
