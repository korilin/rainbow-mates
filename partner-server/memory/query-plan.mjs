import { asksReportedAdvice, discussionBasis } from './answer-basis.mjs'
import { addressedQuestionText, asksOutcome, dialogueBasis, presentBasis, stateRecollection } from './dialogue-intent.mjs'
import { askedRelation, removeRelationSyntax } from './relation-question.mjs'
import { startsWithMonth } from './civil-date.mjs'
import { calendarQuestion } from './calendar-answer.mjs'
import { calendarZoneMarker, requestedDisplayZone } from './calendar-zone.mjs'
import { daypartChoice, calendarMatches, statedPlaceRoles, normalizeSlot, resolveMemoryTime, slotNames, timeRoles as eventTimeRoles, eventKinds } from './event.mjs'

// Only words present in the question can bind a hard constraint. Context can suggest search terms.
const uncertain = /好像|仿佛|似乎|可能是|记不清|大概是|好象|maybe|perhaps/iu
const fields = new Set(slotNames)
const timeRoles = new Set(eventTimeRoles)
const kinds = new Set(eventKinds)
export const actionWords = [['上线','发布','发版','部署上线','release','launch'], ['复盘','回顾','retrospective']]
const slotWeight = name => ['object','actor','speaker','place','event_place'].includes(name) ? 3 : name === 'action' ? 2 : 1
const folded = value => normalizeSlot(String(value))
const contains = (text, phrase) => folded(text).includes(folded(phrase))
const speech = /^(?:在[^，。？！,?!]{1,80}?)?(?:说过|说了|说的|提到|提过|发言|告诉|讲过|宣布)/u
const actual = /^(?:[^，。？！,?!]{0,4})?(?:做了|做的|做过|完成了|完成的|发生|实际|做完)/u
const scheduleWords = /计划|排期|安排|日程|承诺|原定|预定|预计|改期|改到|改在|定于|定在|敲定|定的[^，。！？?!]{0,15}(?:日期|时间|哪天)|要做什么/u
const schedulePhase = /改期(?:之)?前|调整(?:之)?前|改期(?:之)?后|调整(?:之)?后|最新|现行|目前|现在|当前|最初|起初|一开始|最早|原先|原本|原来|原(?=计划|排期|安排)|原定/gu
const initialPhase = /^(?:改期(?:之)?前|调整(?:之)?前|最初|起初|一开始|最早|原)/u
const weeklyQuestion=/每(?:个)?(?:周|星期|礼拜)(?:的)?(?:哪(?:一)?天|(?:星期|礼拜|周)?几)/u
const dateQuestion = /何时|何日|什么时候|哪一天|哪天|星期几|礼拜几|周几|几点|几月几[号日]|哪月哪[号日]|几号|哪日|\bwhen\b/iu
const exactDayQuestion=/(?:(?:具体|到底|究竟)(?:是)?(?:在)?\s*(?:哪(?:一)?天|哪日|几号|星期几|礼拜几|周几)|哪一天|星期几|礼拜几|周几|几月几[号日]|哪月哪[号日]|几号)/u
const monthQuestion=/(?:几|哪(?:一?个)?)月份?(?!几[号日]|哪[号日]|[前后])/u
const weekendQuestion=/哪(?:一?个)周末/u
const daypartQuestion=new RegExp('(?:哪(?:一?个|一)?|什么)(?:时间段|时段)|(?:时间段|时段)(?:是)?(?:什么|哪(?:一?个|一)?|(?=\\s*[？?。.]?\\s*$))|'+daypartChoice.source,'u')
const dateNoun = /日期|时间\s*[？?。.]?\s*$/u
const asksDue=/(?:到期|到点|(?:约定的?|截止)(?:日[期子]?|时间|时刻|钟点)?(?:已(?:经)?)?到)(?:了(?:没(?:有)?)?|没有|没|了?吗|了?么|[？?])(?=[呢吗么呀啊？?。.!！\s]*$)/u

// In “某人给某项功能排的上线日期”, the preposition introduces the object
// and the following verb assigns its schedule. Preserve every other qualifier.
function scheduleAssignment(query) {
  const grammar=/(?<prep>给|为|替|帮)(?<object>[^，,。；;！？?!]{1,100}?)(?<verb>安排|敲定|排定|确定|排|定)(?:好|下)?(?<particle>的|在|到|了)/dgu
  for (const match of query.matchAll(grammar)) {
    const tail=query.slice(match.index+match[0].length).split(/[，,。；;！？?!]/u)[0]
    if (!/^[^，,。；;！？?!]{0,48}?(?:日期|时间|档期|排期|日程)/u.test(tail) &&
        !/^(?:是|在|为|到)?(?:哪(?:一)?天|何时|什么时候|星期几|周几|几号|几点)/u.test(tail) &&
        !monthQuestion.test(tail)) continue
    const prefix=query.slice(0,match.index).split(/[，,。；;！？?!]/u).at(-1)
    return {prefix,object:match.groups.object.trim(),objectRange:match.indices.groups.object,syntax:[match.indices.groups.prep,[match.indices.groups.verb[0],match.indices.groups.particle[1]]]}
  }
}

function assignmentAuthor(assignment,name) {
  if (!assignment) return false
  const prefix=folded(assignment.prefix).replace(/(?:亲自|当时|之前|后来|已经|刚刚|刚才|最初|起初|原先|原本|原来|现在|目前|最近|先前)+$/u,'')
  return prefix.endsWith(folded(name))
}

// Determine which predicate the interrogative modifies. An explicit scheduling or
// occurrence predicate takes precedence over tense suggested by a sentence-final 的.
function askedTime(query, match, assignment) {
  const before = query.slice(0,match.index).split(/[，,。；;！？?!]/u).at(-1)
  const after = query.slice(match.index + match[0].length).split(/[，,。；;！？?!]/u)[0]
  if (/^(?:才|曾经|正式|在.{1,12}(?:里|中))?(?:说|提到|提过|讲|发言|公布|宣布|发布(?:消息|公告))/u.test(after) ||
      /(?:发言|说这句话|说的这句话|宣布|公布|提出)(?:的)?(?:日期|时间)(?:是|在)?$/u.test(before) ||
      /^(?:日期|时间)/u.test(match[0]) && /(?:发言|公布|宣布|提出)(?:的)?$/u.test(before)) return 'spoken_at'
  const occurred = /实际(?:上)?|事实上|最终|已经|确实|做完|发生/gu
  if (/^(?:才|已经)?(?:实际|最终|确实)/u.test(after)) return 'occurred_at'
  const occurrence = [...before.matchAll(occurred)].at(-1)
  if (occurrence && !scheduleWords.test(before.slice(occurrence.index+occurrence[0].length))) return 'occurred_at'
  if (/截止|到期|最迟|最晚|不晚于/u.test(before+after)) return 'deadline'
  if (assignment || scheduleWords.test(query)) return 'date'
  return /完成于|做完|发生|(?:上线|发布|完成)的/u.test(before + after) ? 'occurred_at' : 'date'
}

const past = /上周|上个|昨天|前天|上个月|说过|说了|当时|做了|做过|发生/u

const locationQuestion=/(?:在哪(?:里|儿|个(?:群聊?|频道|会话|场馆|会场|地点|城市|地方))?|哪里|哪儿|何处|哪(?:些|个|座|家)(?:群聊?|频道|会话|场馆|会场|地点|城市|地方)|(?:地点|场地|地址|举办地)(?:是什么|在哪|是何处|是啥)|where\b)/iu
const speechAtQuestion=/(?:哪(?:些|个)?(?:群聊?|频道|会话|地方)|哪[里儿]|何处)(?:里|内|中)?(?:曾经|当时)?(?:发言|发(?:的|过|布的|消息)|讨论|通知|说|提到|提过|讲|公布|宣布|聊|听说)|(?:消息|发言|通知|公告|说法).{0,8}(?:来自|发在|出自|出自于)(?:哪|何)|(?:where (?:did|was).{0,35}(?:say|said|mention|post))/iu
const hosting=/举办|举行|场馆|会场|场地|召开|安排在|定在|设在|集合|见面|演出|比赛|venue|held|hosted/iu
export const quoteBasis=/(?:根据|按照|依据|结合|对照|参照|按|从)(?:[^，,。；;！？?!\n]{0,18}?(?:的|这条|这段|那条))?(?:原话|原文|全文)(?:来看|看|判断|核对)?|(?:原文|原话|全文)(?:里(?:面)?|中)(?=.{0,60}(?:哪天|几[点号]|何时|什么时候|是否|了吗|是不是|多少|谁负责))/gu

