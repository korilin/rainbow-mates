import { clamp, observedSource, problem } from './protocol.mjs'

const hour = 3600000
const tuning = Object.freeze({
  version: 1, gain: { valence: .20, arousal: .15, need: .15 },
  halfLife: { valence: 3*hour, arousal: 2*hour, connection: 9*hour, curiosity: 9*hour, rest: 3*hour, duty: 9*hour },
  degree: { none: 0, low: .25, medium: .5, high: 1 },
  drives: { connection: .62, curiosity: .6, rest: .22, duty: .12 }
})
const driveNames = Object.keys(tuning.drives)
const round = n => Math.round(n*1000)/1000

export function setupAppraisal(core) {
  core.db.exec(`
    CREATE TABLE IF NOT EXISTS mind_impact(
      seq INTEGER PRIMARY KEY, role TEXT NOT NULL, source_id TEXT NOT NULL, cause TEXT NOT NULL,
      context TEXT, at INTEGER NOT NULL, config TEXT NOT NULL, appraisal TEXT NOT NULL,
      superseded_by TEXT REFERENCES event(id), snapshot TEXT,
      UNIQUE(role,source_id), FOREIGN KEY(role,source_id) REFERENCES observation(role,event_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS mind_cause ON mind_impact(role,cause) WHERE superseded_by IS NULL;
    CREATE INDEX IF NOT EXISTS mind_latest ON mind_impact(role,seq) WHERE superseded_by IS NULL;
    CREATE INDEX IF NOT EXISTS mind_context ON mind_impact(role,context,seq) WHERE superseded_by IS NULL;
  `)
}

// The first support item identifies the cause. Recalling old message text or planning an
// action is not a new experience. A verified result can be appraised at a later reflection.
export function parseImpact(core, role, event, input) {
  if (input.intensity === undefined || input.intensity === 'none') return null
  const {impact, intensity, novelty, uncertainty = 'medium', calming = false, needs = {}, support} = input
  if (![intensity, novelty, uncertainty].every(v => typeof v==='string' && Object.hasOwn(tuning.degree,v)) ||
      !['benefit','threat','neutral'].includes(impact) || typeof calming !== 'boolean' ||
      !needs || typeof needs !== 'object' || Array.isArray(needs) ||
      !Object.entries(needs).every(([name,dir])=>driveNames.includes(name) && ['satisfied','increased'].includes(dir)) ||
      !Array.isArray(support) || !support.length || support.length > 12)
    throw problem('评价需要方向、强度、新异度及可核对的来源。',422)
  const ids = core.decisionSources(role,support)
  const origin = observedSource(core,role,ids[0])
  if (origin.kind === 'outcome') {
    if (!core.one("SELECT 1 FROM brain_practiced_result WHERE role=? AND event_id=? AND kind='work'",role,origin.id))
      throw problem('该结果尚未生效或已被后续回执更正。',422)
  } else if (origin.id !== event.id || origin.kind !== 'message' || origin.actorId === role)
    throw problem('感受须依据当前收到的消息或实际执行结果。',422)
  const context = typeof input.contextKey === 'string' ? input.contextKey.trim().slice(0,120) : ''
  return { impact,intensity,novelty,uncertainty,calming,needs,support:ids,
    context: context ? JSON.stringify([origin.spaceId,origin.actorId,context]) : null,
    cause: origin.kind === 'outcome' ? JSON.stringify(['work',origin.outcome.choiceEventId]) : JSON.stringify(['observation',origin.id]) }
}

function settings(identity) {
  return { ...tuning, identityVersion: identity.version, baseline:{
    valence:identity.baselineValence, arousal:identity.baselineArousal, ...tuning.drives
  }}
}

function decay(previous, at, config) {
  if (!previous) return {...config.baseline, at}
  const now=Math.max(at,previous.at)
  const state={at:now}
  for (const [key,base] of Object.entries(config.baseline)) {
    state[key] = base+(previous[key]-base)*2**(-(now-previous.at)/config.halfLife[key])
  }
  return state
}

function latest(core,role,before) {
  const row=core.one(`SELECT snapshot FROM mind_impact WHERE role=? AND superseded_by IS NULL
    ${before === undefined ? '' : 'AND seq<?'} ORDER BY seq DESC LIMIT 1`,role,...(before===undefined ? [] : [before]))
  return row && JSON.parse(row.snapshot)
}

export function readMind(core,role,identity,now=core.clock()) {
  const state=decay(latest(core,role)?.after,now,settings(identity))
  return {
    affect:{valence:round(state.valence), arousal:round(state.arousal)},
    drives:Object.fromEntries(driveNames.map(k=>[k,round(state[k])]))
  }
}

function project(core,role,start) {
  let previous=latest(core,role,start)?.after
  for (const row of core.db.prepare(`SELECT * FROM mind_impact WHERE role=? AND seq>=? AND superseded_by IS NULL
      ORDER BY seq`).iterate(role,start)) {
    const config=JSON.parse(row.config)
    const a=JSON.parse(row.appraisal)
    const before=decay(previous,row.at,config)
    const after={...before}
    const repeated=row.context && a.novelty!=='high'
      ? (core.one(`SELECT snapshot FROM mind_impact WHERE role=? AND context=? AND seq<? AND superseded_by IS NULL
          ORDER BY seq DESC LIMIT 1`,role,row.context,row.seq)) : null
    const repetitions=repeated ? JSON.parse(repeated.snapshot).repetitions+1 : 0
    const scale=config.degree[a.intensity]/Math.sqrt(1+repetitions)
    const direction={benefit:1,neutral:0,threat:-1}[a.impact]
    after.valence=clamp(before.valence+direction*config.gain.valence*scale,-1,1)
    after.arousal=clamp(before.arousal+(a.calming ? -1 : 1)*config.gain.arousal*config.degree[a.novelty]*scale,0,1)
    for (const [key,shift] of Object.entries(a.needs))
      after[key]=clamp(before[key]+(shift==='satisfied' ? -1 : 1)*config.gain.need*scale,0,1)
    core.run('UPDATE mind_impact SET snapshot=? WHERE seq=?',JSON.stringify({before,after,repetitions}),row.seq)
    previous=after
  }
}

export function applyImpact(core,role,impact) {
  if (!impact) return
  // A stored draft can be replayed after a later receipt has superseded its basis.
  if (JSON.parse(impact.cause)[0]==='work' && !core.one(`SELECT 1 FROM brain_practiced_result
      WHERE role=? AND event_id=? AND kind='work'`,role,impact.support[0])) return
  const result=core.run(`INSERT INTO mind_impact(role,source_id,cause,context,at,config,appraisal)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,role,impact.support[0],impact.cause,impact.context,
    core.clock(),JSON.stringify(settings(core.identity(role))),JSON.stringify(impact))
  if (result.changes) project(core,role,result.lastInsertRowid)
}

// Recalculate only the affected suffix. Replays cannot publish, start tasks or call a model.
export function supersedeImpact(core,role,oldId,newId) {
  const start=core.one(`UPDATE mind_impact SET superseded_by=? WHERE role=? AND source_id=? AND superseded_by IS NULL
    RETURNING seq`,newId,role,oldId)
  if (start) project(core,role,start.seq)
}
