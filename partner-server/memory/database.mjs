import { canonicalDelivery,deliveryStatus,receiptText } from '../task-receipt.mjs'
import { taskObservationOperation, taskObservationSource } from './task-state.mjs'
import { deliveryOperation } from './delivery.mjs'
import { sourceScene } from './source-scene.mjs'
import { dialogueQuestion, possibleAnswer, calendarSpans, citedCalendarTime, contextualBody, needsReplyHistory, namedReply, replyPairAllowed, objectInReply, replySentence, scheduleAnswer, selectAntecedent } from './event.mjs'
import { reconcileLateReplies, recheckDialogueAnswers, commitDialogueAnswer } from './late-replies.mjs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { encoderVersion, dimension } from './encoder.mjs'

const knownFromSource = (operation, now) => operation.organizing ? now : Math.max(operation.contextReceivedAt ?? -Infinity,...operation.sources.map(s => s.received_at))
// The same predicate is used to maintain and seek the partial index. Noise in
// a busy room never consumes the question budget.
const sceneQuestion = `kind IN ('user','role') AND body IS NOT NULL AND
  (instr(body,'哪天') OR instr(body,'何时') OR instr(body,'什么时候') OR instr(body,'几日') OR instr(body,'几号') OR instr(body,'几点') OR
   instr(body,'排期') OR instr(body,'怎么排') OR instr(body,'安排') OR instr(body,'时间') OR instr(body,'多久') OR instr(lower(body),'when')) AND
  (instr(body,'？') OR instr(body,'?') OR instr(body,'哪天') OR instr(body,'何时') OR instr(body,'什么时候') OR instr(body,'几号') OR instr(body,'怎么排'))`
export const originalVersionSql=`SELECT coalesce(max(version),1) AS version FROM original_reply_interpretation
  WHERE memory_id=? AND noticed_at<=?`
const questionBudget=64
export const day = 86_400_000
export const retentionFloor = 20
export const halfLife = (importance, complexity, count) => Math.min(Math.max(importance - complexity + count, 1), 10) ** 2
export const strength = (row, now) => row.start_strength * 0.5 ** (
  Math.max(0, now - row.started_at) / day / halfLife(row.importance, row.complexity, row.recall_count))
export const eligible = (row, now) => row?.state === 'active' && (row.valid_until === null || row.valid_until > now)
  && (row.evidence === 'delivery' || strength(row, now) >= retentionFloor)

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' })
export const terms = text => [...new Set(Array.from(segmenter.segment(text.normalize('NFKC').toLowerCase()))
  .filter(part => part.isWordLike).map(part => part.segment))].slice(0, 128)
export const exactTerms = text => [...new Set((text.normalize('NFKC').toLowerCase()
  .match(/[a-z0-9]+(?:[_./:@-][a-z0-9]+)+|\b[a-z]+\d+[a-z0-9]*\b/g) || []))].slice(0, 48)

// A single-valued assertion conflicts only with a different value for the
// same subject under the same typed conditions and temporal applicability.
function singleValue(operation) {
  if (operation.cardinality !== 'single') return null
  const fields = operation.slots.filter(s => s.derivation === 'direct' || s.derivation === 'context')
  const candidates = fields.filter(s => ['value','amount','status'].includes(s.slot))
  if (candidates.length !== 1) return null
  const scalar = candidates[0]
  let value = scalar.normalizedValue
  if (scalar.slot === 'status') {
    if (/^(已完成|完成|成功|success|completed)$/iu.test(value)) value = 'completed'
    else if (/^(失败|failure|failed)$/iu.test(value)) value = 'failed'
    else return null
  }
  const qualifiers = fields.filter(s => !['alias','value','amount','result','status','speaker','place'].includes(s.slot))
    .map(s => [s.slot,s.normalizedValue])
  for (const t of operation.times.filter(t => t.role !== 'spoken_at')) {
    qualifiers.push([t.role,t.startMs,t.endMs,t.precision,t.timezone,t.rule ?? (t.startMs == null ? t.rawText : null)])
  }
  return {field:scalar.slot,value,qualifiers:JSON.stringify(qualifiers.map(q=>JSON.stringify(q)).sort())}
}

export function openMemoryDatabase(filename, readOnly = false) {
  const db = new DatabaseSync(filename, { readOnly, timeout: 3000 })
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;')
  return db
}

