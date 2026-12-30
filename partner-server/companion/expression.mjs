import { parseChatAction } from '../chat-action.mjs'
import { parseMemoryReply } from '../memory/protocol.mjs'
import { attributedResult } from '../memory/query-evidence.mjs'
import { zoneLabel } from '../memory/calendar-zone.mjs'
import { isClock } from '../memory/schedule-time.mjs'
import { deliveryStatus } from '../task-receipt.mjs'
import { hideCompanionDraft, problem } from './protocol.mjs'

const fields = {
  object:'对象', action:'动作', actor:'执行人', speaker:'发言人', place:'发言场合', event_place:'事件地点',
  result:'结果', condition:'条件', step:'步骤', exception:'例外', value:'取值', status:'状态', version:'版本',
  path:'路径', error:'错误', amount:'数量', unit:'单位', alias:'别名', recipient:'接收人'
}
const dates = { target_time:'计划日期', deadline:'截止时间', occurred_at:'发生时间', spoken_at:'发言时间',
  valid_from:'生效时间', valid_to:'有效期结束时间' }
const quote = value => '「' + String(value).replace(/[「」<>\r\n]/gu, c => ({'「':'『','」':'』','<':'＜','>':'＞'}[c] ?? ' ')) + '」'
const hasProof = item => (item?.sources ?? item?.evidence)?.some(p => p.sourceId && p.derivation !== 'inferred')
const slotValue = (row, name) => row.slots?.find(s => s.slot === name && s.derivation !== 'inferred' && hasProof(s))?.rawValue

function formatTime(answer,view={}) {
  if (answer.occurrence) return formatTime(answer.occurrence,view)
  if (answer.role==='deadline' && answer.resolution==='recurring') return answer.value ?? answer.rawText
  if (answer.role==='deadline' || answer.resolution==='deadline') {
    const bound=formatTime({...answer,role:null,resolution:'resolved'},view)
    if (!bound) return null
    const edge=answer.precision==='day' ? '当天' : '该界限'
    if (answer.rule?.inclusive===true) return '不晚于'+bound+'（含'+edge+'）'
    if (answer.rule?.inclusive===false) return bound+'之前（不含'+edge+'）'
    return quote(answer.value ?? answer.rawText)+'（'+bound+'，原话未说明是否包含'+edge+'）'
  }
  if (answer.resolution === 'recurring' && answer.rule?.frequency === 'weekly') {
    const raw=answer.value ?? answer.rawText
    return view.displayTimezone && view.displayTimezone!==answer.timezone ?
      raw+'（原排期按'+zoneLabel(answer.timezone)+'，换算需确定具体的一次）' : raw
  }
  if (!answer.timezone || !Number.isFinite(answer.startMs) || !Number.isFinite(answer.endMs)) return null
  const sourceZone=answer.timezone, displayZone=view.displayTimezone ?? view.queryTimezone
  const showZone=view.displayTimezone || displayZone && displayZone!==sourceZone ||
    /时间|时区|(?:UTC|GMT)|\w+\/\w+/u.test(answer.value ?? answer.rawText ?? '')
  if (view.requestedPrecision==='month') {
    const timeZone=view.displayTimezone ?? sourceZone
    const month=new Intl.DateTimeFormat('zh-CN',{timeZone,year:'numeric',month:'long'})
    if (month.format(answer.startMs)===month.format(answer.endMs-1))
      return month.format(answer.startMs)+(showZone ? '（'+zoneLabel(timeZone)+'）' : '')
  }
  if (isClock(answer.precision)) {
    const stamp=timeZone=>{
      const seconds=['second','millisecond'].includes(answer.precision)
      const date=new Intl.DateTimeFormat('zh-CN',{timeZone,year:'numeric',month:'long',day:'numeric'})
      const clock=new Intl.DateTimeFormat('zh-CN',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23',
        ...(seconds && {second:'2-digit'}),...(answer.precision==='millisecond' && {fractionalSecondDigits:3})})
      return date.format(answer.startMs)+' '+clock.format(answer.startMs)+'（'+zoneLabel(timeZone)+'）'
    }
    if (!displayZone || displayZone===sourceZone) return stamp(sourceZone)
    return view.displayTimezone ? stamp(displayZone)+'，对应原排期 '+stamp(sourceZone) : stamp(sourceZone)+'，即 '+stamp(displayZone)
  }
  const zoneNote=showZone ?
    '（'+zoneLabel(sourceZone)+(view.displayTimezone && displayZone!==sourceZone ? '，原话未给出可换算的确切钟点' : '')+'）' : ''
  const calendarPeriod=(ms,precision)=>new Intl.DateTimeFormat('zh-CN',{timeZone:sourceZone,year:'numeric',
    ...(precision==='month' && {month:'long'})}).format(ms)
  if (answer.precision==='month' || answer.precision==='year')
    return calendarPeriod(answer.startMs,answer.precision)+zoneNote
  if (answer.precision==='range' && answer.rule?.startPrecision && answer.rule.endPrecision)
    return calendarPeriod(answer.startMs,answer.rule.startPrecision)+'至'+calendarPeriod(answer.endMs-1,answer.rule.endPrecision)+zoneNote
  const format = new Intl.DateTimeFormat('zh-CN',{timeZone:answer.timezone,year:'numeric',month:'long',day:'numeric'})
  const first = format.format(answer.startMs), last = format.format(answer.endMs - 1)
  if (answer.precision==='daypart' && answer.rule?.daypart) return first+answer.rule.daypart+zoneNote
  if (answer.precision==='range' && (format.format(answer.startMs-1)===first || format.format(answer.endMs)===last)) {
    const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:answer.timezone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
    return first+' '+clock.format(answer.startMs)+'至'+last+' '+clock.format(answer.endMs-1)+'（'+answer.timezone+'）'
  }
  if (first !== last) return first + '至' + last+zoneNote
  return first+zoneNote
}

