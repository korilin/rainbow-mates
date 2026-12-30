import { relationEvidence } from './relation-evidence.mjs'
import { alignedObject } from './coordinated-schedules.mjs'
import { confirmsStateReport } from './dialogue-intent.mjs'
import { fitsDaypart, isClock, missingTimePrecision, temporalAnswer, timeIdentity, timeMeaning, weeklyInstances } from './schedule-time.mjs'
import { deliveryStatus } from '../task-receipt.mjs'
import { taskObservationSource } from './task-state.mjs'
import { asksOccurrenceDate, needsEventIdentity, onlyOfferedTime, slotMatches, timeWindows } from './query-plan.mjs'
import { calendarSpans, citedCalendarTime, eventDateDirection, normalizeSlot, objectInReply, replySentence, resolveMemoryTime, scheduleAnswer, statedPlaceRoles } from './event.mjs'

export function overlapsMemoryTime(time, window) {
  const rule = time.rule || (time.ruleJson && JSON.parse(time.ruleJson))
  if ((time.role==='deadline' || time.resolution==='deadline') && window.role==='target_time') return false
  if (window.role==='deadline' && window.rule?.inclusive!=null && rule?.inclusive!==window.rule.inclusive) return false
  if (window.rule?.frequency === 'weekly') {
    if (time.resolution !== 'recurring' || rule?.frequency !== 'weekly' ||
      time.timezone !== window.timezone) return false
    const first=Math.max(rule.isoWeekday,window.rule.isoWeekday)
    const end=Math.min(rule.isoWeekday+(rule.spanDays ?? 1),window.rule.isoWeekday+(window.rule.spanDays ?? 1))
    if (first>=end) return false
    if (window.rule.daypart) {
      if (!rule.localClock) return fitsDaypart({...time,rule},window)
      const startMs=Date.parse('1970-01-01T'+rule.localClock+'Z')
      return fitsDaypart({...time,startMs,endMs:startMs+rule.durationMs},{...window,timezone:'UTC'})
    }
    if (!window.rule.localClock) return true
    if (!rule.localClock) return false
    const start = Date.parse('1970-01-01T'+rule.localClock+'Z')
    const requested = Date.parse('1970-01-01T'+window.rule.localClock+'Z')
    return start >= requested && start + rule.durationMs <= requested + window.rule.durationMs
  }
  if (!(window.startMs < window.endMs)) return false
  if (time.resolution === 'recurring') {
    if (rule?.frequency !== 'weekly') return false
    return weeklyInstances({...time,rule},window,1,rule.spanDays>1).length>0
  }
  return ['resolved','deadline'].includes(time.resolution) && Number.isFinite(time.startMs) && Number.isFinite(time.endMs)
    && time.startMs < window.endMs && window.startMs < time.endMs && fitsDaypart({...time,rule},window)
}

function matchingWindows(time, condition) {
  return timeWindows(condition).filter(window => {
    if (window.rule?.frequency==='weekly' && time.rule?.spanDays>1 &&
      (time.rule.isoWeekday<window.rule.isoWeekday ||
       time.rule.isoWeekday+time.rule.spanDays>window.rule.isoWeekday+(window.rule.spanDays ?? 1))) return false
    if (time.occurrence && !window.rule?.frequency) return matchingWindows(time.occurrence,window).length>0
    // A week-long estimate cannot select one of two days, nor can an entire day confirm a specific minute.
    if (window.role==='deadline' && window.rule?.inclusive!=null && time.rule?.inclusive!==window.rule.inclusive) return false
    const broadDate = ['day','daypart','range','week','month','year'].includes(time.precision) && time.resolution === 'resolved'
    if (!window.rule?.frequency && time.resolution!=='recurring' && (condition.alternatives || broadDate || isClock(window.precision) || window.rule?.daypart))
      return overlapsMemoryTime(time,window) && time.startMs >= window.startMs && time.endMs <= window.endMs
    return overlapsMemoryTime(time,window)
  })
}

function timeForQuestion(time,row,plan) {
  const matches=plan.times.filter(condition=>condition.role===time.role).map(condition=>matchingWindows(time,condition))
  return matches.every(w=>w.length) ? temporalAnswer(time,row,plan,matches.flat()) : null
}
const constraintLabel = (filter,plan) => plan.times.some(other => other !== filter && other.role === filter.role)
  ? filter.role + '（' + filter.raw + '）' : filter.role

