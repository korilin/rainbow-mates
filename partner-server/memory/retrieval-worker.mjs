import { parentPort, workerData } from 'node:worker_threads'
import { dimension, encoderVersion } from './encoder.mjs'
import { eligible, openMemoryDatabase, strength, terms } from './database.mjs'
import { overlapsRecurrence } from './time.mjs'
import { normalizeSlot } from './event.mjs'

const db=openMemoryDatabase(workerData,true)
db.function('memory_normalize',{deterministic:true},normalizeSlot)
const current=db.prepare("SELECT * FROM memory WHERE owner=? AND id=? AND version=? AND state='active'")
const previous=db.prepare('SELECT *, memory_id AS id FROM memory_revision WHERE owner=? AND memory_id=? AND version=? AND known_from<=? AND known_until>?')
const missingVectors=db.prepare(`SELECT m.id,m.version FROM memory m WHERE m.owner=? AND m.state='active'
  AND (m.valid_until IS NULL OR m.valid_until>?) AND m.known_from<=? AND NOT EXISTS (
    SELECT 1 FROM vectors v WHERE v.memory_id=m.id AND v.version=m.version AND v.encoder=? AND v.dimension=?
  )`)
const fieldQuery=db.prepare('SELECT slot,normalized_value AS value,raw_value AS raw FROM memory_slot WHERE owner=? AND memory_id=? AND version=?')
const timeQuery=db.prepare(`SELECT time_role AS role,timezone,precision,resolution,rule,start_ms AS startMs,end_ms AS endMs
  FROM memory_time WHERE owner=? AND memory_id=? AND version=?`)
const vectorQuery=db.prepare(`SELECT m.id,v.version,v.vector FROM memory m JOIN vectors v ON v.memory_id=m.id AND v.version=m.version
  WHERE m.owner=? AND m.state='active' AND v.encoder=? AND v.dimension=?`)
const refQuery=db.prepare(`SELECT v.memory_id AS id,v.version FROM version_source v JOIN source s ON s.seq=v.source_seq
  WHERE s.owner=? AND s.id=?`)
const lexQuery=db.prepare(`SELECT m.id,m.version,memory_fts.words FROM memory_fts JOIN memory m ON m.id=memory_fts.memory_id
  WHERE memory_fts MATCH ? AND m.owner=? AND m.state='active'`)
const key=row=>row.id+'/'+row.version
const compare=(a,b)=>Number(a.pendingDate)-Number(b.pendingDate) || b.value-a.value || a.id.localeCompare(b.id)

function overlaps(time,window) {
  if (time.resolution==='recurring') {
    if (window.op==='before') return time.startMs<window.startMs
    if (window.op==='after') return true
    return overlapsRecurrence({...time,rule:JSON.parse(time.rule)},window)
  }
  if (window.op==='before') return time.endMs<=window.startMs
  if (window.op==='after') return time.startMs>=window.endMs
  return time.startMs<window.endMs && window.startMs<time.endMs
}

function cosine(vector,bytes) {
  if (bytes.length!==dimension*4) return NaN
  const data=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let dot=0, magnitude=0
  for (let i=0;i<dimension;i++) {
    const value=data.getFloat32(i*4,true)
    dot+=value*vector[i]
    magnitude+=value*value
  }
  return dot/Math.sqrt(magnitude)
}