function plannedDay(speaker, object, action, date, timing = '计划在', relay, time) {
  const attribution = relay ? (relay.attribution ? quote(speaker) + '转述了' + quote(relay.attribution.name) + '的排期，' : '据' + quote(speaker) + '转述，')
    : speaker ? '按' + quote(speaker) + '说的排期，' : '按当时的排期，'
  // Known action verbs can occupy this grammatical position directly. Other
  // field values stay inside quotation marks, including arbitrary source text.
  const verb = /^(上线|发布|发版|开会|交付|部署|测试|验收|复盘|下线|开工|交稿)$/u.test(action)
    ? action : '进行' + quote(action)
  if (time?.role==='deadline' || time?.resolution==='deadline') return attribution+quote(object)+verb+'的截止要求是'+date+'。'
  const zone=time?.resolution==='recurring' && time.rule?.localClock && !time.occurrence ? '（'+time.timezone+'）' : ''
  return attribution + quote(object) + timing + date + verb + zone + '。'
}

// A verbatim answer can cite an observed message directly or a passage located by
// a memory version. Both use the same UTF-16 offsets and contiguous excerpt rule.
function quotedPassage(report,label,budget) {
  if (!label || !report?.quote || !Number.isSafeInteger(report.start) || report.start<0 ||
      report.end-report.start!==report.quote.length || !report.sourceId) return null
  const room=budget-label.length-'「」。\n'.length
  const excerptLabel='（原文节选）'
  if (room<=excerptLabel.length) return null
  const {quote:original,...citation}=report
  const excerpt=original.length>room
  const value=excerpt ? original.slice(0,room-excerptLabel.length).replace(/[\uD800-\uDBFF]$/u,'') : original
  const sentence=label+(excerpt ? excerptLabel : '')+'「'+value+'」'+(/[。！？!?]$/u.test(value) ? '' : '。')
  return {sentence,value,citation:{...citation,end:citation.start+value.length}}
}

function sourceStatement(report,budget) {
  if (!report || !['role','user'].includes(report.sourceKind)) return null
  const passage=quotedPassage(report,quote(report.speakerName || report.speakerId)+'当时说过',budget)
  return passage && {type:'source_quote',field:'report',...passage,sources:[report.sourceId]}
}