const usable = field => {
  const allowed = derivation => field.slot==='place' ? derivation==='metadata'
    : field.slot==='event_place' ? ['direct','context'].includes(derivation) : derivation!=='inferred'
  return allowed(field.derivation) && Boolean(field.evidence?.some(item=>item.sourceId && allowed(item.derivation)))
}
const proofs = (name, items) => items.filter(usable).map(item => ({
  field: name, value: item.rawValue ?? item.rawText, ...(item.role && {
    role: item.role, startMs: item.startMs, endMs: item.endMs, precision: item.precision,
    timezone: item.timezone, resolution: item.resolution, ...(item.occurrence && {occurrence:item.occurrence}), ...(item.rule && { rule: item.rule }),
  }), sources: item.evidence.filter(proof => proof.derivation !== 'inferred'),
}))
const grades = { supported: 2, context: 1, unknown: 0 }

// Ranking and answer checking operate on the same exact memory/version as every returned quotation.
const resultFields = new Set(['outcome','result','status'])
const receiptProof = claim => ({field:'result', value:claim.receiptStatus,
  sources:[{sourceId:claim.sourceId,field:'receipt_status',value:claim.receiptStatus,quote:claim.quote}]})

const fieldRequestsReview = field => ['occurred_at','actor'].includes(field)

export function attributedResult(row,expected) {
  const proof = row.answerEvidence
  return row.kind === 'result' && proof?.expected === expected && ['context','unknown'].includes(proof.status) &&
    proof.missing?.every(m => ['独立结果回执','outcome','occurred_at','result','status'].includes(m)) &&
    !proof.contradicted?.length && !row.reasons?.includes('conflicting_evidence') &&
    ['user','role'].includes(row.claim?.sourceKind) && ['firsthand_report','reported'].includes(row.claim?.basis) &&
    Boolean(row.claim.quote && row.claim.sourceId)
}

function witnessSentence(witness) {
  return replySentence(witness.body,witness)
}

// For someone else's message or an older unlinked reply, only its actual
// words can establish a secondary source. The name is a quoted attribution,
// never an identity or a grant to consult that person's private records.
export function scheduleRelay(witness,publishedRecall) {
  if (!witness || !['role','user'].includes(witness.sourceKind)) return
  const sentence = witnessSentence(witness)
  const name = '(?:[「“『]([^」”』\\n]{1,100})[」”』]|([\\p{L}\\p{N}_-]{1,24}?))'
  const schedule = new RegExp('(?:按(?:照)?|根据|依照)\\s*'+name+'\\s*(?:说的|给出的|公布的|提到的|的)(?:原)?(?:排期|计划|安排)','u')
  const attributed = schedule.exec(sentence) || new RegExp('转述(?:了)?\\s*'+name+'\\s*的(?:排期|计划|安排)','u').exec(sentence)
  const namedSource = attributed?.[1] || attributed?.[2]
  const self = namedSource && ['我','本人','自己','我们',witness.speakerName].includes(namedSource)
  if (!(namedSource && !self) && !/转述|据说|听说|转达/u.test(sentence) && !publishedRecall) return
  const lead = witness.body.slice(0,witness.start).split(/[。；;！？!?\n]/u).at(-1).length
  const start = attributed && witness.start - lead + attributed.index
  const source = namedSource && !self && start >= 0 ? {name:namedSource,sourceId:witness.sourceId,
    quote:attributed[0],start,end:start+attributed[0].length} : null
  return {basis:'reported_schedule',reporterId:witness.speakerId,reporterName:witness.speakerName || witness.speakerId,
    ...(source && {attribution:source})}
}

