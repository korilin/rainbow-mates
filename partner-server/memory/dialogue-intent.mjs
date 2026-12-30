import { memberNames } from '../../shared/mentions.mjs'

// A turn can ask for someone's perspective, recollection, or an externally
// observable event. The perfective particle alone does not choose among them.
const inquiry=/[？?]|[吗么嘛]|是不是|是否|还好|如何|怎么|怎样|什么|哪|有没有|了没|没[呀啊]?$|说说|讲讲|谈谈|告诉我|想知道|要不要|想不想|累不累|开不开心|喜不喜欢|好不好|\b(?:are|how|do|did|what|why|would|have|has|is)\b/iu
const feeling=/心情|情绪|感受|感觉|精力|疲[劳惫]|累|困(?:倦)?|生气|气恼|恼火|烦|开心|开不开心|高兴|难过|委屈|伤心|放松|轻松|紧张|焦虑|害怕|担心|舒[服适]|兴奋|好奇|孤独|失落|满意|厌倦|忙不忙|忙吗|还好|好不好|精神|休息|想不想|想要|愿意|在意|牵挂|想聊|喜欢|喜不喜欢|兴趣|爱好|偏好|原则|叫什么|怎么想|怎么看|看法|想法|打算|想做|想试|想学|想听|想说|想先|想什么|在想|想的|想要什么|想休息|累不累|tired|exhausted|feel(?:ing)?|angry|sad|upset|happy|like|interests?|thinking|want|prefer|mood/iu
const history=/昨天|昨日|昨晚|前天|当时|那时|那会儿|刚才|方才|当初|之前|以前|上次|上回|从前|曾经|那天|上周|上个|过去|还记得|记不记得|说过|说了什么|[哪那]件事|是什么让|什么事让|发生了什么|回忆|\b(?:yesterday|ago|last time|previously|were|was|did|remember)\b/iu
const resultVerb=/(?:做|办|处理|查|核对|核实|整理|写|跑|验|弄|看|读|审|编|校|核查|修|分析|翻译)(?:完|妥|过)|(?:核对|核实|测试|处理|修复|检查)(?:了|过)|结果出来|收尾|修好|搞定|弄好|做好|准备好(?:了)?(?:文件|报告|代码)|核对[好清过]|[查修改对]好|发出|送达|提交|收到了|通过|完成|上线|下线|发布|发版|部署|交付|验收|签收|启动|开工|合并|修复|成功|失败|执行|结束|终止|取消|(?:任务|构建|排期|测试|检查|事故|问题).{0,8}(?:处理|解决|核对|修|好|完)|\b(?:finish(?:ed)?|complete[ds]?|deploy(?:ed)?|release[ds]?|ship(?:ped)?|submit(?:ted)?|succeed(?:ed)?|fail(?:ed)?|deliver(?:ed)?)\b/iu
const completedQuestion=/[了过](?:[吗么嘛没吧]|没有)|是否|是不是|(?:完成|成功|失败|做完|搞定|收尾|上线|发布|交付|核对)(?:没(?:有)?|没有|了?吧)|有没(?:有)?|已经|到底|\b(?:did|has|have|was|were|is)\b/iu
const clauses=text=>text.split(/[。；;，,？！?!\n]/u).map(t=>t.trim()).filter(Boolean)
const external=/功能|项目|任务|排期|原计划|原定|里程碑|版本|构建|回执|工作单|交付物|文件|测试|签收/u
const quoted=/[「『“"《].+[」』”"》]/u

export function asksOutcome(query) {
  if (!inquiry.test(query)) return false
  return clauses(query).some(clause=>{
    if (!resultVerb.test(clause) || !completedQuestion.test(clause)) return false
    // An attitude toward a prospective action is still an attitude.
    if (/(?:想不想|愿不愿意|想要|愿意|希望|担心|害怕).{0,30}(?:上线|发布|提交|完成|执行|交付)/u.test(clause) && !/是否已经|是不是已经/u.test(clause)) return false
    return true
  })
}