export function wantsReport(query) {
  // “根据原话，实际上线了吗” requests a result. The original is the basis of
  // that question, whereas “实际上线的原话是什么” requests the words themselves.
  const target=query.replace(quoteBasis,' ')
  return /原话|原文|原句|全文|完整内容|(?:引用|选中|回复)的(?:那条|这条)?(?:消息|发言)(?:的)?内容|逐字(?:复述|转述|重复|照录)|原样(?:复述|转述|重复)|怎么说的?|说(?:过|了)什么|说法是什么/u.test(target)
}

export const namedEntity=/(?:项目|功能|模块|feature)\s*[a-z0-9][a-z0-9_-]*/giu

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const syntaxWords = new Set(('又 另外 还有 请问 的 了 吗 呢 啊 请 请问 是 在 于 有 会 要 将 到 从 把 被 和 与 及 或 这个 那个 一下 的话 ' +
  'a an the when what which who where how is are was were does do did has have will can would of for to at on in my please').split(' '))

// Account for the words which identify the event separately from the question syntax.
// A known object can consume its own name; it never consumes the adjacent unknown action.
export const asksOccurrenceDate = plan => plan.expected === 'occurred_at' && !plan.taskStart && !plan.delivery

function remainingTerms(plan) {
  let text = (plan.stateReport?.question ?? plan.relationText ?? plan.query).replace(quoteBasis,' ')
  if (plan.reportFrame) text=text.replace(plan.reportFrame,' ')
  if (plan.relationQuestion?.rolePhrase) text=text.replace(plan.relationQuestion.rolePhrase,' ')
  for (const label of plan.display?.quotes ?? []) text=text.replace(label,' '.repeat(label.length))
  if (plan.contextObject) text=text.replace(/它|该(?:项目|模块|功能)|这(?:项|个)(?:项目|模块|功能)/gu,' ')
  for (const [start,end] of [...(plan.assignment?.syntax ?? [])].reverse())
    text=text.slice(0,start)+' '+text.slice(end)
  text=text.normalize('NFKC').toLowerCase()
  if (plan.expected==='report' && plan.reportSource) text=text
    .replace(/(?:我|你)?(?:刚才)?(?:引用|选中|回复)的(?:这条|那条)?(?:消息|发言|原话)(?:的?内容)?/gu,' ')
    .replace(/(?:这|那)(?:一)?(?:条|段|句|则|篇|份)(?:消息|发言|话|原话|原文|信息|留言|内容)(?:里(?:面)?|中)?(?:所?(?:提到|说到|提|说)的)?/gu,' ')
    .replace(/^(?:能不能|可不可以|能否|可否|可以|能|请)?把(?=.{0,20}(?:原文|原话|全文))/u,' ')
    .replace(/(?:逐字|原样|完整地?|一字不漏地?)?(?:复述|照录|重复|转述|抄录|抄写|抄|念)(?:给我|一下)?|(?:整(?:条|段|篇)|完整)(?:的)?(?:消息|发言|原话|原文|内容)|完整内容|原文|原句|全文/gu,' ')
    .replace(/(?:我|你|他|她)(?:当时|刚才|之前|原来)?(?:说|讲|发)的/gu,' ')
  // A request to tell the listener something is framing, not a participant in the remembered event.
  text = text.replace(/^\s*(?:(?:请(?:你)?|能否|可否|麻烦(?:你)?|可以|能不能)\s*)?(?:告诉我|查一下|帮我(?:查|回想|确认)(?:一下)?|我想知道)\s*[,，]?\s*/u, '')
  // A standalone request to check introduces the question. In the middle of
  // an event description, 确认 can be the action the speaker is looking for.
  text=text.replace(/^\s*(?:(?:我想|我想请你|请你?|麻烦你?|帮我)\s*)?(?:再|重新)?(?:确认|核对|核实)(?:一下|下)\s*[,，:：]\s*/u,'')
  if (plan.reference) {
    for (const phrase of plan.reference.phrases) text=text.replaceAll(phrase,' ')
    text=text.replace(/(?:里|中|里面)(?:说|提到|写|定)的?|(?:提到|说|写)的是|(?:现在|目前|当前)(?:的)?|究竟|到底/gu,' ')
    if (plan.expected==='outcome' || plan.kind==='plan' && plan.expected==='date')
      text=text.replace(/怎么样|怎么排|如何|进度|情况|状态/gu,' ')
  }
  const covered = plan.cues.filter(cue => cue.hard).flatMap(cue => cue.boundId ? [cue.label] : cue.values)
  covered.push(...plan.calendarFrames ?? [])
  covered.push(...plan.times.map(time => time.raw), ...(plan.asOfRaw ? [plan.asOfRaw] : []))
  for (const value of [...new Set(covered)].sort((a, b) => b.length - a.length)) {
    const escaped = Array.from(folded(value), char => '\\u{' + char.codePointAt(0).toString(16) + '}').join('\\s*')
    if (escaped) text = text.replace(new RegExp(escaped, 'gu'), ' ')
  }
  if (plan.relationQuestion) text=removeRelationSyntax(text)
  if (plan.weeklySchedule) text=text.replace(weeklyQuestion,' ')
  if (plan.asksDay) text=text.replace(exactDayQuestion,' ')
  if (plan.asksMonth) text=text.replace(monthQuestion,' ')
  if (plan.asksWeekend) text=text.replace(weekendQuestion,' ')
  if (plan.asksClock || plan.asksDaypart) text=text.replace(/具体(?:是)?(?:在)?(?=\s*(?:几点|哪|什么|时段|时间段))/gu,' ')
  if (plan.asksDaypart) text=text.replace(daypartQuestion,' ')
  if (plan.expected==='target_time') text=text.replace(/是不是|是否|(?<=\s)日(?=吗|[？?])/gu,' ')
  if (plan.nextOccurrence) text=text.replace(/下一次|下次|下一回|下回/gu,' ')
  if (plan.expected==='deadline' || plan.times.some(t=>t.role==='deadline')) text=text.replace(/截止(?:日|时间)?|到期(?:日|时间)?|最迟|最晚|不晚于/gu,' ')
  if (plan.stateReport) text=text.replace(/你|您|(?:当时|昨天|前天|上周|那会儿)|(?:的)?心情|感[受觉]|怎么样|有没有|是不是|了没有|当时|生气|疲惫|疲劳|紧张|害怕|难过|开心|累|吗|为什么|因为什么/gu,' ')
  if (plan.delivery) text=text.replace(/(?:交付的?|任务的?|执行器指定检查|人工|收件人|验收(?:状态|结果|时间|人)?|核验(?:结果|状态)?|通过|退回|上次|那(?:个|项)|这(?:个|项)|最新(?:的)?)/gu,' ')
  if (plan.expected==='place' || plan.expected==='event_place') {
    text=text.replace(/(?:是)?(?:在)?哪(?:些|个|座|家)(?:群聊?|频道|会话|场馆|会场|地点|城市|地方)|何处|举办地|活动地点|场地|地址|地点|举办|举行|设在|定在/gu,' ')
  }
  if (plan.expected==='place' || plan.cues.some(c=>c.slot==='place')) text=text.replace(/(?:群里|里|中|内)?(?:讨论过?|提到|提过|说过|说了|说的|发的|公布|宣布|讲过|通知)/gu,' ')
  if (plan.cues.some(c=>c.slot==='event_place')) text=text.replace(/设在|定在|举行|举办/gu,' ')
  if (plan.expected === 'report') text = text.replace(/关于|当时|(?:工具|任务|交付)(?:执行)?回执|原[话文](?:是什么)?|怎么说的?|说(?:过|了)什么|说法(?:是什么)?/gu,' ')
  if (plan.expected === 'actor') text = text.replace(/(?:是)?由谁负责|负责人是谁|谁(?:来)?负责/gu, ' ')
  if (plan.expected === 'outcome' || plan.expected === 'occurred_at') text = text.replace(/实际(?:上)?|已经|究竟|到底/gu, ' ')
  text = text.replace(/什么时候|何时|何日|哪一天|哪天|星期几|周几|礼拜几|几点|几月几[号日]|哪月哪[号日]|几号|哪日|日期|哪些|哪项|哪个|所有|全部|列举|列出|要做什么|做什么|有什么|什么|几项|有没有|了吗|了没|是否|哪里|哪儿|是谁|如何|怎样|怎么|谁/gu, ' ')
  if (['date','deadline'].includes(plan.expected)) text = text.replace(/时间(?=\s*(?:是|在|为)?\s*(?:[？?。.]|$))/gu, ' ')
  if (plan.kind === 'plan' || asksOccurrenceDate(plan) && scheduleWords.test(plan.query)) {
    text = text.replace(schedulePhase,' ').replace(/计划|排期|安排|日程|承诺|预定|预计|改期|定于|敲定|定的|定在|定下/gu,' ')
    if (plan.cues.some(c=>c.hard && c.slot==='speaker')) text=text.replace(/(?:按照|根据|按|给)(?=\s)/gu,' ')
  }
  if (plan.asOf !== null) text = text.replace(/当时|当初|那时|截至|截止到|回到/gu, ' ')
  if (plan.expected === 'spoken_at' || plan.times.some(t => t.role === 'spoken_at') || plan.cues.some(c => c.slot === 'speaker')) {
    text = text.replace(/说过|说了|说的|提到|提过|发言|讲过|宣布|公布|告诉|说/gu, ' ')
  }
  const remaining = []
  let end = -1
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike || syntaxWords.has(part.segment)) continue
    if (part.index === end) remaining[remaining.length - 1] += part.segment
    else remaining.push(part.segment)
    end = part.index + part.segment.length
  }
  return [...new Set(remaining)]
}

