// These are questions a speaker can answer without claiming to have witnessed
// an event. The field being requested (a date, place, person, etc.) is separate.
const anchored=/上次|上回|当初|当时|先前|之前|此前|前面|前文|方才|刚才|昨天|昨日|记得|记忆|回忆|曾经|过往|原来(?:的|定)|原定|原计划|原排期|原安排|既定|已(?:经)?(?:定|约|确定|敲定|安排|排好|说好)|定好|约好|说好|约定|在.{0,12}(?:会上|群里|群中|对话中|聊天中)|依据|按照|以.{0,15}为准|根据.{0,25}(?:说|讲|记录|消息|安排|计划|发言|聊天)|说过|提过|讲过|推荐过|建议过|(?:[她他]|对方|别人|你们?).{0,12}(?:说的|说了|提到|之前建议)|原话|原文|所引|引文|引用|[这那](?:条|段|句|份)(?:消息|话|记录|发言|安排|计划)|\b(?:remember|recall|previously|last time|agreed|promised|as planned|according to|you said|did you suggest)\b/iu
const thirdPartyView=/^[^，,：:。；;？?]{1,18}(?:建议|推荐|提议|觉得|认为|表示|说|提到|让)(?:过|的|了)?(?:咱|我|你|大伙|大家|何时|什么|几点|哪|该|应|要|在|[，,:：])/u
const attributed=text=>thirdPartyView.test(text.replace(/^(?:你知道|你记得|你了解|请告诉我)/u,'')) && !/^(?:[你您]|请(?:你|您)?|我想请[你您])/u.test(text.replace(/^(?:你知道|你记得|你了解|请告诉我)/u,'')) ||
  /(?:据|听)(?:说|.{1,12}说)|(?:曾说|说过|表示|提到)[，,:：]|(?:[他她]们?|对方|别人)(?:的)?(?:建议|推荐|看法|意见|提议)/u.test(text)
const retrospective=/最终|实际(?:上)?(?:何时|哪天|什么时候|几点|完成|发生)|验收|回执|截至|[完搞办交]成了|(?:发布|部署|上线|交付|执行)(?:了[吗没]|过|成功了)|\b(?:actually did|completed|was agreed|already|receipt)\b/iu
const local=/[我你您他她]|本人|咱们?|这次|此次|本次|那次|这件|那件|这个|那个|这里|那里|本群|群聊|小窗|任务|项目|功能|版本|排期|工单|文件|同事|组里|班里|对方|他们|她们|\b(?:I|my|we|our|you|your|he|she|this task|our team)\b/u
const changing=/今天|明[天晚]|昨天|本周|下周|上周|今年|这个月|实时|最新|目前|现在(?:的|是|有)|\b(?:today|tomorrow|latest|currently|right now)\b/iu
const publicFrame=/人类(?:历史上|历史中)?(?:的)?(?:最[早初]|首次|首度|第[一二三四五六七八九十0-9]+次|何时|什么时候)|(?:人类|世界|全球)(?:历史|范围)(?:上|内|中)?|世界上|自然界(?:中|里)?|(?:从|按)(?:科学|常识|通识)(?:角度|来讲|来说)|\b(?:in world history|in nature|humankind|humanity|humans? first)\b/iu
const generic=/通常|一般(?:而言|来说|情况|会|是|在)|普遍|典型|常识|\b(?:generally|typically|in general|as a rule)\b/iu
const preface=/^(?:请问|请教一下|我想问一下|我想知道)\s*/u
const request=/(?:[你您](?:们)?(?:会|能|能否|能不能|可否|可以|有什么|有什么样的|觉得|认为|能给.{0,6})?|^请(?:你|您)?(?:给.{0,5})?|^)(?:建议|推荐|提议)(?!过|了|的)|\b(?:would you (?:suggest|recommend)|do you (?:suggest|recommend)|what do you recommend)\b/iu
const proposing=/(?:[你您](?:觉得|认为|看)|(?:我们|咱们|大家|你我).{0,12}(?:该|应)|^该不该|\bshould (?:I|we)\b)/iu
const normative=/(?:应(?:不应)?该|应当|该不该|宜在|\bshould\b)/iu
const suitable=/(?:最好|更(?:好|合适|合理|适合)|比较(?:好|合适|适合)|(?:才|最|更|较|比较)?(?:合适|适宜)|为宜|比较妥当|给.{0,8}(?:个|一点|一些)?建议|\b(?:best time to|would be better|recommendation)\b)/iu
const question=/[?？]|哪|谁|何[时日年月人处]|[几多][年月日点时分]|什么时候|怎么|如何|什么|\b(?:when|who|what|how|where|why|which)\b/iu
const publicEvent=/第[一二三四五六七八九十0-9]+次|首(?:次|位|个|部)|最早|发明|发现|诞生|起源|问世|成立|建(?:成|立|造)|签署|创立|开创|出生|逝世|去世|发表|历史|世纪|[哪何]一?年|\b(?:first|invented|discovered|founded|built|born|died|history|what year)\b/iu
const branches=text=>text.split(/[，,。；;！？?!\n]|(?:另外|并且|同时|还想问)/u)
  .filter(part=>/哪|谁|何[时日年月人处]|[几多][年月日点时分]|什么时候|怎么|如何|什么|是否|有没有|\b(?:when|who|what|where|why|how)\b/iu.test(part)).length