const collective=/^(?:大家|各位|你们|诸位|你俩)/u
const vocativeBreak=/^(?:[\s,，:：、]|和|与|以及|及|你|您|[（(]抄送|$)/u
const vocativeLead=/^(?:(?:我|这次|这回)?(?:想|再|来)?(?:请问|转问|问问|问)(?:一下|下)?|抄送(?:给)?|cc\b)\s*[:：]?\s*/iu
const copied=/^[（(]\s*(?:抄送|cc)\s*[）)]/iu
function nameAt(text,names) {
  const lower=text.toLowerCase()
  return names.find(([label])=>lower.startsWith(label))
}

// Only leading terms of address identify recipients. A name inside the
// question may instead be the subject of a feeling or a reported event.
function openingAddress(text,names) {
  let body=text.trimStart()
  const ids=[]
  while (body) {
    const lead=vocativeLead.exec(body)?.[0] ?? ''
    const tail=body.slice(lead.length)
    const tag=/^@\{([^}]+)\}/u.exec(tail)
    const marked=tail.startsWith('@')
    const name=tag ? names.find(([label])=>label===tag[1].toLowerCase()) : nameAt(marked ? tail.slice(1) : tail,names)
    if (!name) break
    const after=tail.slice(tag?.[0].length ?? (Number(marked)+name[0].length))
    if (!vocativeBreak.test(after)) break
    const cc=copied.exec(after.trimStart())
    if (!cc && !/^(?:抄送|cc)/iu.test(lead)) ids.push(name[1])
    const rest=cc ? after.trimStart().slice(cc[0].length) : after
    body=rest.replace(/^[\s,，:：、]*(?:(?:和|与|以及|及)\s*)?/u,'')
  }
  return {body,ids}
}

function questionAddress(text,names) {
  const opening=openingAddress(text,names)
  const tail=/(?:[,，]\s*|\s+(?=@))([^,，。！？?!；;\n]+?)([？?。！!]*)$/u.exec(opening.body)
  if (!tail) return opening
  const suffix=openingAddress(tail[1],names)
  if (suffix.body) return opening
  return {body:opening.body.slice(0,tail.index)+tail[2],ids:[...opening.ids,...suffix.ids]}
}

export function turnAddressees(text,members) {
  // A closing vocative is local to its question.
  const {ids,body}=openingAddress(text,memberNames(members,1))
  return ids.length ? ids : collective.test(body) ? [] : undefined
}

export const addressedQuestionText=(text,members)=>questionAddress(text,memberNames(members,1)).body

function feelingSubject(query,listener,speakerId) {
  const names=memberNames(listener?.members ?? [],1)
  const {body,ids}=questionAddress(query,names)
  const audience=listener?.audience
  const source=listener?.audienceSource ?? 'explicit'
  // Mentions include people copied for awareness. A directed audience, a
  // vocative, or the conversation being answered can instead identify “you”.
  let addressed=ids.length ? ids : collective.test(body) ? [] : listener?.turnAddressees
  if (audience && audience!=='group' && source==='explicit') addressed=[audience]
  if (!addressed) {
    const quoted=listener?.replyActor
    const broadcast=source==='explicit' && audience==='group'
    addressed=!listener?.direct && !broadcast && quoted ? [quoted] : []
  }
  const own=!addressed.length || addressed.includes(listener?.id)
  const recipient={own,author:own ? listener?.id : addressed.length===1 ? addressed[0] : null}
  const embedded=/(?:你们?|您|大家|各位)(?:自己)?(?:是(?:不是)?)?(?:觉得|认为|知道|看|猜|说)(?:当时|现在|昨天)?(?:是)?([^，,。？?！!]{1,30})/u.exec(body)?.[1]
  const subject=(embedded ?? body).replace(/^(?:请问|觉得)\s*/u,'')
  let person=recipient
  const named=nameAt(subject,names)
  if (/^我(?!们|想问|想知道)/u.test(subject) || !embedded && /^本人/u.test(subject)) person={own:false,author:speakerId}
  else if (/^(?:[她他]|那个人)|\b(?:she|he|they)\b/iu.test(subject)) person={own:false,author:null}
  else if (named) person={own:own && Boolean(named[1]) && named[1]===listener?.id,author:named[1]}
  return {...person,body,personal:Boolean(ids.length || addressed.length || named || collective.test(body))}
}

export function addressedInterpretation(basis,query,listener) {
  return basis==='self_present' && !feelingSubject(query,listener).own ? 'other_present' : basis
}