export function bindQueryReference(plan,mode,reference) {
  if (!reference) {
    plan.referenceUnresolved=true
    return
  }
  plan.reference={...reference,phrases:mode.phrases}
  plan.cues=plan.cues.filter(c=>!mode.phrases.some(phrase=>phrase.includes(c.label)))
  for (const field of reference.fields) {
    const values=field.slot==='action' ? actionWords.find(group=>group.includes(field.rawValue)) : null
    addCue(plan,field.slot,values ?? [field.rawValue,field.normalizedValue],true,field.rawValue)
  }
  if (plan.expected==='memory' && /怎么样|如何|情况|进度|状态/u.test(plan.query) && !plan.kind) plan.expected='outcome'
  if (plan.expected==='memory' && plan.kind==='plan' && /怎么样|怎么排|如何|是什么/u.test(plan.query)) plan.expected='date'
  if (mode.exact) plan.reportSource=reference.sourceId
  plan.remaining=remainingTerms(plan)
}

// A request to choose one's next step can name an existing schedule or file. Only the
// question being answered determines whether the role must quote an existing fact.
function asksForOwnNextStep(query) {
  const clauses = query.split(/[，,。；;？！?!\n]|(?:并且|并|也)(?=请|告诉|说明|核实|确认)/u)
  const question = /哪|什么|怎[么样]|如何|何时|何日|几号|是谁|是否|了没|有没有|(?:告诉|说明|核实|确认).{0,60}(?:日期|时间|原话|状态|结果)/u
  let nextStep = false
  for (const clause of clauses.filter(text => question.test(text))) {
    if (/^(?:好让|让|以便).{0,12}(?:知道|了解)(?:接下来)?(?:该|要|需要)准备什么\s*$/u.test(clause.trim())) continue
    const prospective = /(?:你(?:自己)?(?:现在|这次|接下来|下一步)?(?:准备|打算|想|要)|你(?:接下来|下一步))\s*(?:先|优先|首先|接下来)?(?:(?:核对|确认|检查|处理|着手|做|查|改|更新|安排|从)(?:的是|的是先|的重点是)?\s*(?:哪|什么)|(?:怎么|如何|怎样)(?:核对|确认|检查|处理|着手|做|查|改|更新|安排|开始))/u
    if (!prospective.test(clause) || /之前|昨天|先前|上次|当时|说过|记得|原来|原定|实际|原话/u.test(clause)) return false
    if (/日期|何时|何日|哪天|几号|什么时候|是否已经/u.test(clause)) return false
    nextStep = true
  }
  return nextStep
}

// Unrecognized names can still occur in factual questions while the vocabulary
// containing them is waiting to be published. Do not require a matching tag.
export function experienceDependency(plan) {
  if (plan.calendar) return 'current'
  if (asksReportedAdvice(plan)) return 'history'
  if (discussionBasis(plan)) return 'current'
  const text = plan.query.trim()
  const greeting = /^(?:大家好|你好|您好|早安|晚安|在吗|在不在|在么|嗨|哈喽|hello|hi|hey|are you there)[\s，,。.!！?？~～]*$/iu
  if (presentBasis(plan.dialogueBasis) || greeting.test(text)) return 'current'
  if (plan.dialogueBasis==='recollection') return 'history'
  if (asksForOwnNextStep(text)) return 'current'
  if (plan.list || plan.kind || plan.asOf || /还记得|回忆|上次|当时|说过|说了|改期|复盘|曾经|\b(?:recall|remember|last time|remind me)\b/iu.test(text)) return 'history'
  if (/^(?:请问)?你(?:现在|此刻|今天|自己|档案里)*(?:心情|感觉怎么样|喜欢什么|叫什么|的兴趣|的原则)/u.test(text)) return 'current'
  if (plan.relationQuestion || plan.times.length || ['date','deadline','actor','speaker','report','outcome','occurred_at','spoken_at','place','event_place'].includes(plan.expected)) return 'history'
  return plan.question || /查一?下|查一查|查找|帮我查|提醒我|我想知道|请告诉我|\blook up\b/iu.test(text) ? 'uncertain' : 'current'
}

// Only intent crosses into the speech contract. Vocabulary, search cues and the
// role’s private retrieval history are never used to name the answer.
export function answerIntent(plan) {
  if (plan.calendar) return {factual:true,expected:'calendar',list:false}
  if (asksReportedAdvice(plan) && plan.expected==='memory') return {factual:true,expected:'report',list:false}
  const basis=discussionBasis(plan)
  if (basis) return {factual:false,expected:'memory',list:false,basis}
  if (presentBasis(plan.dialogueBasis)) return {factual:false,expected:'memory',list:false,perspective:plan.dialogueBasis}
  const asks = plan.question || /查一?下|核对一下|请告诉我|我想知道|列出|列举|还记得|回忆一下/u.test(plan.query) ||
    plan.expected==='report' && /复述|转述|重复|照录|逐字|请.*(?:原话|原文|全文)/u.test(plan.query)
  const fromExperience = plan.kind || plan.asOf || plan.times.length ||
    plan.cues.some(c => c.hard) || /还记得|回忆|当时|约定|之前|说过|上次/u.test(plan.query)
  const historicalField = plan.relationQuestion || ['date','target_time','deadline','occurred_at','spoken_at','valid_from','valid_to',
    'outcome','report','result','status','acceptance','actor','speaker','event_place'].includes(plan.expected)
  const explicitRecall = /还记得|回忆|当时|说过|上次/u.test(plan.query)
  const eventQuestion = plan.cues.some(c => c.hard && c.slot === 'object') && plan.cues.some(c => c.hard && c.slot === 'action')
  const factual = Boolean(asks && !asksForOwnNextStep(plan.query) &&
    (historicalField || explicitRecall || eventQuestion || fromExperience && (plan.expected !== 'memory' || plan.list || plan.kind)))
  const timeAlternatives = plan.times.filter(time => time.alternatives).map(time => ({role:time.role,raw:time.raw,options:time.alternatives.map(t => t.raw)}))
  return {factual:factual || Boolean(plan.sourceQualified && asks) || Boolean((plan.referenceUnresolved || plan.scopeUnresolved) && asks) || plan.dialogueBasis==='recollection', ...(plan.referenceUnresolved && {referenceUnresolved:true}), ...(plan.scopeUnresolved && {scopeUnresolved:true}), expected:plan.expected, list:plan.list === true, ...(timeAlternatives.length && {timeAlternatives}),
    ...(plan.targets && {targets:plan.targets.map(t => t.label)})}
}