function rowStatements(row, expected, budget) {
  const proof = row.answerEvidence
  if (proof?.status !== 'supported' || proof.expected !== expected ||
      expected !== 'report' && row.reasons?.includes('conflicting_evidence')) return []
  const item = (type, sentence, evidence, value) => ({type, field:expected, value, sentence, memoryId:row.id, version:row.version,
    sources:[...new Set([...evidence,...(proof.conditions ?? []).filter(c=>c.field==='reference').flatMap(c=>c.sources)].map(e => e.sourceId).filter(Boolean))]})
  const timeValue = a => ({role:a.role,startMs:a.startMs,endMs:a.endMs,precision:a.precision,timezone:a.timezone,resolution:a.resolution,...(a.rule && {rule:a.rule}),...(a.occurrence && {occurrence:a.occurrence})})
  const speaker = slotValue(row,'speaker')
  const object = slotValue(row,'object'), action = slotValue(row,'action')
  const subject = [object,action].filter(Boolean).map(quote).join('')
  const prefix = (speaker ? quote(speaker) : '当时的发言人') + '提到的' + (row.kind === 'plan' ? '计划' : '事项')
  const receipt = row.claim?.basis === 'verified_receipt' && ['success','failure'].includes(row.claim.receiptStatus)
  const delivery = row.delivery
  if (expected === 'report') {
    const report = row.report
    if (!report?.quote || report.end - report.start !== report.quote.length) return []
    const supported = proof.answers.some(answer => answer.field === 'report' && answer.value === report.quote &&
      answer.sources?.some(s => s.sourceId === report.sourceId && s.quote === report.quote && s.start === report.start && s.end === report.end))
    if (!supported) return []
    let label
    if (['user','role'].includes(report.sourceKind)) label = quote(report.speakerName || report.speakerId) + '当时说过'
    else if (row.claim?.sourceId === report.sourceId && row.claim.sourceKind === report.sourceKind) {
      if (report.sourceKind === 'delivery' && delivery) label = '交付回执记载'
      else if (receipt && ['task','tool'].includes(report.sourceKind)) label = (report.sourceKind === 'task' ? '任务' : '工具') + '执行回执记载'
    }
    const passage=quotedPassage(report,label,budget)
    return passage ? [{...item('report',passage.sentence,[report],passage.value),citation:passage.citation}] : []
  }
  const bound = proof.answers?.find(a=>a.binding && a.field===expected && hasProof(a))
  if (bound) {
    const {object,relation,statement,question,qualified}=bound.binding
    const subject=quote(object)+'的'+quote(relation)
    let sentence='按'+quote(statement.speakerName)+'当时的说法，'+subject+'是'+quote(bound.value)+'。'
    if (qualified) sentence=quote(statement.speakerName)+'当时针对'+subject+'回答说'+quote(statement.quote)+'。'
    if (expected==='relation_asker') sentence='当时询问'+subject+'的是'+quote(bound.value)+'。'
    if (expected==='relation_addressee') sentence='当时关于'+subject+'的问题是向'+quote(bound.value)+'提的。'
    if (expected==='relation_respondent') sentence='当时回答'+subject+'的是'+quote(bound.value)+'。'
    return [{...item('attributed_relation',sentence,bound.sources,bound.value),citation:statement,questionCitation:question}]
  }
  if (delivery) {
    const status = deliveryStatus(delivery.state)
    if (!status || row.claim?.sourceKind !== 'delivery' || status[0] !== delivery.origin ||
      status[2] !== row.claim.receiptStatus || status[2] && !receipt) return []
    const statement = quote(delivery.title) + '第' + delivery.version + '版、第' + delivery.attemptNumber + '次执行尝试的交付，' + status[1]
    const receiptValue = {taskId:delivery.taskId,version:delivery.version,attemptId:delivery.attemptId,attemptNumber:delivery.attemptNumber,
      state:delivery.state,origin:delivery.origin}
    return proof.answers.filter(a => hasProof(a) && a.sources.some(p => p.sourceId === row.claim.sourceId)).flatMap(a => {
      if (expected === 'acceptance' && a.field === 'acceptance' && a.value === delivery.state)
        return [item(delivery.origin,statement + '。',a.sources,receiptValue)]
      if (expected === 'actor' && delivery.origin === 'recipient_review')
        return [item('recipient_review',statement + '，验收人为' + quote(delivery.reviewer) + '。',a.sources,{...receiptValue,reviewer:delivery.reviewer})]
      if (expected === 'occurred_at' && a.role === 'occurred_at' && formatTime(a,proof))
        return [item(delivery.origin,statement + '，回执时间为' + formatTime(a,proof) + '。',a.sources,{...receiptValue,time:timeValue(a)})]
      return []
    })
  }
  if (expected === 'memory') {
    // A list member still needs a concrete, quoted description. The summary may contain an inference.
    if (row.kind === 'result' || !subject) return []
    const times = []
    const parts = [prefix + '涉及' + subject]
    const evidence = (row.slots ?? []).filter(s => ['speaker','object','action'].includes(s.slot) && hasProof(s)).flatMap(s => s.evidence)
    for (const t of row.times ?? []) {
      if (row.kind !== 'plan' || !['target_time','deadline'].includes(t.role) || !hasProof(t) || !formatTime(t,proof)) continue
      times.push(timeValue(t))
      parts.push(dates[t.role] + '为' + formatTime(t,proof))
      evidence.push(...t.evidence)
    }
    return [item('attributed_event',parts.join('，') + '。',evidence,{kind:row.kind,speaker,object,action,times})]
  }
  if (expected === 'object' && row.kind === 'plan') {
    const listed = proof.answers.filter(a => a.schedule && a.field === 'object' && hasProof(a))
    if (listed.length) return listed.flatMap(a => {
      const {speaker,action,time,citation,relay} = a.schedule
      const date = formatTime(time,proof)
      if (!date || !hasProof(time)) return []
      return [{...item(relay ? 'reported_schedule' : 'target_time',plannedDay(speaker,a.value,action,date,'计划在',relay,time),
        [...a.sources,citation],{speaker,object:a.value,action,time:timeValue(time),...(time.rule && {rule:time.rule}),...(relay && {relay})}),citation}]
    })
  }
  const statements = []
  for (const a of proof.answers ?? []) {
    if (!hasProof(a)) continue
    const label = dates[a.role]
    if (label && (a.role === expected || expected === 'date' && ['target_time','deadline','occurred_at'].includes(a.role))) {
      const value = formatTime(a,proof)
      if (!value) continue
      if (a.role === 'occurred_at') {
        if (receipt && ['task','tool'].includes(row.claim.sourceKind) && a.sources.some(s => s.sourceId === row.claim.sourceId))
          statements.push(item('verified_receipt','执行回执记录的时间为' + value + '。',a.sources,timeValue(a)))
      } else {
        const sentence = row.kind === 'plan' && ['target_time','deadline'].includes(a.role) && object && action
          ? plannedDay(speaker,object,action,value,proof.originalSchedule ? '原定于' : '计划在',null,a)
          : prefix + (subject ? '涉及' + subject + '，' : '，') + label + '为' + value + '。'
        const fields=row.slots?.filter(s=>hasProof(s) && s.derivation!=='inferred' &&
          (s.slot==='object' && s.rawValue===object || s.slot==='action' && s.rawValue===action || s.slot==='speaker' && s.rawValue===speaker)) ?? []
        statements.push(item(a.role,sentence,[...a.sources,...fields.flatMap(s=>s.evidence)],timeValue(a)))
      }
    } else if (['outcome','result','status'].includes(expected)) {
      if (receipt && ['task','tool'].includes(row.claim.sourceKind) && a.value === row.claim.receiptStatus &&
        a.sources.some(s => s.sourceId === row.claim.sourceId))
        statements.push(item('verified_receipt',(subject ? subject + '的' : '') + (row.claim.sourceKind === 'task' ? '任务' : '工具') +
          '执行回执记录的结果为' + (a.value === 'success' ? '成功。' : '失败。'),a.sources,{sourceKind:row.claim.sourceKind,status:a.value}))
    } else if (a.field === expected && fields[expected] && a.value != null) {
      statements.push(item('attributed_field',prefix + '中，' + fields[expected] + '为' + quote(a.value) + '。',a.sources,a.value))
    }
  }
  return statements
}