// This proves only what was scheduled. Outcome evidence stays empty until
// an authenticated result for the same event passes the usual checks.
export function scheduledContext(row, plan, witness, member) {
  if (!witness || !['user','role'].includes(witness.sourceKind) ||
      witness.start < 0 || witness.start >= witness.end || witness.end > witness.body.length) return
  const {sourceId,sourceKind,speakerId,speakerName,start,end} = witness
  const quote = witness.body.slice(start,end)
  // A short extraction may start just after “也许” or end before “还是周一？”.
  // Check the surrounding sentence in the immutable source as well as the cited interval.
  const sentence = witnessSentence(witness)
  if (/可能|或许|也许|大概|猜|推测|好像|似乎|传闻|备选|待定|未定|没定|不确定|尚未确定|考虑|建议|希望|如果|假如|假设|取决于|二选一|取消|暂缓|不再|不会|并非|不是|不打算|(?:没(?:有)?|不)计划|是否|[？?]|\b(?:may|might|perhaps|maybe|if|cancelled|canceled)\b/iu.test(sentence)) return
  const cueFor = name => plan.cues.filter(c => c.hard && c.slot === name)
  const objects = cueFor('object'), actions = cueFor('action')
  if (member && !actions.length) actions.push({slot:'action',values:[normalizeSlot(member.action)],exact:true})
  if (objects.length !== 1 || actions.length !== 1 || !speakerId) return
  const [objectCue] = objects, [actionCue] = actions
  const names = text => [...text.matchAll(/(?:项目|功能|模块|feature)\s*[a-z0-9][a-z0-9_-]*/giu)].map(m => normalizeSlot(m[0]))
  const mentions = (text,value) => normalizeSlot(text).includes(normalizeSlot(value))
  const {alignment}=witness
  const localProof = (field,entry) => entry.sourceId === sourceId && ['direct','context'].includes(entry.derivation) &&
    quote.includes(entry.quote) && (mentions(entry.quote,field.rawValue ?? field.rawText) ||
      field.slot==='object' && alignment?.category && alignedObject(witness.body,alignment)===field.rawValue &&
      entry.quote===witness.body.slice(alignment.object.start,alignment.object.end))
  const matches = (cue,field) => slotMatches(cue,field) && field.derivation !== 'inferred'
  const reply=witness.replyBody && scheduleAnswer(sentence,witness.replyBody)
  const action = row.slots.find(s => matches(actionCue,s) && s.evidence.some(e => localProof(s,e) ||
    reply && s.rawValue===reply.action && e.sourceId===witness.replyId && e.derivation==='context' && witness.replyBody.includes(e.quote)))
  const object = row.slots.find(s => matches(objectCue,s) && (!member || s.rawValue === member.object) && s.evidence.some(e => {
    if (localProof(s,e)) return true
    if (!witness.replyBody || e.sourceId !== witness.replyId ||
        !witness.replyBody.includes(e.quote) || !mentions(e.quote,s.rawValue)) return false
    return objectInReply(s.rawValue,sentence,witness.replyBody)
  }))
  const speaker = row.slots.find(s => s.slot === 'speaker' && s.derivation === 'metadata' &&
    s.normalizedValue === normalizeSlot(speakerId) && s.evidence.some(e => e.sourceId === sourceId && e.derivation === 'metadata'))
  if (!object || !action || !speaker) return
  const boundText=range=>range && witness.body.slice(range.start,range.end)
  if (alignment && (alignedObject(witness.body,alignment)!==object.rawValue || boundText(alignment.action)!==action.rawValue)) return
  const namedObjects = names(object.rawValue)
  if (member) for (const slot of row.slots.filter(s => s.slot === 'object' && s.evidence.some(e => localProof(s,e)))) namedObjects.push(...names(slot.rawValue))
  if (!alignment && names(quote).some(name => !namedObjects.includes(name)) ||
      row.slots.some(s => s.slot === 'action' && usable(s) && !matches(actionCue,s))) return
  let dates = row.times.filter(t => ['target_time','deadline'].includes(t.role))
  const shared = member && new Set(row.slots.filter(s => s.slot === 'object' && usable(s)).map(s => s.normalizedValue)).size > 1
  if (member) {
    // A shared event passage can establish several subjects for one date.
    // Multiple subjects and multiple dates leave their pairing unproven.
    if (shared && new Set(dates.map(timeIdentity)).size > 1) return
    dates = dates.filter(t => t.rawText === member.date.value)
  }
  const dateQuote=alignment ? boundText(alignment.date) : quote
  if (alignment && (!dateQuote || dates.some(t=>t.rawText!==dateQuote))) return
  const spans = alignment ? calendarSpans(witness.body,alignment.date.start,alignment.date.end) : calendarSpans(witness.body,start,end)
  const clauses = quote.split(/[，,。；;！？!?\n]/u)
  if (!dates.length || dates.some(t => !timeMeaning(t) || t.anchorSource !== sourceId ||
      onlyOfferedTime(sentence,t.rawText) || !t.evidence.some(e => localProof(t,e) &&
        citedCalendarTime(dateQuote,t.rawText,e.quote,spans)?.text === t.rawText) ||
      !alignment && !(reply && reply.action===action.rawValue && reply.date===t.rawText) &&
      !clauses.some(clause => mentions(clause,t.rawText) && mentions(clause,action.rawValue) &&
        (!shared || mentions(clause,object.rawValue) || object.evidence.some(e=>e.sourceId===witness.replyId &&
          objectInReply(object.rawValue,clause,witness.replyBody)))))) return
  const distinct = new Set(dates.map(timeIdentity))
  if (distinct.size !== 1) return
  const [time] = proofs(dates[0].role,dates)
  if (!time) return
  const missingPrecision=!member && ['date',time.role].includes(plan.expected) && missingTimePrecision(time,plan)
  // A request for a finer unit may still have a verified schedule. Retain
  // every other constraint, including the requested occurrence of a weekly rule.
  const shown=missingPrecision ? timeForQuestion({...dates[0],...time},row,{...plan,asksClock:false,asksDaypart:false,asksDay:false,asksMonth:false}) : time
  if (!shown) return
  return {object:object.rawValue,action:action.rawValue,speaker:speakerName || speakerId,
    time:shown.occurrence ? {...time,occurrence:shown.occurrence} : time,...(missingPrecision && {missingPrecision}),
    citation:{sourceId,sourceKind,speakerId,speakerName,start,end,quote,...(alignment && {alignment})},
    sources:[...new Set([sourceId,...row.answerEvidence.conditions.flatMap(c => c.sources.map(e => e.sourceId))])]}
}