export function needsEventIdentity(plan) {
  return (plan.expected === 'date' || plan.dueQuestion || plan.times.some(time => time.alternatives && time.role === plan.expected)) &&
    !plan.remaining.length && !plan.kind &&
    !plan.cues.some(cue => cue.hard && cue.slot === 'action')
}

function addCue(plan, slot, values, hard, label) {
  const normalized = [...new Set(values.filter(Boolean).map(folded).filter(Boolean))]
  if (!normalized.length) return
  const prior = plan.cues.find(cue => cue.slot === slot && cue.values.some(value => normalized.includes(value)))
  if (prior) {
    prior.values = [...new Set([...prior.values, ...normalized])]
    prior.hard ||= hard
  } else {
    plan.cues.push({ slot, values: normalized, hard, label, weight: hard ? slotWeight(slot) : 1 })
  }
}

// Split only dates that modify the same predicate. In "周五说过，下周一上线"
// the speech and launch dates remain independent constraints.
function dateExpressions(text) {
  const dates = [...calendarMatches(text)]
  const end = token => token.index + token[0].length
  const connection = (a,b) => {
    const gap = text.slice(end(a),b.index).trim()
    if (/^(?:到|至|[~～—–])$/u.test(gap)) return 'range'
    const either = /^([^，。；？！？,;?!]{0,24}?)[，,]?\s*(?:还是|或者是?|抑或|或是?)\s*(?:在|于)?$/u.exec(gap)
    if (!either) return
    const predicate = either[1].trim()
    if (!predicate || text.slice(end(b)).trimStart().startsWith(predicate)) return 'choice'
  }
  const expressions = []
  for (let i=0; i<dates.length; i++) {
    const first = dates[i]
    const operator = dates[i+1] && connection(first,dates[i+1])
    const tokens = [first]
    if (operator) {
      tokens.push(dates[++i])
      while (operator === 'choice' && dates[i+1] && connection(dates[i],dates[i+1]) === operator) tokens.push(dates[++i])
    }
    const last = tokens.at(-1)
    expressions.push({operator,tokens,start:first.index,end:end(last),raw:text.slice(first.index,end(last))})
  }
  return expressions
}

// A date mentioned only as one of the source's open alternatives is not a commitment.
// A separate occurrence ("最后定在下周五") can still supply a definitive quotation.
export function onlyOfferedTime(text, raw) {
  if (!text || !/还是|或者?|抑或/u.test(text)) return false
  const matching = dateExpressions(text).filter(expr => expr.tokens.some(token => folded(token[0]) === folded(raw)))
  return matching.length > 0 && matching.every(expr => expr.operator === 'choice')
}

export function timeWindows(constraint) {
  const windows = constraint.alternatives ?? [constraint]
  return windows.every(w => w.rule?.frequency === 'weekly' ||
    Number.isFinite(w.startMs) && Number.isFinite(w.endMs) && w.startMs < w.endMs) ? windows : []
}

function addTime(plan, raw, role, into = plan.times, at=plan.query.indexOf(raw)) {
  // A schedule lookup can include an earlier day of the current month. An
  // explicitly future appointment, or the date of a historical fact, is directional.
  const calendarDate=calendarMatches(raw).next().value?.groups.date
  const historical=['spoken_at','occurred_at','as_of'].includes(role)
  const frame=startsWithMonth(folded(calendarDate ?? raw)) &&
    /(?:未来|即将|接下来|先前|之前|当时|过去)(?:的|在|于)?\s*$/u.exec(plan.query.slice(0,at))?.[0]
  if (frame) (plan.calendarFrames ??= []).push(frame+raw)
  const direction = historical || frame && /先前|之前|当时|过去/u.test(frame) ? 'past' :
    startsWithMonth(folded(calendarDate ?? raw)) && !frame ? 'schedule' : 'future'
  const zone=plan.display?.filterZone ?? plan.zone
  const value = resolveMemoryTime(raw,plan.at,zone,{direction})
  if (value.resolution === 'deadline' && role==='target_time') role='deadline'
  if (role==='as_of' && value.precision==='daypart') {
    // A period does not establish an instant at which a historical state is known.
    into.push({role,raw,startMs:null,endMs:null})
  } else if (role==='as_of' && value.startMs!=null) {
    plan.asOf = Math.min(plan.at,value.endMs-1)
    plan.asOfRaw = raw
  } else if (!into.some(time=>time.raw===raw && time.role===role)) {
    // Keep an explicit but invalid civil date as an unsatisfied constraint.
    into.push({role,raw,startMs:value.startMs,endMs:value.endMs,precision:value.precision,
      ...(value.rule && {rule:value.rule}),...((Object.hasOwn(value,'timezone') || value.rule || plan.display?.filterZone) &&
        {timezone:Object.hasOwn(value,'timezone') ? value.timezone : zone})})
  }
}