function supportedStatements(rows, expected, budget) {
  const seen = new Set()
  return rows.flatMap(row => {
    const conditions = row.answerEvidence?.conditions ?? []
    if (!conditions.length) return rowStatements(row,expected,budget)
    const matched = slot => conditions.some(c => c.field === slot.slot && c.value === slot.rawValue)
    // When a joint event names multiple subjects, render the one this branch proved.
    const display = {...row,slots:[...(row.slots ?? [])].sort((a,b) => Number(matched(b)) - Number(matched(a)))}
    return rowStatements(display,expected,budget).map(statement => ({...statement,sources:[...new Set([
      ...statement.sources,...conditions.flatMap(condition => condition.sources.map(source => source.sourceId))
    ])]}))
  }).filter(statement => !seen.has(statement.sentence) && seen.add(statement.sentence))
}

const uncertaintyText = '现有记录给出了不同说法，我还不能确定是哪一项。'

function scheduleBackground(rows,expected) {
  // planContext comes from a separate check against the original passage.
  // Keep its date and citation typed as schedule evidence, never an outcome.
  const row = rows.find(r => r.kind === 'plan' && r.answerEvidence?.expected === expected &&
    ['unknown','context'].includes(r.answerEvidence.status) && r.answerEvidence.planContext &&
    !r.reasons?.includes('conflicting_evidence') && !r.reasons?.includes('scope_requires_verification'))
  if (!row) return
  const {speaker,object,action,time,citation,sources,relay,missingPrecision} = row.answerEvidence.planContext
  const date = formatTime(time,row.answerEvidence)
  if (!date) return
  const sentence = plannedDay(speaker,object,action,date,missingPrecision ? '计划在' : '原定于',relay,time) +
    (missingPrecision==='clock' ? '原话没有说明具体几点。' : missingPrecision==='daypart' ? '原话没有说明具体时段。' :
      missingPrecision==='day' ? '原话没有说明具体哪一天。' : missingPrecision==='month' ? '原话没有说明具体哪个月。' : '')
  return {sentence,type:relay ? 'reported_schedule' : 'plan_context',field:'target_time',
    value:{speaker,object,action,time,...(relay && {relay})},citation,sources:[...new Set([...sources,
      ...(row.answerEvidence.conditions ?? []).filter(c=>c.field==='reference').flatMap(c=>c.sources.map(s=>s.sourceId))])],
    memoryId:row.id,version:row.version}
}