function verifiedReceipt(row,plan) {
  if (row.claim?.basis!=='verified_receipt' || !['success','failure'].includes(row.claim.receiptStatus)) return false
  if (row.delivery) return plan.delivery && row.claim.sourceKind==='delivery' && row.claim.receiptStatus===deliveryStatus(row.delivery.state)?.[2]
  return !plan.delivery && ['task','tool'].includes(row.claim.sourceKind)
}

function needsResultReceipt(row, plan) {
  if (row.kind !== 'result') return false
  if (plan.expected==='event_place' && /实际|确实|真的|事实上|举行过|举办过|最终.{0,12}(?:举行|举办)/u.test(plan.query)) return true
  return ['outcome','result','status','occurred_at','date'].includes(plan.expected) ||
    plan.times.some(time => time.role === 'occurred_at') ||
    plan.expected === 'memory' && plan.kind === 'result'
}

// A standalone change notice can itself be version one. Only a date explicitly
// identified as the previous schedule in that passage proves the original date.
const rescheduled = /改到|改在|改为|改成|(?:调整|推迟|提前|延期|改期)(?:到|至|为)/u
function originalDatesInChange(sentence) {
  if (!sentence || !rescheduled.test(sentence)) return null
  const dates = new Set()
  for (const part of sentence.split(/[，,。；;！？?!]/u)) {
    const clause = part.split(rescheduled)[0]
    if (!/原定|原计划|原先|原本|最初|原来/u.test(clause)) continue
    for (const {start,end} of calendarSpans(clause)) dates.add(clause.slice(start,end))
  }
  return dates
}