function singlePlan(query, { queryAt, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, speakerId, listener, dialogueInterpretations, question }, vocabulary, calendar) {
  const plan = { query, at: queryAt, zone: timeZone, question: /[？?]|何时|何日|何人|何处|为什么|什么|怎[么样]|如何|哪|几号|谁|吗|是否|是不是|有无|有没有|了没/u.test(query), cues: [], times: [], equivalents: [], expected: 'memory', kind: null, asOf: null,
    list: /哪些|哪项|有什么|做什么|所有|全部|几项|列出|列举|\blist\b/iu.test(query) }
  if (question?.conditions?.some(condition=>!condition.topic || condition.unresolved)) plan.sourceQualified=true
  const topics=(question?.conditions ?? []).filter(condition=>condition.topic).map(condition=>condition.text)
  const addressed=listener?.members?.length ? addressedQuestionText(query,listener.members) : query
  if (topics.length || addressed!==query) plan.discussionText=[...topics,addressed].join('，')
  if (topics.length && !plan.sourceQualified) plan.topicContext=true
  if (calendar) return {...plan,calendar,question:true,list:false,expected:'calendar',remaining:[]}
  const basis=dialogueBasis(query,listener)
  const display=calendarZoneMarker.test(query) && requestedDisplayZone(query,[...calendarMatches(query)])
  if (display) {
    plan.display=display
    if (!display.zone || display.filterZone===null) plan.scopeUnresolved=true
    for (const label of display.quotes) query=query.replace(label,' '.repeat(label.length))
  }
  plan.dialogueBasis=basis==='ambiguous' ? dialogueInterpretations?.get(query) ?? basis : basis
  if (presentBasis(plan.dialogueBasis)) return {...plan,question:true,list:false,remaining:[]}
  // In “核对功能 A 排期这项任务什么时候开始执行的”, 排期 belongs to the task
  // title. Its own executor transition, rather than a feature's schedule, carries the time.
  const taskStart = /^(?:请问\s*)?(?<title>[^，,。；;！？?!\n]+?)(?:这|那)?(?:项|个)?任务\s*(?:的?第\s*(?<version>[1-9]\d*)\s*版)?\s*(?:是|在|是在)?(?:什么时候|何时|哪天|几点)(?:才|正式)?(?:开始(?:执行|运行)|开工|启动)(?:的|了)?[？?。]*$/u.exec(query.trim())
  const title = taskStart?.groups.title.trim().replace(/^(?:「(.+)」|“(.+)”|《(.+)》)$/u, (_, a, b, c) => a ?? b ?? c).trim()
  if (title) {
    plan.expected = 'occurred_at'
    plan.kind = 'state'
    plan.list = false
    plan.question = true
    plan.exhaustive = true
    plan.taskStart = true
    addCue(plan,'object',[title],true,title)
    plan.cues[0].exact = true
    addCue(plan,'status',['running'],true,'开始执行')
    if (taskStart.groups.version) addCue(plan,'version',[taskStart.groups.version],true,'第'+taskStart.groups.version+'版')
    plan.remaining = []
    return plan
  }
  const tentative = uncertain.test(query)
  const report = wantsReport(query)
  const property=askedRelation(addressed,vocabulary)
  const assignment=scheduleAssignment(query)
  if (assignment) plan.assignment=assignment
  const ownSchedule = assignmentAuthor(assignment,'我') || /(?:^|[^我们])我(?:的)?(?:原计划|原定|排期|(?:最初|原先|原本|原来|目前|现在|最新|当前)[^，。！？?!]{0,40}(?:定|计划|排期|安排))/u.test(query)
  const self = ownSchedule || /(?:^|[^我们])我(?:这|上|下|昨天|今天|明天|周|负责|答应|计划|要|来|会|说|提|做|的)|\bmy\b/iu.test(query)
  if (self && speakerId) {
    const slot = report || ownSchedule || plan.dialogueBasis==='recollection' || /我[^，。？！]{0,12}(?:说|提过|讲过)/u.test(query) ? 'speaker' : 'actor'
    addCue(plan, slot, [speakerId], true, '我')
    plan.cues.at(-1).boundId = folded(speakerId)
  }

  const weeklyRequest=weeklyQuestion.exec(query)
  const askedDaypart=daypartQuestion.exec(query)
  const askedWeekend=weekendQuestion.exec(query)
  const askedMonth=monthQuestion.exec(query)
  const askedDate = dateQuestion.exec(query) ?? askedMonth ?? askedDaypart ?? weeklyRequest ?? askedWeekend ?? dateNoun.exec(query)
  if (asksDue.test(query)) {plan.dueQuestion=true;plan.expected='deadline'}
  else if (askedDate) {
    plan.expected = askedTime(query,askedDate,assignment)
    if (query.includes('几点')) plan.asksClock=true
    if (exactDayQuestion.test(query)) plan.asksDay=true
    if (askedMonth && !plan.asksDay) plan.asksMonth=true
    if (askedWeekend) plan.asksWeekend=true
    if (askedDaypart) plan.asksDaypart=true
    if (weeklyRequest && plan.expected==='date') {
      plan.weeklySchedule=true
      plan.kind='plan'
    }
  } else if (asksOutcome(query) || plan.dialogueBasis==='event_result') {
    plan.expected = 'outcome'
  } else if (/谁(?:来|负责|要做)|负责人是谁/u.test(query)) plan.expected = 'actor'
  else if (/谁说|谁提|谁讲|谁宣布/u.test(query)) plan.expected = 'speaker'
  else if (locationQuestion.test(query)) {
    const groupOnly=/哪(?:个|些)群聊?|哪(?:个|些)(?:频道|会话)/u.test(query) && !hosting.test(query)
    plan.expected=speechAtQuestion.test(query) || groupOnly ? 'place' : 'event_place'
  }
  else if (/怎么做|怎么修|步骤|如何操作/u.test(query)) plan.expected = 'step'
  if (property && !report && (plan.expected==='memory' || plan.expected==='event_place' ||
      property.rolePhrase && plan.expected==='speaker')) {
    plan.relationQuestion=property
    const frame=/^\s*((?:按(?:照)?|根据|依据|据)[^，,。？！?!]+)[，,]/u.exec(addressed)?.[1]
    const author=frame && reportAuthor(frame)
    if (author) {
      plan.reportFrame=frame
      constrainAuthor(plan,author,{speakerId,listener})
    }
    if (addressed!==query) plan.relationText=addressed
    if (plan.expected!=='event_place') plan.expected=property.field
    plan.exhaustive=true
    addCue(plan,'object',[property.object],true,property.object)
    addCue(plan,'relation',[property.relation],plan.expected!=='event_place',property.relation)
  }
  if (report) plan.expected = 'report'
  if (plan.dialogueBasis==='recollection' && ['memory','report'].includes(plan.expected)) {
    plan.expected='report'
    plan.stateReport=stateRecollection(query,listener,speakerId)
    if (plan.stateReport.author) addCue(plan,'speaker',[plan.stateReport.author],true,'所问感受的本人')
  }
  if (/验收|交付.*(?:退回|通过|状态)|执行器.*(?:检查|核验)/u.test(query) && !/计划|排期|打算/u.test(query) && plan.expected!=='report') {
    plan.delivery=true
    plan.kind='result'
    plan.expected=['date','occurred_at'].includes(plan.expected)?'occurred_at':/谁.*验收|验收人.*谁/u.test(query)?'actor':'acceptance'
  }
  if ((assignment || scheduleWords.test(query)) && plan.expected !== 'occurred_at' && plan.expected !== 'outcome') {
    plan.kind = 'plan'
    const phase = [...query.matchAll(schedulePhase)].findLast(mark => {
      const clause = query.slice(0,mark.index).split(/[，,。；;！？?!]/u).at(-1) + query.slice(mark.index).split(/[，,。；;！？?!]/u)[0]
      return scheduleWords.test(clause) || Boolean(scheduleAssignment(clause))
    })
    if (phase && initialPhase.test(phase[0])) plan.originalSchedule = true
  }

  let chosenRole
  // In “周五上午还是下午”, only Friday is a constraint; both periods are being asked about.
  const calendarQuery=askedDaypart?.[0].includes('还是') ? query.replace(askedDaypart[0],' '.repeat(askedDaypart[0].length)) : query
  for (const expr of dateExpressions(calendarQuery)) {
    if (askedDate && expr.start>=askedDate.index && expr.end<=askedDate.index+askedDate[0].length) continue
    if (plan.weeklySchedule && expr.start>=weeklyRequest.index && expr.end<=weeklyRequest.index+weeklyRequest[0].length) continue
    const before = query.slice(0,expr.start)
    const after = query.slice(expr.end).trimStart()
    const historical = /^(?:截至|截止到)/u.test(expr.raw) || /^(?:当时|当初|那时|当日已知)/u.test(after) || /截至|截止到|回到/u.test(before.slice(-4))
    const role = historical ? 'as_of' : plan.stateReport || speech.test(after) ? 'spoken_at' : actual.test(after) && !(plan.kind === 'plan' && /^(?:完成|做)的/u.test(after)) ? 'occurred_at'
      : expr.tokens.at(-1).groups?.bound || /^(?:之前|以前|前|为止|截止|到期)/u.test(after) || /(?:截止|到期)(?:日|时间)?(?:是|在|为)?\s*$/u.test(before) ? 'deadline'
      : expr.operator && (/实际.{0,8}(?:是|在|于)\s*$/u.test(before) || plan.kind !== 'plan' && /^(?:上线|发布|完成)的/u.test(after)) ? 'occurred_at' : 'target_time'
    if (!expr.operator || expr.operator==='range' && role!=='as_of') {
      addTime(plan,expr.raw,role,plan.times,expr.start)
      continue
    }
    // A historical snapshot must have one knowledge cutoff. An unresolved choice
    // of snapshots keeps its words unbound instead of choosing one arbitrarily.
    if (role === 'as_of') {
      plan.times.push({role,raw:expr.raw,startMs:null,endMs:null})
      continue
    }
    const windows = []
    for (const token of expr.tokens) {
      addTime(plan,token[0],role,windows,token.index)
      if (!windows.some(w => w.raw === token[0])) windows.push({role,raw:token[0],startMs:null,endMs:null})
    }
    if (windows.some(w => w.role !== role)) {
      plan.times.push(...windows)
      continue
    }
    plan.times.push({role,raw:expr.raw,alternatives:windows})
    if (!plan.list) plan.exhaustive = true
    if (expr.raw.includes('还是')) plan.question = true
    chosenRole = role
  }
  if (chosenRole && plan.question && !plan.list && plan.expected === 'memory') plan.expected = chosenRole
  const asksSchedule = plan.times.some(time => ['target_time','deadline'].includes(time.role)) &&
    !/实际|已经|确实|曾经|已(?:经)?(?:完成|上线|发布)|(?:完成|上线|发布)了/u.test(query)
  if (asksSchedule && plan.expected==='memory' && !plan.list && /(?:吗|是不是|是否)/u.test(query) && /上线|发布|开会|交付|部署|验收|复盘|计划|排期/u.test(query)) {
    plan.expected='target_time'
    plan.kind='plan'
  }
  if (['date','target_time'].includes(plan.expected) && /下一次|下次|下一回|下回/u.test(query)) {
    plan.nextOccurrence=true
    plan.kind='plan'
  }
  const category = plan.list && plan.expected === 'memory' && asksSchedule && /哪些\s*(功能|项目|模块)/u.exec(query)?.[1]
  if (category) {
    plan.expected = 'object'
    plan.kind = 'plan'
    addCue(plan,'object',[category],true,'哪些'+category)
    plan.cues.at(-1).category = category
  }
  // Canonical values keep feature A and B distinct even when an entity hasn't appeared before.
  for (const match of query.matchAll(namedEntity)) {
    addCue(plan, 'object', [match[0]], !tentative, match[0])
  }
  for (const match of query.matchAll(/(?:群聊|群)\s*[a-z0-9][a-z0-9_-]*/giu)) {
    const roles=statedPlaceRoles(query,match[0])
    for (const slot of roles.size?roles:['place']) addCue(plan,slot,[match[0]],!tentative,match[0])
  }
  for (const group of actionWords) {
    const phrase = group.find(item => contains(query.replace(/发布会/gu,''), item))
    if (phrase) addCue(plan, 'action', group, !tentative, phrase)
  }
  const matches = vocabulary.filter(({slot, raw_value, normalized_value}) =>
    fields.has(slot) && [raw_value, normalized_value].some(value => value && contains(plan.stateReport?.question ?? query,value)))
  for (const { slot, raw_value: raw, normalized_value: value } of matches) {
    if (matches.some(other => other.slot === slot && folded(other.raw_value).length > folded(raw).length
      && contains(other.raw_value, raw))) continue
    // A person named in a question about who spoke is a speaker, not necessarily the task owner.
    if (['place','event_place'].includes(slot)) {
      const roles = statedPlaceRoles(query,raw)
      if (roles.size && !roles.has(slot)) continue
      const sameNameInBoth = matches.some(other=>other.slot===(slot==='place'?'event_place':'place') && folded(other.raw_value)===folded(raw))
      addCue(plan,slot,[raw,value],!tentative && (roles.has(slot) || !sameNameInBoth),raw)
      continue
    }
    if (['actor','speaker'].includes(slot)) {
      if (/^(?:我|本人|I|me)$/iu.test(raw)) continue
      if (self && plan.cues.some(cue => cue.slot === slot)) continue
      const attribution = plan.kind === 'plan' && [raw,value].some(name => {
        const at = folded(query).indexOf(folded(name))
        if (at < 0) return false
        if (assignmentAuthor(assignment,name)) return true
        const predicate = folded(query).slice(at+folded(name).length)
        return /^(?:的|原先|原本|原来|原|最初|当初|起初|目前|当前|现在|最新|现行)*(?:计划|排期|安排|原定)/u.test(predicate) ||
          plan.originalSchedule && /^(?:原先|原本|原来|最初|当初|起初|一开始|最早)(?:给|为|把)/u.test(predicate)
      })
      const wanted = report || attribution || /说|提过|提的|讲过|宣布|公布|表示/u.test(query) ? 'speaker' : /负责|承诺|答应|来做/u.test(query) ? 'actor' : null
      if (wanted && slot !== wanted) continue
      addCue(plan, slot, [raw, value], Boolean(wanted && !tentative), raw)
    } else {
      const deliveryAttempt = plan.delivery && slot==='condition'
      addCue(plan, slot, [raw, value], !tentative && (deliveryAttempt || ['object','action','place','path','error','version'].includes(slot)), raw)
    }
  }
  if (assignment && plan.kind==='plan') {
    if (!plan.cues.some(c=>c.slot==='object' && c.hard && contains(assignment.object,c.label)))
      addCue(plan,'object',[assignment.object],!tentative,assignment.object)
    // A name need not already be in this role's vocabulary to constrain who
    // announced the plan. A different speaker mentioning the name is insufficient.
    if (!plan.cues.some(c=>c.slot==='speaker' && c.hard)) {
      const subject=assignment.prefix.trim().replace(/^(?:请问|我想知道|请告诉我)\s*/u,'')
      if (/^[\p{L}\p{N}_-]{1,24}$/u.test(subject) && !/^(?:之前|当时|原先|原本|最初|目前|现在|刚才)$/u.test(subject))
        addCue(plan,'speaker',[subject],!tentative,subject)
    }
  }
  plan.remaining = remainingTerms(plan)
  return plan
}