function unknownReply(expected) {
  if (expected === 'acceptance') return '我还没有足以确认这次验收状态的记录。'
  if (['outcome','occurred_at','result','status'].includes(expected)) return '我还没有足以确认实际结果的记录。'
  return '我还没有足以确认这件事的记录。'
}

function groupedReplies(intent, rows, states, nextCursor, budget, targetQuotedSources) {
  const statements = []
  const sections = []
  let truncated = false
  // Reserve room for every requested name and its status when a subject has many accounts.
  const allowance = Math.floor((budget - intent.targets.join('').length) / intent.targets.length)
  for (const [i,label] of intent.targets.entries()) {
    const state = states?.[i]
    let section = state === 'conflict' ? '关于' + quote(label) + '，' + uncertaintyText : ''
    const memberRows=rows.filter(row=>row.targetIndex===i)
    const cited=intent.expected==='report' && sourceStatement(targetQuotedSources?.[i],allowance)
    const direct=cited || (state==='partial' && scheduleBackground(memberRows,intent.expected))
    for (const statement of direct ? [direct] : supportedStatements(memberRows,intent.expected,allowance)) {
      if (section && section.length + statement.sentence.length > allowance) { truncated = true; break }
      section += (section ? '\n' : '') + statement.sentence
      statements.push(statement)
    }
    if (!section) section = ['supported','partial'].includes(state) && nextCursor ? '相关记录尚未列出。' : unknownReply(intent.expected)
    sections.push(section.includes(quote(label)) ? section : '关于' + quote(label) + '，' + section)
  }
  if (truncated || nextCursor) sections.push('以上只包含我已核对的部分。')
  const unresolved = intent.targets.filter((_, i) => states?.[i] !== 'supported')
  const question = unresolved.length ? '关于' + unresolved.map(quote).join('、') + '，你有想让我核对的原话或记录吗？' : undefined
  return factOptions(sections.join('\n'),statements,question)
}

