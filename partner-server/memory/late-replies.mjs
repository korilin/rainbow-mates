import { inDialogue } from './dialogue-answer.mjs'
import { structureEvent, schedulesFromReply } from './event.mjs'
import { witnessedStatement } from './protocol.mjs'

// Apply a correction to the same witnessed utterance. A superseding statement
// by a different author or about a later arrangement retains its own identity.
function reconcilePassage(db,owner,root,event,now,publishedRecall,operation) {
  const {start,end}=event.passage
  const previous=db.all(`SELECT p.memory_id AS id,p.version,r.antecedent_seq,m.state,m.version AS activeVersion,
    m.importance,m.complexity FROM event_passage p JOIN memory m ON m.id=p.memory_id
    LEFT JOIN event_reference r ON r.memory_id=p.memory_id AND r.version=p.version
    WHERE m.owner=? AND p.source_seq=? AND p.start_offset<? AND p.end_offset>?`,owner,root.seq,end,start)
  const proved=operation ?? witnessedStatement(event,{importance:5,complexity:1},publishedRecall)
  const reference=proved.sources.some(s=>s.seq===event.reference) ? event.reference : null
  for (const row of previous) {
    if (row.antecedent_seq!=null && row.antecedent_seq!==reference) db.run(
      'INSERT OR IGNORE INTO disputed_reply VALUES(?,?,?)',row.id,row.version,now)
  }
  const current=previous.find(row=>row.version===row.activeVersion && row.state==='active')
  if (current?.antecedent_seq===reference) return
  if (previous.length && !current) {
    // A real reschedule can continue the old record under a different root.
    // The new attribution belongs to the earlier utterance. Move only its
    // publication pointer, keeping the subsequent statement and its versions.
    if (!reference || !previous.some(row=>row.state==='active')) return
    const prior=previous.find(row=>row.antecedent_seq===reference && !db.get(
      'SELECT 1 FROM disputed_reply WHERE memory_id=? AND version=?',row.id,row.version))
    if (prior) return
    const pointer=db.get(`SELECT p.ordinal,m.state FROM extraction_anchor a JOIN event_proposal p
      ON p.root_seq=a.source_seq AND p.ordinal=a.ordinal JOIN memory m ON m.id=p.memory_id
      WHERE p.owner=? AND p.root_seq=? AND a.start<? AND a.end>?`,owner,root.seq,end,start)
    if (!pointer || pointer.state!=='active') return
    db.run('DELETE FROM event_proposal WHERE owner=? AND root_seq=? AND ordinal=?',owner,root.seq,pointer.ordinal)
  }
  if (current) Object.assign(proved,{op:'revise',targets:[{id:current.id,version:current.version}],
    importance:current.importance,complexity:current.complexity})
  // A newly delivered question can establish or withdraw a subject only from
  // the observation time onward. The target date still uses the answer's clock.
  if (!operation) proved.contextReceivedAt=now
  db.locateExtraction(owner,root,proved)
  db.apply(owner,proved,now)
  if (current && previous.some(row=>row.id===current.id && row.version===1)) {
    db.run('INSERT INTO original_reply_interpretation VALUES(?,?,?)',current.id,current.version+1,now)
  }
  return true
}

export function reconcileLateReplies(db,owner,space,{since,firstSeq,batchInversion},now,publishedRecall) {
  // Most arrivals append to a room. Seek only its dated answer candidates;
  // even a backfill spanning months does not load unrelated room history.
  if (!batchInversion && !db.get(`SELECT 1 FROM schedule_reply_source WHERE owner=? AND space_id=?
    AND at>=? AND source_seq<? LIMIT 1`,owner,space,since,firstSeq)) return
  const ordered=db.db.prepare(`SELECT s.* FROM schedule_reply_source c JOIN source s ON s.seq=c.source_seq
    WHERE c.owner=? AND c.space_id=? AND c.at>=? AND s.body IS NOT NULL ORDER BY c.at,c.source_seq`)
  for (const root of ordered.iterate(owner,space,since)) {
    const history=db.replyHistory(owner,root)
    if (!history.complete) {
      // A budget-limited search cannot confirm the old subject. The original
      // pair can still establish that the answer contained a scheduling date.
      history.formerQuestions=db.all(`SELECT DISTINCT q.* FROM event_passage p JOIN event_reference r USING(memory_id,version)
        JOIN source q ON q.seq=r.antecedent_seq WHERE p.source_seq=? AND q.body IS NOT NULL`,root.seq)
    }
    for (const event of schedulesFromReply(root,history)) reconcilePassage(db,owner,root,event,now,publishedRecall)
    // An extractor may be waiting on a model with the old set of candidates.
    // Its existing progress token must fail before it can commit that proposal.
    if (!root.consumed) db.run(`INSERT INTO extraction_progress VALUES(?,1,0) ON CONFLICT(source_seq)
      DO UPDATE SET generation=generation+1,cursor=0`,root.seq)
  }
}

// Refresh only possible replies already captured in the same conversation.
// Withdraw their derived relation immediately; a queued inference must build
// any replacement from the full candidate set at the original speaking time.
export function recheckDialogueAnswers(db,owner,question,after,now,{arrivedBefore}={}) {
  const query=db.db.prepare(`SELECT s.* FROM dialogue_turn d JOIN source s ON s.seq=d.source_seq
    WHERE d.owner=? AND d.space_id=? AND d.type='statement' AND d.at>=? AND s.speaker<>? AND s.reply_to IS NULL
      AND json_extract(s.scene,'$.replyIntent') IS NOT 'independent' `+
    (arrivedBefore==null ? 'AND d.at>? ' : 'AND d.source_seq<? ')+
    'ORDER BY d.at,d.source_seq')
  for (const root of query.iterate(owner,question.space_id,after,question.speaker,arrivedBefore ?? after)) {
    if (!inDialogue(root,question)) continue
    const active=db.all(`SELECT p.start_offset AS start,p.end_offset AS end FROM event_passage p
      JOIN memory m ON m.id=p.memory_id AND m.version=p.version AND m.state='active'
      JOIN memory_slot f ON f.memory_id=p.memory_id AND f.version=p.version AND f.slot='relation'
      WHERE p.source_seq=?`,root.seq)
    for (const passage of active) {
      const bare=structureEvent({kind:'fact',root:root.id,eventIndex:0,slots:[],times:[]},[root],undefined,[],passage)
      reconcilePassage(db,owner,root,bare,now)
    }
    db.run(`INSERT INTO extraction_progress VALUES(?,1,0) ON CONFLICT(source_seq)
      DO UPDATE SET generation=generation+1,cursor=0`,root.seq)
    db.run('UPDATE source SET consumed=0 WHERE owner=? AND seq=?',owner,root.seq)
  }
}

export function commitDialogueAnswer(db,owner,operation,now,page) {
  const root=operation.root
  if (page?.generation) operation.contextReceivedAt=now
  if (reconcilePassage(db,owner,root,operation,now,undefined,operation)) {
    const question=operation.sources.find(s=>s.seq===operation.reference)
    // An earlier answer that arrived later closes this question for subsequent
    // turns. Their independent publications can now select another open question.
    if (question) recheckDialogueAnswers(db,owner,question,root.at,now)
  }
}