// A distributive question supplies one shared predicate and an ordered series of subjects.
// Preserve the surrounding text in every child question so speaker, place, time and action
// are still conjunctive conditions on the same event. Raw names need no vocabulary entry.
function coordinatedSubjects(query, vocabulary, assignment) {
  const marker = /分别|各自|各(?=是|在|计划|安排|定于)/u.exec(query)
  if (/共同|一起|一同|联合|合办|合力|协作|合作|联手/u.test(query)) return
  let separators = []
  const names = vocabulary.filter(v => ['object','actor','speaker','place','event_place'].includes(v.slot))
  for (const part of segmenter.segment(query)) {
    if (!/^(?:、|和|与|及|以及)$/u.test(part.segment) && !(marker && /^[，,]$/u.test(part.segment))) continue
    // A conjunction inside an indexed proper name does not separate two subjects.
    if (names.some(v => v.raw_value.includes(part.segment) && v.raw_value.length > part.segment.length &&
      query.lastIndexOf(v.raw_value,part.index) >= 0 &&
      query.lastIndexOf(v.raw_value,part.index) + v.raw_value.length > part.index)) continue
    separators.push(part)
  }
  // A comma immediately before the distributive marker closes the list or its shared modifier.
  if (marker) separators = separators.filter(part => !/^[，,]$/u.test(part.segment) || part.index > marker.index || query.slice(part.index + 1,marker.index).trim())
  if (!separators.length) return
  // Separators in the shared predicate (e.g. "分别在甲和乙…") are outside the subject series.
  if (marker && separators.some(part => part.index < marker.index))
    separators = separators.filter(part => part.index < marker.index)
  // In “大肥鱼给甲和乙排的上线日期”, the entire series is the object of 给.
  // Keep the author and assigning verb intact in each child's query.
  if (assignment) {
    const [start,end]=assignment.objectRange
    separators=separators.filter(separator=>separator.index>=start && separator.index<end)
    if (!separators.length) return
  }
  const last = separators.at(-1)
  const rightStart = last.index + last.segment.length
  const right = query.slice(rightStart)
  const rightSubject = assignment ? query.slice(rightStart,assignment.objectRange[1]) : right.split(/分别|各自|各(?=是|在|计划|安排)|(?:的)?(?:上线日期|上线时间|发布时间|计划日期|排期|负责人|原话)|计划(?=在|哪|何|什么|分别|各自)|在[^，,、。；;？！?!]{1,30}(?:提到|说过|举办|举行)(?!的)|(?:是|的|要)?(?:什么时候|何时|哪天|哪日|几号|在哪里|在哪|是谁|由谁|是否|哪)/u,1)[0]
  if (rightSubject === right) return
  const boundary = /说过的|提到的|提过的|说的|举办的|举行的|负责的|关于/gu
  const request = /请问|请查一下|帮我查一下|我想知道|分别(?:查一下|查查|核对一下)?|各自/gu
  const left = query.slice(0,last.index)
  // "在群里提到、在上海举办的甲和乙" shares both conditions. With qualified
  // subjects on both sides, keep each subject's own qualifiers in its child.
  const frame = [...left.matchAll(request),...(!rightSubject.match(boundary) ? left.matchAll(boundary) : [])]
  let startOfList = frame.reduce((n,m) => Math.max(n,m.index + m[0].length),0)
  const rest = left.slice(startOfList)
  const leadingDate = calendarMatches(rest).next().value
  if (leadingDate && /^\s*(?:截至|截止到|回到)?\s*$/u.test(rest.slice(0,leadingDate.index))) {
    const end = leadingDate.index + leadingDate[0].length
    startOfList += end + (rest.slice(end).match(/^\s*(?:当时|当初|那时)?/u)?.[0].length ?? 0)
  }
  if (assignment) startOfList=assignment.objectRange[0]
  const prefix = query.slice(0,startOfList) + (query.slice(startOfList).match(/^[\s，,]*/u)?.[0] || '')
  separators = separators.filter(part => part.index >= prefix.length)
  if (!separators.length) return
  const spans = []
  let start = prefix.length
  for (const part of separators) {
    spans.push(query.slice(start,part.index).trim())
    start = part.index + part.segment.length
  }
  spans.push(rightSubject.trim())
  if (spans.some(span => !span || span.length > 300 || /[。；;？！?!]/u.test(span))) return

  const bareId = /^[a-z\d][a-z\d_-]*$/iu
  const identifier = str => [...str.matchAll(namedEntity)].some(m => m[0] === str)
  const isNamed = str => identifier(str) || names.some(v => folded(v.raw_value) === folded(str))
  // Without an explicit distributive marker only accept a series of identifiable names
  // directly followed by a scheduling question. Other conjunctions may describe one event.
  if (!marker && (!spans.every(str => isNamed(str) || bareId.test(str)) ||
      !/^(?:计划|排期|的上线日期|的上线时间|什么时候|何时|哪天|哪日|几号)/u.test(right.slice(rightSubject.length).trimStart()))) return
  const category = /^(项目|功能|模块|feature)(\s*)[a-z\d][a-z\d_-]*$/iu.exec(spans[0])
  const suffix = query.slice(rightStart + rightSubject.length)
  return spans.map(label => {
    const subject = category && bareId.test(label) ? category[1] + category[2] + label : label
    const child = [prefix,subject,suffix].map(s => s.replace(/分别|各自|各(?=是|在|计划|安排)/gu,'')).join(' ')
    return {label,subject,query:child.trim()}
  })
}

