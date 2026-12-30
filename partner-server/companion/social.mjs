import { observedSource, timeValue } from './protocol.mjs'

// Claims about another mind and a narrator's self-interpretations stay hypotheses.
// Each vote points to an actual observed event and carries the model prediction's confidence.
const fields = ['belief', 'desire', 'intention', 'emotion', 'impression']
const origins = new Set(['reported', 'observed', 'inferred'])
const clean = (value, max = 400) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n))
const rounded = n => Math.round(n * 1000) / 1000
const strength = n => Number.isFinite(n) ? clamp(n, 0, 1) : 0.5

export const socialInstructions = [
  '可选 relationships 为 [{subject,fields,commitment}]。只更新本轮实际获得证据的字段。fields 的键为 belief/desire/intention/emotion/impression。',
  '每个字段为 {value,origin,confidence,sourceId,quote,revises?,expiresAt?}。sourceId 是本人实收的事件 ID，quote 是逐字引文。origin 为 reported（对方本人明说）、observed（亲见行为）或 inferred（推测心理）。confidence 在 0..1。支持同一假设沿用原 value；expiresAt 可给出假设失效的带时区 ISO 日期时间。反证时 revises 写原 value，提供新的观察，可省略替代 value。',
  'commitment 可选 {context,pledgeId,pledgeQuote,sourceId,quote,status}。仅对本人明确承诺及其后来亲口确认的履行 kept 或失约 broken 作记录。context 指承诺所属事项类别。未知不记录。habit 和 narrative 可各写 {key,text,stance,sourceId,quote}。stance 为 support 或 counter。反例沿用同一个 key。描述外部行动习惯时使用本人任务或工具回执；明确的发言习惯可加 activity:"speech" 并引本人说过的话。叙事需区分“我听到别人说过”“我自己说过”与“我的行动取得了结果”。推断和感想只是可修正的解释。'
].join('\n')

export function setupSocial(core) {
  core.db.exec(`CREATE TABLE IF NOT EXISTS social_evidence(
    seq INTEGER PRIMARY KEY, role TEXT NOT NULL, subject TEXT NOT NULL, dimension TEXT NOT NULL,
    claim TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES event(id), learned_from TEXT NOT NULL REFERENCES event(id),
    quote TEXT NOT NULL, origin TEXT NOT NULL, weight REAL NOT NULL, learned_at INTEGER NOT NULL,expires_at INTEGER,
    UNIQUE(role,subject,dimension,claim,source_id));
    CREATE INDEX IF NOT EXISTS social_claim ON social_evidence(role,subject,dimension,claim,seq);
    CREATE TABLE IF NOT EXISTS social_commitment(
      seq INTEGER PRIMARY KEY,role TEXT NOT NULL,subject TEXT NOT NULL,context TEXT NOT NULL,
      pledge_id TEXT NOT NULL,pledge_quote TEXT NOT NULL,source_id TEXT NOT NULL,quote TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('kept','broken')), learned_from TEXT NOT NULL REFERENCES event(id),
      UNIQUE(role,subject,pledge_id,source_id),
      FOREIGN KEY(role,pledge_id) REFERENCES observation(role,event_id),
      FOREIGN KEY(role,source_id) REFERENCES observation(role,event_id)
    ) STRICT;`)
}

function sourceFor(core, role, proposal) {
  const id = clean(proposal?.sourceId, 256)
  const quote = clean(proposal?.quote, 600)
  if (!id || !quote) return null
  const source = observedSource(core, role, id)
  return source && source.text.includes(quote) ? source : null
}

function involves(source, person) {
  return source.actorId === person || source.mentionIds.includes(person) || source.audience === person
}

function knownPerson(core, role, subject) {
  if (!subject || role === subject || ['group','system'].includes(subject)) return false
  return Boolean(core.one(`SELECT 1 FROM observation o JOIN event e ON e.id=o.event_id
    WHERE o.role=? AND (e.actor=? OR EXISTS(SELECT 1 FROM json_each(e.observers) WHERE value=?)) LIMIT 1`, role, subject, subject))
}

function record(core, role, subject, dimension, claim, source, event, proposal, origin, weight) {
  return core.run(`INSERT OR IGNORE INTO social_evidence(role,subject,dimension,claim,source_id,learned_from,quote,origin,weight,learned_at,expires_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`, role, subject, dimension, claim, source.id, event.id, clean(proposal.quote, 600),
  origin, weight, core.clock(), fields.includes(dimension) && weight>0 ?
    timeValue(proposal.expiresAt) ?? core.clock() + 30*86400000 : null).changes
}

function evidenceFor(core, role, subject, dimension, claim) {
  return core.rows(`SELECT source_id AS sourceId,learned_from AS learnedFrom,quote,origin,weight,expires_at AS expiresAt,learned_at AS learnedAt
    FROM social_evidence WHERE role=? AND subject=? AND dimension=? AND claim=? ORDER BY seq DESC LIMIT 8`,
  role, subject, dimension, claim)
}