export function assessMemory(row, plan, match, witness) {
  const slots = row.slots || []
  const choices = plan.times.filter(t => t.alternatives)
  const original = witness && witnessSentence(witness)
  const firstDates = plan.originalSchedule && originalDatesInChange(original)
  const times = (row.times || []).filter(time=>!firstDates || !['target_time','deadline'].includes(time.role) || firstDates.has(time.rawText)).filter(time => !time.evidence?.length || !time.evidence.every(proof => {
    const text = proof.sourceId === witness?.sourceId ? original : proof.sourceId === witness?.replyId ? witness.replyBody :
      row.report?.sourceId === proof.sourceId ? row.report.quote : proof.quote
    return onlyOfferedTime(text,time.rawText)
  }))
  const missing = [...plan.remaining]
  if (needsEventIdentity(plan)) missing.push('所问事件')
  const contradicted = []
  if (plan.originalSchedule && (!witness || firstDates && !times.some(t=>['target_time','deadline'].includes(t.role) && usable(t))))
    contradicted.push('原始排期')
  const supports = (plan.reference?.fields ?? []).map(field=>({
    field:'reference',slot:field.slot,value:field.rawValue,sources:field.sources
  }))
  let total = 0, coverage = 0
  const taskStart = plan.taskStart && plan.expected === 'occurred_at'
  const root = taskStart && row.sources?.length === 1 && row.sources[0]
  const direct = slot => slot.derivation === 'direct' && slot.evidence.some(p => p.sourceId === root?.id && p.derivation === 'direct')
  // A revision can leave an in-flight task marked running before its new instructions
  // reach the executor. The actual start observation carries the accepted attempt ID.
  const attempt = taskStart && slots.find(slot => slot.slot === 'condition' && direct(slot))
  if (taskStart && !(row.kind === 'state' && row.evidence === 'task_state' && row.factKey === 'task_status' &&
      root?.kind === 'task_state' && taskObservationSource(root) && row.scope === root.spaceId && attempt &&
      plan.cues.every(cue => slots.some(slot => slotMatches(cue,slot) && direct(slot))))) {
    contradicted.push('所问任务的执行器启动记录')
  }
  for (const cue of plan.cues) {
    total += cue.weight
    const candidates = slots.filter(slot => slot.slot === cue.slot)
    const hits = candidates.filter(slot => slotMatches(cue, slot))
    if (hits.length) {
      coverage += cue.weight * (hits.some(usable) ? 1 : 0.5)
      if (cue.hard && !hits.some(usable)) missing.push(cue.label)
      if (cue.hard) supports.push(...proofs(cue.slot, hits))
    } else if (cue.hard) {
      const possibleEquivalent = cue.slot === 'action' && plan.equivalents.some(eq => cue.values.includes(eq.phrase)
        && candidates.some(slot => usable(slot) && normalizeSlot(slot.normalizedValue) === eq.action))
      if (candidates.some(usable) && !possibleEquivalent) contradicted.push(cue.label)
      else missing.push(cue.label)
    }
  }
  if (attempt) supports.push(...proofs('condition',[attempt]))
  if (plan.delivery) {
    if (!row.delivery) contradicted.push('交付回执')
    else if (/人工|收件人/u.test(plan.query) && row.delivery.origin!=='recipient_review' ||
      /执行器|自动核验/u.test(plan.query) && !['execution_check','execution_failure'].includes(row.delivery.origin)) contradicted.push('验收方式')
    if (row.delivery?.state==='unverified' && fieldRequestsReview(plan.expected)) contradicted.push('待验收')
  }
  if (plan.kind && plan.kind !== row.kind) contradicted.push('kind')
  for (const filter of plan.times) {
    const named = times.filter(item => item.role === filter.role)
    const hits = named.flatMap(item=>{
      const windows=matchingWindows(item,filter)
      const evidenced=windows.length && (item.resolution==='recurring' ?
        temporalAnswer(item,row,{...plan,asksDay:false,asksClock:false,asksDaypart:false,asksMonth:false},windows) : item)
      return evidenced ? [evidenced] : []
    })
    const label = constraintLabel(filter,plan)
    if (hits.some(usable)) {
      for (const proof of proofs(filter.role,hits)) {
        if (filter.alternatives) proof.matchedAlternatives = matchingWindows(proof,filter).map(option => option.raw)
        supports.push(proof)
      }
    } else if (named.some(item => usable(item) && ['resolved','deadline','recurring'].includes(item.resolution)) &&
      !named.some(item => timeWindows(filter).some(window => overlapsMemoryTime(item,window)))) contradicted.push(label)
    else missing.push(label)
  }

  let answer = []
  const field = plan.expected
  if (field === 'date' || ['spoken_at','occurred_at','target_time','valid_from','valid_to','deadline'].includes(field)) {
    const roles = field === 'date' ? row.kind === 'result' ? ['occurred_at'] : ['target_time','deadline'] : [field]
    for (const role of roles) {
      const limits=plan.times.filter(condition=>condition.role===role)
      const options=limits.filter(condition=>condition.alternatives)
      const dated=times.flatMap(item=>{
        if (item.role!==role) return []
        const proved=timeForQuestion(item,row,plan)
        return proved ? [proved] : []
      })
      for (const proof of proofs(role,dated)) {
        if (options.length) proof.matchedAlternatives=options.flatMap(choice=>matchingWindows(proof,choice).map(w=>w.raw))
        answer.push(proof)
      }
    }
  } else if (field === 'acceptance' && row.delivery) {
    const [origin,label,status]=deliveryStatus(row.delivery.state)
    const valid=status ? verifiedReceipt(row,plan) : row.claim?.sourceKind==='delivery' && row.claim.receiptStatus==null
    if (valid) answer=[{field,value:row.delivery.state,origin,sources:[{sourceId:row.claim.sourceId,quote:label}]}]
  } else if (field === 'report') {
    const report=row.report
    if (report) {
      const asksReceipt = /回执|执行记录|工具记录|任务记录/u.test(plan.query) && !plan.cues.some(cue => cue.hard && cue.slot === 'speaker')
      const speech = !asksReceipt && ['user','role'].includes(report.sourceKind) && (!plan.stateReport || confirmsStateReport(plan.stateReport,report))
      const receiptKind = /工具(?:执行)?(?:回执|记录)/u.test(plan.query) ? 'tool'
        : /交付(?:回执|记录)/u.test(plan.query) ? 'delivery' : /任务(?:执行)?(?:回执|记录)/u.test(plan.query) ? 'task' : null
      const receipt = asksReceipt && (!receiptKind || report.sourceKind === receiptKind) && row.claim?.sourceId === report.sourceId &&
        (report.sourceKind === 'delivery' ? Boolean(row.delivery) : verifiedReceipt(row,plan))
      if (speech || receipt) answer = [{field,value:report.quote,sources:[report]}]
    }
  } else if (field === 'outcome') {
    if (row.kind === 'result') answer = proofs('result', slots.filter(slot => ['result','status'].includes(slot.slot)))
  } else if (field !== 'memory') {
    const category = plan.cues.find(c => c.slot === field && c.category)
    answer = proofs(field, slots.filter(slot => slot.slot === field && (!category || slotMatches(category,slot))))
  }
  if (plan.relationQuestion && (!answer.length || field!=='event_place')) answer=relationEvidence(row,plan,witness)
  if (asksOccurrenceDate(plan) && row.kind !== 'result') answer = []
  if (taskStart) answer = answer.filter(a => root && a.role === 'occurred_at' &&
    a.startMs === root.at && a.endMs === root.at + 1 && a.sources.some(s => s.sourceId === root.id && s.derivation === 'metadata'))
  const requireReceipt = needsResultReceipt(row,plan)
  const attributedOnly = requireReceipt && !verifiedReceipt(row,plan) && !(plan.delivery && row.delivery?.state==='unverified' && row.claim?.sourceKind==='delivery')
  if (requireReceipt) answer = attributedOnly ? [] : answer.filter(item => item.sources.some(source=>source.sourceId === row.claim.sourceId))
  if (requireReceipt && !attributedOnly && resultFields.has(field)) answer = [receiptProof(row.claim)]
  if (attributedOnly) missing.push('独立结果回执')
  if (field !== 'memory' && !answer.length || field === 'memory' && plan.question && !plan.list) missing.push(field)
  const ambiguousChoice = choices.some(choice => (choice.role === field || field === 'date') &&
    new Set(answer.filter(a => a.role === choice.role).map(a => matchingWindows(a,choice).map(w => w.raw).join('/'))).size > 1)
  if (ambiguousChoice) missing.push('唯一匹配日期')
  const outsideScope = row.reasons?.includes('scope_requires_verification')
  if (outsideScope) missing.push('适用范围')
  const status = contradicted.length ? 'conflict' : outsideScope || attributedOnly ? 'context' : missing.length
    ? (field === 'outcome' && row.kind === 'plan' && missing.length === 1 ? 'context' : 'unknown') : 'supported'
  const score = total ? 0.45 * match.fusion + 0.45 * coverage / total + 0.1 * Number(status === 'supported')
    : (0.45 * match.fusion + 0.1 * Number(status === 'supported')) / 0.55
  const attribution = field==='report' && answer.length ? {...row.claim,...row.report} : row.claim
  return { ...row, answerEvidence: { status, queryTimezone:plan.zone,...(plan.display?.zone && {displayTimezone:plan.display.zone}),
    ...(plan.asksMonth && {requestedPrecision:'month'}),
    ...(ambiguousChoice && {ambiguousChoice}), expected: field, kind: row.kind, ...(plan.originalSchedule && {originalSchedule:true}), ...(attribution && {attribution}), missing, contradicted, answers: answer,
    conditions: supports }, rank: { score, coverage: total ? coverage / total : null, fusion: match.fusion, strength: match.strength } }
}