// Keep one canonical proposition for each set of evidence. A public paraphrase
// can only refer to a complete, unambiguous statement.
export function factReplies(intent, rows, {uncertainty, conflictingAnswers, nextCursor, targetStates, targetQuotedSources, calendarAnswer, quotedSource, budget=10000} = {}) {
  if (!intent?.factual) return null
  if (intent.scopeUnresolved) {
    const question='我还没弄清这项问题要按哪份记录核对。你想限定哪位发言人、哪个场合或哪段时间？'
    return [claim('answer','speak',question),claim('clarify','ask',question)]
  }
  if (calendarAnswer && intent.expected==='calendar') {
    const {text,...basis}=calendarAnswer
    if (calendarAnswer.status==='unknown')
      return [claim('answer','speak',text),claim('clarify','ask',text)]
    return [claim('answer','speak',text,[{type:'calendar',field:'calendar',sentence:text,basis}])]
  }
  if (quotedSource && intent.expected==='report') {
    const statement=sourceStatement(quotedSource,budget)
    if (statement) return [claim('answer','speak',statement.sentence,[statement])]
  }
  if (intent.referenceUnresolved) {
    const question='你指的是哪项功能或哪件事？'
    return [claim('answer','speak',question),claim('clarify','ask',question)]
  }
  if (intent.targets?.length) return groupedReplies(intent,rows,targetStates,nextCursor,budget,targetQuotedSources)
  let unique = supportedStatements(rows,intent.expected,budget)
  let length = 0
  const overflow = unique.findIndex(s => (length += s.sentence.length + 1) > budget)
  if (overflow >= 0) unique = unique.slice(0,overflow)
  const unknown = unknownReply(intent.expected)
  // Each reply stores all the propositions it actually utters, including every reference used.
  let answer = unique.length ? unique.map(s => s.sentence).join('\n') : unknown
  const conflict = conflictingAnswers || rows.some(row => row.reasons?.includes('conflicting_evidence'))
  if (conflict || uncertainty && !intent.list && unique.length > 1)
    answer = uncertaintyText + (unique.length ? '\n' + answer : '')
  if (overflow >= 0 || nextCursor || intent.list && uncertainty && unique.length) answer += '\n以上只包含我已核对的部分。'
  const plan = !unique.length && scheduleBackground(rows,intent.expected)
  if (plan) answer = plan.sentence + (intent.expected === 'outcome' ? '我尚无足以确认实际结果的记录。' : intent.expected === 'occurred_at' ? '我尚无足以确认实际发生日期的记录。' : '')
  // Ask for a missing source or distinction only when it would resolve this question.
  // A complete, evidenced list needs no disambiguation. Private deliberation can still decline to speak.
  let question
  if (conflict || !intent.list && uncertainty && unique.length > 1) question = '这些记录有不同说法，你希望我先核对哪一份？'
  else if (!unique.length) {
    if (['outcome','occurred_at','result','status','acceptance'].includes(intent.expected)) question = '你有可以核对实际结果的记录吗？'
    else if (intent.expected === 'report') question = '你记得这句话是谁说的，或者是在哪次对话里说的吗？'
    else question = '你有相关的原话或记录，可以让我再核对一下吗？'
  }
  const replies = factOptions(answer,plan ? [plan] : unique,question)
  // When asked about an actual result, the only speakable information in a mere report is precisely the attribution.
  if (!unique.length && ['outcome','occurred_at','result','status'].includes(intent.expected)) {
    const report = rows.find(row => attributedResult(row,intent.expected))
    if (report) {
      const sentence = (report.claim.speakerName ? quote(report.claim.speakerName) : '发言人') + '当时说过' + quote(report.claim.quote) + '。'
      replies.push(claim('report','speak',(plan?.sentence || '') + sentence + unknown,[...(plan ? [plan] : []),
        {type:'report',field:'report',value:report.claim.quote,sentence,memoryId:report.id,version:report.version,sources:[report.claim.sourceId]}]))
    }
  }
  return replies
}

const claim = (factId,kind,text,statements=[]) => ({factId,kind,text,statements})

function factOptions(answer, statements, question) {
  const replies = [claim('answer','speak',answer,statements)]
  if (question) {
    // The question may complete a partial answer. Retain the citations for everything it says.
    const withContext = answer + '\n' + question
    replies.push(withContext.length <= 10_000 ? claim('clarify','ask',withContext,statements) : claim('clarify','ask',question))
  }
  if (statements.length) replies.push(claim('recall','speak','我查到的记录是这样的。\n' + answer,statements))
  return replies
}