// Audience and hard constraints are checked before each channel's top K.
// No global BM25 frequencies: even a hidden document must not affect ordering.
function search(owner,query,vector,now,plan,visible) {
  const at=plan.asOf ?? now
  const cache=new Map()
  function inspect(hit) {
    const id=key(hit)
    if (visible && !visible.has(id)) return
    if (cache.has(id)) return cache.get(id)
    const args=[owner,hit.id,hit.version]
    let row=current.get(...args)
    if (row && (!eligible(row,now) || row.known_from>at)) return
    if (!row && plan.asOf!=null) row=previous.get(...args,at,at)
    if (!row || row.valid_until!=null && row.valid_until<=at) return
    const fields=(plan.cues.length || plan.fields.length) ? fieldQuery.all(...args) : []
    const matches=cue=>fields.some(f=>f.slot===cue.slot && (cue.values.includes(f.value) || cue.values.includes(normalizeSlot(f.raw))))
    if (!plan.fields.every(matches)) return
    let pendingDate=false
    if (plan.times.length) {
      const dates=timeQuery.all(...args)
      for (const window of plan.times) {
        const known=dates.filter(t=>t.role===window.role && ['resolved','recurring'].includes(t.resolution))
        if (!known.length) pendingDate=true
        else if (!known.some(t=>overlaps(t,window))) return
      }
    }
    const text=plan.cues.length ? normalizeSlot(row.body) : ''
    const concepts=plan.cues.filter(c=>matches(c) || c.values.some(v=>text.includes(v)))
    const item={id:hit.id,version:hit.version,pendingDate,coverage:plan.cues.length ? concepts.length/plan.cues.length : null,
      strength:row.start_strength ? Math.min(1,strength(row,now)/100) : 0,ranks:{}}
    if (cache.size>=512) cache.clear()
    cache.set(id,item)
    return item
  }

  const combined=new Map()
  let totalWeight=0, truncated=false
  function channel(name,weight,produce) {
    const scores=new Map()
    const cap=plan.list ? Infinity : 40
    let floor=0
    function offer(hit,value) {
      if (!Number.isFinite(value) || value<=0) return
      if (value<floor) return
      const id=key(hit)
      if (scores.has(id) && scores.get(id).value>=value) return
      const item=inspect(hit)
      if (!item) return
      scores.set(id,{...item,value})
      if (scores.size>cap*2) {
        const ranked=[...scores.values()].sort(compare)
        for (const extra of ranked.slice(cap)) scores.delete(key(extra))
        if (!ranked[cap-1].pendingDate) floor=ranked[cap-1].value
        truncated=true
      }
    }
    produce(offer)
    if (!scores.size) return
    totalWeight+=weight
    if (scores.size>cap) truncated=true
    const ranked=[...scores.values()].sort(compare).slice(0,cap)
    for (const [index,{value,...item}] of ranked.entries()) {
      const id=key(item)
      const row=combined.get(id) ?? {...item,fusion:0}
      row.ranks[name]=index+1
      row.fusion+=weight*21/(21+index)
      combined.set(id,row)
    }
  }
  channel('structured',1,offer=>{
    const consider=hit=>{
      const item=inspect(hit)
      if (item) offer(hit,1+(item.coverage ?? 0))
    }
    for (const cue of [...plan.cues,...plan.fields]) {
      const placeholders=cue.values.map(()=>'?').join(',')
      const stmt=db.prepare('SELECT DISTINCT memory_id AS id,version FROM memory_slot WHERE owner=? AND slot=? AND normalized_value IN ('+placeholders+')')
      for (const hit of stmt.iterate(owner,cue.slot,...cue.values)) consider(hit)
      if (['speaker','place'].includes(cue.slot)) {
        const names=db.prepare('SELECT DISTINCT memory_id AS id,version FROM memory_slot WHERE owner=? AND slot=? AND memory_normalize(raw_value) IN ('+placeholders+')')
        for (const hit of names.iterate(owner,cue.slot,...cue.values)) consider(hit)
      }
    }
    if (plan.times.length) {
      const stmt=db.prepare('SELECT DISTINCT memory_id AS id,version FROM memory_time WHERE owner=? AND time_role=?')
      for (const hit of stmt.iterate(owner,plan.times[0].role)) consider(hit)
    }
    if (plan.list && !plan.times.length && !plan.fields.length && !plan.cues.length)
      for (const hit of db.prepare("SELECT id,version FROM memory WHERE owner=? AND state='active'").iterate(owner)) consider(hit)
  })
  channel('lexical',1,offer=>{
    const words=terms([query,...plan.cues.flatMap(c=>c.values)].join(' '))
    if (!words.length) return
    const phrase=words.map(word=>'"'+word.replaceAll('"','""')+'"').join(' OR ')
    function score(hit,tokens) {
      const found=new Set(tokens)
      offer(hit,words.filter(w=>found.has(w)).length)
    }
    for (const hit of lexQuery.iterate(phrase,owner)) score(hit,hit.words.split(' '))
    if (plan.asOf!==null) {
      const revisions=db.prepare('SELECT memory_id AS id,version,body FROM memory_revision WHERE owner=? AND known_from<=? AND known_until>?')
      for (const hit of revisions.iterate(owner,at,at)) score(hit,terms(hit.body))
    }
  })
  if (plan.reference) channel('reference',1,offer=>{
    for (const hit of refQuery.iterate(owner,plan.reference)) offer(hit,1)
  })
  if (vector) channel('semantic',2,offer=>{
    for (const hit of vectorQuery.iterate(owner,encoderVersion,dimension)) {
      if (!visible || visible.has(key(hit))) offer(hit,cosine(vector,hit.vector))
    }
  })
  const results=[...combined.values()].map(item=>{
    item.fusion/=totalWeight
    item.score=(0.6*item.fusion+0.35*item.coverage+0.05*item.strength)/(item.coverage===null ? 0.65 : 1)
    return item
  }).sort((a,b)=>Number(a.pendingDate)-Number(b.pendingDate) || b.score-a.score || a.id.localeCompare(b.id))
  // The text and slot indexes commit with the observation. Embeddings are
  // asynchronous, so even a functioning query encoder may be incomplete.
  let unindexed=false
  if (vector) {
    for (const hit of missingVectors.iterate(owner,now,at,encoderVersion,dimension)) {
      if (!visible || visible.has(key(hit))) { unindexed=true; break }
    }
    if (plan.asOf!==null) {
      const revisions=db.prepare('SELECT memory_id AS id,version FROM memory_revision WHERE owner=? AND known_from<=? AND known_until>?')
      for (const hit of revisions.iterate(owner,at,at)) {
        if (!visible || visible.has(key(hit))) { unindexed=true; break }
      }
    }
  }
  return {results,truncated,unindexed}
}

parentPort.on('message',({id,args})=>{
  try {
    db.exec('BEGIN')
    const result=search(...args)
    db.exec('COMMIT')
    parentPort.postMessage({id,result})
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    parentPort.postMessage({id,error:error.message})
  }
})