export function rankAnswers(rows) {
  return rows.sort((a, b) => (grades[b.answerEvidence.status] ?? -1) - (grades[a.answerEvidence.status] ?? -1)
    || b.rank.score - a.rank.score || b.rank.strength - a.rank.strength || b.importance - a.importance || a.id.localeCompare(b.id))
}

export function verifiedJudgment(judgment, row, plan, sourceText = [], witness) {
  if (row.answerEvidence.ambiguousChoice || row.answerEvidence.status === 'conflict' || judgment?.id !== row.id || judgment.version !== row.version
      || !['supported','unknown','conflict'].includes(judgment.status)) return null
  if (plan.relationQuestion && (plan.expected!=='event_place' || row.answerEvidence.answers.some(a=>a.binding)))
    return row.answerEvidence.status==='supported' ? row.answerEvidence : null
  if (judgment.status !== 'supported') return { ...row.answerEvidence, status: judgment.status }
  // No quotation or model judgment can establish an executor transition in place of its timestamped source.
  if (sourceText.some(source=>source.alignment) || plan.taskStart || plan.originalSchedule && originalDatesInChange(witness && witnessSentence(witness)))
    return row.answerEvidence.status === 'supported' ? row.answerEvidence : null
  if (row.reasons?.includes('scope_requires_verification') || (plan.expected === 'outcome' || asksOccurrenceDate(plan)) && row.kind !== 'result') return null

  const requireReceipt = needsResultReceipt(row,plan)
  if (plan.delivery && !row.delivery) return null
  // Status comes only from authenticated producer fields. A judge cannot
  // manufacture or replace this answer by pointing to arbitrary receipt text.
  if (plan.expected==='acceptance' && !row.answerEvidence.answers.some(a=>a.field==='acceptance')) return null
  if (plan.expected==='report' && !row.answerEvidence.answers.some(a=>a.field==='report')) return null
  if (requireReceipt && !verifiedReceipt(row,plan)) return null

  if (!Array.isArray(judgment.evidence) || !judgment.evidence.length || judgment.evidence.length > 12) return null
  const answers = []
  for (const proof of judgment.evidence) {
    if (!proof || typeof proof.quote !== 'string' || !proof.quote.trim() || proof.quote.length > 400
      || ![...row.answerEvidence.missing, plan.expected].includes(proof.field)) return null
    if (proof.field==='report') {
      if (plan.expected!=='report' || row.report?.sourceId!==proof.sourceId || !row.report.quote.includes(proof.quote)) return null
      continue // The answer already contains the complete, version-bound root quotation.
    }
    if (requireReceipt && ['outcome','result','status','occurred_at','date','event_place'].includes(proof.field) &&
        proof.sourceId !== row.claim.sourceId) return null
    const source = sourceText.find(item => item.id === proof.sourceId && item.body?.includes(proof.quote))
    const cue = plan.cues.find(item => item.hard && item.label === proof.field)
    if (cue?.category && !row.slots.some(slot=>usable(slot) && slotMatches(cue,slot))) return null
    if (plan.cues.some(c=>c.category) && proof.field==='object') return null
    const fieldName = cue?.slot || proof.field
    if (fieldName==='object') {
      // A judge may recover an omitted object from the root passage or use an
      // already verified field. Other words in the parent question are not proof.
      const sameObject=row.slots.some(s=>s.slot==='object' && usable(s) && (!cue || slotMatches(cue,s)) &&
        s.evidence.some(e=>e.sourceId===proof.sourceId && e.quote.includes(proof.quote)))
      if (!sameObject && (!source || source.id!==row.origin?.sourceId ||
          cue && !slotMatches(cue,{slot:'object',rawValue:proof.quote,normalizedValue:normalizeSlot(proof.quote)}))) return null
    }
    if (fieldName==='place' || fieldName==='event_place') {
      // The quote '产品群' might also occur in the message. Only the typed role
      // establishes whether it is the venue or the channel of the announcement.
      const located=row.slots.filter(s=>s.slot===fieldName && (!cue || slotMatches(cue,s)) && usable(s) &&
        s.evidence.some(e=>e.sourceId===proof.sourceId && e.quote.includes(proof.quote) && e.derivation===s.derivation))
      if (located.length) {
        answers.push(...proofs(proof.field,located))
        continue
      }
      // An omitted venue can be recovered from this exact event/version. The
      // quotation must locate the activity at the named place; merely finding
      // a place name or the channel label in the passage does not prove that.
      const venue=proof.placeText
      if (fieldName!=='event_place' || !source || typeof venue!=='string' || !venue.trim() || venue.length>300
        || !proof.quote.includes(venue) || cue && !cue.values.includes(normalizeSlot(venue))) return null
      const roles=statedPlaceRoles(source.body,venue)
      if (!statedPlaceRoles(proof.quote,venue).has('event_place') || !roles.has('event_place') ||
          roles.has('excluded') || /备选|场地待定|尚未(?:选定|敲定)|可能|如果|二选一|或(?:者|是)/u.test(source.body)) return null
      const start=source.start+source.body.indexOf(proof.quote)
      answers.push({field:proof.field,value:venue,sources:[{sourceId:proof.sourceId,quote:proof.quote,start,end:start+proof.quote.length}]})
      continue
    }
    const typed = [...row.slots, ...row.times].some(field => (field.slot || field.role) === fieldName && usable(field) &&
      field.evidence.some(item => item.sourceId === proof.sourceId && item.derivation !== 'inferred' && item.quote.includes(proof.quote)))
    if (!source && !typed) return null
    const sources = [{ sourceId: proof.sourceId, quote: proof.quote }]
    if (source) {
      sources[0].start = source.start + source.body.indexOf(proof.quote)
      sources[0].end = sources[0].start + proof.quote.length
    }
    if (proof.field === '所问事件') {
      // A name can itself denote the dated event (e.g. a book club). Ask for the sentence that
      // connects it with this event's date, without requiring any particular slot from the query.
      const identifies = plan.cues.some(cue => cue.hard && cue.values.some(value => normalizeSlot(proof.quote).includes(value)))
      const dated = row.answerEvidence.answers.some(answer => answer.sources.some(item => item.sourceId === proof.sourceId)
        && proof.quote.includes(answer.value))
      if (!identifies || !dated || proof.relation !== 'named_event') return null
    }
    if (cue || plan.remaining.includes(proof.field)) {
      const literal = (cue?.values || [normalizeSlot(proof.field)]).some(value => normalizeSlot(proof.quote).includes(value))
      const equivalent = plan.equivalents.some(eq => eq.phrase === normalizeSlot(proof.field) && proof.relation === 'equivalent'
        && row.slots.some(slot => slot.slot === 'action' && usable(slot) && normalizeSlot(slot.normalizedValue) === eq.action
          && normalizeSlot(proof.quote).includes(eq.action)
          && slot.evidence.some(item => item.sourceId === proof.sourceId && item.quote.includes(proof.quote))))
      if (!literal && !equivalent) return null
    }

    const constraint = plan.times.find(time => constraintLabel(time,plan) === proof.field)
    if (constraint || ['date','spoken_at','occurred_at','target_time','valid_from','valid_to','deadline'].includes(proof.field)) {
      const allowed = constraint ? [constraint.role] : proof.field === 'date' ? row.kind === 'result' ? ['occurred_at'] : ['target_time','deadline'] : [proof.field]
      if (!source || !allowed.includes(proof.role)) return null
      let time
      if (proof.role === 'spoken_at') {
        time = { resolution: 'resolved', precision: 'instant', startMs: source.at, endMs: source.at + 1 }
      } else {
        if (typeof proof.timeText !== 'string' || !proof.timeText || !proof.quote.includes(proof.timeText)) return null
        const cited=citedCalendarTime(source.body,proof.timeText,proof.quote,source.calendarSpans)
        if (cited?.text!==proof.timeText) return null
        const original = witness?.sourceId === source.id ? witnessSentence(witness) : source.body
        if (onlyOfferedTime(original,proof.timeText)) return null
        const bound=row.times.find(t=>t.role===proof.role && t.rawText===proof.timeText && usable(t) && t.evidence.some(e=>e.sourceId===source.id))
        const direction=eventDateDirection(proof.timeText,original,proof.role,row.kind==='plan'?'future':'past')
        time=bound ?? resolveMemoryTime(proof.timeText,source.at,source.timezone,{direction})
      }
      // The quoted phrase, the claimed role and the requested windows must
      // describe the same temporal fact, including during a later evidence check.
      if (proof.role!=='deadline' && (time.resolution==='deadline' || row.times.some(t=>t.role==='deadline' && t.rawText===proof.timeText && usable(t) && t.evidence.some(e=>e.sourceId===source.id)))) return null
      if (proof.role==='deadline' && time.resolution!=='deadline' && !row.times.some(t=>t.role==='deadline' && t.rawText===proof.timeText && usable(t))) return null
      const limits=plan.times.filter(t=>t.role===proof.role)
      const matches=limits.map(limit=>matchingWindows({...time,role:proof.role,timezone:time.timezone ?? source.timezone},limit))
      if (matches.some(w=>!w.length)) return null
      time=temporalAnswer({...time,role:proof.role,timezone:time.timezone ?? source.timezone,anchorSource:time.anchorSource ?? source.id},row,plan,matches.flat())
      if (!time) return null
      const choices=limits.filter(t=>t.alternatives)
      answers.push({field:proof.field,...time,value:proof.timeText || proof.quote,sources,
        ...(choices.length && {matchedAlternatives:choices.flatMap(choice=>matchingWindows(time,choice).map(w=>w.raw))})})
    } else if (proof.field==='acceptance') {
      answers.push(row.answerEvidence.answers.find(a=>a.field==='acceptance'))
    } else if (requireReceipt && resultFields.has(proof.field)) answers.push({...receiptProof(row.claim),field:proof.field})
    else answers.push({ field: proof.field, value: proof.quote, sources })
  }
  if (!row.answerEvidence.missing.every(label => answers.some(item => item.field === label))) return null
  return { ...row.answerEvidence, status: 'supported', missing: [], answers: [...row.answerEvidence.answers, ...answers.filter(a => a.field === plan.expected)],
    conditions: [...row.answerEvidence.conditions, ...answers.filter(a => a.field !== plan.expected)] }
}