function mentalModels(core, role, subject, field) {
  const rows = core.rows(`SELECT claim, SUM(MAX(weight,0)) AS supporting, SUM(MAX(-weight,0)) AS opposing, MAX(seq) AS latest
    FROM social_evidence WHERE role=? AND subject=? AND dimension=? AND (expires_at IS NULL OR expires_at>?) GROUP BY claim
    ORDER BY (0.5+SUM(MAX(weight,0)))/(1.0+SUM(ABS(weight))) DESC, latest DESC LIMIT 6`, role, subject, field, core.clock())
  return rows.map(row => ({
    value: row.claim, confidence: rounded((0.5 + row.supporting) / (1 + row.supporting + row.opposing)),
    active: row.supporting > row.opposing,
    evidence: evidenceFor(core, role, subject, field, row.claim)
  }))
}

function recordCommitment(core,role,subject,event,proposal) {
  const context=clean(proposal?.context,120)
  if (!context || !['kept','broken'].includes(proposal.status)) return 0
  const pledge=sourceFor(core,role,{sourceId:proposal.pledgeId,quote:proposal.pledgeQuote})
  const resolution=sourceFor(core,role,proposal)
  if (![pledge,resolution].every(e=>e?.kind==='message' && e.actorId===subject) ||
      pledge.id===resolution.id || pledge.at>resolution.at) return 0
  return core.run(`INSERT OR IGNORE INTO social_commitment
    (role,subject,context,pledge_id,pledge_quote,source_id,quote,status,learned_from)
    VALUES(?,?,?,?,?,?,?,?,?)`,role,subject,context,pledge.id,clean(proposal.pledgeQuote,600),
    resolution.id,clean(proposal.quote,600),proposal.status,event.id).changes
}

export function relationshipView(core,role,item) {
  const {subject}=item
  const commitments=core.rows(`WITH ranked AS (
      SELECT c.*, row_number() OVER (PARTITION BY pledge_id ORDER BY e.at DESC,c.seq DESC) AS n
      FROM social_commitment c JOIN event e ON e.id=c.source_id WHERE c.role=? AND c.subject=?
    ) SELECT context,COUNT(*) AS samples,SUM(status='kept') AS kept
    FROM ranked WHERE n=1 GROUP BY context ORDER BY MAX(seq) DESC LIMIT 16`,role,subject)
  const reliability=commitments.map(row=>({...row,estimate:rounded((1+row.kept)/(2+row.samples))}))
  const current={...item,reliability,hypotheses:{}}
  for (const field of fields) {
    const models=mentalModels(core,role,subject,field)
    current.hypotheses[field]=models
    current[field==='impression' ? 'text' : field]=models.find(item=>item.active)?.value || ''
  }
  return current
}

export function updateRelationship(core, role, event, item) {
  const subject = clean(item.subject, 160)
  if (!knownPerson(core, role, subject)) return
  let added = 0
  const used = new Set()
  for (const field of fields) {
    const proposed = item.fields?.[field]
    const source = sourceFor(core, role, proposed)
    if (!source || !involves(source, subject) || !origins.has(proposed.origin)) continue
    const value = clean(proposed.value)
    const previous = clean(proposed.revises)
    let origin = proposed.origin
    if (origin === 'reported' && source.actorId !== subject) continue
    if (origin === 'observed' && field !== 'impression') origin = 'inferred'
    const confidence = Math.min(origin === 'inferred' ? 0.65 : 1, strength(proposed.confidence))
    if (!confidence) continue
    if (value) added += record(core, role, subject, field, value, source, event, proposed, origin, confidence)
    if (previous && previous !== value && core.one(`SELECT 1 FROM social_evidence WHERE role=? AND subject=? AND dimension=? AND claim=? LIMIT 1`,
      role, subject, field, previous)) {
      added += record(core, role, subject, field, previous, source, event, proposed, origin, -confidence)
    }
    used.add(source.id)
  }
  if (recordCommitment(core,role,subject,event,item.commitment)) {
    added++
    used.add(observedSource(core,role,item.commitment.pledgeId).id)
    used.add(observedSource(core,role,item.commitment.sourceId).id)
  }
  if (!added) return
  core.put(role,'relationship',subject,subject,event,{subject},[...used])
  core.bump(role)
}