// Each branch renders independently before composition. A single selected option
// carries every uttered fact with its original question, version and citations.
export function questionReplies(groups) {
  if (groups.length===1) return factReplies(groups[0].answerIntent,groups[0].results,groups[0])
  const factual = groups.filter(group=>group.answerIntent?.factual).length
  if (!factual) return null
  const budget = Math.max(1, Math.floor(10000/factual) - 64)
  const branches = groups.flatMap((group,index)=>{
    const options = factReplies(group.answerIntent,group.results,{...group,budget})
    return options ? [{index,options}] : []
  })
  function combine(factId,kind) {
    const sections=[], statements=[]
    for (const {index,options} of branches) {
      const choice=options.find(option=>option.factId===factId) ?? options[0]
      sections.push({questionIndex:index,text:choice.text})
      statements.push(...choice.statements.map(statement=>({...statement,questionIndex:index})))
    }
    return {...claim(factId,kind,formatQuestionAnswers(sections),statements),sections}
  }
  const options = [combine('answer','speak')]
  for (const [id,kind] of [['clarify','ask'],['report','speak']]) {
    if (branches.some(branch=>branch.options.some(option=>option.factId===id))) options.push(combine(id,kind))
  }
  return options
}

export function formatQuestionAnswers(sections) {
  return sections.map(item=>(item.questionIndex+1)+'. '+item.text).join('\n')
}

export function canRephrase(fact) {
  const statement=fact.statements?.[0]
  return fact.factId==='answer' && fact.kind==='speak' && fact.statements.length===1 &&
    statement.sentence===fact.text && Boolean(statement.memoryId) &&
    ['target_time','deadline','attributed_field','attributed_event','attributed_relation'].includes(statement.type)
}

export function expressionInstructions(replies,selfQuestions=[],discussionQuestions=[]) {
  if (!replies) return ''
  const fields='事实陈述选对应的 kind 与 factId，可另填 audience、when，以及需要的 workIndex。标记 canRephrase 的单条陈述可以在 paraphrase 中用自己的口吻完整转述，保留所有人名、对象、数字、时区、计划性质、归属和不确定性，不加新信息。'
  const self=selfQuestions.length ?
    '这条消息也问了本人的当下感受或意愿。下标 '+JSON.stringify(selfQuestions)+' 对应 recall.questions 中的自述子问（从 0 开始）。可直接选事实选项；也可在选中的选项中加 selfAnswers:[{questionIndex:下标,text:"自己的原话"}]。只答自己时填 kind=speak、factId=self 和 selfAnswers。逐项用自己的话表达现在的感受、精力、兴趣或意愿。' :
    ''
  return '这次是在核对既有事实。服务端已将每项可发表的完整陈述与证据绑定。'+fields+self+
    (discussionQuestions.length ? '子问 '+JSON.stringify(discussionQuestions)+' 是建议或通识，可以加 discussionAnswers:[{questionIndex:下标,text:自己的回答}] 与事实同答。仅答建议或通识可选 kind=speak、factId=discussion。不要把建议说成已有安排，或把通识说成自己的经历。' : '')+
    '选项顶层不填 text 或 used；有关外部事实的措辞由服务端提供。可选事实陈述：'+JSON.stringify(replies.map(f=>({factId:f.factId,kind:f.kind,text:f.text,canRephrase:canRephrase(f)})))
}

export function readExpression(raw, kind) {
  const parsed = parseMemoryReply(hideCompanionDraft(raw))
  const output = parseChatAction(parsed.text)
  if (output.error || Boolean(output.action) !== (kind === 'work')) throw problem('执行建议与本轮选择不符。',502)
  if (output.action) return { text:'<rainbow-action>'+JSON.stringify(output.action)+'</rainbow-action>', action:output.action, used:parsed.used }
  const text = output.text.trim()
  if (!text || /^\[\s*略过\s*\]$/u.test(text)) throw problem('已选择公开表达，请写实际要说的话。',502)
  return {text,used:parsed.used}
}