const held=plan=>branches(plan.query)>1 ||plan.sourceQualified || plan.reference || plan.referenceUnresolved || plan.scopeUnresolved && !plan.topicContext || plan.asOf!=null ||
  plan.taskStart || plan.delivery || plan.originalSchedule || plan.dialogueBasis==='recollection' ||
  ['report','spoken_at','acceptance','status','deadline'].includes(plan.expected) || anchored.test(plan.discussionText ?? plan.query) || retrospective.test(plan.query)

// “你觉得” can introduce a request for an opinion or a factual question. Only
// a request for a new recommendation or a normative alternative opens advice.
export function discussionBasis(plan) {
  if (!question.test(plan.query) || held(plan)) return null
  const text=(plan.discussionText ?? plan.query).replace(preface,'').trim()
  if (attributed(text)) return null
  if (!['status','outcome','result','occurred_at'].includes(plan.expected) && !/(?:已经|是否已|究竟|到底)/u.test(text) &&
    (request.test(text) || suitable.test(text) || proposing.test(text) && normative.test(text))) return 'advice'
  const subject=text.replace(/^(?:你(?:知道|觉得|认为)|请(?:告诉我|介绍一下)|我想知道|do you know\s*)/iu,'')
  if (!local.test(subject) && !changing.test(subject) &&
    (publicFrame.test(subject) || generic.test(subject))) return 'general_knowledge'
  return null
}

// A question about somebody else's suggestion asks for their words, even
// when the quoted view is phrased as a recommendation.
export function asksReportedAdvice(plan) {
  const text=(plan.discussionText ?? plan.query).replace(preface,'').trim()
  return question.test(text) && attributed(text) && /建议|推荐|提议|觉得|认为|看法|意见/u.test(text)
}

// A historically significant name alone does not have a grammatical marker.
// Let the existing query interpreter recognize its public subject. Never give
// this stage a private event or a candidate answer it could disclose.
export function publicKnowledgeCandidate(plan,listener) {
  if (!question.test(plan.query) || held(plan) || !(publicEvent.test(plan.query) || !plan.kind && ['date','occurred_at'].includes(plan.expected))) return
  const text=(plan.discussionText ?? plan.query).replace(preface,'').replace(/^(?:你知道|请告诉我)/u,'').trim()
  if (!local.test(text) && !changing.test(text) && !attributed(text) &&
    !listener?.members?.some(person=>person.name && text.includes(person.name))) return text
}

export async function reviewPublicKnowledge(text,interpret) {
  const verdict=await interpret(
    '分类问题所指的知识来源，不回答问题。只有在题内明确可辨认的公共历史事件、公众人物生平或科学史事实可由一般通识回答时，返回 {"basis":"general_knowledge","subject":"问题中的逐字主体","event":"问题中说明所问事件的逐字片段"}。人名身份不明、当地活动、个体经历、现有排程或无法区分时返回 {"basis":"unknown"}。所给材料不会证明任何人亲历此事。',
    {question:text})
  if (verdict?.basis!=='general_knowledge' || ![verdict.subject,verdict.event].every(citation=>
    typeof citation==='string' && citation.trim().length>=2 && text.includes(citation.trim()))) return null
  if (/^(?:何时|哪一年|什么时候|几点|谁|what year|when)$/iu.test(verdict.event.trim()) || verdict.subject.trim()===verdict.event.trim() || /^(?:[某这那]个人|什么|哪一年|什么时候|第一次|是谁|who|when)$/iu.test(verdict.subject.trim())) return null
  return 'general_knowledge'
}