export function updateSelfStory(core, role, event, dimension, proposal) {
  const key = clean(proposal?.key, 120)
  const text = clean(proposal?.text, 800)
  if (!key || !text || !['support', 'counter'].includes(proposal.stance)) return
  const source = sourceFor(core, role, proposal)
  if (!source) return
  const receipt = source.kind === 'outcome' && source.outcome
  const ownReceipt = receipt?.actorId === role && (source.actorId === 'system' || source.actorId === role)
  const ownSpeech = source.kind === 'message' && source.actorId === role
  if (dimension === 'habit' && !(ownReceipt || (ownSpeech && proposal.activity === 'speech'))) return
  if (!ownReceipt && source.kind !== 'message') return
  const quote = clean(proposal.quote, 600)
  const origin = ownReceipt ? 'ownReceipt' : ownSpeech ? 'ownSpeech' : 'witnessedSpeech'
  const weight = proposal.stance === 'counter' ? -1 : 1
  const added = record(core, role, role, dimension, key, source, event, proposal, origin, weight)
  if (!added) return
  // Multiple callbacks from one action describe one experience. A task verdict has
  // precedence over a tool step of the same action in the same hypothesis.
  const counts = core.one(
    `WITH evidence AS (
      SELECT s.weight,e.id,ROW_NUMBER() OVER (PARTITION BY e.kind,
          COALESCE(json_extract(e.payload,'$.outcome.choiceEventId'),e.id)
        ORDER BY (json_extract(e.payload,'$.outcome.domain')='task') DESC, e.at DESC,s.seq DESC) AS rank
      FROM social_evidence s JOIN event e ON e.id=s.source_id
      WHERE s.role=? AND s.subject=? AND s.dimension=? AND s.claim=?
    ) SELECT SUM(weight>0) AS supporting, SUM(weight<0) AS opposing, MAX(id=?) AS currentEffective FROM evidence WHERE rank=1`,
    role,
    role,
    dimension,
    key,
    source.id
  )
  const count = Math.max(0, counts.supporting - counts.opposing)
  const old = core.current(role, dimension, key, role)
  const grounding = {
    sourceId: source.id,
    actorId: ownReceipt ? receipt.actorId : source.actorId,
    origin,
    quote,
    ...(ownReceipt && { domain: receipt.domain, status: receipt.status, choiceEventId: receipt.choiceEventId })
  }
  const observation = ownReceipt
    ? '我的' +
      (receipt.domain === 'task' ? '任务' : '工具') +
      '记录为' +
      (receipt.status === 'success' ? '成功' : '失败') +
      '。记录写着「' +
      quote +
      '」'
    : (ownSpeech ? '我说过' : '我听到' + source.actorName + '说') + '「' + quote + '」'
  const description = dimension === 'narrative' ? observation : old?.text || text
  const interpretation = counts.currentEffective ? (ownReceipt ? text : undefined) : old?.interpretation
  const hypothesis = {
    key,
    text: counts.currentEffective ? description : old.text,
    count,
    active: count >= (dimension === 'habit' ? 3 : 1),
    supporting: counts.supporting,
    opposing: counts.opposing,
    strength: rounded(1 - 0.86 ** count),
    grounding: counts.currentEffective ? grounding : old.grounding,
    ...(dimension === 'narrative' && interpretation && { interpretation }),
    evidence: evidenceFor(core, role, role, dimension, key)
  }
  core.put(role, dimension, key, role, event, hypothesis, [source.id])
  core.bump(role)
}

// Part of a role's lived history can influence its choice while remaining unavailable to
// the model which writes public words. This policy checks authenticated event metadata.
function peerOf(event, role) {
  if (event.directPeerId && event.directPeerId !== role) return event.directPeerId
  return event.actorId === 'user' || event.actorId?.startsWith('human:') ? event.actorId : null
}

export function mayExpress(source, target, role, receivedDelivery) {
  if (source.kind==='task_receipt') {
    if (!source.observerIds.includes(role)) return false
    const received = person => source.readers.includes(person) &&
      (person==='user' || person.startsWith('human:') || receivedDelivery?.(person,source.receipt.deliveryId))
    if (target.visibility==='direct') {
      const peer=peerOf(target,role)
      return Boolean(peer && received(peer))
    }
    return target.visibility==='group' && Array.isArray(target.humanIds) &&
      [...target.observerIds,...target.humanIds].every(received)
  }
  if (source.kind !== 'message' || !source.observerIds.includes(role)) return false
  if (source.visibility === 'group') {
    if (source.disclosure !== 'participants') return true
    if (!Array.isArray(source.humanIds)) return false
    const original = new Set([...source.observerIds, ...source.humanIds])
    if (target.visibility === 'direct') {
      const peer = peerOf(target, role)
      return Boolean(peer && original.has(peer))
    }
    return (
      target.visibility === 'group' &&
      Array.isArray(target.humanIds) &&
      [...target.observerIds, ...target.humanIds].every((person) => original.has(person))
    )
  }
  if (source.visibility !== 'direct' || target.visibility !== 'direct') return false
  const peer = peerOf(source, role)
  return Boolean(peer && peer === peerOf(target, role))
}