export class MemoryDatabase {
  constructor(filename) {
    this.filename = filename
    this.db = openMemoryDatabase(filename)
    this.db.function('answers_schedule_question',{deterministic:true},(body,start,end,question,date)=>{
      if (!body || !question) return 0
      return Number(scheduleAnswer(replySentence(body,{start,end}),question)?.date===date)
    })
    chmodSync(filename, 0o600)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS memory (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL,
        state TEXT NOT NULL, body TEXT, fact_key TEXT, subject TEXT, scope TEXT,
        cardinality TEXT, evidence TEXT, valid_until INTEGER, importance INTEGER NOT NULL,
        complexity INTEGER NOT NULL, recall_count INTEGER NOT NULL, start_strength REAL NOT NULL,
        started_at INTEGER NOT NULL, replaced_by TEXT, updated_at INTEGER NOT NULL,
        kind TEXT NOT NULL, known_from INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_active ON memory(owner, state);
      CREATE INDEX IF NOT EXISTS memory_fact ON memory(owner, fact_key, subject, scope, state);
      CREATE TABLE IF NOT EXISTS vectors (
        memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL,
        encoder TEXT NOT NULL, dimension INTEGER NOT NULL, segment INTEGER NOT NULL, vector BLOB NOT NULL,
        PRIMARY KEY (memory_id, encoder, segment)
      ) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(memory_id UNINDEXED, owner UNINDEXED, words);
      CREATE TABLE IF NOT EXISTS fields (
        owner TEXT NOT NULL, field TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id),
        PRIMARY KEY(owner, field, memory_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS source (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, id TEXT NOT NULL, ref TEXT NOT NULL,
        kind TEXT NOT NULL, speaker TEXT NOT NULL, body TEXT, scope TEXT, at INTEGER NOT NULL, event_id TEXT NOT NULL,
        space_id TEXT, space_name TEXT, speaker_name TEXT, reply_to TEXT, timezone TEXT, scene TEXT CHECK(scene IS NULL OR json_valid(scene)), received_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0, UNIQUE(owner, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS source_pending ON source(owner, consumed, seq);
      CREATE TABLE IF NOT EXISTS evidence (
        memory_id TEXT NOT NULL REFERENCES memory(id), source_seq INTEGER NOT NULL REFERENCES source(seq),
        PRIMARY KEY(memory_id, source_seq)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS evidence_source ON evidence(source_seq, memory_id);
      CREATE TABLE IF NOT EXISTS receipt (
        owner TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id), event_id TEXT NOT NULL,
        result_ref TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY(owner, memory_id, event_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS owner_state (
        owner TEXT PRIMARY KEY, watermark INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0, error TEXT, last_active INTEGER NOT NULL DEFAULT 0,
        last_organized TEXT, dirty INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS index_state (id INTEGER PRIMARY KEY CHECK(id=1), encoder TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS injected (
        owner TEXT NOT NULL, thread_id TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id),
        version INTEGER NOT NULL, PRIMARY KEY(owner, thread_id, memory_id)
      ) STRICT;
    `)
    this.db.exec(`
        CREATE INDEX IF NOT EXISTS source_scene ON source(owner,space_id,at,seq);
        CREATE INDEX IF NOT EXISTS source_schedule_questions ON source(owner,space_id,at,seq) WHERE ${sceneQuestion};
        CREATE TABLE IF NOT EXISTS event_reference(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, root_seq INTEGER NOT NULL REFERENCES source(seq),
          antecedent_seq INTEGER REFERENCES source(seq), PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS answered_reference ON event_reference(antecedent_seq,root_seq);
        CREATE INDEX IF NOT EXISTS source_replies ON source(owner,space_id,reply_to);
        CREATE TABLE IF NOT EXISTS disputed_reply(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, noticed_at INTEGER NOT NULL, PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS original_reply_interpretation(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, noticed_at INTEGER NOT NULL, PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS memory_slot(
          owner TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL,
          slot TEXT NOT NULL, ordinal INTEGER NOT NULL, raw_value TEXT NOT NULL, normalized_value TEXT NOT NULL,
          derivation TEXT NOT NULL, PRIMARY KEY(memory_id,version,slot,ordinal)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS slot_lookup ON memory_slot(owner,slot,normalized_value,memory_id);
        CREATE TABLE IF NOT EXISTS memory_time(
          owner TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL,
          time_role TEXT NOT NULL, ordinal INTEGER NOT NULL, raw_text TEXT NOT NULL,
          anchor_source INTEGER NOT NULL REFERENCES source(seq), timezone TEXT, start_ms INTEGER, end_ms INTEGER,
          precision TEXT NOT NULL, resolution TEXT NOT NULL, rule TEXT, calendar TEXT,
          PRIMARY KEY(memory_id,version,time_role,ordinal)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS time_lookup ON memory_time(owner,time_role,start_ms,end_ms);
        CREATE TABLE IF NOT EXISTS slot_evidence(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, slot TEXT NOT NULL, ordinal INTEGER NOT NULL,
          source_seq INTEGER NOT NULL REFERENCES source(seq), quote TEXT NOT NULL, derivation TEXT NOT NULL,
          PRIMARY KEY(memory_id,version,slot,ordinal,source_seq,quote)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS single_value(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, field TEXT NOT NULL,
          qualifiers TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS delivery_record(
          source_seq INTEGER PRIMARY KEY REFERENCES source(seq), task TEXT NOT NULL, version INTEGER NOT NULL,
          attempt TEXT NOT NULL, body TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS delivery_attempt ON delivery_record(task,version,attempt);
        CREATE TABLE IF NOT EXISTS source_receipt(
          source_seq INTEGER PRIMARY KEY REFERENCES source(seq), status TEXT NOT NULL CHECK(status IN ('success','failure'))
        ) STRICT;
        CREATE VIEW IF NOT EXISTS attributed_source AS
          SELECT s.*, r.status AS receipt_status FROM source s LEFT JOIN source_receipt r ON r.source_seq=s.seq;
        CREATE TABLE IF NOT EXISTS result_claim(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, source_seq INTEGER NOT NULL REFERENCES source(seq),
          basis TEXT NOT NULL CHECK(basis IN ('verified_receipt','firsthand_report','reported')), quote TEXT NOT NULL,
          PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS event_passage(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, source_seq INTEGER NOT NULL REFERENCES source(seq),
          start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL CHECK(end_offset > start_offset),
          alignment TEXT CHECK(alignment IS NULL OR json_valid(alignment)),
          PRIMARY KEY(memory_id,version,source_seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS passage_source ON event_passage(source_seq,memory_id,version);
        CREATE TABLE IF NOT EXISTS version_source(
          memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL, source_seq INTEGER NOT NULL REFERENCES source(seq),
          PRIMARY KEY(memory_id,version,source_seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS version_source_lookup ON version_source(source_seq,memory_id);
        CREATE TABLE IF NOT EXISTS memory_revision(
          owner TEXT NOT NULL, memory_id TEXT NOT NULL REFERENCES memory(id), version INTEGER NOT NULL,
          body TEXT NOT NULL, fact_key TEXT, subject TEXT, scope TEXT, cardinality TEXT, evidence TEXT,
          importance INTEGER NOT NULL, complexity INTEGER NOT NULL, valid_until INTEGER, kind TEXT NOT NULL,
          known_from INTEGER NOT NULL, known_until INTEGER NOT NULL, replacement_id TEXT,
          PRIMARY KEY(memory_id,version)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS revision_lookup ON memory_revision(owner,known_from,known_until);
        CREATE TABLE IF NOT EXISTS extraction_progress(
          source_seq INTEGER PRIMARY KEY REFERENCES source(seq), generation INTEGER NOT NULL, cursor INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS extraction_anchor(
          source_seq INTEGER NOT NULL REFERENCES source(seq), ordinal INTEGER NOT NULL, start INTEGER NOT NULL,
          end INTEGER NOT NULL CHECK(end>start), PRIMARY KEY(source_seq,ordinal)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS extraction_span ON extraction_anchor(source_seq,start,end);
        CREATE TABLE IF NOT EXISTS event_proposal(
          owner TEXT NOT NULL, root_seq INTEGER NOT NULL REFERENCES source(seq), ordinal INTEGER NOT NULL,
          memory_id TEXT NOT NULL REFERENCES memory(id), PRIMARY KEY(owner,root_seq,ordinal)
        ) STRICT;
    `)
    if (!this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedule_reply_source'")) {
      this.db.function('needs_schedule_history',{deterministic:true},text=>Number(typeof text==='string' && needsReplyHistory(text)))
      this.transaction(()=>this.db.exec(`
        CREATE TABLE IF NOT EXISTS schedule_reply_source(
          source_seq INTEGER PRIMARY KEY REFERENCES source(seq), owner TEXT NOT NULL,space_id TEXT NOT NULL,at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS schedule_reply_order ON schedule_reply_source(owner,space_id,at,source_seq);
        CREATE TRIGGER IF NOT EXISTS clear_schedule_reply AFTER UPDATE OF body ON source WHEN NEW.body IS NULL
          BEGIN DELETE FROM schedule_reply_source WHERE source_seq=NEW.seq; END;
        INSERT OR IGNORE INTO schedule_reply_source SELECT seq,owner,space_id,at FROM source
          WHERE kind IN ('user','role') AND space_id IS NOT NULL AND body IS NOT NULL AND json_extract(scene,'$.replyIntent') IS NOT 'independent' AND needs_schedule_history(body);
      `))
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS reply_field_range(memory_id TEXT NOT NULL,version INTEGER NOT NULL,
      slot TEXT NOT NULL,ordinal INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
      PRIMARY KEY(memory_id,version,slot,ordinal)) STRICT;
`)
    if (!this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dialogue_turn'")) {
      this.db.function('dialogue_turn_type',{deterministic:true},text=>dialogueQuestion(text) ? 'question' : possibleAnswer(text) ? 'statement' : null)
      this.transaction(()=>this.db.exec(`
        CREATE TABLE dialogue_turn(source_seq INTEGER PRIMARY KEY REFERENCES source(seq),owner TEXT NOT NULL,
          space_id TEXT NOT NULL,at INTEGER NOT NULL,type TEXT NOT NULL) STRICT;
        CREATE INDEX dialogue_turn_order ON dialogue_turn(owner,space_id,type,at,source_seq);
        CREATE TRIGGER clear_dialogue_turn AFTER UPDATE OF body ON source WHEN NEW.body IS NULL
          BEGIN DELETE FROM dialogue_turn WHERE source_seq=NEW.seq; END;
        INSERT INTO dialogue_turn SELECT seq,owner,space_id,at,dialogue_turn_type(body) FROM source WHERE
          kind IN ('user','role') AND space_id IS NOT NULL AND body IS NOT NULL AND dialogue_turn_type(body) IS NOT NULL;
      `))
    }
    this.run('INSERT OR IGNORE INTO index_state VALUES(1,?)', encoderVersion)
  }

  indexVersion() { return this.get('SELECT encoder FROM index_state WHERE id=1').encoder }

  lackingVectors(now, limit = 2) {
    const missing = this.db.prepare(`SELECT m.* FROM memory m WHERE m.state='active' AND NOT EXISTS (
      SELECT 1 FROM vectors v WHERE v.memory_id=m.id AND v.version=m.version AND v.encoder=? AND v.dimension=?
    ) ORDER BY m.updated_at`)
    const rows = []
    for (const row of missing.iterate(encoderVersion, dimension)) {
      if (eligible(row, now)) rows.push(row)
      if (rows.length >= limit) break
    }
    return rows
  }

  stageVectors(rows, vectors, now) {
    return this.transaction(() => {
      for (const [index, staged] of rows.entries()) {
        const row = this.row(staged.owner, staged.id)
        if (eligible(row, now) && row.version === staged.version) this.putVectors(row.id, row.version, vectors[index])
      }
      if (this.lackingVectors(now, 1).length) return false
      this.run('UPDATE index_state SET encoder=? WHERE id=1', encoderVersion)
      this.run('DELETE FROM vectors WHERE encoder<>?', encoderVersion)
      return true
    })
  }

  get(sql, ...values) { return this.db.prepare(sql).get(...values) }
  all(sql, ...values) { return this.db.prepare(sql).all(...values) }
  run(sql, ...values) { return this.db.prepare(sql).run(...values) }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  capture(owner, eventId, sources, now, publishedRecall) {
    if (!sources.length) return
    this.transaction(() => {
      this.touch(owner, now)
      const changes=new Map()
      const newQuestions=[]
      for (const source of sources) {
        if (!source.body?.trim()) continue
        const stored = this.run(`INSERT OR IGNORE INTO source(owner,id,ref,kind,speaker,body,scope,at,event_id,
          space_id,space_name,speaker_name,reply_to,timezone,scene,received_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          owner, source.id, source.ref, source.kind, source.speaker, source.body, source.scope ?? null,
          source.at ?? now, eventId, source.spaceId ?? null, source.spaceName ?? null, source.speakerName ?? null,
          source.replyTo ?? null, source.timezone ?? null, source.scene ? JSON.stringify(source.scene) : null, source.receivedAt ?? now)
        if (stored.changes && ['task','tool'].includes(source.kind) && ['success','failure'].includes(source.receiptStatus)) {
          this.run('INSERT INTO source_receipt VALUES(?,?)',stored.lastInsertRowid,source.receiptStatus)
        }
        if (stored.changes && taskObservationSource(source)) {
          const root=this.get('SELECT * FROM attributed_source WHERE seq=?',stored.lastInsertRowid)
          this.apply(owner,taskObservationOperation(root),now)
          this.run('UPDATE source SET consumed=1 WHERE seq=?',root.seq)
        }
        if (stored.changes && source.kind==='delivery') this.recordDelivery(owner,stored.lastInsertRowid,source.delivery,now)
        // A late explicit parent may resolve an earlier incomplete event. Re-extract that same event.
        if (stored.changes && source.spaceId) {
          if (['role','user'].includes(source.kind)) {
            const answer=source.scene?.replyIntent!=='independent' && needsReplyHistory(source.body)
            const at=source.at ?? now
            const type=dialogueQuestion(source.body) ? 'question' : possibleAnswer(source.body) ? 'statement' : null
            if (type) this.run('INSERT INTO dialogue_turn VALUES(?,?,?,?,?)',stored.lastInsertRowid,owner,source.spaceId,at,type)
            if (type==='question') newQuestions.push(stored.lastInsertRowid)
            if (answer) this.run('INSERT INTO schedule_reply_source VALUES(?,?,?,?)',stored.lastInsertRowid,owner,source.spaceId,at)
            const change=changes.get(source.spaceId) ?? {firstSeq:stored.lastInsertRowid,since:at,latestAnswer:-Infinity}
            change.batchInversion ||= at<=change.latestAnswer
            change.since=Math.min(change.since,at)
            if (answer) change.latestAnswer=Math.max(change.latestAnswer,at)
            changes.set(source.spaceId,change)
          }
          const children=this.all(`SELECT seq FROM source WHERE owner=? AND space_id=? AND reply_to=? AND body IS NOT NULL`,
            owner,source.spaceId,source.id)
          for (const {seq} of children) {
            this.run(`INSERT INTO extraction_progress VALUES(?,1,0) ON CONFLICT(source_seq)
              DO UPDATE SET generation=generation+1,cursor=0`,seq)
            this.run('UPDATE source SET consumed=0 WHERE seq=?',seq)
          }
        }
      }
      for (const seq of newQuestions) {
        const q=this.get('SELECT * FROM source WHERE seq=?',seq)
        recheckDialogueAnswers(this,owner,q,q.at,now,{arrivedBefore:seq})
      }
      for (const [space,change] of changes) reconcileLateReplies(this,owner,space,change,now,publishedRecall)
    })
  }

  recordDelivery(owner, seq, raw, now) {
    const r=canonicalDelivery(raw)
    const root=this.get('SELECT * FROM source WHERE owner=? AND seq=?',owner,seq)
    if (root.body!==receiptText(r) || root.at!==r.at) throw new Error('交付记录与原始回执不符。')
    const forgotten=this.get(`SELECT 1 FROM delivery_record d JOIN event_proposal p ON p.root_seq=d.source_seq
      JOIN memory m ON m.id=p.memory_id WHERE p.owner=? AND d.task=? AND d.version=? AND d.attempt=?
      AND m.state='forgotten' LIMIT 1`,owner,r.taskId,r.version,r.attemptId)
    if (forgotten) {
      this.run('UPDATE source SET consumed=1,body=NULL WHERE seq=?',seq)
      return
    }
    const status=deliveryStatus(r.state)[2]
    if (status) this.run('INSERT INTO source_receipt VALUES(?,?)',seq,status)
    const previous=this.get(`SELECT m.id,m.version,active.body FROM delivery_record d
      JOIN event_proposal p ON p.root_seq=d.source_seq AND p.owner=?
      JOIN memory m ON m.id=p.memory_id JOIN result_claim c ON c.memory_id=m.id AND c.version=m.version
      JOIN delivery_record active ON active.source_seq=c.source_seq WHERE d.task=? AND d.version=? AND d.attempt=?
      AND m.state='active' ORDER BY d.source_seq DESC LIMIT 1`,owner,r.taskId,r.version,r.attemptId)
    this.run('INSERT INTO delivery_record VALUES(?,?,?,?,?)',seq,r.taskId,r.version,r.attemptId,JSON.stringify(r))
    // Durable outbox re-delivery can replay the original submission after the
    // signed verdict. Only a signed review can advance a pending attempt.
    if (!previous || JSON.parse(previous.body).state==='unverified' && r.origin==='recipient_review') {
      this.apply(owner,deliveryOperation(root,r,previous),now)
    }
    this.run('UPDATE source SET consumed=1 WHERE seq=?',seq)
  }

  touch(owner, now) {
    this.run(`INSERT INTO owner_state(owner,last_active) VALUES(?,?)
      ON CONFLICT(owner) DO UPDATE SET last_active=max(last_active,excluded.last_active)`, owner, now)
  }

  pending(owner, through = Number.MAX_SAFE_INTEGER, limit = 12) {
    return this.all('SELECT * FROM attributed_source WHERE owner=? AND consumed=0 AND seq<=? ORDER BY seq LIMIT ?', owner, through, limit)
  }

  replyHistory(owner, root) {
    if (!root?.space_id || sourceScene(root)?.replyIntent==='independent') return {rows:[],complete:true}
    const implicit=!root.reply_to && needsReplyHistory(root.body)
    const answered=`EXISTS(SELECT 1 FROM event_reference r JOIN source a ON a.seq=r.root_seq
      JOIN event_passage p USING(memory_id,version) JOIN memory_time t USING(memory_id,version)
      JOIN slot_evidence e ON e.memory_id=t.memory_id AND e.version=t.version AND e.slot=t.time_role AND e.ordinal=t.ordinal
      WHERE r.antecedent_seq=s.seq AND a.at<? AND p.source_seq=r.root_seq
        AND NOT EXISTS(SELECT 1 FROM disputed_reply d WHERE d.memory_id=r.memory_id AND d.version=r.version)
        AND t.time_role='target_time' AND t.resolution='resolved' AND e.derivation='direct' AND e.source_seq=r.root_seq
        AND answers_schedule_question(a.body,p.start_offset,p.end_offset,s.body,t.raw_text))`
    const prior = this.all(`SELECT s.*,${implicit ? answered : '0'} AS answered FROM attributed_source s
      WHERE s.owner=? AND s.space_id=? AND s.body IS NOT NULL AND s.at<=? AND s.seq<>? ORDER BY s.at DESC,s.seq DESC LIMIT 12`,
      ...(implicit ? [root.at] : []),owner,root.space_id,root.at,root.seq)
    const reply = root.reply_to && this.get(`SELECT * FROM attributed_source WHERE owner=? AND space_id=? AND id<>? AND id=? AND body IS NOT NULL`,
      owner, root.space_id, root.id, root.reply_to)
    const since=/刚才|刚刚|方才/u.test(root.body) ? root.at-day : Number.MIN_SAFE_INTEGER
    const named=namedReply(root.body)
    // Apply reliable recipient exclusions before the candidate budget. Open
    // group questions and textual address remain candidates for adjudication.
    const implicitRoute=`json_extract(s.scene,'$.audienceSource') IS NOT 'explicit'
      OR json_extract(s.scene,'$.audience') IS NULL OR json_extract(s.scene,'$.audience') IN ('group',?)`
    const questions=implicit ? this.all(`SELECT s.*,${answered} AS answered
      FROM source s INDEXED BY source_schedule_questions WHERE ${sceneQuestion} AND owner=? AND space_id=? AND at BETWEEN ? AND ? AND seq<>?
      ${named ? '' : "AND ("+implicitRoute+") AND NOT "+answered}
      ORDER BY at DESC,seq DESC LIMIT ?`,root.at,owner,root.space_id,since,root.at,root.seq,
      ...(named ? [] : [root.speaker,root.at]),questionBudget+1) : []
    const relationClosed=`EXISTS(SELECT 1 FROM event_reference r JOIN source a ON a.seq=r.root_seq
      JOIN memory_slot f ON f.memory_id=r.memory_id AND f.version=r.version AND f.slot='relation'
      WHERE r.antecedent_seq=s.seq AND a.at<? AND NOT EXISTS
        (SELECT 1 FROM disputed_reply d WHERE d.memory_id=r.memory_id AND d.version=r.version))`
    const dialogue=possibleAnswer(root.body) && !root.reply_to ? this.all(`SELECT s.* FROM dialogue_turn d JOIN source s ON s.seq=d.source_seq
      WHERE d.owner=? AND d.space_id=? AND d.type='question' AND d.at BETWEEN ? AND ? AND s.speaker<>?
      AND (json_extract(s.scene,'$.audienceSource') IS NOT 'explicit' OR json_extract(s.scene,'$.audience') IN ('group',?) OR ?)
      AND NOT ${relationClosed} ORDER BY d.at DESC,d.source_seq DESC LIMIT ?`,owner,root.space_id,since,root.at,root.speaker,root.speaker,Number(named),root.at,questionBudget+1) : []
    const rows=[...new Map([...prior,...dialogue,...questions,...(reply ? [reply] : [])].map(s=>[s.id,s])).values()]
      .sort((a,b)=>a.at-b.at || a.seq-b.seq)
    const inquiry=rows.filter(q=>dialogueQuestion(q.body))
    for (const q of inquiry) {
      q.relationAnswered=Boolean(this.get(`SELECT ${relationClosed} AS closed FROM source s WHERE s.seq=?`,root.at,q.seq)?.closed)
    }
    return {rows,since,complete:questions.length<=questionBudget,dialogueComplete:dialogue.length<=questionBudget}
  }

  contextSources(owner,root,history=this.replyHistory(owner,root)) {
    if (!root) return []
    const parent=history.binding?.parent ?? selectAntecedent(root,history)
    const prior=history.rows.slice(-12).reverse()
    const result = new Map()
    let budget = 16_000
    for (const row of [...(parent ? [parent] : []), ...prior]) {
      if (!budget || result.has(row.id)) continue
      const body = row.id === parent?.id ? row.body : row.body.slice(-budget)
      result.set(row.id, { ...row, body, ...(body!==row.body && {originalBody:row.body}) })
      budget = Math.max(0, budget - body.length)
    }
    return [...result.values()].sort((a, b) => a.at - b.at || a.seq - b.seq)
  }

  extractionProgress(source) {
    return this.get('SELECT generation,cursor FROM extraction_progress WHERE source_seq=?',source.seq) || {generation:0,cursor:0}
  }

  publishedFrom(owner, root, page) {
    return this.all(`SELECT DISTINCT m.* FROM event_proposal p JOIN memory m ON m.id=p.memory_id
      JOIN extraction_anchor a ON a.source_seq=p.root_seq AND a.ordinal=p.ordinal
      WHERE p.owner=? AND p.root_seq=? AND m.state='active' AND a.end>? AND a.start<?`,owner,root.seq,page.start,page.end)
  }

  locateExtraction(owner, root, operation) {
    if (!operation.root) return
    const {start,end}=operation.passage
    const earlier=this.all(`SELECT a.ordinal,p.memory_id FROM extraction_anchor a LEFT JOIN event_proposal p
      ON p.root_seq=a.source_seq AND p.ordinal=a.ordinal AND p.owner=?
      WHERE a.source_seq=? AND a.start<? AND a.end>?`,owner,root.seq,end,start)
    if (earlier.length>1 || earlier[0]?.memory_id && operation.op!=='add' &&
        !operation.targets.some(target=>target.id===earlier[0].memory_id)) {
      throw new Error('变更后的提案与既有事件定位不一致，请按原事件分开修订。')
    }
    operation.eventIndex=earlier[0]?.ordinal ?? this.get(
      'SELECT coalesce(max(ordinal)+1,0) AS next FROM extraction_anchor WHERE source_seq=?',root.seq).next
    this.run(`INSERT INTO extraction_anchor VALUES(?,?,?,?) ON CONFLICT(source_seq,ordinal)
      DO UPDATE SET start=excluded.start,end=excluded.end`,root.seq,operation.eventIndex,start,end)
  }

  candidateSources(owner, candidates) {
    const sources = new Map()
    for (const row of candidates) {
      for (const source of this.all(`SELECT s.* FROM attributed_source s JOIN version_source v ON v.source_seq=s.seq
        WHERE s.owner=? AND v.memory_id=? AND v.version=? AND s.body IS NOT NULL`, owner, row.id, row.version)) sources.set(source.id, source)
    }
    return [...sources.values()]
  }

  watermarkTarget(owner) {
    return this.get('SELECT max(seq) AS seq FROM source WHERE owner=? AND consumed=0', owner).seq
  }

  state(owner) { return this.get('SELECT * FROM owner_state WHERE owner=?', owner) }

  recordFailure(owner, error, now, stopped=false) {
    const attempts = (this.state(owner)?.attempts || 0) + 1
    this.run('UPDATE owner_state SET attempts=?, retry_at=?, error=? WHERE owner=?',
      attempts, stopped || attempts>=2 ? Number.MAX_SAFE_INTEGER : now + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10)), error.slice(0, 240), owner)
  }

  recent(owner, now, limit = 16) {
    return this.all("SELECT * FROM memory WHERE owner=? AND state='active' ORDER BY updated_at DESC LIMIT ?", owner, limit * 2)
      .filter(row => eligible(row, now)).slice(0, limit)
  }

  row(owner, id) { return this.get('SELECT * FROM memory WHERE owner=? AND id=?', owner, id) }

  passagesFor(owner, id, version) {
    const rows = this.all(`SELECT s.id,s.kind AS sourceKind,s.speaker AS speakerId,s.speaker_name AS speakerName,
      s.body,s.at,s.timezone,p.alignment,p.start_offset AS start,p.end_offset AS end
      FROM event_passage p JOIN version_source v USING(memory_id,version,source_seq) JOIN source s ON s.seq=p.source_seq
      WHERE p.memory_id=? AND p.version=? AND s.owner=? AND s.body IS NOT NULL`, id, version, owner)
    return rows.filter(({body,start,end}) => start>=0 && start<end && end<=body.length)
      .map(({body,alignment:encoded,start,end,...source}) => {
        const alignment=encoded && JSON.parse(encoded)
        if (alignment) ({start,end}=alignment.statement)
        return {...source,start,end,body:body.slice(start,end),calendarSpans:calendarSpans(body,start,end),...(alignment && {alignment})}
      })
  }

  scheduleWitness(owner,id,version) {
    // Both the root and any antecedent used to identify the subject must belong
    // to this exact, audience-checked version. An unrelated prior chat is insufficient.
    const source=this.get(`SELECT s.id,s.kind,s.speaker,s.speaker_name,s.body,s.scene,s.reply_to,p.alignment,p.start_offset AS start,p.end_offset AS end,
      parent.id AS replyId,parent.body AS replyBody,parent.scene AS replyScene,parent.speaker AS replySpeaker,parent.speaker_name AS replySpeakerName
      FROM event_passage p JOIN version_source v USING(memory_id,version,source_seq) JOIN source s ON s.seq=p.source_seq
      LEFT JOIN event_reference r ON r.memory_id=p.memory_id AND r.version=p.version AND r.root_seq=s.seq
      LEFT JOIN version_source bound ON bound.memory_id=p.memory_id AND bound.version=p.version AND bound.source_seq=r.antecedent_seq
      LEFT JOIN source parent ON parent.seq=bound.source_seq AND parent.owner=s.owner AND parent.space_id=s.space_id AND parent.body IS NOT NULL
      WHERE s.owner=? AND p.memory_id=? AND p.version=? AND s.body IS NOT NULL`,owner,id,version)
    if (!source) return
    // Uniqueness was established at write time. Recheck recipient identity
    // from the bound version without reopening the group's entire history.
    const parent=source.replyId && {id:source.replyId,body:source.replyBody,scene:source.replyScene,speaker:source.replySpeaker,speaker_name:source.replySpeakerName}
    const bound=parent && (!source.scene || !parent.scene || replyPairAllowed(source,parent,replySentence(source.body,source)))
    const alignment=source.alignment && JSON.parse(source.alignment)
    return {sourceId:source.id,sourceKind:source.kind,speakerId:source.speaker,speakerName:source.speaker_name,
      body:source.body,...(alignment ? {...alignment.statement,alignment} : {start:source.start,end:source.end}),...(bound && {replyId:source.replyId,replyBody:source.replyBody,replyScene:source.replyScene && JSON.parse(source.replyScene),
        replySpeakerId:source.replySpeaker,replySpeakerName:source.replySpeakerName})}
  }

  describeVersion(row, includeReport) {
    const id = row.id ?? row.memory_id
    const keys = [id, row.version]
    const quotes = this.all(`SELECT e.slot,e.ordinal,e.derivation,e.quote,s.id AS sourceId,
      CASE WHEN t.time_role IS NOT NULL AND e.derivation IN ('direct','context') THEN s.body END AS timeSource,
      CASE WHEN e.derivation='metadata' AND t.time_role='occurred_at' AND t.anchor_source=s.seq
        AND s.kind IN ('task','task_state') AND s.speaker='system' AND s.space_id=s.scope AND s.scope GLOB 'task:*'
        THEN s.at END AS executorAt,
      p.alignment,p.start_offset AS passageStart,p.end_offset AS passageEnd FROM slot_evidence e JOIN source s ON s.seq=e.source_seq
      LEFT JOIN memory_time t ON t.memory_id=e.memory_id AND t.version=e.version AND t.time_role=e.slot AND t.ordinal=e.ordinal
      LEFT JOIN event_passage p ON p.memory_id=e.memory_id AND p.version=e.version AND p.source_seq=e.source_seq
      WHERE e.memory_id=? AND e.version=?`, ...keys)
    const ranges=this.all('SELECT * FROM reply_field_range WHERE memory_id=? AND version=?',...keys)
    for (const q of quotes) {
      const range=ranges.find(r=>r.slot===q.slot && r.ordinal===q.ordinal)
      if (range) q.field={start:range.start,end:range.end}
      if (!q.alignment || q.derivation!=='direct') continue
      const binding=JSON.parse(q.alignment)
      q.field=binding[['deadline','target_time'].includes(q.slot)?'date':q.slot]
      if (q.slot==='object' && binding.category) q.field={...q.field,category:binding.category}
    }
    const evidence = (slot, ordinal) => quotes.filter(q => q.slot === slot && q.ordinal === ordinal)
      .map(({ sourceId, quote, derivation,field }) => ({ sourceId, quote, derivation,...field }))
    let slots = this.all(`SELECT slot,ordinal,raw_value AS rawValue,normalized_value AS normalizedValue,derivation
      FROM memory_slot WHERE memory_id=? AND version=? ORDER BY slot,ordinal`, ...keys)
      .map(row => ({ ...row, evidence: evidence(row.slot, row.ordinal) }))
    const rootId=quotes.find(q=>q.slot==='speaker' && q.derivation==='metadata')?.sourceId
    let unbound
    const replyField=s=>s.slot==='relation' || s.slot==='object' || row.kind==='plan' && s.slot==='action'
    if (rootId && slots.some(s=>replyField(s) && s.evidence.some(e=>e.sourceId!==rootId))) {
      const witness=this.scheduleWitness(row.owner,id,row.version)
      const text=witness && replySentence(witness.body,witness)
      const linked=witness?.replyBody && scheduleAnswer(text,witness.replyBody)
      slots=slots.filter(slot=>{
        if (!replyField(slot)) return true
        slot.evidence=slot.evidence.filter(e=>e.sourceId===rootId ||
          witness && e.sourceId===witness.replyId && (slot.slot==='action' ? linked?.action===slot.rawValue : slot.slot==='relation' ? witness.replyBody.slice(e.start,e.end)===slot.rawValue : objectInReply(slot.rawValue,text,witness.replyBody)))
        if (slot.evidence.length) return true
        unbound={text:text || '',speaker:witness?.speakerId || ''}
        return false
      })
    }
    const times = this.all(`SELECT t.time_role AS role,t.ordinal,t.raw_text AS rawText,t.timezone,t.start_ms AS startMs,
      t.end_ms AS endMs,t.precision,t.resolution,t.rule,t.calendar,s.id AS anchorSource FROM memory_time t
      JOIN source s ON s.seq=t.anchor_source WHERE t.memory_id=? AND t.version=? ORDER BY t.time_role,t.ordinal`, ...keys)
      .map(time => {
        const cited = quotes.filter(q=>q.slot===time.role && q.ordinal===time.ordinal && q.timeSource && q.quote.includes(time.rawText))
        const executorTime=time.role==='occurred_at' && quotes.some(q=>q.slot===time.role && q.ordinal===time.ordinal
          && q.executorAt!=null && time.startMs===q.executorAt && time.endMs===q.executorAt+1
          && q.quote===new Date(q.executorAt).toISOString() && time.rawText===q.quote)
        if (time.role!=='spoken_at' && !executorTime && (time.startMs!=null || time.resolution==='recurring') && !cited.some(q=>{
          const start=q.field?.start ?? q.passageStart ?? 0, end=q.field?.end ?? q.passageEnd ?? q.timeSource.length
          return citedCalendarTime(q.timeSource.slice(start,end),time.rawText,q.quote,calendarSpans(q.timeSource,start,end))?.text===time.rawText
        })) Object.assign(time,{resolution:'unresolved',precision:'unknown',startMs:null,endMs:null,rule:null})
        return {...time,rule:time.rule ? JSON.parse(time.rule) : null,evidence:evidence(time.role,time.ordinal)}
      })
    const claim = (row.kind === 'result' || slots.some(s=>s.slot==='relation')) && this.get(`SELECT c.basis,c.quote,s.id AS sourceId,s.speaker AS speakerId,
      s.speaker_name AS speakerName,s.kind AS sourceKind,s.receipt_status AS receiptStatus FROM result_claim c JOIN attributed_source s ON s.seq=c.source_seq
      WHERE c.memory_id=? AND c.version=?`, ...keys)
    const delivery=claim?.sourceKind==='delivery' && this.get(`SELECT d.body FROM delivery_record d JOIN source s ON s.seq=d.source_seq
      WHERE s.owner=? AND s.id=?`,row.owner,claim.sourceId)
    const rootQuote=quotes.find(q=>q.passageStart!=null)
    const origin=rootQuote && {sourceId:rootQuote.sourceId,start:rootQuote.passageStart,end:rootQuote.passageEnd}
    const passages=includeReport ? this.passagesFor(row.owner,id,row.version) : []
    let report
    if (passages.length===1) {
      const {id:sourceId,sourceKind,speakerId,speakerName,start,end,body:quote,alignment}=passages[0]
      report={sourceId,sourceKind,speakerId,speakerName,start,end,quote,...(alignment && {alignment})}
    }
    return { kind: row.kind, slots, times, ...(unbound && {unbound}), ...(origin && {origin}), ...(report && {report}), ...(claim && {claim}), ...(delivery && {delivery:JSON.parse(delivery.body)}), knownFrom: row.known_from, knownUntil: row.known_until ?? null }
  }

  contradictions(row,now,asOf,disclosableVersions) {
    const scalar = this.get('SELECT * FROM single_value WHERE memory_id=? AND version=?',row.id,row.version)
    if (!scalar) return []
    const keys = [row.owner,row.fact_key,row.subject,row.scope,row.kind,row.id]
    const identity = 'owner=? AND fact_key=? AND subject=? AND scope=? AND kind=? AND id<>?'
    const active = this.all(`SELECT * FROM memory WHERE state='active' AND ${identity}`, ...keys)
      .filter(peer=>eligible(peer,now) && (asOf == null || peer.known_from<=asOf))
    const historical = asOf == null ? [] : this.all(`SELECT *,memory_id AS id FROM memory_revision WHERE
      owner=? AND fact_key=? AND subject=? AND scope=? AND kind=? AND memory_id<>? AND known_from<=? AND known_until>?`,
      ...keys,asOf,asOf)
    return [...active,...historical]
      .filter(peer=>!disclosableVersions || disclosableVersions.has(peer.id+'/'+peer.version))
      .filter(peer => this.get(`SELECT 1 AS disagrees FROM single_value
      WHERE memory_id=? AND version=? AND field=? AND qualifiers=? AND value<>?`,
      peer.id,peer.version,scalar.field,scalar.qualifiers,scalar.value))
  }

  describe(row, now, contextScope, asOf, disclosableVersions, includeReport) {
    if (disclosableVersions && !disclosableVersions.has(row.id+'/'+row.version)) return null
    const sources = this.all(`SELECT s.id,s.ref,s.kind,s.speaker,s.at,s.timezone,s.space_id AS spaceId
      FROM version_source e JOIN source s ON s.seq=e.source_seq WHERE e.memory_id=? AND e.version=?
      AND s.owner=? ORDER BY s.seq`, row.id, row.version, row.owner)
    if (!sources.length) return null
    const {directEvidenceAt,knownFromWitness}=this.get(`SELECT max(CASE WHEN s.kind='user' THEN s.at END) AS directEvidenceAt,
      max(s.received_at=?) AS knownFromWitness FROM version_source e JOIN source s ON s.seq=e.source_seq
      WHERE e.memory_id=? AND e.version=? AND s.owner=?`,row.known_from,row.id,row.version,row.owner)
    const peers = row.cardinality === 'single' ? this.contradictions(row,now,asOf,disclosableVersions) : []
    const reasons = []
    if (row.evidence === 'unverified') {
      reasons.push('unverified_source')
      if (peers.some(item => item.evidence === 'user')) reasons.push('direct_evidence_available')
    }
    if (contextScope && row.scope && row.scope !== contextScope) reasons.push('scope_requires_verification')
    if (peers.some(item => item.evidence === row.evidence)) reasons.push('conflicting_evidence')
    const description=this.describeVersion(row,includeReport)
    // A consolidation timestamp may come from a private predecessor. Raw source times
    // remain available on their authorized citations independently of the internal version clock.
    if (disclosableVersions && !knownFromWitness) description.knownFrom=null
    if (disclosableVersions && description.knownUntil!=null) {
      const successor=row.replacement_id===row.id ? row.id+'/'+(row.version+1) : row.replacement_id+'/1'
      if (!disclosableVersions.has(successor)) description.knownUntil=null
    }
    const {unbound,...detail}=description
    if (unbound) reasons.push('unresolved_object_reference')
    return { ...detail, id: row.id, version: row.version, body: unbound ? contextualBody(unbound.text,detail.times) : row.body,
      factKey:unbound ? '发言' : row.fact_key, subject:unbound ? unbound.speaker : row.subject,
      scope: row.scope, cardinality: row.cardinality, evidence: row.evidence, validUntil: row.valid_until,
      importance: row.importance, complexity: row.complexity, sources, reasons, directEvidenceAt }
  }

  queryContext(owner,spaceId,at,allowRow) {
    const result=[]
    const query=this.db.prepare(`SELECT id,speaker AS speakerId,speaker_name AS speaker,substr(body,1,500) AS body,at,reply_to,scene FROM source
      WHERE owner=? AND space_id=? AND at<=? AND body IS NOT NULL ORDER BY at DESC,seq DESC`)
    for (const row of query.iterate(owner,spaceId,at)) {
      if (allowRow && !allowRow({sources:[{id:row.id}]})) continue
      result.push({...row,scene:sourceScene(row)})
      if (result.length===5) break
    }
    return result
  }

  hasPending(owner,through,allowRow) {
    const query=this.db.prepare('SELECT id FROM source WHERE owner=? AND consumed=0 AND seq<=?')
    for (const row of query.iterate(owner,through)) if (!allowRow || allowRow({sources:[{id:row.id}]})) return true
    return false
  }

  disclosableVersions(owner, allowRow) {
    const rows=this.all(`SELECT v.memory_id AS id,v.version,json_group_array(json_object('id',s.id)) AS sources
      FROM version_source v JOIN source s ON s.seq=v.source_seq WHERE s.owner=?
      GROUP BY v.memory_id,v.version`,owner)
    return new Set(rows.filter(row=>allowRow({...row,sources:JSON.parse(row.sources)})).map(row=>row.id+'/'+row.version))
  }

  rowsFor(owner, matches, now, scope, { asOf, originalSchedule, disclosableVersions, includeReport, reportSource } = {}) {
    return matches.flatMap(({ id, version }) => {
      let row = this.row(owner, id)
      if (row?.version!==version && this.get('SELECT 1 FROM disputed_reply WHERE memory_id=? AND version=? AND noticed_at<=?',id,version,asOf ?? now)) return []
      if (originalSchedule && (!eligible(row,now) || version !== this.get(originalVersionSql,id,asOf ?? now).version)) return []
      if ((originalSchedule || reportSource && asOf==null) && row?.version!==version && eligible(row,now)) {
        // Both a question about the original schedule and a reply to its source can identify a superseded version.
        row=this.get('SELECT *,memory_id AS id FROM memory_revision WHERE owner=? AND memory_id=? AND version=?',owner,id,version)
      } else if (asOf != null && row && (row.version !== version || row.state !== 'active')) {
        row = this.get(`SELECT *,memory_id AS id FROM memory_revision WHERE owner=? AND memory_id=? AND version=?
          AND known_from<=? AND known_until>?`, owner, id, version, asOf, asOf)
      } else if (!eligible(row, now) || row.version !== version || asOf != null && row.known_from > asOf) return []
      if (!row || originalSchedule && (asOf!=null && row.known_from>asOf ||
          row.valid_until!=null && row.valid_until<=(asOf ?? now))) return []
      const described = this.describe(row, now, scope, originalSchedule ? row.known_from : asOf, disclosableVersions, includeReport)
      return described && (!reportSource || described.report?.sourceId===reportSource) ? [described] : []
    })
  }

  archive(row, until, replacement) {
    this.run(`INSERT INTO memory_revision(owner,memory_id,version,body,fact_key,subject,scope,cardinality,evidence,
      importance,complexity,valid_until,kind,known_from,known_until,replacement_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      row.owner, row.id, row.version, row.body, row.fact_key, row.subject, row.scope, row.cardinality, row.evidence,
      row.importance, row.complexity, row.valid_until, row.kind, row.known_from, until, replacement)
  }

  writeStructure(owner, id, version, operation) {
    const ordinals = new Map()
    const next = (name, field) => {
      const ordinal = ordinals.get(name) || 0
      ordinals.set(name, ordinal + 1)
      this.run('INSERT INTO slot_evidence VALUES(?,?,?,?,?,?,?)', id, version, name, ordinal,
        field.source.seq, field.quote, field.derivation)
      if (Number.isSafeInteger(field.start) && Number.isSafeInteger(field.end))
        this.run('INSERT INTO reply_field_range VALUES(?,?,?,?,?,?)',id,version,name,ordinal,field.start,field.end)
      return ordinal
    }
    for (const field of operation.slots) {
      this.run('INSERT INTO memory_slot VALUES(?,?,?,?,?,?,?,?)', owner, id, version, field.slot, next(field.slot, field),
        field.rawValue, field.normalizedValue, field.derivation)
    }
    for (const time of operation.times) {
      const ordinal = next(time.role, time)
      if (time.anchorEvidence) {
        const { source, quote, derivation } = time.anchorEvidence
        this.run('INSERT OR IGNORE INTO slot_evidence VALUES(?,?,?,?,?,?,?)', id, version, time.role, ordinal, source.seq, quote, derivation)
      }
      this.run('INSERT INTO memory_time VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', owner, id, version, time.role, ordinal,
        time.rawText, time.anchorSource, time.timezone, time.startMs, time.endMs, time.precision, time.resolution,
        time.rule ? JSON.stringify(time.rule) : null, time.calendar ?? null)
    }
    const scalar = singleValue(operation)
    if (scalar) this.run('INSERT INTO single_value VALUES(?,?,?,?,?)',id,version,scalar.field,scalar.qualifiers,scalar.value)
    if (operation.claim) {
      this.run('INSERT INTO result_claim VALUES(?,?,?,?,?)',id,version,operation.claim.source.seq,operation.claim.basis,operation.claim.quote)
    }
    if (operation.passage) {
      this.run('INSERT INTO event_passage VALUES(?,?,?,?,?,?)', id, version, operation.root.seq,
        operation.passage.start, operation.passage.end,operation.alignment ? JSON.stringify(operation.alignment) : null)
    }
    for (const source of operation.sources) this.run('INSERT INTO version_source VALUES(?,?,?)', id, version, source.seq)
    if (operation.reference!==undefined)
      this.run('INSERT INTO event_reference VALUES(?,?,?,?)',id,version,operation.root.seq,
        operation.sources.some(s=>s.seq===operation.reference) ? operation.reference : null)
  }

  clearIndex(id) {
    this.run('DELETE FROM vectors WHERE memory_id=?', id)
    this.run('DELETE FROM fields WHERE memory_id=?', id)
    this.run('DELETE FROM memory_fts WHERE memory_id=?', id)
  }

  retire(row, state, now, replacement = null) {
    this.clearIndex(row.id)
    this.run('UPDATE memory SET state=?, replaced_by=?, updated_at=? WHERE id=?', state, replacement, now, row.id)
  }

  index(owner, id, version, operation) {
    const words = [operation.body, operation.factKey, ...operation.aliases, ...operation.slots.map(s => s.rawValue)].join(' ')
    this.run('INSERT INTO memory_fts VALUES(?,?,?)', id, owner, terms(words).join(' '))
    for (const field of exactTerms(words)) this.run('INSERT INTO fields VALUES(?,?,?)', owner, field, id)
    if (operation.vectors) this.putVectors(id, version, operation.vectors)
  }

  putVectors(id, version, vectors) {
    this.run('DELETE FROM vectors WHERE memory_id=? AND encoder=?', id, encoderVersion)
    for (const [segment, vector] of vectors.entries()) {
      this.run('INSERT INTO vectors VALUES(?,?,?,?,?,?)', id, version, encoderVersion, dimension, segment,
        Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength))
    }
  }

  resolveTargets(owner, operation, now) {
    return operation.targets.map(target => {
      const row = this.row(owner, target.id)
      if (!eligible(row, now) || row.version !== target.version) throw new Error('记忆版本已变更。')
      return row
    })
  }

  commit(owner, batch, operations, now, organizedDay, page) {
    return this.transaction(() => {
      const root=batch[0]
      if (page) {
        const progress=this.extractionProgress(root)
        if (progress.generation!==page.generation || progress.cursor!==page.start) return false
        if (batch.length!==1 || page.next<=page.start || page.next>root.body.length) throw new Error('来源分页提交位置无效。')
      }
      for (const source of batch) {
        if (this.get('SELECT consumed FROM source WHERE owner=? AND seq=?', owner, source.seq)?.consumed !== 0) {
          throw new Error('经历已被其他作业处理。')
        }
      }
      for (const operation of operations) {
        if (operation.dialogueAnswer) {
          commitDialogueAnswer(this,owner,operation,now,page)
          continue
        }
        if (page) this.locateExtraction(owner,root,operation)
        this.apply(owner, operation, now)
      }
      if (page) this.run(`INSERT INTO extraction_progress VALUES(?,?,?) ON CONFLICT(source_seq)
        DO UPDATE SET cursor=excluded.cursor`,root.seq,page.generation,page.next)
      const complete=page && page.next<root.body.length ? [] : batch
      for (const source of complete) this.run('UPDATE source SET consumed=1 WHERE owner=? AND seq=?', owner, source.seq)
      const through = complete.at(-1)?.seq ?? 0
      this.run(`UPDATE owner_state SET watermark=max(watermark,?), attempts=0, retry_at=0, error=NULL,
        dirty=CASE WHEN ? IS NOT NULL THEN 0 WHEN ?>0 THEN 1 ELSE dirty END,
        last_organized=coalesce(?,last_organized) WHERE owner=?`, through, organizedDay ?? null,
      operations.length, organizedDay ?? null, owner)
      this.cleanup(owner, now)
    })
  }

  apply(owner, operation, now) {
    const targets = this.resolveTargets(owner, operation, now)
    const [old] = targets
    if (operation.op === 'forget') {
      this.erase(old, 'forgotten', now)
      return
    }
    if (operation.op === 'score') {
      this.run('UPDATE memory SET importance=?, complexity=?, start_strength=?, started_at=?, updated_at=? WHERE id=?',
        operation.importance, operation.complexity, strength(old, now), now, now, old.id)
      return
    }
    if (operation.op === 'add') {
      const published = this.get('SELECT memory_id FROM event_proposal WHERE owner=? AND root_seq=? AND ordinal=?',
        owner, operation.root.seq, operation.eventIndex)
      if (published) return
      if (operation.evidence === 'user' && operation.cardinality === 'single') {
        const newer = this.get(`SELECT 1 AS found FROM memory m JOIN evidence e ON e.memory_id=m.id JOIN source s ON s.seq=e.source_seq
          WHERE m.owner=? AND m.state='active' AND m.evidence='user' AND m.fact_key=? AND m.subject=? AND m.scope=?
          AND s.owner=m.owner AND s.kind='user' AND s.speaker=? AND s.at>? LIMIT 1`,
        owner, operation.factKey, operation.subject, operation.scope, operation.root.speaker, operation.root.at)
        if (newer) return
      }
    }
    const inherits = ['revise', 'merge'].includes(operation.op)
    const sameRecord = ['revise', 'correct'].includes(operation.op)
    const id = sameRecord ? old.id : randomUUID()
    const version = sameRecord ? old.version + 1 : 1
    const knownFrom = Math.max(knownFromSource(operation, now), ...targets.map(t => t.known_from))

    const count = inherits ? Math.max(...targets.map(row => row.recall_count)) : 1
    const initial = inherits ? Math.max(...targets.map(row => strength(row, now))) : 100
    const values = [version, operation.body, operation.factKey, operation.subject, operation.scope, operation.cardinality,
      operation.evidence, operation.validUntil, operation.importance, operation.complexity, count, initial, now, now]
    if (sameRecord) {
      this.archive(old, knownFrom, id)
      this.clearIndex(id)
      this.run('DELETE FROM evidence WHERE memory_id=?', id)
      this.run(`UPDATE memory SET version=?,body=?,fact_key=?,subject=?,scope=?,cardinality=?,evidence=?,valid_until=?,
        importance=?,complexity=?,recall_count=?,start_strength=?,started_at=?,updated_at=?,kind=?,known_from=? WHERE id=?`,
      ...values, operation.kind, knownFrom, id)
    } else {
      this.run(`INSERT INTO memory(id,owner,state,version,body,fact_key,subject,scope,cardinality,evidence,valid_until,
        importance,complexity,recall_count,start_strength,started_at,updated_at,kind,known_from)
        VALUES(?,?,'active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, owner, ...values, operation.kind, knownFrom)
    }
    this.run('INSERT OR IGNORE INTO event_proposal VALUES(?,?,?,?)', owner, operation.root.seq, operation.eventIndex, id)
    this.writeStructure(owner, id, version, operation)
    for (const source of operation.sources) this.run('INSERT OR IGNORE INTO evidence VALUES(?,?)', id, source.seq)
    for (const target of targets) {
      if (target.id === id) continue
      this.archive(target, knownFrom, id)
      this.retire(target, 'merged', now, id)
      this.run('UPDATE event_proposal SET memory_id=? WHERE memory_id=?', id, target.id)
      if (operation.op === 'merge') {
        this.run('INSERT OR IGNORE INTO evidence SELECT ?, source_seq FROM evidence WHERE memory_id=?', id, target.id)
        this.run('INSERT OR IGNORE INTO version_source SELECT ?,?,source_seq FROM evidence WHERE memory_id=?', id, version, target.id)
        this.run(`INSERT OR IGNORE INTO receipt SELECT owner,?,event_id,result_ref,reason,at FROM receipt
          WHERE owner=? AND memory_id=?`, id, owner, target.id)
      }
    }
    this.index(owner, id, version, operation)
  }

  erase(row, state, now) {
    const lineage = this.all(`WITH RECURSIVE ids(id) AS (
      SELECT ? UNION SELECT m.id FROM memory m JOIN ids ON m.replaced_by=ids.id)
      SELECT m.* FROM memory m JOIN ids ON m.id=ids.id`, row.id)
    for (const record of lineage) {
      const sources = this.all('SELECT DISTINCT source_seq FROM version_source WHERE memory_id=?', record.id)
      if (record.evidence==='delivery' && state==='forgotten') {
        // Keep the opaque attempt key as a tombstone, never republish a forgotten
        // personal record when its task outbox or a later verdict is delivered.
        const copies=this.all(`SELECT d.source_seq FROM delivery_record d JOIN source s ON s.seq=d.source_seq
          WHERE s.owner=? AND (d.task,d.version,d.attempt) IN (
            SELECT r.task,r.version,r.attempt FROM delivery_record r JOIN event_proposal p ON p.root_seq=r.source_seq
            WHERE p.memory_id=?)`,record.owner,record.id)
        for (const copy of copies) {
          this.run('UPDATE delivery_record SET body=NULL WHERE source_seq=?',copy.source_seq)
          this.run('UPDATE source SET body=NULL WHERE seq=?',copy.source_seq)
        }
      }
      this.retire(record, state, now)
      for (const table of ['reply_field_range','original_reply_interpretation','disputed_reply', 'single_value', 'result_claim', 'event_reference', 'event_passage', 'slot_evidence', 'memory_time', 'memory_slot', 'memory_revision', 'version_source', 'evidence']) {
        this.run('DELETE FROM ' + table + ' WHERE memory_id=?', record.id)
      }
      this.run('UPDATE memory SET body=NULL,fact_key=NULL,subject=NULL,scope=NULL,cardinality=NULL,evidence=NULL WHERE id=?', record.id)
      this.run("UPDATE receipt SET reason='' WHERE memory_id=?", record.id)
      for (const { source_seq } of sources) this.run(`UPDATE source SET body=NULL WHERE seq=? AND consumed=1
        AND NOT EXISTS(SELECT 1 FROM version_source WHERE source_seq=?)`, source_seq, source_seq)
    }
  }

  cleanup(owner, now) {
    for (const row of this.all("SELECT * FROM memory WHERE owner=? AND state='active'", owner)) {
      if (!eligible(row, now)) this.erase(row, 'expired', now)
    }
    // Keep bounded recent discussion for following pronouns and replies. Published evidence survives
    // this window; its lifetime follows the memories that cite it.
    this.run(`UPDATE source SET body=NULL WHERE owner=? AND consumed=1 AND body IS NOT NULL AND received_at<?
      AND NOT EXISTS(SELECT 1 FROM version_source v WHERE v.source_seq=source.seq)`, owner, now - day * 30)
  }

  use(owner, eventId, resultRef, uses, sent, now) {
    this.transaction(() => {
      for (const use of uses) {
        const row = this.row(owner, use.id)
        if (sent.get(use.id) !== use.version || !eligible(row, now) || row.version !== use.version) continue
        const inserted = this.run('INSERT OR IGNORE INTO receipt VALUES(?,?,?,?,?,?)', owner, row.id, eventId, resultRef, use.reason, now)
        if (inserted.changes) this.run('UPDATE memory SET recall_count=recall_count+1,start_strength=100,started_at=? WHERE id=?', now, row.id)
      }
    })
  }

  acceptContext(owner, threadId, sent) {
    if (!threadId || !sent.size) return
    this.transaction(() => {
      for (const [id, version] of sent) {
        this.run('INSERT OR IGNORE INTO injected VALUES(?,?,?,?)', owner, threadId, id, version)
      }
    })
  }

  staleContext(owner, threadId, now) {
    return this.all(`SELECT m.*, i.version AS injected_version FROM injected i JOIN memory m ON m.id=i.memory_id
      WHERE i.owner=? AND i.thread_id=?`, owner, threadId).some(row => !eligible(row, now) || row.version !== row.injected_version)
  }

  discardContext(owner, threadId) { this.run('DELETE FROM injected WHERE owner=? AND thread_id=?', owner, threadId) }
  close() { this.db.close() }
}