export function dialogueBasis(query,listener) {
  const text=query.trim()
  if (!inquiry.test(text) || asksOutcome(text)) return null
  const subject=feelingSubject(text,listener)
  const terms=clauses(subject.body)
  if (!terms.length || quoted.test(text) || /哪天|几号|何时|什么时候|原话|验收|回执/u.test(text)) return null
  const development=/改变(?:了)?(?:想法|看法|习惯)|(?:想法|看法|习惯|偏好|能力).{0,8}(?:改变|变化|进步)|(?:学到了|练过|擅长了)什么/u.test(text)
  const personalWellbeing=/^(?:请问)?(?:你们?|您|大家|各位)(?:今天|最近|现在|此刻|这两天)?(?:怎么样|如何|还好)[了呀啊吗么嘛？?。]*$/u
  const mental=development || terms.some(term=>feeling.test(term) || personalWellbeing.test(term))
  const second=/[你您]|\byou(?:r)?\b/iu.test(subject.body)
  const first=terms[0].replace(/^(?:请问|那个|现在|今天|此刻|有点|还|是不是|怎么|最近|有多|真有点|真|很)/u,'')
  const implicit=feeling.exec(first)?.index===0
  if (mental && (second || subject.personal || implicit || !subject.own)) {
    if (history.test(text) || /为什么|因为什么|因为.{0,24}(?:吗|么)|怎么会|谁让/u.test(text) && /心情|情绪|累|生气|烦|委屈|开心|难过|害怕/u.test(text)) return 'recollection'
    // A mixed question can additionally require an independently evidenced fact.
    if (terms.some(t=>external.test(t) && !feeling.test(t)) || /(?:任务|项目|功能|排期).{0,10}(?:进度|状态|怎么样)/u.test(text)) return null
    return !subject.own ? 'other_present' : development ? 'self_development' : 'self_present'
  }
  // The model can distinguish a colloquial personal question from a past action
  // using the visible message and its addressee. An event predicate wins above.
  if (!history.test(text) && !external.test(text) && (second || subject.personal || listener?.direct || listener?.replyActor) && /了[吗没嘛么]|了没有|是不是|感觉|觉得/u.test(text)) return 'ambiguous'
  return null
}

export const presentBasis=basis=>['self_present','other_present','self_development'].includes(basis)

// A remembered feeling can be attributed to a speaker's own earlier words.
// A question about someone's mood, or an observer's interpretation, is not that report.
const statePredicates=[
  /累|疲惫|疲劳|乏|困倦|没[有]?精神|精力不足/u, /生气|气恼|恼火|动怒|发火/u,
  /伤心|难过|委屈|失落/u, /开心|快乐|高兴|愉快/u, /紧张|担心|害怕|焦虑/u,
  /感兴趣|喜欢|爱好|偏好/u, /休息|歇一[会下]/u, /好奇|想探索/u, /兴奋|激动/u,
]
export function stateRecollection(query,listener,speakerId) {
  const {author,body}=feelingSubject(query,listener,speakerId)
  const predicates=statePredicates.flatMap((pattern,index)=>pattern.test(body)?[index]:[])
  return {author:author ?? null,question:body,predicates,cause:/为什么|因为什么|怎么会|什么.{0,3}让|因为|谁让/u.test(body)}
}

export function confirmsStateReport(request,report) {
  if (!request?.author || request.author!==report?.speakerId || !['role','user'].includes(report.sourceKind) || /[？?]/u.test(report.quote)) return false
  return report.quote.split(/[。！!？?；;\n]/u).some(sentence=>{
    const claim=/(?:^|[，,：:]\s*)(?:我(?!们)|本人)(?!觉得[你他她]|听说|听见|猜|怀疑)([^。！？!?；;]{1,160})/u.exec(sentence)
    if (!claim || /吗|了没|是不是|是否|你|[她他]|假如|要是|如果|(?:明天|以后|下次).{0,6}会|[「“『]/u.test(claim[1])) return false
    const matches=request.predicates.length ? request.predicates.every(index=>statePredicates[index].test(claim[1])) : statePredicates.some(p=>p.test(claim[1]))
    return matches && (!request.cause || /因为|由于|让我|使我/u.test(sentence))
  })
}