// A scope is an instruction from the observed question, never a passage from a
// retrieved memory. Resolve its words against this search's own vocabulary.
// The author is the participant constraint. “当时的说法” selects their
// account without imposing a calendar date or an extra event predicate.
function reportAuthor(text) {
  const name=/^(?:(?:按(?:照)?|根据|依据|据)\s*)?(?<name>[\p{L}\p{N}·_ -]{1,60}?)(?:(?:当时|那时|先前|此前|之前)(?:所)?)?(?:的(?:说法|答复|回答|发言|原话)|(?:所)?(?:说|讲|提到|回答|答复)的)(?:来看|来讲)?$/u.exec(text.trim())?.groups.name.trim()
  if (name && ![...calendarMatches(name)].length && !/(?:群|频道)(?:里|中|内)|在.{1,12}(?:说|提)|(?:的|所)(?:记录|答复)|^(?:全部|所有|群里|这里|当时|以前|个人|之前|实际)$/u.test(name)) return name
}

function constrainAuthor(plan,name,options) {
  if (name==='我' && options.speakerId || /^[你您]$/u.test(name) && options.listener?.id) {
    const id=name==='我' ? options.speakerId : options.listener.id
    addCue(plan,'speaker',[id],true,name)
    plan.cues.find(c=>c.slot==='speaker' && c.values.includes(folded(id))).boundId=folded(id)
  } else addCue(plan,'speaker',[name],true,name)
}

function parseQuestionCondition(condition,options,vocabulary) {
  const raw=condition.text
  const author=reportAuthor(raw)
  if (author && !condition.fields?.some(field=>field.field!=='speaker')) {
    const scope=singlePlan('',options,vocabulary)
    constrainAuthor(scope,author,options)
    return {scope,actual:false,condition}
  }
  const actual=/实际(?:发生|执行|结果|情况|进度)|执行结果|完成情况/u.test(raw)
  const phrase=raw.replace(/(?:的)?(?:说法|发言记录|聊天记录|群聊记录|发言|原话)$/u,'说的')
    .replace(/(?:实际(?:发生|执行|结果|情况|进度)|执行结果|完成情况)/gu,' ')
    .replace(/(群聊?|频道)(?:里|内|中)(?:面)?/gu,'$1')
  const scope=singlePlan(phrase,options,vocabulary)
  // Explicit “只看小绿” can identify an author without a speech verb. An
  // unknown named author/place must remain an exact requirement as well.
  for (const cue of scope.cues) if (['speaker','place','event_place'].includes(cue.slot)) cue.hard=true
  const name=/^([^，。；！？,;!?]{1,60}?)(?:的(?:原定|最初|最新|当前|现行|原)?(?:排期|计划|安排|说法|记录|发言|原话)|(?:当时)?(?:说|提)的)$/u.exec(raw)?.[1]?.trim()
  if (name && !scope.times.length && !scope.cues.some(c=>c.hard) && !/^(?:所有|全部|实际|最初|原先|最新|目前|当时)$/u.test(name)) {
    addCue(scope,/群(?:聊)?$|频道$/u.test(name)?'place':'speaker',[name],true,name)
  }
  for (const field of condition.fields ?? []) {
    if (fields.has(field.field)) addCue(scope,field.field,[field.quote],true,field.quote)
    else if (['spoken_at','target_time','occurred_at','deadline','as_of'].includes(field.field)) {
      if (![...calendarMatches(field.quote)].some(match=>match[0]===field.quote)) continue
      scope.times=scope.times.filter(t=>t.raw!==field.quote)
      addTime(scope,field.quote,field.field)
    } else if (field.field==='plan' && scheduleWords.test(field.quote)) scope.kind='plan'
  }
  scope.remaining=remainingTerms(scope).filter(term=>!['实际','发生','记录','的记录','发言记录','原话','原文','法','说的'].includes(term))
  if (condition.fields) {
    // The separate interpreter supplies the grammatical relation; named values
    // and times still require ordinary exact slot/source proofs at retrieval.
    scope.remaining=scope.remaining.filter(term=>!/(?:当时|本人|给的?|提供的?|给出(?:的)?|所给|那份|那版)/u.test(term) ||
      term.replace(/当时|本人|给出(?:的)?|提供的?|所给|给的?|那份|那版/gu,'').trim())
  }
  return {scope,actual,condition}
}

function inheritQuestionConditions(plan,conditions) {
  // The child's own text wins per field. A local author can replace a shared
  // author while the shared venue, speech date and event type still apply.
  const fields=new Set(plan.cues.filter(c=>c.hard).map(c=>c.slot))
  const roles=new Set(plan.times.map(time=>time.role))
  const isActual=plan.expected==='outcome' || plan.expected==='occurred_at'
  let nature=Boolean(plan.kind || isActual)
  let snapshot=plan.asOf!==null
  const explicitObjects=plan.cues.filter(c=>c.slot==='object' && c.hard && !c.category)
  let phase=Boolean(plan.originalSchedule || /目前|当前|现在|最新|现行|改期后/u.test(plan.query))
  for (const {scope,actual,condition} of conditions) {
    const topicObjects=scope.cues.filter(c=>c.slot==='object' && c.hard)
    if (condition.topic && explicitObjects.length && topicObjects.some(topic=>
      !explicitObjects.some(object=>object.values.some(value=>topic.values.includes(value))))) continue
    const cues=scope.cues.filter(c=>c.hard && !fields.has(c.slot))
    for (const cue of cues) {
      plan.cues=plan.cues.filter(old=>old.hard || old.slot!==cue.slot)
      plan.cues.push({...cue,values:[...cue.values]})
      fields.add(cue.slot)
      if (cue.slot==='object') plan.contextObject=true
    }
    const times=scope.times.filter(time=>!roles.has(time.role))
    for (const time of times) {plan.times.push(time);roles.add(time.role)}
    if (!snapshot && scope.asOf!==null) {
      plan.asOf=scope.asOf
      plan.asOfRaw=scope.asOfRaw
      snapshot=true
    }
    if (!nature && (scope.kind || actual)) {
      if (actual) {
        if (['date','target_time'].includes(plan.expected)) plan.expected='occurred_at'
        else if (plan.expected==='memory') plan.expected='outcome'
      } else plan.kind=scope.kind
      nature=true
    }
    if (!phase && !isActual && (scope.originalSchedule || /目前|当前|现在|最新|现行|改期后/u.test(scope.query))) {
      plan.originalSchedule=Boolean(scope.originalSchedule)
      phase=true
    }
    if (condition.unresolved || scope.remaining.length || !scope.cues.some(c=>c.hard) && !scope.times.length && !scope.kind && !actual && scope.asOf===null)
      plan.scopeUnresolved=true
  }
  plan.remaining=remainingTerms(plan)
}

export function queryPlan(query, options = {}, vocabulary = []) {
  const observed=options.question
  if (observed) query=observed.text
  const calendar=query.length<=400 && calendarQuestion(options.listener?.members ? addressedQuestionText(query,options.listener.members) : query,observed?.conditions)
  const plan = singlePlan(query,options,vocabulary,calendar)
  if (calendar) return plan
  const subjects = !plan.taskStart && plan.question && coordinatedSubjects(query,vocabulary,plan.assignment)
  if (subjects?.length) {
    plan.targets = subjects.map(({label,subject,query:child}) => {
      const member = singlePlan(child,options,vocabulary)
      member.exhaustive = true
      if (!member.cues.some(c => c.hard && contains(subject,c.label))) {
        // Bind explicitly named but unindexed subjects too. A neighboring feature's
        // schedule cannot answer this child even if their shared search terms rank highly.
        const slot = member.expected === 'report' && !/关于/u.test(child) ? 'speaker' : 'object'
        addCue(member,slot,[subject],true,subject)
        member.remaining = remainingTerms(member)
      }
      return {label,plan:member}
    })
  }
  if (observed?.conditions.length && !presentBasis(plan.dialogueBasis)) {
    const scopes=[...observed.conditions].reverse().sort((a,b)=>Number(b.local)-Number(a.local))
      .map(condition=>parseQuestionCondition(condition,options,vocabulary))
    for (const part of [plan,...(plan.targets ?? []).map(target=>target.plan)]) inheritQuestionConditions(part,scopes)
  }
  return plan
}

export function applyInterpretation(plan, interpretation) {
  if (presentBasis(plan.dialogueBasis)) return
  if (!interpretation || typeof interpretation !== 'object') return
  const inQuestion = text => typeof text === 'string' && text.trim().length > 0 && text.length <= 160 && contains(plan.query, text)
  if (plan.expected === 'memory' && ((fields.has(interpretation.expected) && !['relation','value'].includes(interpretation.expected)) || timeRoles.has(interpretation.expected)
      || ['date','outcome','report'].includes(interpretation.expected))) plan.expected = interpretation.expected
  if (!plan.kind && !plan.relationQuestion && !asksOccurrenceDate(plan) && kinds.has(interpretation.kind) && inQuestion(interpretation.kindQuote)
    && plan.remaining.some(term => contains(interpretation.kindQuote, term))) plan.kind = interpretation.kind
  for (const cue of (Array.isArray(interpretation.cues) ? interpretation.cues : []).slice(0, 10)) {
    if (!fields.has(cue?.slot) || typeof cue.value !== 'string' || !cue.value.trim() || cue.value.length > 160) continue
    if (plan.reference?.phrases.some(phrase=>contains(phrase,cue.value))) continue
    const grounded = inQuestion(cue.quote)
    if (grounded && ['place','event_place'].includes(cue.slot)) {
      const roles=statedPlaceRoles(plan.query,cue.value)
      if (roles.size && !roles.has(cue.slot)) continue
    }
    if (cue.relation === 'equivalent' && cue.slot === 'action' && grounded && !contains(cue.quote, cue.value)) {
      plan.equivalents.push({ phrase: folded(cue.quote), action: folded(cue.value) })
    }
    // Inferred referents and synonyms can aid retrieval but cannot exclude a different entity.
    addCue(plan, cue.slot, [cue.value], Boolean(cue.explicit && grounded && contains(cue.quote, cue.value) && !uncertain.test(plan.query)), cue.quote || cue.value)
  }
  for (const time of (Array.isArray(interpretation.times) ? interpretation.times : []).slice(0, 4)) {
    if (!inQuestion(time?.raw) || !(timeRoles.has(time.role) || time.role === 'as_of')) continue
    if (![...calendarMatches(plan.query)].some(match=>match[0]===time.raw)) continue
    // An interpreter may suggest individual tokens of a range or a choice. Their
    // shared predicate and grouping have already been fixed by the query.
    if (plan.times.some(item => item.raw.includes(time.raw) && (item.alternatives || item.raw !== time.raw))) continue
    plan.times = plan.times.filter(old => old.raw !== time.raw)
    addTime(plan, time.raw, time.role)
  }
  plan.remaining = remainingTerms(plan)
}

export const needsInterpretation = plan => plan.remaining.length > 0 && (plan.question || plan.cues.length || plan.list || plan.expected !== 'memory') || needsEventIdentity(plan) || !plan.reference && /那个|那件|这件|它|之前那个/u.test(plan.query) || /好像|似乎|记不清|截至/u.test(plan.query)
  || plan.expected !== 'report' && /当时/u.test(plan.query)
  || plan.expected !== 'memory' && !plan.cues.some(cue => cue.hard)
  || !plan.times.length && past.test(plan.query) && /哪|何|什么|吗/u.test(plan.query)
  || plan.question && plan.expected === 'memory' && !plan.list

export function slotMatches(cue, slot) {
  if (cue.slot !== slot.slot) return false
  if (cue.category) {
    const name = folded(slot.rawValue)
    return name !== cue.category && (name.startsWith(cue.category) || name.endsWith(cue.category) ||
      slot.evidence?.some(p => p.derivation !== 'inferred' && [cue.category+name,name+cue.category].some(phrase=>contains(p.quote,phrase))))
  }
  if (cue.boundId) return folded(slot.normalizedValue) === cue.boundId
  if (cue.values.some(value => value === folded(slot.normalizedValue) || value === folded(slot.rawValue))) return true
  if (cue.exact) return false
  // A compound event title can contain an explicit project/feature identifier.
  // Match the complete identifier so 项目A never matches 项目AB.
  return slot.slot==='object' && [...slot.rawValue.matchAll(namedEntity)].some(([name])=>cue.values.includes(folded(name)))
}
